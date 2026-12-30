// What landlords pay Doors: a free trial, then monthly or yearly. This money goes to the Doors Stripe
// account. Rent is separate (pay.js) and never touches it.
import Stripe from 'stripe';
import { Bad } from './store.js';
import { layout, esc } from './mail.js';

export const TRIAL_DAYS = 45;
export const PLANS = { month: { cents: 999, price: '$9.99 a month', name: 'Doors, monthly' }, year: { cents: 7900, price: '$79 a year', name: 'Doors, yearly' } };
const LIVE = ['trialing', 'active', 'past_due'], GRACE = 14 * 864e5; // days to fix a failed card before Doors pauses
const list = s => (s || '').toLowerCase().split(/[\s,;]+/).filter(Boolean);
const day = d => new Date(d).toLocaleDateString('en-US', { month: 'long', day: 'numeric', year: 'numeric', timeZone: 'America/New_York' });

export function makeBilling({ db, mail, appUrl, key = process.env.STRIPE_SECRET_KEY, free = process.env.FREE_EMAILS, invited = process.env.INVITED_EMAILS, openSignups = process.env.OPEN_SIGNUPS === 'yes', options = {} }) {
  const stripe = key ? new Stripe(key, { maxNetworkRetries: 2, timeout: 20000, ...options }) : null;
  const live = /^(sk|rk)_live_/.test(key || ''), freeList = list(free), guests = [...freeList, ...list(invited)];
  const need = () => { if (!stripe) throw new Bad('Subscriptions are not set up on this copy of Doors yet.'); };
  const gone = e => e.code === 'resource_missing';
  // With real money on, only invited people can join until OPEN_SIGNUPS=yes.
  const canSignUp = email => !live || openSignups || guests.includes(String(email).trim().toLowerCase());
  const isFree = u => !!u.verified_at && freeList.includes(u.email); // confirmed, so nobody can claim someone else's address
  const row = async id => (await db.query('SELECT * FROM billing WHERE user_id=$1', [id])).rows[0];
  const isOpen = b => !!b && LIVE.includes(b.status);
  const active = async u => !stripe || isFree(u) || isOpen(await row(u.id));

  const send = (u, id, subject, lines, button = 'Manage subscription') => mail.send({
    to: u.email, id, subject, text: `${subject}\n${lines.join('\n')}\n${appUrl}/subscribe`, html: layout(subject, lines.map(l => `<p>${esc(l)}</p>`).join(''), button, `${appUrl}/subscribe`),
  });
  const tell = (...a) => send(...a).catch(e => console.error('Subscription email failed:', e.message));

  // Asks Stripe what is true now and saves it. Safe to repeat.
  async function sync(userId) {
    const b0 = await row(userId); if (!stripe || !b0) return b0;
    let subs;
    try { subs = (await stripe.subscriptions.list({ customer: b0.customer, status: 'all', limit: 100 })).data; }
    catch (e) { if (!gone(e)) throw e; await db.query('DELETE FROM billing WHERE user_id=$1 AND customer=$2', [userId, b0.customer]); return; }
    subs.sort((a, b) => a.created - b.created);
    const good = subs.filter(s => LIVE.includes(s.status)), s = good[0] || subs.at(-1);
    for (const x of good.slice(1)) if (x.status === 'trialing') await stripe.subscriptions.cancel(x.id); else console.error('Second paid subscription, please check in Stripe:', x.id);
    const item = s?.items?.data?.[0], end = s && (s.status === 'trialing' ? s.trial_end : item?.current_period_end);
    const v = s ? { sub: s.id, status: s.status, plan: item?.price?.recurring?.interval === 'year' ? 'year' : 'month', until: end ? new Date(end * 1000).toISOString() : null, ends: !!(s.cancel_at_period_end || s.cancel_at) } : { sub: null, status: 'none', plan: null, until: null, ends: false };
    const [was, b] = await db.tx(async t => {
      const w = (await t.query('SELECT * FROM billing WHERE user_id=$1 FOR UPDATE', [userId])).rows[0]; if (!w) return [];
      return [w, (await t.query(`UPDATE billing SET sub=$2,status=$3,plan=$4,until=$5,ends=$6,checked_at=now(),late_since=CASE WHEN $3='past_due' THEN COALESCE(late_since,now()) END WHERE user_id=$1 RETURNING *`, [userId, v.sub, v.status, v.plan, v.until, v.ends])).rows[0]];
    });
    if (!b) return;
    if (b.status === 'past_due' && Date.now() - new Date(b.late_since) > GRACE) { await stripe.subscriptions.cancel(b.sub); return sync(userId); }
    const u = (await db.query('SELECT * FROM users WHERE id=$1', [userId])).rows[0], p = PLANS[b.plan];
    if (!LIVE.includes(was.status) && LIVE.includes(b.status)) await tell(u, `sub-on-${b.sub}`, b.status === 'trialing' ? 'Your free trial has started' : 'Your Doors subscription is on',
      [b.status === 'trialing' ? `Doors is free until ${day(b.until)}. After that, your card is charged ${p.price} until you cancel.` : `Your card is charged ${p.price} until you cancel.`, 'To cancel, open Subscription in Doors and tap Cancel. It takes one tap.']);
    if (b.status === 'past_due' && was.status !== 'past_due') await tell(u, `sub-late-${b.sub}-${day(b.late_since)}`, 'Your Doors payment did not go through', ['Please update your card in the next 14 days so Doors keeps working.'], 'Update card');
    if (!isOpen(b) && LIVE.includes(was.status)) await pause(u, b);
    return b;
  }
  // Tenants must never think rent is being paid when it is not, so autopay is switched off out loud.
  async function pause(u, b) {
    if (isFree(u)) return;
    const off = (await db.query(`WITH x AS (UPDATE tenant_pay SET autopay=false WHERE user_id=$1 AND autopay RETURNING tenant_id) SELECT t.id,t.email,t.prop FROM x JOIN tenants t ON t.user_id=$1 AND t.id=x.tenant_id`, [u.id])).rows;
    for (const t of off) if (t.email) await mail.send({ to: t.email, replyTo: u.email, id: `autopay-off-${b.sub}-${t.id}`, subject: 'Automatic rent payments are off', text: `Automatic rent payments are off${t.prop ? ' for ' + t.prop : ''}. Your next rent will not be paid automatically. Please contact ${u.name} about how to pay.`, html: layout('Automatic rent payments are off', `<p>${t.prop ? esc(t.prop) + '. ' : ''}Your next rent will not be paid automatically.</p><p>Please contact ${esc(u.name)} about how to pay.</p>`) }).catch(e => console.error('Autopay email failed:', e.message));
    await tell(u, `sub-off-${b.sub}`, 'Your Doors account is paused', [`Your records are safe. Rent emails${off.length ? ' and automatic rent payments are' : ' are'} off until you subscribe again.${off.length ? ' We told the tenants who were on autopay.' : ''}`], 'Subscribe again');
  }

  async function price(plan) {
    const p = PLANS[plan], lookup = `doors_${plan}_${p.cents}`;
    return ((await stripe.prices.list({ lookup_keys: [lookup], active: true, limit: 1 })).data[0]
      || await stripe.prices.create({ currency: 'usd', unit_amount: p.cents, recurring: { interval: plan }, lookup_key: lookup, transfer_lookup_key: true, product_data: { name: p.name } })).id;
  }
  const expireOpen = async customer => { for (const s of (await stripe.checkout.sessions.list({ customer, status: 'open', limit: 100 })).data) await stripe.checkout.sessions.expire(s.id).catch(() => {}); };

  async function start(u, plan) {
    need(); const p = Object.hasOwn(PLANS, plan) && PLANS[plan]; if (!p) throw new Bad('Choose monthly or yearly.');
    if (isFree(u)) throw new Bad('Your account is already free.');
    let b = await sync(u.id);
    if (b && LIVE.includes(b.status)) throw new Bad('You already have a subscription.');
    if (!b) {
      const c = await stripe.customers.create({ email: u.email, name: u.name, metadata: { doors_user: u.id } });
      b = (await db.query('INSERT INTO billing (user_id,customer) VALUES ($1,$2) ON CONFLICT (user_id) DO UPDATE SET customer=billing.customer RETURNING *', [u.id, c.id])).rows[0];
    }
    await expireOpen(b.customer); // so two open tabs cannot become two subscriptions
    const trial = b.status === 'none';
    return (await stripe.checkout.sessions.create({
      mode: 'subscription', customer: b.customer, line_items: [{ price: await price(plan), quantity: 1 }], allowed_payment_method_types: ['card'], payment_method_collection: 'always',
      subscription_data: { metadata: { doors_user: u.id }, ...(trial && { trial_period_days: TRIAL_DAYS }) },
      custom_text: { submit: { message: trial ? `You pay nothing today. After ${TRIAL_DAYS} days, your card is charged ${p.price} until you cancel. Cancel any time in Doors.` : `Your card is charged ${p.price}, starting today, until you cancel. Cancel any time in Doors.` } },
      success_url: `${appUrl}/subscribe?done=1`, cancel_url: `${appUrl}/subscribe`,
    })).url;
  }
  async function cancel(u, on) {
    need(); const b = await sync(u.id); if (!b || !LIVE.includes(b.status)) throw new Bad('There is no subscription to change.');
    if (on && b.status === 'past_due') await stripe.subscriptions.cancel(b.sub); else await stripe.subscriptions.update(b.sub, { cancel_at_period_end: on });
    const now = await sync(u.id);
    if (on && !b.ends && now?.ends) await tell(u, `sub-cancel-${b.sub}-${Date.now()}`, 'Your subscription is canceled', [`You will not be charged again. You can keep using Doors until ${day(now.until)}.`, 'Changed your mind? You can turn it back on before then.']);
  }
  async function portal(u) {
    need(); const b = await row(u.id); if (!b) throw new Bad('There is no subscription yet.');
    const k = `portal_${live ? 'live' : 'test'}`, make = async () => {
      const c = await stripe.billingPortal.configurations.create({ features: { payment_method_update: { enabled: true }, invoice_history: { enabled: true } } });
      await db.query('INSERT INTO meta VALUES ($1,$2) ON CONFLICT (key) DO UPDATE SET value=EXCLUDED.value', [k, c.id]); return c.id;
    };
    const go = configuration => stripe.billingPortal.sessions.create({ customer: b.customer, configuration, return_url: `${appUrl}/subscribe` });
    const saved = (await db.query('SELECT value FROM meta WHERE key=$1', [k])).rows[0]?.value;
    try { return (await go(saved || await make())).url; } catch (e) { if (!saved || !gone(e)) throw e; return (await go(await make())).url; }
  }
  // Before an account is deleted, so nobody is billed for an account that no longer exists.
  async function close(u) {
    const b = await row(u.id); if (!stripe || !b) return;
    try {
      await expireOpen(b.customer);
      for (const s of (await stripe.subscriptions.list({ customer: b.customer, status: 'all', limit: 100 })).data) if (!['canceled', 'incomplete_expired'].includes(s.status)) await stripe.subscriptions.cancel(s.id);
    } catch (e) { if (!gone(e)) throw e; }
  }
  async function info(u, fresh) {
    const base = { enabled: !!stripe, test: !live, days: TRIAL_DAYS, signedIn: !!u };
    if (!u) return base;
    let b = await row(u.id);
    if (stripe && b && (fresh || !isOpen(b) || (b.until && new Date(b.until) < new Date())) && !(b.checked_at && Date.now() - new Date(b.checked_at) < 2000)) b = await sync(u.id).catch(e => { console.error('Subscription check failed:', e.message); return b; });
    return { ...base, open: !stripe || isFree(u) || isOpen(b), free: isFree(u), confirm: !u.verified_at && freeList.includes(u.email), email: u.email, status: b?.status || 'none', plan: b?.plan || null, until: b?.until || null, ends: !!b?.ends, trial: !b || b.status === 'none' };
  }
  // Keeps up with renewals, failed cards and cancellations made in Stripe, and warns before a charge.
  async function run() {
    if (!stripe) return;
    for (const { user_id } of (await db.query("SELECT user_id FROM billing WHERE checked_at IS NULL OR checked_at < now()-interval '6 hours' OR (until < now() AND status IN ('trialing','active','past_due') AND checked_at < now()-interval '20 minutes') ORDER BY checked_at NULLS FIRST LIMIT 100")).rows)
      await sync(user_id).catch(e => console.error('Subscription check failed:', e.message));
    const due = `NOT ends AND until > now() AND reminded IS DISTINCT FROM until AND ((status='trialing' AND until < now()+interval '7 days') OR (status='active' AND plan='year' AND until < now()+interval '30 days'))`;
    for (const b of (await db.query(`UPDATE billing SET reminded=until WHERE ${due} RETURNING *`)).rows) {
      const u = (await db.query('SELECT * FROM users WHERE id=$1', [b.user_id])).rows[0], p = PLANS[b.plan], t = b.status === 'trialing';
      await send(u, `sub-soon-${b.sub}-${new Date(b.until).getTime()}`, t ? 'Your free trial ends soon' : 'Your Doors subscription renews soon', [`On ${day(b.until)}, your card is charged ${p.price}, until you cancel.`, 'If Doors is not for you, cancel before then and you will not be charged.'])
        .catch(async e => { console.error('Reminder failed:', e.message); await db.query('UPDATE billing SET reminded=NULL WHERE user_id=$1', [b.user_id]); });
    }
  }
  return { enabled: !!stripe, live, active, canSignUp, start, cancel, portal, close, info, sync, run };
}
