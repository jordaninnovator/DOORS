import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { openDb } from '../lib/db.js';
import { mailer } from '../lib/mail.js';
import { makeApp } from '../lib/app.js';
import { makePay } from '../lib/pay.js';
import { makeBilling } from '../lib/billing.js';
import { runRentEmails } from '../lib/rent.js';
import { toCsv } from '../lib/store.js';
import { fakeBilling } from './fake-billing.js';

let db, mail, srv, url, st, bill, seq = 0; const DAY = 864e5;
before(async () => {
  db = await openDb({ url: process.env.TEST_DATABASE_URL || '' }); mail = mailer({ key: '', live: false }); st = await fakeBilling();
  srv = http.createServer(); await new Promise(r => srv.listen(0, '127.0.0.1', r)); url = `http://127.0.0.1:${srv.address().port}`;
  bill = makeBilling({ db, mail, appUrl: url, key: 'sk_test_x', free: 'Owner@example.com', options: st.options });
  srv.on('request', makeApp({ db, mail, appUrl: url, billing: bill, pay: makePay({ db, mail, appUrl: url, key: '', active: bill.active }) }));
});
after(async () => { srv.closeAllConnections(); srv.close(); st.stop(); await db.close(); });
beforeEach(() => { st.down = false; mail.outbox.length = 0; });
const call = async (p, body, cookie = '') => { const r = await fetch(url + p, { redirect: 'manual', method: body ? 'POST' : 'GET', ...(body && { body: JSON.stringify(body) }), headers: { 'content-type': 'application/json', cookie } }), t = await r.text(); let j; try { j = JSON.parse(t); } catch {} return { status: r.status, to: r.headers.get('location'), cookie: r.headers.get('set-cookie')?.split(';')[0], body: j, text: t }; };
const join = async (email = `b${++seq}@example.com`) => { const cookie = (await call('/api/signup', { email, name: 'L', password: 'correct horse', agree: true })).cookie; return { email, cookie, id: (await db.query('SELECT id FROM users WHERE email=$1', [email])).rows[0].id }; };
const trial = async (plan = 'month') => { const u = await join(); assert.match((await call('/api/billing/start', { plan }, u.cookie)).body.url, /checkout/); u.sub = st.finish(); u.info = (await call('/api/billing?done=1', null, u.cookie)).body; return u; };
const mails = to => mail.outbox.filter(m => m.to === to).map(m => m.subject), again = id => db.query('UPDATE billing SET checked_at=NULL WHERE user_id=$1', [id]);

