// netlify/functions/orders.mjs
//
// POST /.netlify/functions/orders          confirm a payment and save the order
//   { razorpay_order_id, razorpay_payment_id, razorpay_signature }
// GET  /.netlify/functions/orders          the signed-in customer's orders
// GET  /.netlify/functions/orders?id=X     one of the signed-in customer's orders
//
// The cart, prices and address come from the checkout saved by create-order, never
// from this request. Env vars: MONGODB_URI, RAZORPAY_SECRET, FIREBASE_PROJECT_ID.

import { getDb, getDbOrNull } from '../lib/db.mjs';
import { getAuthUser } from '../lib/auth.mjs';
import { isValidSignature } from '../lib/razorpay.mjs';
import { CheckoutError, completeCheckout } from '../lib/checkout.mjs';
import { reply, str, parseBody } from '../lib/http.mjs';

// What the browser gets back: no Mongo internals.
export function toClient(doc) {
  if (!doc) return null;
  const { _id, userId, ...rest } = doc;
  return { ...rest, createdAt: new Date(doc.createdAt).toISOString() };
}

async function createOrder(event) {
  const body = parseBody(event);
  if (!body) return reply(400, { success: false, error: 'Invalid JSON' });

  const { razorpay_order_id, razorpay_payment_id, razorpay_signature } = body;
  if (!isValidSignature(razorpay_order_id, razorpay_payment_id, razorpay_signature, process.env.RAZORPAY_SECRET)) {
    return reply(403, { success: false, error: 'Payment could not be verified' });
  }

  try {
    // If the database is down the order is still confirmed (and emailed); the
    // Razorpay webhook keeps retrying until it is saved.
    const { order, created } = await completeCheckout(getDbOrNull(), {
      razorpayOrderId: razorpay_order_id,
      paymentId: razorpay_payment_id,
    });
    return reply(created ? 201 : 200, { success: true, order: toClient(order) });
  } catch (err) {
    if (err instanceof CheckoutError) return reply(err.status, { success: false, error: err.message });
    throw err;
  }
}

// Orders a signed-in customer may see: ones placed while signed in, plus guest orders
// with their email once Firebase has verified that they own that address.
export function ownerFilter(user) {
  const or = [{ userId: user.uid }];
  if (user.emailVerified && user.email) or.push({ 'customer.email': user.email });
  return { $or: or };
}

async function getOrders(event) {
  const q = event.queryStringParameters || {};
  const user = await getAuthUser(event);
  const db = await getDb();
  const orders = db.collection('orders');

  if (!user) return reply(401, { success: false, error: 'Please sign in to see your orders' });

  if (q.id) {
    const doc = await orders.findOne({ $and: [{ id: str(q.id, 40) }, ownerFilter(user)] });
    if (!doc) return reply(404, { success: false, error: 'Order not found' });
    return reply(200, { success: true, order: toClient(doc) });
  }

  const list = await orders.find(ownerFilter(user)).sort({ createdAt: -1 }).limit(100).toArray();
  return reply(200, { success: true, orders: list.map(toClient) });
}

export const handler = async (event) => {
  if (event.httpMethod === 'OPTIONS') return reply(200, {});
  try {
    if (event.httpMethod === 'POST') return await createOrder(event);
    if (event.httpMethod === 'GET') return await getOrders(event);
    return reply(405, { success: false, error: 'Method not allowed' });
  } catch (err) {
    console.error('orders:', err);
    return reply(500, { success: false, error: 'Something went wrong. Please try again.' });
  }
};
