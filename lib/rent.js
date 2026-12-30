import { createHmac } from 'node:crypto';
import { newToken, sha } from './auth.js';
import { esc, layout } from './mail.js';

export const RENT_DAY = 28, SEND_HOUR = 9;
const M = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
export const monthName = i => M[i % 12];
export const dollars = c => '$' + (c / 100).toLocaleString('en-US', c % 100 ? { minimumFractionDigits: 2 } : {});
export const emailOk = e => /^[^\s@<>,;"]+@[^\s@<>,;"]+\.[^\s@<>,;"]+$/.test(e || '');

export function localNow(tz, now = new Date()) {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-US', { timeZone: tz, year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', hourCycle: 'h23' }).formatToParts(now).map(x => [x.type, +x.value]));
  return { month: p.year * 12 + p.month - 1, day: p.day, hour: p.hour };
}
async function secret(db) {
  await db.query("INSERT INTO meta VALUES ('secret',$1) ON CONFLICT DO NOTHING", [newToken()]);
  return (await db.query("SELECT value FROM meta WHERE key='secret'")).rows[0].value;
}

export function rentEmail({ tenant, landlord, month, url }) {
  const button = landlord.stripe_ready ? 'Click to pay' : 'View rent details', amt = dollars(tenant.rent), who = landlord.name || landlord.email;
  return {
    subject: 'Rent is due',
    text: `Rent is due.\nAmount ${amt}\n${tenant.prop ? tenant.prop + '\n' : ''}For ${monthName(month)}. From ${who}.\n\n${button}: ${url}`,
    html: layout('Rent is due', `<p style="font-size:20px;margin:0">Amount <b>${amt}</b></p><p style="color:#51686b">${tenant.prop ? esc(tenant.prop) + '<br>' : ''}For ${monthName(month)}. From ${esc(who)}.</p>`, button, url),
  };
}

// Claims the month in the database first, then sends. Two servers, or two runs, cannot both claim it.
async function sendOne({ db, mail, appUrl, landlord, tenant, month, now, manual }) {
  const token = createHmac('sha256', await secret(db)).update([landlord.id, tenant.id, month].join('|')).digest('base64url');
  const again = manual
    ? "rent_notices.claimed_at < $5::timestamptz - interval '10 minutes' OR rent_notices.status='failed'"
    : "rent_notices.attempts < 5 AND rent_notices.claimed_at < $5::timestamptz - interval '15 minutes' AND rent_notices.status IN ('failed','sending')";
  const c = (await db.query(`INSERT INTO rent_notices (user_id,tenant_id,month,status,attempts,token_hash,claimed_at) VALUES ($1,$2,$3,'sending',1,$4,$5::timestamptz)
    ON CONFLICT (user_id,tenant_id,month) DO UPDATE SET status='sending', attempts=rent_notices.attempts+1, claimed_at=EXCLUDED.claimed_at WHERE ${again} RETURNING attempts`,
    [landlord.id, tenant.id, month, sha(token), now.toISOString()])).rows[0];
  if (!c) return 'skipped';
  const done = (s, at) => db.query('UPDATE rent_notices SET status=$4, sent_at=COALESCE($5::timestamptz,sent_at) WHERE user_id=$1 AND tenant_id=$2 AND month=$3', [landlord.id, tenant.id, month, s, at]);
  try {
    await mail.send({ to: tenant.email, replyTo: landlord.email, id: `rent-${sha(token).slice(0, 24)}-${manual ? c.attempts : 'auto'}`, ...rentEmail({ tenant, landlord, month, url: `${appUrl}/r/${token}` }) });
  } catch (e) { console.error('Rent email failed:', e.message); await done('failed', null); return 'failed'; }
  await done('sent', now.toISOString());
  return 'sent';
}

const DUE = `SELECT t.id,t.name,t.email,t.prop,t.rent FROM tenants t WHERE t.user_id=$1 AND NOT t.arch AND t.rent>0 AND t.email<>''
  AND t.start IS NOT NULL AND (extract(year FROM t.start)*12+extract(month FROM t.start)-1) <= $2::int
  AND NOT EXISTS (SELECT 1 FROM payments p WHERE p.user_id=t.user_id AND p.tenant_id=t.id AND p.month=$2::int)
  AND NOT EXISTS (SELECT 1 FROM stripe_payments s WHERE s.user_id=t.user_id AND s.tenant_id=t.id AND s.month=$2::int AND s.status IN ('creating','processing','succeeded'))`;
// Tenants on autopay hear from us only if this month's automatic payment failed.
const NOT_AUTO = ` AND NOT EXISTS (SELECT 1 FROM tenant_pay a JOIN users u ON u.id=a.user_id AND u.stripe_ready AND u.stripe_account=a.acct WHERE a.user_id=t.user_id AND a.tenant_id=t.id AND a.autopay
  AND NOT EXISTS (SELECT 1 FROM stripe_payments s WHERE s.user_id=t.user_id AND s.tenant_id=t.id AND s.month=$2::int AND s.status<>'canceled'))`;

export async function runRentEmails({ db, mail, appUrl, active = async () => true, now = new Date() }) {
  let sent = 0;
  for (const landlord of (await db.query('SELECT * FROM users WHERE rent_emails AND verified_at IS NOT NULL')).rows) {
    const l = localNow(landlord.tz, now);
    if (l.day < RENT_DAY || (l.day === RENT_DAY && l.hour < SEND_HOUR) || !await active(landlord)) continue;
    for (const tenant of (await db.query(DUE + NOT_AUTO, [landlord.id, l.month])).rows)
      if (emailOk(tenant.email) && await sendOne({ db, mail, appUrl, landlord, tenant, month: l.month, now }) === 'sent') sent++;
  }
  return sent;
}

export async function sendNow({ db, mail, appUrl, landlord, tenantId, now = new Date() }) {
  const month = localNow(landlord.tz, now).month;
  const tenant = (await db.query(DUE + ' AND t.id=$3', [landlord.id, month, tenantId])).rows[0];
  if (!landlord.verified_at) return 'Confirm your own email address first. Check your inbox for the link.';
  if (!tenant) return `No rent is due for ${monthName(month)}. Check the rent amount, start date and email, or whether it is already paid.`;
  if (!emailOk(tenant.email)) return 'That tenant email address does not look right.';
  const r = await sendOne({ db, mail, appUrl, landlord, tenant, month, now, manual: true });
  return { sent: null, skipped: 'An email went out in the last 10 minutes. Try again shortly.', failed: 'The email could not be sent. Try again in a few minutes.' }[r];
}
