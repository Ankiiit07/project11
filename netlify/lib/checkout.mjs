// Checkout on the server.
//
// 1. startCheckout: prices the cart from the product catalogue (src/utils/pricing.ts),
//    creates a Razorpay order for exactly that amount and remembers the cart and
//    address in the "checkouts" collection.
// 2. completeCheckout: once Razorpay confirms the payment (the browser's signed
//    response, or the payment webhook if the customer closed the tab), turns that
//    checkout into an order and emails the customer and the store. Safe to run more
//    than once: the order id is fixed at step 1, so one payment = one order, one email.

import crypto from 'node:crypto';
import { priceCart, PricingError } from '../../src/utils/pricing.ts';
import { getDeliveryEstimate } from '../../src/utils/shippingCalculator.ts';
import { renderAdminEmail, renderCustomerEmail } from '../emails/orderConfirmation.mjs';
import { sendEmail, storeInbox } from './email.mjs';
import { captureRazorpayPayment, createRazorpayOrder, fetchRazorpayPayment, keyId } from './razorpay.mjs';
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

/** Prices the cart and opens a Razorpay order for it. */
export async function startCheckout(db, body, user) {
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
  const rzp = await createRazorpayOrder({ amount, receipt: orderId, notes: { orderId, email: customer.email } });

  await db.collection('checkouts').insertOne({
    razorpayOrderId: rzp.id,
    orderId,
    amount,
    quote,
    customer,
    ...(user ? { userId: user.uid } : {}),
    status: 'created',
    createdAt: new Date(),
  });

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
 * Turns a paid checkout into an order. `payment` is the Razorpay payment entity
 * when the caller already has it (webhook); otherwise it is looked up.
 * Returns { order, created }.
 */
export async function completeCheckout(db, { razorpayOrderId, paymentId, payment = null }) {
  const orders = db.collection('orders');
  const checkouts = db.collection('checkouts');

  const checkout = await checkouts.findOne({ razorpayOrderId: str(razorpayOrderId, 60) });
  if (!checkout) throw new CheckoutError('We could not find this checkout. Please contact us with your payment ID.', 404);

  const existing = await orders.findOne({ id: checkout.orderId });
  if (existing) return { order: existing, created: false };

  const warnings = [];
  if (!payment) {
    try {
      payment = await fetchRazorpayPayment(paymentId);
    } catch (err) {
      // The signature already proves this order (and its fixed amount) was paid.
      warnings.push(`Could not double-check the payment with Razorpay: ${err.message}`);
    }
  }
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

  try {
    await orders.insertOne(order);
  } catch (err) {
    if (err.code === 11000) {
      const dup = await orders.findOne({ id: checkout.orderId });
      if (dup) return { order: dup, created: false };
    }
    throw err;
  }

  await checkouts.updateOne({ razorpayOrderId: checkout.razorpayOrderId }, { $set: { status: 'paid', paidAt: new Date() } });
  await sendOrderEmails(order, warnings);
  return { order, created: true };
}
