// Rent payments. Each landlord has their own Stripe account; tenants pay it directly, and Stripe
// takes its fees from the landlord. Doors never holds rent or sees card or bank numbers.
import Stripe from 'stripe';
import { Bad } from './store.js';
import { sha } from './auth.js';
import { layout, esc } from './mail.js';
import { RENT_DAY, SEND_HOUR, localNow, monthName, dollars, emailOk } from './rent.js';

const PREVIEW = '2026-12-16.preview'; // Stripe's credit card surcharge feature is a public preview
const NO_FEE = ['CT', 'MA', 'ME', 'PR'], CAP = { CO: 0.02, OK: 0.02 };
export const STATES = 'AL AK AZ AR CA CO CT DE DC FL GA HI ID IL IN IA KS KY LA ME MD MA MI MN MS MO MT NE NV NH NJ NM NY NC ND OH OK OR PA PR RI SC SD TN TX UT VT VA WA WV WI WY'.split(' ');

// Credit cards only. Never above 3%, the state's limit, or Stripe's real cost (2.9% + 30 cents of the total).
export const feeRate = (state, on) => !on || !STATES.includes(state) || NO_FEE.includes(state) ? 0 : CAP[state] ?? 0.03;
export const cardFee = (rent, kind, rate) => kind !== 'credit' || !rate ? 0 : Math.min(Math.floor(rent * rate), Math.floor((rent * 0.029 + 30) / 0.971));
export const consentText = (kind, cents) => `Do you consent to have Doors mobile app charge this ${kind === 'bank' ? 'bank account' : 'card'} every month on the 28th? ${dollars(cents)} each month until you turn it off.`;

