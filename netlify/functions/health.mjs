// netlify/functions/health.mjs
//
// GET /.netlify/functions/health — is the shop's back end working? Says whether the
// database answers (and if not, why, without any secrets) and whether the payment,
// email and shipping keys are set. Open it in a browser after changing settings.

import { getDb, describeDbError } from '../lib/db.mjs';
import { reply } from '../lib/http.mjs';
import { checkRazorpayKeys } from '../lib/razorpay.mjs';

export const handler = async () => {
  const started = Date.now();
  const razorpayCheck = checkRazorpayKeys();
  let database;
  try {
    const db = await getDb();
    await db.command({ ping: 1 });
    database = { ok: true, ms: Date.now() - started };
  } catch (err) {
    database = { ok: false, ms: Date.now() - started, reason: describeDbError(err) };
  }
  const set = (...names) => names.some((n) => Boolean(process.env[n]));
  const razorpay = await razorpayCheck;
  return reply(database.ok && razorpay.ok ? 200 : 503, {
    success: database.ok && razorpay.ok,
    database,
    razorpay,
    configured: {
      razorpayKeyId: set('RAZORPAY_KEY_ID', 'VITE_RAZORPAY_KEY_ID'),
      razorpaySecret: set('RAZORPAY_SECRET'),
      razorpayWebhookSecret: set('RAZORPAY_WEBHOOK_SECRET'),
      emails: set('RESEND_API_KEY'),
      storeInbox: set('ADMIN_ORDER_EMAIL', 'ADMIN_EMAILS', 'ADMIN_EMAIL'),
      shiprocket: set('SHIPROCKET_EMAIL') && set('SHIPROCKET_PASSWORD'),
      autoShip: process.env.SHIPROCKET_AUTO_SHIP === 'on',
    },
  });
};
