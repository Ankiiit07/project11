// Shared MongoDB connection for Netlify functions.
// The client is cached at module level so warm function invocations reuse it.

import { MongoClient } from 'mongodb';

let clientPromise = null;
let indexesReady = null;

export async function getDb() {
  const uri = process.env.MONGODB_URI;
  if (!uri) throw new Error('MONGODB_URI is not set');

  if (!clientPromise) {
    // Fail within 5s (Netlify stops functions at 10s) so a database problem shows up
    // as a clear error in the function log instead of a 504 timeout.
    clientPromise = new MongoClient(uri, { maxPoolSize: 5, serverSelectionTimeoutMS: 5000, connectTimeoutMS: 5000 })
      .connect()
      .catch((err) => {
        clientPromise = null; // let the next request retry
        console.error('db: could not connect to MongoDB. Check Atlas → Network Access allows 0.0.0.0/0 and the cluster is running:', err.message);
        throw err;
      });
  }
  const client = await clientPromise;
  const db = client.db(process.env.MONGODB_DB || 'cafe-at-once');

  if (!indexesReady) {
    indexesReady = Promise.all([
      db.collection('orders').createIndex({ id: 1 }, { unique: true }),
      db.collection('orders').createIndex({ 'payment.paymentId': 1 }, { unique: true, sparse: true }),
      db.collection('orders').createIndex({ userId: 1, createdAt: -1 }),
      db.collection('orders').createIndex({ 'customer.email': 1, createdAt: -1 }),
      db.collection('checkouts').createIndex({ razorpayOrderId: 1 }, { unique: true }),
      db.collection('checkouts').createIndex({ createdAt: 1 }, { expireAfterSeconds: 90 * 24 * 60 * 60 }),
      db.collection('reviews').createIndex({ productId: 1, uid: 1 }, { unique: true }),
      db.collection('reviews').createIndex({ id: 1 }, { unique: true }),
      db.collection('reviews').createIndex({ productId: 1, status: 1, createdAt: -1 }),
    ]).catch((err) => {
      indexesReady = null;
      console.warn('db: index creation failed:', err.message);
    });
  }
  await indexesReady;
  return db;
}

/** The database, or null when it can't be reached (the error is logged). For code that can carry on without it. */
export const getDbOrNull = () =>
  getDb().catch((err) => {
    console.error('db: unavailable, continuing without it:', err.message);
    return null;
  });

/** A short, secret-free reason for a database failure, for the health check and logs. */
export function describeDbError(err) {
  const m = `${err?.name || ''} ${err?.message || ''}`;
  if (/MONGODB_URI is not set/.test(m)) return 'MONGODB_URI is not set in Netlify';
  if (/bad auth|Authentication failed|auth.*failed/i.test(m)) return 'wrong database username or password in MONGODB_URI';
  if (/ENOTFOUND|querySrv|EREFUSED|getaddrinfo/i.test(m)) return 'cluster address not found: the cluster was deleted or MONGODB_URI is wrong';
  if (/whitelist|not allowed|IP address/i.test(m)) return 'Atlas Network Access does not allow Netlify (add 0.0.0.0/0)';
  if (/closed|ECONNREFUSED|ECONNRESET|tlsv1 alert|SSL routines|socket hang up/i.test(m)) return 'Atlas refused the connection: Network Access does not allow 0.0.0.0/0, or the cluster is paused';
  if (/timed out|ETIMEDOUT/i.test(m)) return 'timed out: the cluster is paused, or Atlas Network Access blocks Netlify';
  // Anything else: the error text with addresses and credentials taken out.
  const safe = String(err?.message || '')
    .replace(/mongodb(\+srv)?:\/\/\S+/gi, '<uri>')
    .replace(/[\w.-]+\.mongodb\.net(:\d+)?/gi, '<host>')
    .replace(/\b\d{1,3}(\.\d{1,3}){3}(:\d+)?\b/g, '<ip>')
    .slice(0, 160);
  return `${err?.name || 'Error'}${safe ? `: ${safe}` : ''}`;
}