test('no plan, no app: a new landlord is sent to the plans page and nothing else works yet', async () => {
  const u = await join(); assert.equal((await call('/', null, u.cookie)).to, '/subscribe');
  for (const [p, b] of [['/api/state'], ['/api/sync', { ops: [] }], ['/api/rent-emails', { on: true }], ['/api/stripe/connect', { state: 'OH' }]]) assert.equal((await call(p, b, u.cookie)).status, 402, p);
  assert.equal((await call('/api/export', null, u.cookie)).status, 200); assert.equal((await call('/api/billing')).body.signedIn, false);
});
test('the trial: 45 days, card needed, the right prices, billed to Doors and not a landlord', async () => {
  const m = await trial('month'), y = await trial('year'), s = Object.values(st.sessions).filter(s => [m, y].some(u => u.sub.customer === s.customer));
  for (const x of s) { assert.equal(x.subscription_data.trial_period_days, '45'); assert.equal(x.payment_method_collection, 'always'); assert.match(x.custom_text.submit.message, /nothing today\. After 45 days/); }
  assert.deepEqual(st.prices.map(p => [p.unit_amount, p.recurring.interval]), [['999', 'month'], ['7900', 'year']]);
  assert.ok(st.calls.every(c => !c.at)); assert.equal(m.info.open, true); assert.equal(m.info.status, 'trialing'); assert.equal(y.info.plan, 'year');
  assert.ok(Math.abs(new Date(m.info.until) - Date.now() - 45 * DAY) < 6e4); assert.equal((await call('/api/state', null, m.cookie)).status, 200); assert.equal((await call('/', null, m.cookie)).status, 200);
  assert.ok(mails(m.email).includes('Your free trial has started'));
});
test('cancel on day 44: no charge, works until the trial ends, and can be undone', async () => {
  const u = await trial(); await call('/api/billing/cancel', { on: true }, u.cookie);
  assert.equal(u.sub.cancel_at_period_end, true); assert.ok(mails(u.email).includes('Your subscription is canceled')); assert.equal((await call('/api/state', null, u.cookie)).status, 200);
  await call('/api/billing/cancel', { on: false }, u.cookie); assert.equal(u.sub.cancel_at_period_end, false);
});
test('no second subscription, and no second free trial', async () => {
  const u = await trial(); assert.match((await call('/api/billing/start', { plan: 'year' }, u.cookie)).body.error, /already have/);
  u.sub.status = 'canceled'; await again(u.id); await bill.run(); assert.equal((await call('/', null, u.cookie)).to, '/subscribe');
  await call('/api/billing/start', { plan: 'month' }, u.cookie); const s = Object.values(st.sessions).at(-1); assert.equal(s.subscription_data.trial_period_days, undefined); assert.match(s.custom_text.submit.message, /starting today/);
  await call('/api/billing/start', { plan: 'year' }, u.cookie); assert.equal(s.status, 'expired'); assert.equal((await call('/api/billing/start', { plan: 'constructor' }, u.cookie)).status, 400);
});
test('when a subscription ends, records stay, and tenants on autopay are told', async () => {
  const u = await trial(), t = { t: 'tenants', k: ['t1'], d: { name: 'Doe', phone: '', email: 'ten@example.com', prop: '1 Elm', rent: 1000, start: '2026-06-01', term: 12, bg: true, call: true, signed: true, arch: false } };
  assert.equal((await call('/api/sync', { ops: [t] }, u.cookie)).status, 200);
  await db.query("INSERT INTO tenant_pay (user_id,tenant_id,acct,customer,method,kind,autopay) VALUES ($1,'t1','a','c','pm','bank',true)", [u.id]);
  await db.query('UPDATE users SET rent_emails=true, verified_at=now() WHERE id=$1', [u.id]);
  u.sub.status = 'canceled'; await again(u.id); await bill.run(); await again(u.id); await bill.run();
  assert.deepEqual(mails('ten@example.com'), ['Automatic rent payments are off']); assert.equal(mails(u.email).filter(s => s === 'Your Doors account is paused').length, 1);
  assert.equal((await db.query('SELECT autopay FROM tenant_pay WHERE user_id=$1', [u.id])).rows[0].autopay, false);
  assert.equal(await runRentEmails({ db, mail, appUrl: url, active: bill.active, now: new Date('2026-12-28T15:00:00Z') }), 0);
  assert.match((await call('/api/export', null, u.cookie)).text, /"Doe"/);
});
test('a failed card gets 14 days, then the subscription is closed', async () => {
  const u = await trial(); u.sub.status = 'past_due'; await again(u.id); await bill.run();
  assert.ok(mails(u.email).includes('Your Doors payment did not go through')); assert.equal((await call('/api/state', null, u.cookie)).status, 200);
  await db.query("UPDATE billing SET late_since=now()-interval '15 days', checked_at=NULL WHERE user_id=$1", [u.id]); await bill.run();
  assert.equal(u.sub.status, 'canceled'); assert.equal((await call('/api/state', null, u.cookie)).status, 402);
});
test('one reminder before the first charge, none after canceling', async () => {
  const a = await trial(), b = await trial(), soon = Math.floor((Date.now() + 5 * DAY) / 1000);
  a.sub.trial_end = b.sub.trial_end = soon; b.sub.cancel_at_period_end = true; for (const x of [a, b]) await again(x.id); await bill.run(); await bill.run();
  assert.equal(mails(a.email).filter(s => s === 'Your free trial ends soon').length, 1); assert.ok(!mails(b.email).includes('Your free trial ends soon'));
});
test('deleting an account stops the subscription first, and fails safely when Stripe is down', async () => {
  const u = await trial(); st.down = true; assert.equal((await call('/api/delete-account', { password: 'correct horse', agree: true }, u.cookie)).status, 502);
  assert.equal((await db.query('SELECT 1 FROM users WHERE id=$1', [u.id])).rows.length, 1); st.down = false;
  assert.equal((await call('/api/delete-account', { password: 'correct horse', agree: true }, u.cookie)).status, 200); assert.equal(u.sub.status, 'canceled');
  const g = await trial(); delete st.customers[g.sub.customer]; assert.equal((await call('/api/delete-account', { password: 'correct horse', agree: true }, g.cookie)).status, 200);
});
test('Stripe being down never locks out a paying landlord', async () => {
  const u = await trial(); st.down = true; await again(u.id); await bill.run(); assert.equal((await call('/api/state', null, u.cookie)).status, 200);
});
test('the owner is free once their email is confirmed', async () => {
  const u = await join('owner@example.com'); assert.equal((await call('/api/state', null, u.cookie)).status, 402); assert.equal((await call('/api/billing', null, u.cookie)).body.confirm, true);
  await db.query('UPDATE users SET verified_at=now() WHERE id=$1', [u.id]); assert.equal((await call('/api/state', null, u.cookie)).status, 200); assert.equal((await call('/api/billing', null, u.cookie)).body.free, true);
});
test('with real money on, sign-ups are by invitation until opened', async () => {
  const live = makeBilling({ db, mail, appUrl: url, key: 'sk_live_x', free: 'me@example.com', invited: 'pal@example.com' });
  assert.deepEqual(['me@example.com', 'PAL@example.com', 'x@example.com'].map(live.canSignUp), [true, true, false]);
  assert.equal(makeBilling({ db, mail, appUrl: url, key: 'sk_live_x', openSignups: true }).canSignUp('x@example.com'), true); assert.equal(bill.canSignUp('x@example.com'), true);
});
test('the records file keeps formulas as plain text', () => {
  assert.match(toCsv({ tenants: [{ name: '=HYPERLINK("x")', paid: {}, amts: {} }], loans: [], repairs: [], expenses: [] }), /"'=HYPERLINK\(""x""\)"/);
});
