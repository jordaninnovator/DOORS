import { randomBytes, scrypt, timingSafeEqual, createHash } from 'node:crypto';
import { promisify } from 'node:util';

const kdf = promisify(scrypt), OPT = { N: 32768, r: 8, p: 1, maxmem: 80 * 1024 * 1024 };
export const newToken = () => randomBytes(32).toString('base64url');
export const sha = s => createHash('sha256').update(String(s)).digest('hex');

export async function hashPass(p) {
  const salt = randomBytes(16);
  return salt.toString('hex') + ':' + (await kdf(p, salt, 64, OPT)).toString('hex');
}
const dummy = hashPass('no such user');
// Always does the slow hash, so timing does not reveal whether an email has an account.
export async function checkPass(p, stored) {
  const [salt, want] = (stored || await dummy).split(':');
  const got = await kdf(p, Buffer.from(salt, 'hex'), 64, OPT);
  return timingSafeEqual(got, Buffer.from(want, 'hex')) && !!stored;
}

const DAYS = 30;
export async function startSession(db, userId) {
  const t = newToken();
  await db.query('DELETE FROM sessions WHERE expires_at < now()');
  await db.query('INSERT INTO sessions VALUES ($1,$2,$3)', [sha(t), userId, new Date(Date.now() + DAYS * 864e5)]);
  return t;
}
export const cookieToken = req => /(?:^|;\s*)doors=([\w-]+)/.exec(req.headers.cookie || '')?.[1];
export const setCookie = (res, t, secure) =>
  res.setHeader('Set-Cookie', `doors=${t || ''}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${t ? DAYS * 86400 : 0}${secure ? '; Secure' : ''}`);
export async function userFor(db, req) {
  const t = cookieToken(req);
  if (!t) return null;
  return (await db.query('SELECT u.* FROM sessions s JOIN users u ON u.id=s.user_id WHERE s.token_hash=$1 AND s.expires_at>now()', [sha(t)])).rows[0] || null;
}

export async function makeToken(db, userId, kind, hours) {
  const t = newToken();
  await db.query('DELETE FROM tokens WHERE expires_at < now() OR (user_id=$1 AND kind=$2)', [userId, kind]);
  await db.query('INSERT INTO tokens VALUES ($1,$2,$3,$4)', [sha(t), userId, kind, new Date(Date.now() + hours * 36e5)]);
  return t;
}
export async function useToken(q, t, kind) {
  return (await q.query('DELETE FROM tokens WHERE token_hash=$1 AND kind=$2 AND expires_at>now() RETURNING user_id', [sha(t), kind])).rows[0]?.user_id;
}

// Simple in-memory limiter. If you ever run more than one server, move this to the database.
export function limiter(max, minutes) {
  const hits = new Map();
  return key => {
    const now = Date.now(), from = now - minutes * 6e4;
    if (hits.size > 5000) for (const [k, v] of hits) if (v.at(-1) < from) hits.delete(k);
    const a = (hits.get(key) || []).filter(x => x > from);
    if (a.length >= max) return false;
    a.push(now); hits.set(key, a);
    return true;
  };
}
