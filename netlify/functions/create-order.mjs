// netlify/functions/create-order.mjs
//
// POST /.netlify/functions/create-order
//   { items: [{ id, quantity, type }], discountCode?, shippingMethod?, customer }
// Prices the cart on the server and returns the Razorpay order to pay.
// The browser never decides the amount.

import { getDbOrNull } from '../lib/db.mjs';
import { getAuthUser } from '../lib/auth.mjs';
import { CheckoutError, startCheckout } from '../lib/checkout.mjs';
import { parseBody, reply } from '../lib/http.mjs';

export const handler = async (event) => {
  if (event.httpMethod === 'OPTIONS') return reply(200, {});
  if (event.httpMethod !== 'POST') return reply(405, { success: false, error: 'Method not allowed' });

  const body = parseBody(event);
  if (!body) return reply(400, { success: false, error: 'Invalid JSON' });

  try {
    // The database connects while the payment is set up; checkout works without it too.
    const dbPromise = getDbOrNull();
    const user = await getAuthUser(event);
    return reply(201, { success: true, ...(await startCheckout(dbPromise, body, user)) });
  } catch (err) {
    if (err instanceof CheckoutError) return reply(err.status, { success: false, error: err.message });
    console.error('create-order:', err);
    return reply(500, { success: false, error: 'We could not start the payment. Please try again.' });
  }
};
