// Receives Stripe webhooks and sends the shop owner an order notification for every paid order.
// Env vars: STRIPE_SECRET_KEY, STRIPE_WEBHOOK_SECRET, RESEND_API_KEY, ORDER_NOTIFY_TO
// Optional: ORDER_NOTIFY_FROM (defaults to Resend's onboarding sender)
const crypto = require('crypto');

function verify(raw, sigHeader, secret) {
  if (!sigHeader || !secret) return false;
  const parts = {};
  sigHeader.split(',').forEach((kv) => {
    const [k, v] = kv.split('=');
    (parts[k] = parts[k] || []).push(v);
  });
  const t = parts.t && parts.t[0];
  if (!t || Math.abs(Date.now() / 1000 - Number(t)) > 300) return false;
  const expected = crypto.createHmac('sha256', secret).update(t + '.' + raw, 'utf8').digest('hex');
  return (parts.v1 || []).some((s) => {
    try { return crypto.timingSafeEqual(Buffer.from(s, 'hex'), Buffer.from(expected, 'hex')); } catch (e) { return false; }
  });
}

const esc = (x) => String(x == null ? '' : x).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const gbp = (p) => '£' + (Number(p || 0) / 100).toFixed(2);

function addressLines(a) {
  if (!a) return '';
  return [a.line1, a.line2, a.city, a.state, a.postal_code, a.country].filter(Boolean).map(esc).join('<br>');
}

exports.handler = async (event) => {
  const raw = event.isBase64Encoded ? Buffer.from(event.body || '', 'base64').toString('utf8') : (event.body || '');
  const sig = event.headers['stripe-signature'] || event.headers['Stripe-Signature'];
  if (!verify(raw, sig, process.env.STRIPE_WEBHOOK_SECRET)) return { statusCode: 400, body: 'Bad signature' };

  const evt = JSON.parse(raw);
  if (evt.type !== 'checkout.session.completed') return { statusCode: 200, body: 'ignored' };

  const s = evt.data.object;
  if (s.payment_status !== 'paid') return { statusCode: 200, body: 'not paid yet' };

  const key = process.env.STRIPE_SECRET_KEY;
  const r = await fetch('https://api.stripe.com/v1/checkout/sessions/' + s.id + '/line_items?limit=100', {
    headers: { Authorization: 'Bearer ' + key },
  });
  const li = await r.json();
  if (!r.ok) { console.error('Line items error', li && li.error); return { statusCode: 500, body: 'line items failed' }; }

  const orderNo = s.client_reference_id || (s.metadata && s.metadata.order_number) || s.id;
  const c = s.customer_details || {};
  const ship = (s.collected_information && s.collected_information.shipping_details) || s.shipping_details || {};

  const rows = (li.data || []).map((it) =>
    '<tr><td style="padding:6px;border-bottom:1px solid #ddd">' + esc(it.quantity) + ' x ' + esc(it.description) +
    '</td><td style="padding:6px;border-bottom:1px solid #ddd;text-align:right">' + gbp(it.amount_total) + '</td></tr>').join('');

  const html =
    '<div style="font-family:Arial,sans-serif;font-size:15px">' +
    '<h2 style="margin:0 0 10px">New order ' + esc(orderNo) + '</h2>' +
    (s.metadata && s.metadata.bundle ? '<p style="margin:0 0 10px"><b>' + esc(s.metadata.bundle) + '</b></p>' : '') +
    (s.metadata && s.metadata.fulfilment ? '<p style="margin:0 0 10px"><b>' + esc(s.metadata.fulfilment) + '</b></p>' : '') +
    '<table cellspacing="0" style="border-collapse:collapse;min-width:320px">' + rows +
    '<tr><td style="padding:6px"><b>Total</b></td><td style="padding:6px;text-align:right"><b>' + gbp(s.amount_total) + '</b></td></tr></table>' +
    '<h3 style="margin:18px 0 6px">Customer</h3>' +
    '<p style="margin:0">' + esc(c.name) + '<br>' + esc(c.email) + (c.phone ? '<br>' + esc(c.phone) : '') + '</p>' +
    '<h3 style="margin:18px 0 6px">' + (s.metadata && /collect/i.test(s.metadata.fulfilment || '') ? 'Customer address' : 'Ship to') + '</h3>' +
    '<p style="margin:0">' + esc(ship.name || c.name) + '<br>' + addressLines(ship.address || c.address) + '</p>' +
    '<p style="color:#777;font-size:13px;margin-top:18px">Stripe session: ' + esc(s.id) + '</p></div>';

  const send = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + process.env.RESEND_API_KEY, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      from: process.env.ORDER_NOTIFY_FROM || 'Squishy Arcade Orders <onboarding@resend.dev>',
      to: (process.env.ORDER_NOTIFY_TO || '').split(',').map((x) => x.trim()).filter(Boolean),
      reply_to: c.email || undefined,
      subject: 'New order ' + orderNo + ' (' + gbp(s.amount_total) + ')' + (s.metadata && /collect/i.test(s.metadata.fulfilment || '') ? ' - Click and collect' : ''),
      html,
    }),
  });
  if (!send.ok) { console.error('Notify failed', await send.text()); return { statusCode: 500, body: 'notify failed' }; }
  return { statusCode: 200, body: 'ok' };
};