export function makePay({ db, mail, appUrl, key = process.env.STRIPE_SECRET_KEY, hook = process.env.STRIPE_WEBHOOK_SECRET, feeOk = process.env.CREDIT_CARD_FEE_APPROVED === 'yes', autoOk = process.env.AUTOPAY_APPROVED === 'yes', active = async () => true, options = {} }) {
  const stripe = key ? new Stripe(key, { maxNetworkRetries: 2, timeout: 30000, ...options }) : null;
  const live = /^(sk|rk)_live_/.test(key || '');
  const feeOn = !live || feeOk; // in live mode the fee stays off until someone has signed off on it
  const autoOn = !live || autoOk; // the same goes for autopay
  const on = acct => ({ stripeAccount: acct });
  const need = () => { if (!stripe) throw new Bad('Online payments are not set up on this copy of Doors yet.'); };
  const rateFor = u => feeRate(u.state, feeOn);

  // ---- Landlord
  async function connect(user, state) {
    need();
    if (!STATES.includes(state)) throw new Bad('Choose the state where your rentals are.');
    await db.query('UPDATE users SET state=$2 WHERE id=$1', [user.id, state]);
    let acct = user.stripe_account;
    // An account made with the test key, or closed since, cannot be used with this key. Forget it and start again.
    if (acct) try { if (await refreshAccount(acct)) return null; } // already set up: this only changes the state
    catch (e) {
      if (!['account_invalid', 'resource_missing'].includes(e.code)) throw e;
      await db.query('UPDATE users SET stripe_account=NULL, stripe_ready=false WHERE id=$1 AND stripe_account=$2', [user.id, acct]); acct = null;
    }
    if (!acct) {
      const a = await stripe.accounts.create({
        country: 'US', email: user.email,
        controller: { fees: { payer: 'account' }, losses: { payments: 'stripe' }, requirement_collection: 'stripe', stripe_dashboard: { type: 'full' } },
        capabilities: { card_payments: { requested: true }, transfers: { requested: true }, us_bank_account_ach_payments: { requested: true } },
        business_profile: { mcc: '6513', product_description: 'Rent for residential rental properties' },
        metadata: { doors_user: user.id },
      // Stops a double click. Stripe replays a refusal for the same key, so the key must change for a later try.
      }, { idempotencyKey: `account-${user.id}-${Math.floor(Date.now() / 6e4)}` });
      acct = (await db.query('UPDATE users SET stripe_account=COALESCE(stripe_account,$2) WHERE id=$1 RETURNING stripe_account', [user.id, a.id])).rows[0].stripe_account;
    }
    return (await stripe.accountLinks.create({ account: acct, type: 'account_onboarding', refresh_url: `${appUrl}/stripe/refresh`, return_url: `${appUrl}/stripe/return`, collection_options: { fields: 'eventually_due' } })).url;
  }
  async function refreshAccount(acct) {
    const a = await stripe.accounts.retrieve(acct);
    const ready = !!a.charges_enabled && a.capabilities?.us_bank_account_ach_payments === 'active';
    await db.query('UPDATE users SET stripe_ready=$2 WHERE stripe_account=$1', [acct, ready]);
    return ready;
  }

  // ---- Tenant, found by the private link in their rent email
  async function find(token) {
    const n = (await db.query(`SELECT n.user_id,n.tenant_id,n.month,t.name tenant,t.email tenant_email,t.prop,t.rent,t.arch,u.name landlord,u.email,u.verified_at,u.state,u.stripe_account acct,u.stripe_ready ready,
      p.amount paid FROM rent_notices n JOIN tenants t ON t.user_id=n.user_id AND t.id=n.tenant_id JOIN users u ON u.id=n.user_id
      LEFT JOIN payments p ON p.user_id=n.user_id AND p.tenant_id=n.tenant_id AND p.month=n.month WHERE n.token_hash=$1`, [sha(token)])).rows[0];
    return n && context(n);
  }
  async function context(n) {
    n.pay = (await db.query('SELECT * FROM tenant_pay WHERE user_id=$1 AND tenant_id=$2 AND acct=$3', [n.user_id, n.tenant_id, n.acct])).rows[0] || null;
    n.last = (await db.query("SELECT * FROM stripe_payments WHERE user_id=$1 AND tenant_id=$2 AND month=$3 ORDER BY status IN ('creating','action','processing','succeeded') DESC, created_at DESC LIMIT 1", [n.user_id, n.tenant_id, n.month])).rows[0] || null;
    n.fee = cardFee(n.rent, n.pay?.kind, rateFor(n)); n.total = n.rent + n.fee;
    return n;
  }
  const payable = n => { need(); if (!n.ready || n.arch || n.rent < 50) throw new Bad('Online payment is not available. Please contact your landlord.'); };

  async function view(n) {
    if (stripe && ['action', 'processing', 'creating'].includes(n.last?.status)) { await sync(n.last.id).catch(e => console.error('Payment check failed:', e.message)); n = await n.reload(); }
    if (stripe && n.pay?.verifying) { await finishSetup('user_id=$1 AND tenant_id=$2', [n.user_id, n.tenant_id]).catch(() => {}); n = await n.reload(); }
    const p = n.pay, first = n.paid != null || ['processing', 'succeeded', 'creating'].includes(n.last?.status);
    return {
      month: monthName(n.month), next: monthName(n.month + 1), prop: n.prop, landlord: n.landlord, email: n.email,
      status: n.paid != null ? 'paid' : ['processing', 'creating'].includes(n.last?.status) ? 'processing' : 'due',
      amount: dollars(n.paid ?? (first ? n.last.rent : n.rent)), rent: dollars(n.rent), fee: n.fee ? dollars(n.fee) : '', total: dollars(n.total), expect: n.total,
      online: !!stripe && n.ready && !n.arch && n.rent >= 50, percent: rateFor(n) * 100, test: !live, canAuto: autoOn,
      method: p?.method ? { kind: p.kind, label: p.label } : null, verifying: !!p?.verifying, autopay: !!p?.autopay,
      consent: p?.method ? consentText(p.kind, n.total) : '', error: n.paid == null && n.last?.error || '',
    };
  }

  async function setup(n, kind, token) {
    payable(n);
    if (!['bank', 'card'].includes(kind)) throw new Bad('Choose a way to pay.');
    let customer = n.pay?.customer;
    if (!customer) customer = (await stripe.customers.create({ name: n.tenant || undefined, email: emailOk(n.tenant_email) ? n.tenant_email : undefined, metadata: { doors_tenant: n.tenant_id } }, on(n.acct))).id;
    const s = await stripe.checkout.sessions.create({
      mode: 'setup', currency: 'usd', customer, allowed_payment_method_types: [kind === 'bank' ? 'us_bank_account' : 'card'],
      success_url: `${appUrl}/r/${token}?s={CHECKOUT_SESSION_ID}`, cancel_url: `${appUrl}/r/${token}`, metadata: { doors_tenant: n.tenant_id },
    }, on(n.acct));
    await db.query(`INSERT INTO tenant_pay (user_id,tenant_id,acct,customer,session) VALUES ($1,$2,$3,$4,$5)
      ON CONFLICT (user_id,tenant_id) DO UPDATE SET acct=EXCLUDED.acct, customer=EXCLUDED.customer, session=EXCLUDED.session,
      method=CASE WHEN tenant_pay.acct=EXCLUDED.acct THEN tenant_pay.method END, autopay=tenant_pay.autopay AND tenant_pay.acct=EXCLUDED.acct`, [n.user_id, n.tenant_id, n.acct, customer, s.id]);
    return s.url;
  }
  // The session id must be the one Doors started for this tenant.
  async function finishSetup(where, value) {
    const p = (await db.query(`SELECT * FROM tenant_pay WHERE ${where}`, value)).rows[0];
    if (!p?.session) return;
    const s = await stripe.checkout.sessions.retrieve(p.session, { expand: ['setup_intent.payment_method'] }, on(p.acct)), si = s.setup_intent, pm = si?.payment_method;
    if (!si || !pm || typeof pm === 'string') return;
    const bank = pm.type === 'us_bank_account', d = bank ? pm.us_bank_account : pm.card, ok = si.status === 'succeeded';
    if (!ok) { await db.query('UPDATE tenant_pay SET verifying=$4, setup_intent=$3 WHERE user_id=$1 AND tenant_id=$2', [p.user_id, p.tenant_id, si.id, bank && si.next_action?.type === 'verify_with_microdeposits']); return; }
    const kind = bank ? 'bank' : d.funding === 'credit' ? 'credit' : 'debit', brand = bank ? d.bank_name || 'Bank' : (d.display_brand || d.brand || 'Card').replace(/^./, c => c.toUpperCase());
    // Consent names one account, so a new one needs new consent.
    await db.query(`UPDATE tenant_pay SET verifying=false, setup_intent=$3, method=$4, kind=$5, label=$6, autopay=autopay AND method IS NOT DISTINCT FROM $4 WHERE user_id=$1 AND tenant_id=$2 AND session=$7`,
      [p.user_id, p.tenant_id, si.id, pm.id, kind, `${brand} ending in ${d.last4}`, p.session]);
  }

  const LIVE = "('creating','action','processing','succeeded')";
  async function charge(n, { auto = false, expect, token } = {}) {
    payable(n);
    if (n.paid != null) throw new Bad('This month is already paid.');
    if (!n.pay?.method) throw new Bad('Choose how you want to pay first.');
    if (expect !== n.total) throw new Bad('The amount has changed. Reload the page to see it.');
    if (n.last?.status === 'action') { // they left the bank's confirmation page; close that try before starting another
      await stripe.paymentIntents.cancel(n.last.intent, {}, on(n.last.acct)).catch(() => {});
      await sync(n.last.id);
    }
    const row = (await db.query(`INSERT INTO stripe_payments (user_id,tenant_id,month,acct,customer,status,rent,fee,kind,auto)
      SELECT $1,$2,$3,$4,$5,'creating',$6,$7,$8,$9 WHERE NOT EXISTS (SELECT 1 FROM payments WHERE user_id=$1 AND tenant_id=$2 AND month=$3)
      ON CONFLICT (user_id,tenant_id,month) WHERE status IN ${LIVE} DO NOTHING RETURNING *`,
      [n.user_id, n.tenant_id, n.month, n.acct, n.pay.customer, n.rent, n.fee, n.pay.kind, auto])).rows[0];
    if (!row) throw new Bad('A payment for this month is already under way.');
    let pi;
    try {
      pi = await stripe.paymentIntents.create({
        amount: n.total, currency: 'usd', customer: n.pay.customer, payment_method: n.pay.method, confirm: true,
        description: `${monthName(n.month)} rent${n.prop ? ', ' + n.prop : ''}`.slice(0, 500), metadata: { doors_payment: row.id },
        ...(emailOk(n.tenant_email) && { receipt_email: n.tenant_email }),
        automatic_payment_methods: { enabled: true, ...(auto && { allow_redirects: 'never' }) },
        ...(auto ? { off_session: true } : { return_url: `${appUrl}/r/${token}` }),
        ...(n.fee && { amount_details: { surcharge: { amount: n.fee, enforce_validation: 'enabled' } } }),
      }, { ...on(n.acct), idempotencyKey: `rent-${row.id}`, ...(n.fee && { apiVersion: PREVIEW }) });
    } catch (e) {
      // If Stripe may have received it, leave it as "creating". settle() looks it up before anyone can pay again.
      if (['StripeConnectionError', 'StripeAPIError', 'StripeIdempotencyError'].includes(e.type)) { console.error('Payment not confirmed yet:', e.message); return { status: 'creating' }; }
      if (e.type !== 'StripeCardError') console.error('Stripe refused the payment:', e.message);
      pi = e.payment_intent || e.raw?.payment_intent;
      const why = e.type === 'StripeCardError' ? e.message : 'The payment could not be started. Try another way to pay.';
      await db.query("UPDATE stripe_payments SET status='failed', intent=$2, error=$3 WHERE id=$1", [row.id, pi?.id || null, why]);
      if (auto) await tell(row.id);
      return { status: 'failed', error: why };
    }
    await db.query('UPDATE stripe_payments SET intent=$2 WHERE id=$1', [row.id, pi.id]);
    if (auto && pi.status === 'requires_action') await stripe.paymentIntents.cancel(pi.id, {}, on(n.acct));
    const status = await sync(row.id);
    return { status, url: status === 'action' ? pi.next_action?.redirect_to_url?.url : undefined };
  }

  // Asks Stripe for the truth and records it. Webhooks, page loads and the timer all end up here,
  // so late, repeated or out-of-order notices cannot do harm.
  async function sync(id) {
    const [was, now, auto] = await db.tx(async t => {
      const r = (await t.query('SELECT * FROM stripe_payments WHERE id=$1 FOR UPDATE', [id])).rows[0];
      if (!r) return [];
      if (!r.intent) {
        if (Date.now() - new Date(r.created_at) < 5 * 6e4) return [r.status, r.status];
        const found = (await stripe.paymentIntents.list({ customer: r.customer, limit: 100 }, on(r.acct))).data.find(p => p.metadata?.doors_payment === r.id);
        if (!found) { await t.query("UPDATE stripe_payments SET status='failed', error='The payment did not go through. You were not charged.' WHERE id=$1", [id]); return [r.status, 'failed', r.auto]; }
        r.intent = found.id;
      }
      const pi = await stripe.paymentIntents.retrieve(r.intent, { expand: ['latest_charge'] }, on(r.acct)), c = pi.latest_charge;
      // Money is out of the landlord's hands only while a real dispute is open or lost, not for a bank's question or a win.
      const taken = c?.disputed && !['won', 'warning_needs_response', 'warning_under_review', 'warning_closed'].includes((await stripe.disputes.list({ charge: c.id, limit: 1 }, on(r.acct))).data[0]?.status);
      const s = pi.status === 'succeeded' ? (taken ? 'returned' : c?.refunded ? 'refunded' : 'succeeded')
        : { processing: 'processing', requires_action: 'action', requires_confirmation: 'action', canceled: 'canceled' }[pi.status] || 'failed';
      const err = s === 'failed' ? pi.last_payment_error?.message || 'The payment did not go through.' : s === 'returned' ? 'The bank or card company reversed this payment.' : s === 'canceled' && r.auto ? 'The bank needs you to approve this payment yourself.' : null;
      await t.query('UPDATE stripe_payments SET status=$2, intent=$3, error=$4 WHERE id=$1', [id, s, r.intent, err]);
      if (s === 'succeeded') await t.query(`INSERT INTO payments (user_id,tenant_id,month,amount,method,source) VALUES ($1,$2,$3,$4,$5,'stripe')
        ON CONFLICT (user_id,tenant_id,month) DO UPDATE SET amount=EXCLUDED.amount, method=EXCLUDED.method, source='stripe'`, [r.user_id, r.tenant_id, r.month, r.rent, { bank: 'Bank (ACH)', debit: 'Debit card', credit: 'Credit card' }[r.kind]]);
      else if (r.status === 'succeeded') await t.query("DELETE FROM payments WHERE user_id=$1 AND tenant_id=$2 AND month=$3 AND source='stripe'", [r.user_id, r.tenant_id, r.month]);
      return [r.status, s, r.auto];
    });
    if (now && was !== now && (now === 'returned' || (now === 'failed' && (auto || was === 'processing')) || (now === 'canceled' && auto))) await tell(id);
    return now;
  }
  async function tell(id) {
    const r = (await db.query(`SELECT s.*,t.name tenant,t.email tenant_email,t.prop,u.name landlord,u.email FROM stripe_payments s JOIN tenants t ON t.user_id=s.user_id AND t.id=s.tenant_id JOIN users u ON u.id=s.user_id WHERE s.id=$1`, [id])).rows[0];
    const line = `${dollars(r.rent + r.fee)} for ${monthName(r.month)}${r.prop ? ', ' + r.prop : ''}`;
    const go = (to, replyTo, name, p) => emailOk(to) && mail.send({ to, replyTo, id: `failed-${id}-${name}`, subject: 'Rent payment did not go through', text: `${line}\n${r.error || ''}\n${p}`, html: layout('Rent payment did not go through', `<p>${esc(line)}</p><p>${esc(r.error || '')}</p><p>${esc(p)}</p>`) }).catch(e => console.error('Payment email failed:', e.message));
    await go(r.tenant_email, r.email, 'tenant', `Your rent is still due. Use the link in your rent email to try again, or contact ${r.landlord}.`);
    await go(r.email, undefined, 'landlord', `${r.tenant} still owes this month's rent. Doors shows it as unpaid.`);
  }

  async function autopay(n, { turnOn, expect, ip, token }) {
    if (!turnOn) { await db.query('UPDATE tenant_pay SET autopay=false WHERE user_id=$1 AND tenant_id=$2', [n.user_id, n.tenant_id]); return { status: 'off' }; }
    payable(n);
    if (!autoOn || !await active({ id: n.user_id, email: n.email, verified_at: n.verified_at })) throw new Bad('Automatic payments are not available right now. You can still pay each month.');
    if (!n.pay?.method) throw new Bad('Choose how you want to pay first.');
    if (expect !== n.total) throw new Bad('The amount has changed. Reload the page to see it.');
    const due = n.paid == null && !['processing', 'creating', 'succeeded'].includes(n.last?.status);
    const r = due ? await charge(n, { expect, token }) : { status: 'on' };
    if (r.status !== 'failed') await db.query('UPDATE tenant_pay SET autopay=true, consent_amount=$3, consent_text=$4, consent_at=now(), consent_ip=$5 WHERE user_id=$1 AND tenant_id=$2 AND method=$6',
      [n.user_id, n.tenant_id, n.total, consentText(n.pay.kind, n.total), ip || null, n.pay.method]);
    return r;
  }

  async function runAutopay(now = new Date()) {
    if (!stripe || !autoOn) return 0;
    let count = 0;
    for (const u of (await db.query('SELECT * FROM users WHERE stripe_ready')).rows) {
      const l = localNow(u.tz, now);
      if (l.day < RENT_DAY || (l.day === RENT_DAY && l.hour < SEND_HOUR) || !await active(u)) continue;
      const rows = (await db.query(`SELECT t.user_id,t.id tenant_id,$2::int AS month,t.name tenant,t.email tenant_email,t.prop,t.rent,t.arch FROM tenants t JOIN tenant_pay a ON a.user_id=t.user_id AND a.tenant_id=t.id AND a.acct=$3 AND a.autopay
        WHERE t.user_id=$1 AND NOT t.arch AND t.rent>0 AND t.start IS NOT NULL AND (extract(year FROM t.start)*12+extract(month FROM t.start)-1)<=$2::int
        AND NOT EXISTS (SELECT 1 FROM payments p WHERE p.user_id=t.user_id AND p.tenant_id=t.id AND p.month=$2::int)
        AND NOT EXISTS (SELECT 1 FROM stripe_payments s WHERE s.user_id=t.user_id AND s.tenant_id=t.id AND s.month=$2::int AND s.status<>'canceled')`, [u.id, l.month, u.stripe_account])).rows;
      for (const row of rows) try {
        const n = await context({ ...row, state: u.state, acct: u.stripe_account, ready: true, paid: null, landlord: u.name, email: u.email });
        // Consent was for one amount. If the rent changed, ask again instead of charging something new.
        if (n.total !== n.pay.consent_amount) { await db.query('UPDATE tenant_pay SET autopay=false WHERE user_id=$1 AND tenant_id=$2', [n.user_id, n.tenant_id]); continue; }
        await charge(n, { auto: true, expect: n.total }); count++;
      } catch (e) { console.error('Autopay failed for one tenant:', e.message); }
    }
    return count;
  }
  // Catches anything a webhook missed. Also makes test payments work on a laptop, where webhooks cannot reach.
  async function settle() {
    if (!stripe) return;
    for (const { id } of (await db.query("SELECT id FROM stripe_payments WHERE status IN ('creating','processing') OR (status='action' AND created_at < now() - interval '1 hour') ORDER BY created_at LIMIT 200")).rows)
      await sync(id).catch(e => console.error('Payment check failed:', e.message));
  }

  async function webhook(raw, sig) {
    if (!stripe || !hook) return 404;
    let e; try { e = await stripe.webhooks.constructEventAsync(raw, sig, hook); } catch { return 400; }
    const o = e.data.object;
    if (e.type === 'account.updated') await refreshAccount(o.id);
    else if (e.type === 'setup_intent.succeeded' || e.type === 'checkout.session.completed') await finishSetup(e.type[0] === 's' ? 'setup_intent=$1 AND acct=$2' : 'session=$1 AND acct=$2', [o.id, e.account]);
    else if (/^(payment_intent|charge)\./.test(e.type)) {
      const intent = o.object === 'payment_intent' ? o.id : typeof o.payment_intent === 'string' ? o.payment_intent : o.payment_intent?.id;
      const r = (await db.query('SELECT id FROM stripe_payments WHERE intent=$1 AND acct=$2', [intent, e.account])).rows[0];
      if (r) await sync(r.id);
    }
    return 200;
  }
  const withReload = f => async token => { const n = await f(token); if (n) n.reload = () => withReload(f)(token); return n; };
  return { enabled: !!stripe, live, feeOn, connect, refreshAccount, find: withReload(find), view, setup, charge, autopay, runAutopay, settle, sync, webhook,
    returned: (n, s) => finishSetup('user_id=$1 AND tenant_id=$2 AND session=$3', [n.user_id, n.tenant_id, s]) };
}
