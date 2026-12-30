// A stand-in for the parts of Stripe that bill landlords.
import http from 'node:http';
export async function fakeBilling() {
  const f = { calls: [], subs: {}, sessions: {}, customers: {}, prices: [], down: false }; let n = 0;
  const parse = s => { const o = {}; for (const [k, v] of new URLSearchParams(s)) { const p = k.replace(/\]/g, '').split('['); let x = o; p.slice(0, -1).forEach(q => x = x[q] ??= {}); x[p.at(-1)] = v; } return o; };
  const list = data => ({ object: 'list', data, has_more: false });
  f.server = http.createServer(async (req, res) => {
    let raw = ''; for await (const c of req) raw += c;
    const u = new URL(req.url, 'http://x'), b = parse(raw || u.search), [, , a, id, act] = u.pathname.split('/'), m = req.method;
    f.calls.push({ m, path: u.pathname, b, at: req.headers['stripe-account'] });
    const send = (o, s = 200) => { res.writeHead(s, { 'content-type': 'application/json' }); res.end(JSON.stringify(o)); };
    const missing = () => send({ error: { type: 'invalid_request_error', code: 'resource_missing', message: 'No such customer' } }, 404);
    if (f.down) return send({ error: { type: 'api_error', message: 'down' } }, 500);
    if (b.customer && !f.customers[b.customer]) return missing();
    if (a === 'customers') { const o = { id: 'cus_' + ++n }; f.customers[o.id] = b; return send(o); }
    if (a === 'prices') { if (m === 'GET') return send(list(f.prices.filter(p => p.lookup_key === b.lookup_keys['0']))); const o = { id: 'price_' + ++n, ...b }; f.prices.push(o); return send(o); }
    if (a === 'checkout') {
      if (m === 'GET') return send(list(Object.values(f.sessions).filter(s => s.customer === b.customer && s.status === 'open')));
      if (act && u.pathname.endsWith('/expire')) { f.sessions[act].status = 'expired'; return send(f.sessions[act]); }
      const o = { id: 'cs_' + ++n, status: 'open', url: 'https://checkout.stripe.test/' + n, ...b }; f.sessions[o.id] = o; return send(o);
    }
    if (a === 'subscriptions') {
      if (m === 'GET') return send(list(Object.values(f.subs).filter(s => s.customer === b.customer)));
      if (m === 'DELETE') { f.subs[id].status = 'canceled'; return send(f.subs[id]); }
      f.subs[id].cancel_at_period_end = b.cancel_at_period_end === 'true'; return send(f.subs[id]);
    }
    if (a === 'billing_portal') return send(id === 'configurations' ? { id: 'bpc_' + ++n } : { url: 'https://portal.stripe.test/' });
    send({ error: { message: 'Not in the fake: ' + req.url } }, 404);
  });
  await new Promise(r => f.server.listen(0, '127.0.0.1', r));
  // What Stripe does when the landlord finishes the checkout page.
  f.finish = (s = Object.values(f.sessions).filter(s => s.status === 'open').at(-1), now = Date.now()) => {
    s.status = 'complete'; const p = f.prices.find(p => p.id === s.line_items['0'].price), t = +s.subscription_data?.trial_period_days || 0, end = Math.floor(now / 1000) + (t || (p.recurring.interval === 'year' ? 365 : 30)) * 86400;
    const o = { id: 'sub_' + ++n, object: 'subscription', customer: s.customer, created: n, status: t ? 'trialing' : 'active', trial_end: t ? end : null, cancel_at_period_end: false, cancel_at: null, items: { data: [{ price: p, current_period_end: end }] } };
    return f.subs[o.id] = o;
  };
  f.options = { host: '127.0.0.1', port: f.server.address().port, protocol: 'http', maxNetworkRetries: 0 };
  f.stop = () => { f.server.closeAllConnections(); f.server.close(); };
  return f;
}
