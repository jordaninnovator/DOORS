// A stand-in for Stripe, so tests never touch the internet. It copies only what Doors uses.
import http from 'node:http';
export async function fakeStripe() {
  const f = { calls: [], intents: {}, sessions: {}, accounts: {}, keys: {}, disputes: {}, next: { status: 'processing' }, drop: false, method: null };
  let n = 0;
  const parse = s => { const o = {}; for (const [k, v] of new URLSearchParams(s)) { const p = k.replace(/\]/g, '').split('['); let x = o; p.slice(0, -1).forEach(q => x = x[q] ??= {}); x[p.at(-1)] = v; } return o; };
  f.server = http.createServer(async (req, res) => {
    let raw = ''; for await (const c of req) raw += c;
    const u = new URL(req.url, 'http://x'), b = parse(raw || u.search), at = req.headers['stripe-account'], idem = req.headers['idempotency-key'], [, , a, id, act] = u.pathname.split('/');
    f.calls.push({ m: req.method, path: u.pathname, b, at, version: req.headers['stripe-version'], idem });
    const send = (o, s = 200) => { res.writeHead(s, { 'content-type': 'application/json' }); res.end(JSON.stringify(o)); };
    if (a === 'accounts') { if (id) return f.accounts[id] ? send(f.accounts[id]) : send({ error: { type: 'invalid_request_error', code: 'account_invalid', message: 'No access to that account.' } }, 403); if (f.refuse) return send({ error: { type: 'invalid_request_error', message: f.refuse } }, 400); const o = { id: 'acct_' + ++n, object: 'account', charges_enabled: false, capabilities: {} }; f.accounts[o.id] = o; return send(o); }
    if (a === 'account_links') return send({ url: 'https://connect.stripe.test/' + b.account });
    if (a === 'customers') return send({ id: 'cus_' + ++n });
    if (a === 'disputes') return send({ object: 'list', data: [{ status: f.disputes[b.charge] || 'needs_response' }] });
    if (a === 'checkout') { const sid = act; if (sid) return send(f.sessions[sid]); const o = { id: 'cs_' + ++n, url: 'https://checkout.stripe.test/', setup_intent: { id: 'seti_' + n, status: 'succeeded', payment_method: { id: 'pm_' + n, ...f.method } } }; f.sessions[o.id] = o; return send(o); }
    if (a === 'payment_intents') {
      if (req.method === 'GET' && !id) return send({ object: 'list', data: Object.values(f.intents).filter(p => p.customer === b.customer) });
      if (act === 'cancel') { f.intents[id].status = 'canceled'; return send(f.intents[id]); }
      if (id) return send(f.intents[id]);
      if (f.keys[idem]) return f.drop ? req.socket.destroy() : send(f.keys[idem]);
      const o = { id: 'pi_' + ++n, object: 'payment_intent', customer: b.customer, amount: +b.amount, metadata: b.metadata, latest_charge: { id: 'ch_' + n }, ...f.next };
      if (f.drop === 'before') return req.socket.destroy();
      f.intents[o.id] = f.keys[idem] = o;
      if (f.drop) return req.socket.destroy();
      if (f.next.decline) { o.status = 'requires_payment_method'; return send({ error: { type: 'card_error', code: 'card_declined', message: 'Your card was declined.', payment_intent: o } }, 402); }
      return send(o);
    }
    send({ error: { message: 'Not in the fake: ' + req.url } }, 404);
  });
  await new Promise(r => f.server.listen(0, '127.0.0.1', r));
  f.options = { host: '127.0.0.1', port: f.server.address().port, protocol: 'http', maxNetworkRetries: 0 };
  f.stop = () => { f.server.closeAllConnections(); f.server.close(); };
  return f;
}
export const BANK = { type: 'us_bank_account', us_bank_account: { bank_name: 'TEST BANK', last4: '6789' } };
export const card = funding => ({ type: 'card', card: { brand: 'visa', funding, last4: '4242' } });
