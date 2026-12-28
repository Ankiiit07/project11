// Checkout on the server.
//
// 1. startCheckout: prices the cart from the product catalogue (src/utils/pricing.ts),
//    creates a Razorpay order for exactly that amount and remembers the cart and
//    address in the "checkouts" collection.
// 2. completeCheckout: once Razorpay confirms the payment (the browser's signed
//    response, or the payment webhook if the customer closed the tab), turns that
//    checkout into an order and emails the customer and the store. Safe to run more
//    than once: the order id is fixed at step 1, so one payment = one order, one email.
//
// If MongoDB is down, checkout still works: the cart and address also travel in the
// Razorpay order's notes, so a payment can always be turned back into an order. The
// customer gets their confirmation and the store gets the "New order" email with the
// address; the webhook keeps retrying until the order is saved to the database.

import crypto from 'node:crypto';
import { priceCart, PricingError } from '../../src/utils/pricing.ts';
import { getDeliveryEstimate } from '../../src/utils/shippingCalculator.ts';
import { renderAdminEmail, renderCustomerEmail } from '../emails/orderConfirmation.mjs';
import { sendEmail, storeInbox } from './email.mjs';
import { captureRazorpayPayment, createRazorpayOrder, fetchRazorpayOrder, fetchRazorpayPayment, keyId } from './razorpay.mjs';
import { isEmail, str } from './http.mjs';

export class CheckoutError extends Error {
  constructor(message, status = 400) {
    super(message);
    this.status = status;
  }
}

export const newOrderId = () => {
  const d = new Date().toISOString().slice(0, 10).replace(/-/g, '');
  return `CAO-${d}-${crypto.randomBytes(3).toString('hex').toUpperCase()}`;
};

const REQUIRED = { firstName: 'first name', lastName: 'last name', address: 'address', city: 'city', state: 'state' };

export function cleanCustomer(c = {}) {
  const customer = {
    firstName: str(c.firstName, 60),
    lastName: str(c.lastName, 60),
    email: str(c.email, 200).toLowerCase(),
    phone: str(c.phone, 20).replace(/\D/g, '').replace(/^(91|0)(?=\d{10}$)/, ''),
    address: str(c.address, 300),
    city: str(c.city, 80),
    state: str(c.state, 80),
    zipCode: str(c.zipCode, 6),
    country: 'IN',
  };
  for (const [field, label] of Object.entries(REQUIRED)) {
    if (!customer[field]) throw new CheckoutError(`Please enter your ${label}`);
  }
  if (!isEmail(customer.email)) throw new CheckoutError('Please enter a valid email address');
  if (!/^[6-9]\d{9}$/.test(customer.phone)) throw new CheckoutError('Please enter a valid 10-digit mobile number');
  return customer;
}

// Razorpay allows 15 notes of up to 256 characters each.
const NOTE_MAX = 256;
const ITEM_KEYS = ['i1', 'i2', 'i3'];

/** The checkout, packed into Razorpay order notes (the copy used when the database is down). */
export function toNotes({ orderId, customer, quote, userId }) {
  const items = quote.items.map((i) => `${i.id}*${i.quantity}*${i.type === 'subscription' ? 's' : '1'}`);
  const chunks = [''];
  for (const it of items) {
    const last = chunks.length - 1;
    if ((chunks[last] ? chunks[last].length + 1 : 0) + it.length <= NOTE_MAX) chunks[last] = chunks[last] ? `${chunks[last]},${it}` : it;
    else chunks.push(it);
  }
  if (chunks.length > ITEM_KEYS.length) return { orderId, email: customer.email }; // too big: database copy only
  const c = customer;
  const notes = {
    orderId,
    email: c.email,
    fn: c.firstName,
    ln: c.lastName,
    ph: c.phone,
    a1: c.address.slice(0, NOTE_MAX),
    a2: c.address.slice(NOTE_MAX),
    city: c.city,
    st: c.state,
    pin: c.zipCode,
    ...Object.fromEntries(chunks.map((chunk, n) => [ITEM_KEYS[n], chunk])),
    dc: quote.discountCode || '',
    sm: quote.shippingMethod,
    uid: userId || '',
  };
  // Razorpay may refuse empty values, so leave unused fields out.
  return Object.fromEntries(Object.entries(notes).filter(([, v]) => v !== '' && v != null).map(([k, v]) => [k, String(v)]));
}

