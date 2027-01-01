import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { openDb } from '../lib/db.js';
import { mailer } from '../lib/mail.js';
import { makeApp } from '../lib/app.js';
import { makePay } from '../lib/pay.js';
import { runRentEmails, sendNow, localNow } from '../lib/rent.js';

let db, mail, srv, url;
const D28 = new Date('2026-12-28T15:00:00Z'), DEC = 2026 * 12 + 11; // 10 AM in New York
before(async () => {
  db = await openDb(process.env.TEST_DATABASE_URL ? { url: process.env.TEST_DATABASE_URL } : { url: '' }); mail = mailer({ key: '', live: false });
  // The app needs its own address before it can start, so listen first and mount second.
  const http = await import('node:http'); srv = http.createServer(); await new Promise(r => srv.listen(0, '127.0.0.1', r));
  url = `http://127.0.0.1:${srv.address().port}`; srv.on('request', makeApp({ db, mail, appUrl: url, pay: makePay({ db, mail, appUrl: url, key: '' }) }));
});
after(async () => { srv.closeAllConnections(); srv.close(); await db.close(); });

const call = async (path, body, cookie, headers = {}) => {
  const r = await fetch(url + path, body ? { method: 'POST', body: JSON.stringify(body), headers: { 'content-type': 'application/json', cookie: cookie || '', ...headers } } : { headers: { cookie: cookie || '' } });
  return { status: r.status, cookie: r.headers.get('set-cookie')?.split(';')[0], raw: r.headers.get('set-cookie'), body: await r.json().catch(() => null) };
};
const signup = async email => (await call('/api/signup', { email, name: 'Test Homes', password: 'correct horse', agree: true, tz: 'America/New_York' })).cookie;
const tenant = (id, x = {}) => ({ t: 'tenants', k: [id], d: { name: 'Doe, Jo', phone: '', email: 'jo@example.com', prop: '1 Elm', rent: 1250.5, start: '2026-06-01', term: 12, bg: true, call: false, signed: true, arch: false, ...x } });
const state = async c => (await call('/api/state', null, c)).body;
const verify = email => db.query('UPDATE users SET verified_at=now(), rent_emails=true WHERE email=$1', [email]);

