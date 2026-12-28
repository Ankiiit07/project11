// Razorpay REST helpers shared by the payment functions.
// Env vars: RAZORPAY_KEY_ID (falls back to VITE_RAZORPAY_KEY_ID), RAZORPAY_SECRET,
// RAZORPAY_WEBHOOK_SECRET (only for razorpay-webhook).

import crypto from 'node:crypto';

const API = 'https://api.razorpay.com/v1';

export const keyId = () => process.env.RAZORPAY_KEY_ID || process.env.VITE_RAZORPAY_KEY_ID || '';

const safeEqual = (expected, given) => {
  const a = Buffer.from(expected);
  const b = Buffer.from(String(given || ''));
  return a.length === b.length && crypto.timingSafeEqual(a, b);
};

/** The checkout signature Razorpay returns to the browser after a successful payment. */
export function isValidSignature(orderId, paymentId, signature, secret) {
  if (!orderId || !paymentId || !signature || !secret) return false;
  return safeEqual(crypto.createHmac('sha256', secret).update(`${orderId}|${paymentId}`).digest('hex'), signature);
}

/** The X-Razorpay-Signature header on webhooks, computed over the raw request body. */
export function isValidWebhookSignature(rawBody, signature, secret) {
  if (!rawBody || !signature || !secret) return false;
  return safeEqual(crypto.createHmac('sha256', secret).update(rawBody).digest('hex'), signature);
}

async function api(path, { method = 'GET', body } = {}) {
  const secret = process.env.RAZORPAY_SECRET;
  if (!keyId() || !secret) throw new Error('Razorpay keys are not set (RAZORPAY_KEY_ID / RAZORPAY_SECRET)');
  const res = await fetch(`${API}${path}`, {
    method,
    headers: {
      Authorization: 'Basic ' + Buffer.from(`${keyId()}:${secret}`).toString('base64'),
      'Content-Type': 'application/json',
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`Razorpay ${method} ${path.split('/')[1]} failed (${res.status}): ${data.error?.description || 'unknown'}`);
  return data;
}

/** Creates the Razorpay order the checkout pays. Amount is in paise. */
export const createRazorpayOrder = ({ amount, receipt, notes }) =>
  api('/orders', { method: 'POST', body: { amount, currency: 'INR', receipt, notes, payment_capture: 1 } });

export const fetchRazorpayOrder = (orderId) => api(`/orders/${encodeURIComponent(orderId)}`);

export const fetchRazorpayPayment = (paymentId) => api(`/payments/${encodeURIComponent(paymentId)}`);

/** Captures an authorized payment so it isn't auto-refunded. */
export const captureRazorpayPayment = (paymentId, amount) =>
  api(`/payments/${encodeURIComponent(paymentId)}/capture`, { method: 'POST', body: { amount, currency: 'INR' } });