/** Rebuilds a checkout from a Razorpay order's notes, re-pricing it from the catalogue. Null if it can't. */
export function fromRazorpayOrder(rzpOrder) {
  const n = rzpOrder?.notes || {};
  const lines = ITEM_KEYS.map((k) => n[k]).filter(Boolean).join(',');
  if (!n.orderId || !lines || !n.pin) return null;
  try {
    const customer = cleanCustomer({
      firstName: n.fn, lastName: n.ln, email: n.email, phone: n.ph,
      address: `${n.a1 || ''}${n.a2 || ''}`, city: n.city, state: n.st, zipCode: n.pin,
    });
    const items = lines.split(',').map((it) => {
      const [id, quantity, t] = it.split('*');
      return { id, quantity: Number(quantity), type: t === 's' ? 'subscription' : 'single' };
    });
    const quote = priceCart(items, { discountCode: n.dc, shippingMethod: n.sm, pincode: customer.zipCode });
    return {
      razorpayOrderId: rzpOrder.id,
      orderId: String(n.orderId),
      amount: rzpOrder.amount, // what Razorpay was told to charge is what counts
      quote,
      customer,
      ...(n.uid ? { userId: String(n.uid) } : {}),
      repricedAmount: Math.round(quote.total * 100),
    };
  } catch (err) {
    console.warn('checkout: could not rebuild checkout from Razorpay notes:', err.message);
    return null;
  }
}

/**
 * Prices the cart and opens a Razorpay order for it. `dbPromise` resolves to the
 * database, or to null when it is unreachable; checkout goes ahead either way.
 */
export async function startCheckout(dbPromise, body, user) {
  const customer = cleanCustomer(body?.customer);
  let quote;
  try {
    quote = priceCart(body?.items, {
      discountCode: body?.discountCode,
      shippingMethod: body?.shippingMethod,
      pincode: customer.zipCode,
    });
  } catch (err) {
    if (err instanceof PricingError) throw new CheckoutError(err.message);
    throw err;
  }

  const orderId = newOrderId();
  const amount = Math.round(quote.total * 100); // paise
  const notes = toNotes({ orderId, customer, quote, userId: user?.uid });
  const rzp = await createRazorpayOrder({ amount, receipt: orderId, notes });

  const checkout = {
    razorpayOrderId: rzp.id,
    orderId,
    amount,
    quote,
    customer,
    ...(user ? { userId: user.uid } : {}),
    status: 'created',
    createdAt: new Date(),
  };
  const db = await dbPromise;
  try {
    if (!db) throw new Error('database unavailable');
    await db.collection('checkouts').insertOne(checkout);
  } catch (err) {
    if (!notes.i1) throw new CheckoutError('We could not start the payment. Please try again in a minute.', 503);
    console.warn(`checkout: ${orderId} not stored in the database (${err.message}); using the Razorpay notes copy`);
  }

  return { razorpayOrderId: rzp.id, orderId, amount, currency: 'INR', keyId: keyId(), quote };
}

function emailView(order) {
  const site = (process.env.URL || 'https://cafeatonce.com').replace(/\/$/, '');
  const estimate = getDeliveryEstimate(order.customer.zipCode, order.shippingMethod).replace(/^Delivery (by|between) /, '');
  return {
    orderId: order.id,
    orderDate: order.createdAt,
    paymentId: order.payment.paymentId,
    customer: order.customer,
    items: order.items,
    subtotal: order.subtotal,
    discount: order.discount,
    shipping: order.shipping,
    tax: order.tax,
    total: order.total,
    awbCode: '',
    courierName: '',
    estimatedDelivery: estimate,
    trackingUrl: '',
    orderUrl: `${site}/track?orderId=${encodeURIComponent(order.id)}`,
  };
}

/** Customer confirmation and store alert. Failures are logged, never thrown. */
export async function sendOrderEmails(order, warnings = []) {
  if (!process.env.RESEND_API_KEY) {
    console.warn('checkout: RESEND_API_KEY is not set, no order emails sent');
    return;
  }
  const view = emailView(order);
  const store = storeInbox();
  const jobs = [
    sendEmail({
      to: [order.customer.email],
      ...renderCustomerEmail(view),
      replyTo: store[0],
      idempotencyKey: `order-confirmation/${order.id}`,
    }),
  ];
  if (store.length) {
    jobs.push(
      sendEmail({
        to: store,
        ...renderAdminEmail(view, warnings),
        replyTo: order.customer.email,
        idempotencyKey: `admin-new-order/${order.id}`,
      })
    );
  }
  for (const r of await Promise.allSettled(jobs)) {
    if (r.status === 'rejected') console.error('checkout: order email failed:', r.reason?.message);
  }
}