test('nothing is readable or writable without signing in', async () => {
  assert.equal((await call('/api/state')).status, 401);
  assert.equal((await call('/api/sync', { ops: [] })).status, 401);
});
test('sign up, sign out, sign in, wrong password', async () => {
  const s = await call('/api/signup', { email: 'A@Example.com', name: 'A', password: 'correct horse', agree: true });
  assert.match(s.raw, /HttpOnly; SameSite=Lax/);
  assert.equal((await state(s.cookie)).user.email, 'a@example.com');
  await call('/api/logout', {}, s.cookie);
  assert.equal((await call('/api/state', null, s.cookie)).status, 401);
  assert.equal((await call('/api/login', { email: 'a@example.com', password: 'wrong wrong' })).status, 400);
  assert.equal((await call('/api/login', { email: 'a@example.com', password: 'correct horse', agree: true })).status, 200);
  assert.equal((await call('/api/signup', { email: 'short@example.com', name: 'A', password: 'short', agree: true })).status, 400);
  assert.ok(!JSON.stringify((await db.query('SELECT * FROM users')).rows).includes('correct horse'));
});
test('every kind of record saves and loads back the same', async () => {
  const c = await signup('round@example.com');
  const r = await call('/api/sync', { ops: [
    { t: 'payments', k: ['t1', DEC], d: { amount: 1250.5, method: 'By hand' } }, tenant('t1'),
    { t: 'settings', k: [], d: { fy: 2026 } }, { t: 'properties', k: ['1 Elm'], d: {} },
    { t: 'loan_years', k: ['l1', 2026], d: { amount: 999.99 } },
    { t: 'loans', k: ['l1'], d: { prop: '1 Elm', amount: 142000, term: 30, apr: 6.125, type: 'Fixed and ARM', bank: 'Bank', acct: '4821', monthly: 874.32, from_year: 2026 } },
    { t: 'repairs', k: ['r1'], d: { prop: '1 Elm', what: 'Roof', vendor: 'V', amount: 640, date: '2026-05-12', y: 2026 } },
    { t: 'expenses', k: ['e1'], d: { prop: 'All properties', cat: 'Insurance', to: 'Co', amount: 95, every: 'Monthly', date: '', paid: null, y: 2026 } },
  ] }, c);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const d = (await state(c)).data;
  assert.equal(d.fy, 2026); assert.deepEqual(d.props, ['1 Elm']);
  assert.equal(d.tenants[0].rent, 1250.5); assert.equal(d.tenants[0].start, '2026-06-01'); assert.equal(d.tenants[0].amts[DEC], 1250.5);
  assert.equal(d.loans[0].apr, 6.125); assert.equal(d.loans[0].paid[2026], 999.99);
  assert.equal(d.repairs[0].date, '2026-05-12'); assert.equal(d.expenses[0].paid, null);
});
test('one landlord cannot see, change or delete another landlord\'s records', async () => {
  const a = await signup('own@example.com'), b = await signup('other@example.com');
  await call('/api/sync', { ops: [tenant('same')] }, a);
  assert.equal((await state(b)).data.tenants.length, 0);
  await call('/api/sync', { ops: [tenant('same', { name: 'Mine, B' })] }, b);
  await call('/api/sync', { ops: [{ t: 'tenants', k: ['same'], d: null }] }, b);
  assert.equal((await state(a)).data.tenants[0].name, 'Doe, Jo');
  await call('/api/sync', { ops: [{ t: 'payments', k: ['same', DEC], d: { amount: 5, method: 'x' } }] }, b);
  assert.deepEqual((await state(a)).data.tenants[0].paid, {});
});
test('a bad value rejects the whole save and explains why', async () => {
  const c = await signup('bad@example.com');
  const loan = { prop: '', amount: 1, term: 30, apr: 5, type: 'Fixed', bank: '', acct: '123456789', monthly: 1, from_year: 2026 };
  const r = await call('/api/sync', { ops: [tenant('t1'), { t: 'loans', k: ['l1'], d: loan }] }, c);
  assert.equal(r.status, 400); assert.match(r.body.error, /last 4/);
  for (const op of [tenant('t1', { rent: -5 }), tenant('t1', { rent: 'abc' }), tenant('t1', { start: '2026-02-31' }), { t: 'users', k: ['x'], d: {} }, { t: '__proto__', k: ['x'], d: {} }])
    assert.equal((await call('/api/sync', { ops: [op] }, c)).status, 400);
  assert.equal((await state(c)).data.tenants.length, 0);
});
test('landlords cannot edit or delete an online payment', async () => {
  const c = await signup('stripe@example.com'); await call('/api/sync', { ops: [tenant('t1')] }, c);
  await db.query("INSERT INTO payments SELECT id,'t1',$1,125050,'Bank (ACH)','stripe' FROM users WHERE email='stripe@example.com'", [DEC]);
  await call('/api/sync', { ops: [{ t: 'payments', k: ['t1', DEC], d: { amount: 1, method: 'By hand' } }] }, c);
  await call('/api/sync', { ops: [{ t: 'payments', k: ['t1', DEC], d: null }] }, c);
  assert.equal((await state(c)).data.tenants[0].amts[DEC], 1250.5);
  assert.equal((await call('/api/sync', { ops: [{ t: 'tenants', k: ['t1'], d: null }] }, c)).status, 400);
});
test('other websites cannot send changes', async () => {
  const c = await signup('csrf@example.com');
  assert.equal((await call('/api/sync', { ops: [] }, c, { origin: 'https://evil.example' })).status, 403);
  assert.equal((await fetch(url + '/api/sync', { method: 'POST', body: '{"ops":[]}', headers: { cookie: c, 'content-type': 'text/plain' } })).status, 403);
});
test('pages let Safari send its real address, which saving depends on', async () => {
  for (const p of ['/', '/login', '/r/x']) assert.equal((await fetch(url + p)).headers.get('referrer-policy'), 'same-origin');
  assert.equal((await call('/api/login', { email: 'x@example.com', password: 'x' }, '', { origin: 'null' })).status, 403);
});
test('password reset works once and signs out old sessions', async () => {
  const c = await signup('reset@example.com');
  await call('/api/forgot', { email: 'reset@example.com' });
  let m; for (let i = 0; i < 50 && !m; i++) { m = mail.outbox.find(x => x.to === 'reset@example.com' && /Reset/.test(x.subject)); await new Promise(r => setTimeout(r, 20)); }
  const token = /reset#([\w-]+)/.exec(m.text)[1];
  assert.equal((await call('/api/reset', { token, password: 'a brand new one' })).status, 200);
  assert.equal((await call('/api/state', null, c)).status, 401);
  assert.equal((await call('/api/reset', { token, password: 'a brand new two' })).status, 400);
  assert.equal((await call('/api/login', { email: 'reset@example.com', password: 'a brand new one' })).status, 200);
});
test('rent emails go once, on the 28th, only to tenants who owe', async () => {
  const c = await signup('rent@example.com');
  await call('/api/sync', { ops: [tenant('due', { email: 'due@example.com' }), tenant('paid', { email: 'paid@example.com' }), tenant('gone', { email: 'gone@example.com', arch: true }), tenant('later', { email: 'later@example.com', start: '2027-01-01' }), tenant('blank', { email: '' }),
    { t: 'payments', k: ['paid', DEC], d: { amount: 1, method: 'By hand' } }] }, c);
  const run = now => runRentEmails({ db, mail, appUrl: url, now }), rent = () => mail.outbox.filter(m => m.subject === 'Rent is due').map(m => m.to);
  await run(D28); assert.deepEqual(rent(), [], 'off until confirmed and turned on');
  await verify('rent@example.com');
  await run(new Date('2026-12-28T03:00:00Z')); await run(new Date('2026-12-28T13:00:00Z')); assert.deepEqual(rent(), [], 'not before 9 AM local on the 28th');
  await Promise.all([run(D28), run(D28)]); await run(new Date('2026-12-29T15:00:00Z'));
  assert.deepEqual(rent(), ['due@example.com']);
  const link = /https?:\S+\/r\/[\w-]+/.exec(mail.outbox.find(m => m.to === 'due@example.com').text)[0];
  const page = async () => (await call(new URL(link).pathname + '/state', {})).body;
  assert.equal((await page()).status, 'due'); assert.equal((await page()).rent, '$1,250.50'); assert.equal((await page()).online, false);
  await call('/api/sync', { ops: [{ t: 'payments', k: ['due', DEC], d: { amount: 1250.5, method: 'By hand' } }] }, c);
  assert.equal((await page()).status, 'paid');
  assert.equal((await call('/r/nope/state', {})).status, 404);
  await db.query("UPDATE users SET rent_emails=false WHERE email='rent@example.com'");
});
test('a failed rent email is retried, and stops after it goes through', async () => {
  const c = await signup('retry@example.com'); await call('/api/sync', { ops: [tenant('t1', { email: 'retry-t@example.com' })] }, c); await verify('retry@example.com');
  let tries = 0; const flaky = { send: async () => { if (++tries === 1) throw new Error('down (expected in this test)'); } };
  const run = min => runRentEmails({ db, mail: flaky, appUrl: url, now: new Date(+D28 + min * 6e4) });
  await run(0); await run(5); assert.equal(tries, 1); await run(20); assert.equal(tries, 2); await run(60); assert.equal(tries, 2);
  await db.query("UPDATE users SET rent_emails=false WHERE email='retry@example.com'");
});
test('send now needs a confirmed landlord and cannot be hammered', async () => {
  const c = await signup('now@example.com'); await call('/api/sync', { ops: [tenant('t1')] }, c);
  const l = async () => (await db.query("SELECT * FROM users WHERE email='now@example.com'")).rows[0], go = async () => sendNow({ db, mail, appUrl: url, landlord: await l(), tenantId: 't1', now: D28 });
  assert.match(await go(), /Confirm/); await verify('now@example.com');
  assert.equal(await go(), null); assert.match(await go(), /last 10 minutes/);
});
test('names are escaped in emails and pages', async () => {
  const c = await signup('xss@example.com'); await call('/api/sync', { ops: [tenant('t1', { prop: '<img src=x>', email: 'xss-t@example.com' })] }, c); await verify('xss@example.com');
  await sendNow({ db, mail, appUrl: url, landlord: (await db.query("SELECT * FROM users WHERE email='xss@example.com'")).rows[0], tenantId: 't1', now: D28 });
  assert.ok(!mail.outbox.find(m => m.to === 'xss-t@example.com').html.includes('<img'));
});
test('the 28th is judged in the landlord\'s own time zone', () => {
  assert.deepEqual(localNow('America/New_York', new Date('2027-01-01T03:00:00Z')), { month: DEC, day: 31, hour: 22 });
});
test('repeated sign-in guesses are slowed down', async () => {
  let last; for (let i = 0; i < 12; i++) last = await call('/api/login', { email: 'guess@example.com', password: 'nope nope nope' });
  assert.equal(last.status, 429);
});
test('terms: agreement is required, saved with its version, and asked again when missing', async () => {
  assert.match((await call('/api/signup', { email: 'noterms@example.com', name: 'A', password: 'correct horse' })).body.error, /agree to the Terms/);
  const c = await signup('terms@example.com'), row = async () => (await db.query("SELECT terms_version v, terms_at FROM users WHERE email='terms@example.com'")).rows[0];
  assert.match((await row()).v, /^\d{4}-\d\d-\d\d$/); assert.ok((await row()).terms_at);
  await db.query("UPDATE users SET terms_version=NULL WHERE email='terms@example.com'"); assert.equal((await call('/api/state', null, c)).body.user.agreed, false);
  await call('/api/agree', {}, c); assert.equal((await call('/api/state', null, c)).body.user.agreed, true);
  for (const p of ['/terms', '/privacy']) assert.equal((await call(p)).status, 200);
});
