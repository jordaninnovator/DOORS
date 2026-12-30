import { openDb } from './lib/db.js';
import { mailer } from './lib/mail.js';
import { makeApp } from './lib/app.js';
import { runRentEmails } from './lib/rent.js';
import { makePay } from './lib/pay.js';
import { makeBilling } from './lib/billing.js';

try { process.loadEnvFile(); } catch {} // reads .env when there is one
const prod = process.env.NODE_ENV === 'production', port = +process.env.PORT || 3000;
const appUrl = (process.env.APP_URL || `http://localhost:${port}`).replace(/\/$/, '');
if (prod) for (const k of ['DATABASE_URL', 'APP_URL', 'RESEND_API_KEY', 'MAIL_FROM']) if (!process.env[k]) { console.error(`Set ${k} before starting in production.`); process.exit(1); }

const db = await openDb({ path: './data' }), mail = mailer({ live: prod }), billing = makeBilling({ db, mail, appUrl }), pay = makePay({ db, mail, appUrl, active: billing.active });
if (prod && pay.enabled && !process.env.STRIPE_WEBHOOK_SECRET) { console.error('Set STRIPE_WEBHOOK_SECRET before taking payments.'); process.exit(1); }
if (!prod && pay.live) { console.error('That is a LIVE Stripe key. On your own computer, use the test key that starts with sk_test_.'); process.exit(1); }
const app = makeApp({ db, mail, appUrl, pay, billing, prod });
// Safari may look for "localhost" at the newer kind of address (::1), so answer there too on a laptop.
const v6 = prod ? null : app.listen(port, '::1', () => {});
v6?.on('error', () => {});
const server = app.listen(port, prod ? '0.0.0.0' : '127.0.0.1', e => {
  if (e) { console.error(e.code === 'EADDRINUSE' ? `Port ${port} is busy. Try: PORT=3001 npm start` : e.message); process.exit(1); }
  console.log(`\n  Doors is running. Open ${appUrl}\n${mail.live ? '' : `  Test emails: ${appUrl}/outbox\n`}  Online payments: ${pay.enabled ? (pay.live ? 'LIVE' : 'test mode') : 'off (no Stripe key)'}\n`);
});

let busy = false;
const tick = async () => {
  if (busy) return; busy = true;
  try { await billing.run(); } catch (e) { console.error('Subscription check failed:', e); }
  try { await pay.settle(); const c = await pay.runAutopay(); if (c) console.log(`Started ${c} automatic payment(s).`); } catch (e) { console.error('Payment run failed:', e); }
  try { const n = await runRentEmails({ db, mail, appUrl, active: billing.active }); if (n) console.log(`Sent ${n} rent email(s).`); } catch (e) { console.error('Rent email run failed:', e); }
  busy = false;
};
tick(); const timer = setInterval(tick, 5 * 60_000);
for (const s of ['SIGINT', 'SIGTERM']) process.on(s, () => { clearInterval(timer); server.close(() => db.close().then(() => process.exit(0))); server.closeAllConnections(); v6?.close(); v6?.closeAllConnections(); });
