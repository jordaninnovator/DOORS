import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import Stripe from 'stripe';
import { openDb } from '../lib/db.js';
import { mailer } from '../lib/mail.js';
import { makeApp } from '../lib/app.js';
import { makePay, feeRate, cardFee } from '../lib/pay.js';
import { runRentEmails, sendNow } from '../lib/rent.js';
import { fakeStripe, BANK, card } from './fake-stripe.js';

let db, mail, srv, url, st, pay, seq = 0;
const D28 = new Date('2026-12-28T15:00:00Z'), J28 = new Date('2027-01-28T15:00:00Z'), DEC = 2026 * 12 + 11, HOOK = 'whsec_test';
before(async () => {
  db = await openDb({ url: process.env.TEST_DATABASE_URL || '' }); mail = mailer({ key: '', live: false }); st = await fakeStripe();
  srv = http.createServer(); await new Promise(r => srv.listen(0, '127.0.0.1', r)); url = `http://127.0.0.1:${srv.address().port}`;
  pay = makePay({ db, mail, appUrl: url, key: 'sk_test_x', hook: HOOK, options: st.options });
  srv.on('request', makeApp({ db, mail, appUrl: url, pay, tenantLimit: 5000 }));
});
after(async () => { srv.closeAllConnections(); srv.close(); st.stop(); await db.close(); });
beforeEach(async () => { st.next = { status: 'processing' }; st.drop = false; st.calls.length = 0; await db.query('UPDATE users SET stripe_ready=false, rent_emails=false'); });

const post = async (path, body = {}, cookie = '') => { const r = await fetch(url + path, { method: 'POST', body: JSON.stringify(body), headers: { 'content-type': 'application/json', cookie } }); return { status: r.status, cookie: r.headers.get('set-cookie')?.split(';')[0], body: await r.json().catch(() => null) }; };
const user = async email => (await db.query('SELECT * FROM users WHERE email=$1', [email])).rows[0];
const state = async c => (await (await fetch(url + '/api/state', { headers: { cookie: c } })).json()).data.tenants[0];
const tenant = x => ({ t: 'tenants', k: ['t1'], d: { name: 'Doe, Jo', phone: '', email: x.email, prop: '1 Elm', rent: 1000, start: '2026-06-01', term: 12, bg: true, call: true, signed: true, arch: false, ...x } });

// A landlord who can take payments, and a tenant holding the link from their December rent email.
async function world(state = 'OH', method = BANK) {
  const id = ++seq, email = `l${id}@example.com`, te = `t${id}@example.com`;
  const cookie = (await fetch(url + '/api/signup', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email, name: 'L', password: 'correct horse', agree: true, tz: 'America/New_York' }) })).headers.get('set-cookie')?.split(';')[0];
  assert.ok(cookie, 'signed up');
  const save = x => post('/api/sync', { ops: [tenant({ email: te, ...x })] }, cookie);
  await save({}); await db.query('UPDATE users SET verified_at=now() WHERE email=$1', [email]);
  assert.match((await post('/api/stripe/connect', { state }, cookie)).body.url, /connect\.stripe\.test/);
  const acct = (await user(email)).stripe_account; Object.assign(st.accounts[acct], { charges_enabled: true, capabilities: { us_bank_account_ach_payments: 'active' } }); await pay.refreshAccount(acct);
  assert.equal(await sendNow({ db, mail, appUrl: url, landlord: await user(email), tenantId: 't1', now: D28 }), null);
  const link = /\/r\/[\w-]+/.exec(mail.outbox.find(m => m.to === te).text)[0], w = { cookie, email, te, acct, link, save, view: async () => (await post(link + '/state')).body };
  w.add = async m => { st.method = m; await post(link + '/setup', { kind: m.type === 'card' ? 'card' : 'bank' }); return (await post(link + '/state', { s: Object.keys(st.sessions).at(-1) })).body; };
  if (method) await w.add(method);
  return w;
}
const created = () => st.calls.filter(c => c.path === '/v1/payment_intents' && c.m === 'POST');
const finish = async (w, s, more = {}) => { const p = Object.values(st.intents).filter(p => p.metadata.doors_payment).at(-1); Object.assign(p, { status: s }, more); await pay.settle(); return p; };

