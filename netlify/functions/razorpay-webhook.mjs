// netlify/functions/razorpay-webhook.mjs
//
// Razorpay calls this when a payment is captured, so the order is saved even if the
// customer closes the tab before the site hears back. Set it up in Razorpay:
// Settings → Webhooks → URL https://cafeatonce.com/.netlify/functions/razorpay-webhook,
// events "payment.captured" and "order.paid", and the same secret as RAZORPAY_WEBHOOK_SECRET.

import { getDbOrNull } from '../lib/db.mjs';
import { CheckoutError, completeCheckout } from '../lib/checkout.mjs';
import { isValidWebhookSignature } from '../lib/razorpay.mjs';

const ok = (body) => ({ statusCode: 200, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });

export const handler = async (event) => {
  if (event.httpMethod !== 'POST') return { statusCode: 405, body: 'Method not allowed' };

  const raw = event.isBase64Encoded ? Buffer.from(event.body || '', 'base64').toString('utf8') : event.body || '';
  const headers = Object.fromEntries(Object.entries(event.headers || {}).map(([k, v]) => [k.toLowerCase(), v]));
  if (!isValidWebhookSignature(raw, headers['x-razorpay-signature'], process.env.RAZORPAY_WEBHOOK_SECRET)) {
    return { statusCode: 401, body: 'Invalid signature' };
  }

  let payload;
  try {
    payload = JSON.parse(raw);
  } catch {
    return { statusCode: 400, body: 'Invalid JSON' };
  }

  const payment = payload.payload?.payment?.entity;
  if (!['payment.captured', 'order.paid'].includes(payload.event) || !payment?.order_id) {
    return ok({ ignored: payload.event });
  }

  try {
    const { order, created, saved } = await completeCheckout(getDbOrNull(), {
      razorpayOrderId: payment.order_id,
      paymentId: payment.id,
      payment,
    });
    if (!saved) {
      // Emails have gone out; ask Razorpay to retry so the order reaches the database.
      console.error('razorpay-webhook:', order.id, 'emailed but not saved (database down), Razorpay will retry');
      return { statusCode: 503, body: 'Order emailed, database unavailable; please retry' };
    }
    console.log('razorpay-webhook:', payload.event, order.id, created ? 'saved' : 'already saved');
    return ok({ orderId: order.id, created });
  } catch (err) {
    // A payment we never started a checkout for (e.g. a payment link) is not for Razorpay to retry.
    if (err instanceof CheckoutError && err.status === 404) return ok({ ignored: 'unknown order' });
    console.error('razorpay-webhook:', err);
    return { statusCode: 500, body: 'Could not save the order' }; // Razorpay retries
  }
};
