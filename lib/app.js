import express from 'express';
import { fileURLToPath } from 'node:url';
import { hashPass, checkPass, startSession, setCookie, cookieToken, userFor, makeToken, useToken, sha, limiter } from './auth.js';
import { saveOps, loadState, toCsv, TERMS, Bad } from './store.js';
import { layout, esc } from './mail.js';
import { sendNow, emailOk } from './rent.js';

const pub = fileURLToPath(new URL('../public/', import.meta.url));

export function makeApp({ db, mail, appUrl, pay, billing, showStripe = process.env.OPEN_SIGNUPS !== 'yes', prod = false, tenantLimit = 60 }) {
  const app = express(), secure = appUrl.startsWith('https:'), origin = new URL(appUrl).origin;
  app.disable('x-powered-by');
  if (prod) app.set('trust proxy', 1);
  const slow = limiter(10, 15), slowIp = limiter(60, 15);

  // Stripe signs its messages, and the signature covers the exact bytes, so this comes before anything reads the body.
  app.post('/stripe/webhook', express.raw({ type: '*/*', limit: '1mb' }), async (req, res) => res.sendStatus(await pay.webhook(req.body, req.headers['stripe-signature'] || '')));

  app.use((req, res, next) => {
    res.set({
      'Content-Security-Policy': "default-src 'self'; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src https://fonts.gstatic.com; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
      'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'same-origin', // not no-referrer: Safari then hides the page's own address and every save is refused
     
      ...(secure && { 'Strict-Transport-Security': 'max-age=31536000' }),
    });
    // Other websites cannot make a signed-in landlord's browser change anything.
    if (!['GET', 'HEAD'].includes(req.method)) {
      const from = req.headers.origin, site = req.headers['sec-fetch-site'];
      if ((from && from !== origin && !(!prod && from === origin.replace('//localhost', '//127.0.0.1'))) || (site && !['same-origin', 'none'].includes(site)) || !req.is('json')) return res.status(403).json({ error: 'Blocked.' });
    }
    next();
  });
  app.use(express.json({ limit: '2mb' }));

  const limit = (req, res, next) => {
    if (slowIp(req.ip) && slow(req.ip + '|' + String(req.body?.email ?? req.path).toLowerCase())) return next();
    res.status(429).json({ error: 'Too many tries. Wait 15 minutes and try again.' });
  };
  const auth = async (req, res, next) => {
    req.user = await userFor(db, req);
    if (!req.user) return res.status(401).json({ error: 'Please sign in.' });
    next();
  };
  // Everything that does work for the landlord needs a trial or subscription. Reading, exporting and deleting never do.
  const paid = async (req, res, next) => { if (billing && !await billing.active(req.user)) return res.status(402).json({ error: 'Start your free trial or subscription to keep using Doors.' }); next(); };
  const str = v => typeof v === 'string' ? v : '';
  const passOk = p => { if (p.length < 10 || p.length > 200) throw new Bad('Use a password of at least 10 characters.'); return p; };
  const sendVerify = async u => mail.send({
    to: u.email, subject: 'Confirm your email for Doors', ...both('Confirm your email', 'This lets Doors send rent emails for you.', 'Confirm email', `${appUrl}/verify#${await makeToken(db, u.id, 'verify', 48)}`),
  });
  const both = (h, p, b, url) => ({ html: layout(h, `<p>${esc(p)}</p>`, b, url), text: `${h}\n${p}\n${url}` });

  app.get('/health', async (req, res) => { await db.query('SELECT 1'); res.json({ ok: true }); });

  app.post('/api/signup', limit, async (req, res) => {
    const email = str(req.body.email).trim().toLowerCase(), name = str(req.body.name).trim().slice(0, 120);
    if (!emailOk(email) || email.length > 254) throw new Bad('Enter a valid email address.');
    if (billing && !billing.canSignUp(email)) throw new Bad('Doors is not open to new landlords yet. Please check back soon.');
    if (!name) throw new Bad('Enter your name or company name. Tenants see it on rent emails.');
    let tz = str(req.body.tz); try { new Intl.DateTimeFormat('en', { timeZone: tz || 'x' }); } catch { tz = 'America/New_York'; }
    if (req.body.agree !== true) throw new Bad('Please check the box to agree to the Terms and Privacy Policy.');
    const pass = await hashPass(passOk(str(req.body.password)));
    const u = (await db.query('INSERT INTO users (email,pass,name,tz,terms_version,terms_at) VALUES ($1,$2,$3,$4,$5,now()) ON CONFLICT (email) DO NOTHING RETURNING *', [email, pass, name, tz, TERMS])).rows[0];
    if (!u) throw new Bad('That email already has an account. Sign in instead.');
    setCookie(res, await startSession(db, u.id), secure);
    await sendVerify(u).catch(e => console.error('Confirmation email failed:', e.message));
    res.json({ ok: true });
  });
  app.post('/api/agree', auth, async (req, res) => { await db.query('UPDATE users SET terms_version=$2, terms_at=now() WHERE id=$1', [req.user.id, TERMS]); res.json({ ok: true }); });
  app.post('/api/login', limit, async (req, res) => {
    const u = (await db.query('SELECT * FROM users WHERE email=$1', [str(req.body.email).trim().toLowerCase()])).rows[0];
    if (!await checkPass(str(req.body.password).slice(0, 200), u?.pass)) return res.status(400).json({ error: 'That email and password do not match.' });
    setCookie(res, await startSession(db, u.id), secure);
    res.json({ ok: true });
  });
  app.post('/api/logout', async (req, res) => {
    const t = cookieToken(req);
    if (t) await db.query('DELETE FROM sessions WHERE token_hash=$1', [sha(t)]);
    setCookie(res, '', secure); res.json({ ok: true });
  });
  // Removes the landlord and every record they kept. Their Stripe account is theirs and stays with Stripe.
  app.post('/api/delete-account', auth, limit, async (req, res) => {
    const id = req.user.id;
    if (!await checkPass(str(req.body.password).slice(0, 200), req.user.pass)) throw new Bad('That password is not right.');
    const waiting = q => q.query("SELECT 1 FROM stripe_payments WHERE user_id=$1 AND status IN ('creating','action','processing') LIMIT 1", [id]).then(r => { if (r.rows[0]) throw new Bad('A rent payment is still processing. Wait until it finishes, then delete your account.'); });
    await waiting(db); await billing?.close(req.user); // stop the subscription first, so a closed account is never billed
    await db.tx(async t => {
      await t.query('SELECT 1 FROM users WHERE id=$1 FOR UPDATE', [id]);
      await waiting(t);
      for (const x of ['stripe_payments', 'tenant_pay', 'users']) await t.query(`DELETE FROM ${x} WHERE ${x === 'users' ? 'id' : 'user_id'}=$1`, [id]);
    });
    setCookie(res, '', secure); res.json({ ok: true });
  });
  app.post('/api/forgot', limit, async (req, res) => {
    const u = (await db.query('SELECT * FROM users WHERE email=$1', [str(req.body.email).trim().toLowerCase()])).rows[0];
    res.json({ ok: true }); // same answer either way, before the email goes out
    if (u) makeToken(db, u.id, 'reset', 1).then(t => mail.send({ to: u.email, subject: 'Reset your Doors password', ...both('Reset your password', 'This link works for one hour. If you did not ask for it, ignore this email.', 'Choose a new password', `${appUrl}/reset#${t}`) }))
      .catch(e => console.error('Reset email failed:', e.message));
  });
  app.post('/api/reset', limit, async (req, res) => {
    const pass = await hashPass(passOk(str(req.body.password)));
    const id = await db.tx(async t => {
      const uid = await useToken(t, str(req.body.token), 'reset');
      if (uid) { await t.query('UPDATE users SET pass=$2, verified_at=COALESCE(verified_at,now()) WHERE id=$1', [uid, pass]); await t.query('DELETE FROM sessions WHERE user_id=$1', [uid]); }
      return uid;
    });
    if (!id) throw new Bad('That link has expired. Ask for a new one.');
    setCookie(res, await startSession(db, id), secure); res.json({ ok: true });
  });
  app.post('/api/verify', limit, async (req, res) => {
    const id = await useToken(db, str(req.body.token), 'verify');
    if (!id) throw new Bad('That link has expired. Sign in and ask for a new one.');
    await db.query('UPDATE users SET verified_at=now() WHERE id=$1', [id]); res.json({ ok: true });
  });

  app.get('/api/state', auth, paid, async (req, res) => {
    // Stripe can finish its review after the landlord has left its form, so ask again until payments are on. Never hold the page up for it.
    const u = req.user; let timer;
    if (pay?.enabled && u.stripe_account && !u.stripe_ready) {
      const check = pay.refreshAccount(u.stripe_account).catch(e => { console.error('Stripe account check failed:', e.message); return false; });
      u.stripe_ready = await Promise.race([check, new Promise(r => { timer = setTimeout(r, 4000, false); })]); clearTimeout(timer);
    }
    res.set('Cache-Control', 'no-store').json(await loadState(db, u, pay));
  });
  app.post('/api/sync', auth, paid, async (req, res) => { await saveOps(db, req.user.id, req.body.ops); res.json({ ok: true }); });
  app.post('/api/resend-verify', auth, limit, async (req, res) => { if (!req.user.verified_at) await sendVerify(req.user); res.json({ ok: true }); });
  app.post('/api/rent-emails', auth, paid, async (req, res) => {
    if (req.body.on === true && !req.user.verified_at) throw new Bad('Confirm your email address first.');
    await db.query('UPDATE users SET rent_emails=$2 WHERE id=$1', [req.user.id, req.body.on === true]); res.json({ ok: true });
  });
  app.post('/api/tenants/:id/rent-email', auth, paid, async (req, res) => {
    const why = await sendNow({ db, mail, appUrl, landlord: req.user, tenantId: req.params.id });
    if (why) throw new Bad(why);
    res.json({ ok: true });
  });

  // ---- What the landlord pays Doors
  if (billing) {
    app.get('/api/billing', async (req, res) => res.set('Cache-Control', 'no-store').json(await billing.info(await userFor(db, req), req.query.done === '1')));
    app.post('/api/billing/start', auth, async (req, res) => res.json({ url: await billing.start(req.user, str(req.body.plan)) }));
    app.post('/api/billing/cancel', auth, async (req, res) => { await billing.cancel(req.user, req.body.on === true); res.json({ ok: true }); });
    app.post('/api/billing/portal', auth, async (req, res) => res.json({ url: await billing.portal(req.user) }));
    app.get('/subscribe', (req, res) => res.sendFile('subscribe.html', { root: pub }));
  }
  app.get('/api/export', auth, async (req, res) => res.set({ 'Cache-Control': 'no-store', 'Content-Disposition': 'attachment; filename="doors-records.csv"' }).type('text/csv').send(toCsv((await loadState(db, req.user, pay)).data)));

  // ---- Online payments: landlord
  app.post('/api/stripe/connect', auth, paid, async (req, res) => res.json({ url: await pay.connect(req.user, str(req.body.state)) }));
  const page = f => async (req, res) => { req.user = await userFor(db, req); if (!req.user) return res.redirect('/login'); await f(req, res); };
  app.get('/stripe/refresh', page(async (req, res) => res.redirect(req.user.stripe_account ? await pay.connect(req.user, req.user.state) : '/')));
  app.get('/stripe/return', page(async (req, res) => { if (req.user.stripe_account) await pay.refreshAccount(req.user.stripe_account); res.redirect('/#payments'); }));

  // ---- Online payments: tenant. The link in the email is the key, so every step looks it up again.
  const busy = limiter(tenantLimit, 15);
  const tenant = f => async (req, res) => {
    if (!busy(req.ip)) return res.status(429).json({ error: 'Too many tries. Wait a few minutes.' });
    const n = await pay.find(req.params.token);
    if (!n) return res.status(404).json({ error: 'Check the link in your rent email, or contact your landlord.' });
    res.set('Cache-Control', 'no-store').json(await f(n, req));
  };
  app.get('/r/:token', (req, res) => res.set({ 'Cache-Control': 'no-store', 'X-Robots-Tag': 'noindex' }).sendFile('pay.html', { root: pub }));
  app.post('/r/:token/state', tenant(async (n, req) => {
    if (str(req.body.s)) { await pay.returned(n, str(req.body.s)); n = await n.reload(); }
    return pay.view(n);
  }));
  app.post('/r/:token/setup', tenant(async (n, req) => ({ url: await pay.setup(n, str(req.body.kind), req.params.token) })));
  app.post('/r/:token/pay', tenant((n, req) => pay.charge(n, { expect: req.body.expect, token: req.params.token })));
  app.post('/r/:token/autopay', tenant((n, req) => pay.autopay(n, { turnOn: req.body.on === true, expect: req.body.expect, ip: req.ip, token: req.params.token })));

  if (!prod && !mail.live) app.get('/outbox', (req, res) => res.send(`<!doctype html><meta charset="utf-8"><title>Outbox</title><body style="font-family:sans-serif;max-width:640px;margin:24px auto;padding:0 16px"><h1>Outbox</h1><p>Emails Doors would have sent. Nothing left this computer.</p>${mail.outbox.map(m => `<hr><p><b>${esc(m.subject)}</b><br>To ${esc(m.to)}, ${m.at.toLocaleString()}</p>${m.html.replace(/^[\s\S]*<body[^>]*>|<\/body>[\s\S]*$/g, '')}`).join('') || '<p>Empty.</p>'}`));

  app.get('/', async (req, res) => {
    const u = await userFor(db, req); res.set('Cache-Control', 'no-store');
    if (u && billing && !await billing.active(u)) return res.redirect('/subscribe');
    res.sendFile(u ? 'app.html' : 'login.html', { root: pub });
  });
  app.get(['/login', '/reset', '/verify'], (req, res) => res.sendFile('login.html', { root: pub }));
  for (const p of ['terms', 'privacy']) app.get('/' + p, (req, res) => res.sendFile(p + '.html', { root: pub }));
  app.use(express.static(pub, { index: false }));
  app.use((req, res) => res.status(404).json({ error: 'Not found.' }));
  app.use((e, req, res, next) => {
    if (res.headersSent) return next(e);
    if (e instanceof Bad) return res.status(400).json({ error: e.message });
    if (e.status && e.status < 500) return res.status(e.status).json({ error: 'That request could not be read.' });
    if (e.type?.startsWith?.('Stripe')) { console.error('Stripe error:', e.message); return res.status(502).json({ error: prod && !showStripe ? 'Stripe could not do that just now. Please try again.' : 'Stripe said: ' + e.message }); }
    if (e.code === '23503') return res.status(400).json({ error: 'That record was removed. Reload the page.' });
    console.error(e); res.status(500).json({ error: 'Something went wrong. Please try again.' });
  });
  return app;
}