/**
 * Turns a paid checkout into an order. `dbPromise` resolves to the database or to
 * null when it is down. `payment` is the Razorpay payment entity when the caller
 * already has it (webhook); otherwise it is looked up.
 * Returns { order, created, saved } — saved is false when the database was down.
 */
export async function completeCheckout(dbPromise, { razorpayOrderId, paymentId, payment = null }) {
  const rzpOrderId = str(razorpayOrderId, 60);
  const warnings = [];
  // Look the payment up while the database connects.
  const paymentLookup = payment
    ? Promise.resolve(payment)
    : fetchRazorpayPayment(paymentId).catch((err) => {
        // The signature already proves this order (and its fixed amount) was paid.
        warnings.push(`Could not double-check the payment with Razorpay: ${err.message}`);
        return null;
      });

  const db = await dbPromise;
  const orders = db?.collection('orders');
  const checkouts = db?.collection('checkouts');

  let checkout = db ? await checkouts.findOne({ razorpayOrderId: rzpOrderId }) : null;
  if (checkout && orders) {
    const existing = await orders.findOne({ id: checkout.orderId });
    if (existing) return { order: existing, created: false, saved: true };
  }
  if (!checkout) {
    let rzpOrder = null;
    try {
      rzpOrder = await fetchRazorpayOrder(rzpOrderId);
    } catch (err) {
      console.warn('checkout: Razorpay order lookup failed:', err.message);
    }
    checkout = fromRazorpayOrder(rzpOrder);
    if (!checkout) throw new CheckoutError('We could not find this checkout. Please contact us with your payment ID.', 404);
    if (checkout.repricedAmount !== checkout.amount) {
      warnings.push(`Prices changed since checkout: the cart now costs ${checkout.repricedAmount / 100}, the customer paid ${checkout.amount / 100}.`);
    }
    if (orders) {
      const existing = await orders.findOne({ id: checkout.orderId });
      if (existing) return { order: existing, created: false, saved: true };
    }
  }

  payment = await paymentLookup;
  if (payment) {
    if (payment.order_id && payment.order_id !== checkout.razorpayOrderId) {
      throw new CheckoutError('This payment belongs to a different order', 403);
    }
    if (payment.amount !== undefined && payment.amount !== checkout.amount) {
      throw new CheckoutError('The amount paid does not match the order', 409);
    }
    if (payment.status === 'authorized') {
      try {
        payment = await captureRazorpayPayment(paymentId, checkout.amount);
      } catch (err) {
        warnings.push(`Payment is authorized but not captured yet: ${err.message}`);
      }
    } else if (payment.status && payment.status !== 'captured') {
      throw new CheckoutError(`Payment status is ${payment.status}`, 409);
    }
  }

  const q = checkout.quote;
  const order = {
    id: checkout.orderId,
    ...(checkout.userId ? { userId: checkout.userId } : {}),
    status: 'placed',
    customer: checkout.customer,
    items: q.items,
    subtotal: q.subtotal,
    discount: q.discount,
    discountCode: q.discountCode,
    shipping: q.shipping,
    shippingMethod: q.shippingMethod,
    tax: q.tax,
    total: checkout.amount / 100,
    payment: {
      method: 'razorpay',
      paymentId: str(paymentId, 60),
      razorpayOrderId: checkout.razorpayOrderId,
      status: payment?.status || 'captured',
    },
    createdAt: new Date(),
  };

  let saved = false;
  if (orders) {
    try {
      await orders.insertOne(order);
      saved = true;
      await checkouts.updateOne({ razorpayOrderId: checkout.razorpayOrderId }, { $set: { status: 'paid', paidAt: new Date() } }).catch(() => {});
    } catch (err) {
      if (err.code === 11000) {
        const dup = await orders.findOne({ id: checkout.orderId });
        if (dup) return { order: dup, created: false, saved: true };
      }
      console.error(`checkout: could not save order ${order.id}:`, err.message);
    }
  }
  if (!saved) {
    warnings.push('The database was unavailable, so this order is not on the admin page yet. It is saved automatically when Razorpay retries; if it never appears, ship it from this email.');
  }

  await sendOrderEmails(order, warnings);
  return { order, created: true, saved };
}