test('fees: credit cards only, by state, never above 3% or the real cost', () => {
  assert.equal(cardFee(250000, 'credit', feeRate('OH', true)), 7497); // 3% would be $75.00, but Stripe's real cost is $74.97
  assert.equal(cardFee(20000, 'credit', feeRate('OH', true)), 600);
  assert.equal(cardFee(100000, 'credit', feeRate('CO', true)), 2000);
  for (const s of ['CT', 'MA', 'ME', '', 'ZZ']) assert.equal(cardFee(100000, 'credit', feeRate(s, true)), 0);
  assert.equal(cardFee(100000, 'debit', feeRate('OH', true)), 0); assert.equal(cardFee(100000, 'bank', feeRate('OH', true)), 0);
  assert.equal(feeRate('OH', false), 0);
});
test('the credit card fee stays off with a live key until it is approved', () => {
  assert.equal(makePay({ db, mail, appUrl: url, key: 'sk_live_x' }).feeOn, false);
  assert.equal(makePay({ db, mail, appUrl: url, key: 'sk_live_x', feeOk: true }).feeOn, true);
});
test('the landlord account is set up so Stripe charges the landlord, not Doors', async () => {
  await world(); const c = st.calls.find(c => c.path === '/v1/accounts').b.controller;
  assert.deepEqual(c, { fees: { payer: 'account' }, losses: { payments: 'stripe' }, requirement_collection: 'stripe', stripe_dashboard: { type: 'full' } });
});
test('bank payment: processing first, paid only when the bank confirms', async () => {
  const w = await world(); assert.equal((await w.view()).total, '$1,000');
  assert.match(mail.outbox.find(m => m.to === w.te).html, /Click to pay/);
  assert.equal((await post(w.link + '/pay', { expect: 100000 })).body.status, 'processing');
  const c = created()[0]; assert.equal(c.at, w.acct); assert.equal(c.b.amount, '100000'); assert.equal(c.b.amount_details, undefined);
  assert.equal((await w.view()).status, 'processing'); assert.deepEqual((await state(w.cookie)).paid, {}); assert.equal((await state(w.cookie)).online[DEC], 'processing');
  await finish(w, 'succeeded');
  const t = await state(w.cookie); assert.equal(t.paid[DEC], 'Bank (ACH)'); assert.equal(t.amts[DEC], 1000); assert.equal((await w.view()).status, 'paid');
});
test('credit card fee is added, shown and reported to Stripe; debit has none', async () => {
  const w = await world('OH', card('credit')), v = await w.view();
  assert.deepEqual([v.rent, v.fee, v.total], ['$1,000', '$30', '$1,030']);
  assert.equal((await post(w.link + '/pay', { expect: 100000 })).status, 400, 'must match what the tenant saw');
  st.next = { status: 'succeeded' }; await post(w.link + '/pay', { expect: 103000 });
  const c = created()[0]; assert.equal(c.b.amount, '103000'); assert.equal(c.b.amount_details.surcharge.amount, '3000'); assert.match(c.version, /preview/);
  assert.equal((await state(w.cookie)).amts[DEC], 1000, 'the landlord books rent, not the fee');
  for (const f of ['debit', 'prepaid']) assert.equal((await (await world('OH', card(f))).view()).fee, '');
});
test('double taps charge once', async () => {
  const w = await world(), r = await Promise.all([1, 2, 3].map(() => post(w.link + '/pay', { expect: 100000 })));
  assert.equal(created().length, 1); assert.equal(r.filter(x => x.status === 200).length, 1);
  await finish(w, 'succeeded'); assert.equal((await post(w.link + '/pay', { expect: 100000 })).status, 400);
});
test('a declined card can be tried again', async () => {
  const w = await world('OH', card('debit')); st.next = { decline: true };
  assert.match((await post(w.link + '/pay', { expect: 100000 })).body.error, /declined/); assert.match((await w.view()).error, /declined/);
  st.next = { status: 'succeeded' }; assert.equal((await post(w.link + '/pay', { expect: 100000 })).body.status, 'succeeded');
});
test('if the connection drops, nobody is charged twice', async () => {
  const w = await world(); st.drop = 'after';
  assert.equal((await post(w.link + '/pay', { expect: 100000 })).body.status, 'creating'); st.drop = false;
  assert.equal((await post(w.link + '/pay', { expect: 100000 })).status, 400);
  await db.query("UPDATE stripe_payments SET created_at=now()-interval '10 minutes' WHERE status='creating'"); await pay.settle();
  assert.equal((await w.view()).status, 'processing'); assert.equal(Object.values(st.intents).filter(p => p.customer === created()[0].b.customer).length, 1);
  const x = await world(); st.drop = 'before'; await post(x.link + '/pay', { expect: 100000 }); st.drop = false;
  await db.query("UPDATE stripe_payments SET created_at=now()-interval '10 minutes' WHERE status='creating'"); await pay.settle();
  assert.match((await x.view()).error, /not charged/);
});
test('a bank payment that bounces shows as unpaid and tells both people once', async () => {
  const w = await world(); await post(w.link + '/pay', { expect: 100000 });
  await finish(w, 'requires_payment_method', { last_payment_error: { message: 'Insufficient funds.' } }); await pay.settle();
  for (const to of [w.te, w.email]) assert.equal(mail.outbox.filter(m => m.to === to && /did not go through/.test(m.subject)).length, 1);
  assert.equal((await w.view()).status, 'due');
});
test('refunds and disputes remove the payment; a dispute that is won keeps it', async () => {
  const w = await world(); await post(w.link + '/pay', { expect: 100000 }); const p = await finish(w, 'succeeded');
  const row = (await db.query('SELECT id FROM stripe_payments WHERE intent=$1', [p.id])).rows[0].id;
  p.latest_charge.disputed = true; st.disputes[p.latest_charge.id] = 'won'; await pay.sync(row); assert.equal((await w.view()).status, 'paid');
  st.disputes[p.latest_charge.id] = 'lost'; await pay.sync(row); assert.equal((await w.view()).status, 'due');
  p.latest_charge.disputed = false; p.latest_charge.refunded = true; await pay.sync(row); assert.deepEqual((await state(w.cookie)).paid, {});
});
test('autopay: consent is saved, charges once on the next 28th, and skips the rent email', async () => {
  const w = await world(), v = await w.view(); assert.match(v.consent, /^Do you consent to have Doors mobile app charge this bank account every month on the 28th\?/);
  await post(w.link + '/autopay', { on: true, expect: 100000 }); await finish(w, 'succeeded'); assert.equal(created().length, 1);
  const c = (await db.query("SELECT * FROM tenant_pay WHERE acct=$1", [w.acct])).rows[0]; assert.equal(c.consent_amount, 100000); assert.ok(c.consent_at && c.consent_ip && c.consent_text);
  await db.query('UPDATE users SET rent_emails=true WHERE email=$1', [w.email]); const sent = () => mail.outbox.filter(m => m.to === w.te && m.subject === 'Rent is due').length;
  await pay.runAutopay(D28); await pay.runAutopay(new Date('2027-01-28T13:00:00Z')); assert.equal(created().length, 1);
  await runRentEmails({ db, mail, appUrl: url, now: J28 }); await Promise.all([pay.runAutopay(J28), pay.runAutopay(J28)]); await runRentEmails({ db, mail, appUrl: url, now: J28 });
  assert.equal(created().length, 2); assert.equal(created()[1].b.off_session, 'true'); assert.equal(sent(), 1, 'only the December one');
});
test('autopay that fails tells the tenant, does not retry itself, and the rent email goes out', async () => {
  const w = await world('OH', card('debit')); st.next = { status: 'succeeded' }; await post(w.link + '/autopay', { on: true, expect: 100000 });
  await db.query('UPDATE users SET rent_emails=true WHERE email=$1', [w.email]); st.next = { decline: true };
  await pay.runAutopay(J28); await pay.runAutopay(J28); assert.equal(created().length, 2);
  await runRentEmails({ db, mail, appUrl: url, now: J28 });
  assert.equal(mail.outbox.filter(m => m.to === w.te && /did not go through/.test(m.subject)).length, 1); assert.equal(mail.outbox.filter(m => m.to === w.te && m.subject === 'Rent is due').length, 2);
});
test('autopay stops for a new rent, a new account, an archived tenant, or when turned off', async () => {
  const on = async () => { const w = await world(); await post(w.link + '/autopay', { on: true, expect: 100000 }); await finish(w, 'succeeded'); st.calls.length = 0; return w; };
  let w = await on(); await w.save({ rent: 1100 }); await pay.runAutopay(J28); assert.equal(created().length, 0); assert.equal((await w.view()).autopay, false);
  await db.query('UPDATE users SET stripe_ready=false'); w = await on(); assert.equal((await w.add(BANK)).autopay, false);
  w = await on(); await w.save({ arch: true }); await w.save({}); assert.equal((await w.view()).autopay, false);
  w = await on(); await post(w.link + '/autopay', { on: false }); await pay.runAutopay(J28); assert.equal(created().length, 0);
});
test('a refunded month is not charged again by autopay', async () => {
  const w = await world(); await post(w.link + '/autopay', { on: true, expect: 100000 }); const p = await finish(w, 'succeeded'); p.latest_charge.refunded = true;
  await pay.sync((await db.query('SELECT id FROM stripe_payments WHERE intent=$1', [p.id])).rows[0].id); st.calls.length = 0; await pay.runAutopay(D28); assert.equal(created().length, 0);
});
test('webhooks need Stripe\'s signature, and then update the payment', async () => {
  const w = await world(); await post(w.link + '/pay', { expect: 100000 }); const p = Object.values(st.intents).at(-1); p.status = 'succeeded';
  const body = JSON.stringify({ id: 'evt_1', object: 'event', type: 'payment_intent.succeeded', account: w.acct, data: { object: { id: p.id, object: 'payment_intent' } } });
  const send = sig => fetch(url + '/stripe/webhook', { method: 'POST', body, headers: { 'content-type': 'application/json', 'stripe-signature': sig } });
  assert.equal((await send('t=1,v1=bad')).status, 400); assert.deepEqual((await state(w.cookie)).paid, {});
  assert.equal((await send(new Stripe('sk_test_x').webhooks.generateTestHeaderString({ payload: body, secret: HOOK }))).status, 200);
  assert.equal((await state(w.cookie)).paid[DEC], 'Bank (ACH)');
});
test('a tenant cannot use someone else\'s setup or a made-up link', async () => {
  const a = await world(), b = await world('OH', null); const s = (await db.query('SELECT session FROM tenant_pay WHERE acct=$1', [a.acct])).rows[0].session;
  assert.equal((await post(b.link + '/state', { s })).body.method, null); assert.equal((await post('/r/nope/pay', { expect: 1 })).status, 404);
});
test('payments turn on by themselves when Stripe finishes its review later', async () => {
  const w = await world('OH', null), ready = async () => (await (await fetch(url + '/api/state', { headers: { cookie: w.cookie } })).json()).user.stripe.ready;
  const off = () => db.query('UPDATE users SET stripe_ready=false WHERE email=$1', [w.email]), a = st.accounts[w.acct];
  await off(); a.charges_enabled = false; assert.equal(await ready(), false); assert.equal((await w.view()).online, false);
  a.charges_enabled = true; assert.equal(await ready(), true); assert.equal((await w.view()).online, true);
  st.calls.length = 0; await ready(); assert.equal(st.calls.length, 0); // once on, Doors stops asking
  await off(); delete st.accounts[w.acct]; assert.equal(await ready(), false); // a Stripe error never blocks the page
});
test('deleting an account removes only that landlord, and not while a payment is processing', async () => {
  const a = await world(), b = await world(), id = (await user(a.email)).id, del = (w, password) => post('/api/delete-account', { password }, w.cookie);
  await post(a.link + '/pay', { expect: 100000 });
  assert.equal((await del(a, 'wrong password')).status, 400); assert.ok(await user(a.email));
  assert.match((await del(a, 'correct horse')).body.error, /still processing/); assert.ok(await user(a.email));
  await finish(a, 'succeeded');
  assert.equal((await post('/api/delete-account', { password: 'correct horse', agree: true })).status, 401);
  assert.equal((await del(a, 'correct horse')).status, 200); assert.equal(await user(a.email), undefined);
  for (const t of ['sessions', 'tenants', 'payments', 'rent_notices', 'tenant_pay', 'stripe_payments']) assert.equal((await db.query(`SELECT 1 FROM ${t} WHERE user_id=$1`, [id])).rows.length, 0, t);
  assert.equal((await fetch(url + '/api/state', { headers: { cookie: a.cookie } })).status, 401); assert.notEqual((await post(a.link + '/state')).status, 200);
  assert.ok(await user(b.email)); assert.ok((await b.view()).method);
});
test('autopay stays off with a live key until it is approved, and when the landlord is not subscribed', async () => {
  const w = await world(), n = await pay.find(w.link.split('/').at(-1));
  const live = makePay({ db, mail, appUrl: url, key: 'sk_live_x', options: st.options }), ok = makePay({ db, mail, appUrl: url, key: 'sk_live_x', autoOk: true, options: st.options }), lapsed = makePay({ db, mail, appUrl: url, key: 'sk_test_x', active: async () => false, options: st.options });
  assert.equal((await live.view(n)).canAuto, false); assert.equal((await ok.view(n)).canAuto, true); assert.equal((await w.view()).canAuto, true);
  for (const p of [live, lapsed]) await assert.rejects(p.autopay(n, { turnOn: true, expect: n.total }), /not available/);
  await db.query('UPDATE tenant_pay SET autopay=true, consent_amount=$2 WHERE user_id=$1', [n.user_id, n.total]); st.calls.length = 0;
  assert.equal(await live.runAutopay(J28), 0); assert.equal(await lapsed.runAutopay(J28), 0); assert.equal(created().length, 0);
});
test('connecting: shows the reason Stripe gives, can be retried, and replaces an account from test mode', async () => {
  const email = `c${++seq}@example.com`, cookie = (await post('/api/signup', { email, name: 'L', password: 'correct horse', agree: true })).cookie, go = () => post('/api/stripe/connect', { state: 'OH' }, cookie);
  st.refuse = 'Complete your platform profile.'; const no = await go(); assert.equal(no.status, 502); assert.equal(no.body.error, 'Stripe said: Complete your platform profile.'); assert.equal((await user(email)).stripe_account, null);
  st.refuse = ''; assert.match((await go()).body.url, /connect\.stripe\.test/); const first = (await user(email)).stripe_account;
  await go(); assert.equal((await user(email)).stripe_account, first);
  await db.query("UPDATE users SET stripe_account='acct_old', stripe_ready=true WHERE email=$1", [email]);
  assert.match((await go()).body.url, /connect\.stripe\.test/); const u = await user(email); assert.notEqual(u.stripe_account, 'acct_old'); assert.ok(u.stripe_account); assert.equal(u.stripe_ready, false);
});
