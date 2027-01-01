// Sends through Resend when RESEND_API_KEY is set. On a laptop, emails go to a local outbox
// (http://localhost:3000/outbox) and nothing leaves the computer.
export const esc = s => String(s ?? '').replace(/[&<>"']/g, c => '&#' + c.charCodeAt(0) + ';');

export function mailer({ key = process.env.RESEND_API_KEY, from = process.env.MAIL_FROM, live = process.env.NODE_ENV === 'production' } = {}) {
  const outbox = [];
  return {
    outbox, live: !!key,
    async send({ to, subject, html, text, replyTo, id }) {
      if (!key) {
        if (live) throw new Error('RESEND_API_KEY is not set, so email cannot be sent.');
        outbox.unshift({ to, subject, html, text, replyTo, at: new Date() });
        outbox.length = Math.min(outbox.length, 100);
        return;
      }
      const r = await fetch('https://api.resend.com/emails', {
        method: 'POST', signal: AbortSignal.timeout(15000),
        headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json', ...(id && { 'Idempotency-Key': id }) },
        body: JSON.stringify({ from, to: [to], subject, html, text, ...(replyTo && { reply_to: replyTo }) }),
      });
      if (!r.ok) throw new Error(`Email service answered ${r.status}`);
    },
  };
}

export const layout = (title, body, button, url) => `<!doctype html><html><body style="margin:0;background:#eaf3f1;font-family:Arial,sans-serif;color:#10282b">
<div style="max-width:480px;margin:0 auto;padding:24px 16px"><div style="background:#0d5c63;color:#fff;padding:16px 24px;border-radius:12px 12px 0 0;font-size:22px;font-weight:bold">Doors</div>
<div style="background:#fff;padding:28px 24px;border-radius:0 0 12px 12px;text-align:center"><h1 style="margin:0 0 10px;font-size:28px">${esc(title)}</h1>${body}
${button ? `<a href="${esc(url)}" style="display:block;background:#ff6b4a;color:#2a0c04;font-weight:bold;font-size:18px;text-decoration:none;padding:16px;border-radius:8px;margin-top:20px">${esc(button)}</a>` : ''}</div>
<p style="text-align:center;color:#51686b;font-size:12px">Sent by Doors. Doors Property Management LLC, 2054 Timber Way, Cortland, OH 44410</p></div></body></html>`;
