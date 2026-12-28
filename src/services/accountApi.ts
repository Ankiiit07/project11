// Calls to our Netlify functions for accounts and orders. Sends the Firebase ID
// token when someone is signed in so the server knows who is asking.

import { authIfLoading } from '../lib/firebase';
import type { User } from '../types/user';

export interface OrderItem {
  id: string;
  name: string;
  image?: string;
  quantity: number;
  price: number;
  type: 'single' | 'subscription';
}

export interface OrderCustomer {
  firstName: string;
  lastName: string;
  email: string;
  phone: string;
  address: string;
  city: string;
  state: string;
  zipCode: string;
  country: string;
}

export interface Order {
  id: string;
  status: 'placed' | 'processing' | 'shipped' | 'delivered' | 'cancelled';
  customer: OrderCustomer;
  items: OrderItem[];
  subtotal: number;
  discount: number;
  discountCode?: string;
  shipping: number;
  shippingMethod?: string;
  tax: number;
  total: number;
  payment: { method: string; paymentId: string; status: string };
  createdAt: string;
}

export interface AdminOrder extends Order {
  awbCode?: string;
  courierName?: string;
  shipment?: { shipmentId?: number; pickupRequested?: boolean; error?: string | null; attempts?: number };
  statusHistory?: { status: Order['status']; at: string; by: string }[];
}

export interface AdminOrdersResponse {
  orders: AdminOrder[];
  total: number;
  page: number;
  pageSize: number;
  summary: {
    counts: Record<Order['status'], number>;
    totalOrders: number;
    revenue: number;
    todayOrders: number;
    todayRevenue: number;
  };
}

export interface Review {
  id: string;
  productId: string;
  name: string;
  rating: number;
  title: string;
  text: string;
  verifiedPurchase: boolean;
  status: 'published' | 'hidden';
  createdAt: string;
  updatedAt?: string;
}

export interface ReviewSummary {
  count: number;
  average: number;
}

export interface ProductReviewsResponse {
  reviews: Review[];
  summary: ReviewSummary;
  /** Only present when signed in. */
  mine?: Review | null;
  canReview?: boolean;
  isAdmin?: boolean;
}

export class ApiError extends Error {
  constructor(message: string, public status: number) {
    super(message);
  }
}

/** What checkout sends to start a payment. Prices are worked out on the server. */
export interface CheckoutRequest {
  items: { id: string; quantity: number; type: 'single' | 'subscription' }[];
  discountCode?: string;
  shippingMethod: string;
  customer: Omit<OrderCustomer, 'country'> & { country?: string };
}

export interface StartedCheckout {
  razorpayOrderId: string;
  orderId: string;
  amount: number; // paise
  currency: 'INR';
  keyId: string;
  quote: { total: number };
}

/** Razorpay's signed proof of payment, returned to the browser by the payment window. */
export interface PaymentProof {
  razorpay_order_id: string;
  razorpay_payment_id: string;
  razorpay_signature: string;
}

async function call<T>(path: string, init: RequestInit = {}): Promise<T> {
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  // Public calls (e.g. reviews) don't wait for, or pull in, the Firebase SDK; signed-in
  // calls only happen after UserProvider has loaded it
  const token = await (await authIfLoading())?.currentUser?.getIdToken();
  if (token) headers.Authorization = `Bearer ${token}`;

  const res = await fetch(`/.netlify/functions/${path}`, { ...init, headers });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || data.success === false) {
    throw new ApiError(data.error || `Request failed (${res.status})`, res.status);
  }
  return data as T;
}

export const accountApi = {
  getProfile: () => call<{ profile: User }>('profile').then((d) => d.profile),

  updateProfile: (update: Partial<Pick<User, 'name' | 'phone' | 'address'>>) =>
    call<{ profile: User }>('profile', { method: 'PUT', body: JSON.stringify(update) }).then((d) => d.profile),

  startCheckout: (request: CheckoutRequest) =>
    call<StartedCheckout>('create-order', { method: 'POST', body: JSON.stringify(request) }),

  confirmPayment: (proof: PaymentProof) =>
    call<{ order: Order }>('orders', { method: 'POST', body: JSON.stringify(proof) }).then((d) => d.order),

  listOrders: () => call<{ orders: Order[] }>('orders').then((d) => d.orders),

  adminListOrders: (params: { status?: string; q?: string; page?: number }) => {
    const qs = new URLSearchParams();
    if (params.status) qs.set('status', params.status);
    if (params.q) qs.set('q', params.q);
    if (params.page && params.page > 1) qs.set('page', String(params.page));
    return call<AdminOrdersResponse>(`admin-orders${qs.toString() ? `?${qs}` : ''}`);
  },

  adminUpdateOrder: (id: string, update: { status: Order['status']; awbCode?: string }) =>
    call<{ order: AdminOrder }>('admin-orders', { method: 'POST', body: JSON.stringify({ id, ...update }) }).then(
      (d) => d.order
    ),

  adminCreateShipment: (orderId: string) =>
    call<{ order: AdminOrder }>('shiprocket', { method: 'POST', body: JSON.stringify({ orderId }) }).then((d) => d.order),

  // A 200 with a non-JSON body (e.g. the SPA fallback page) parses as {}, so default to no ratings
  getReviewSummaries: () =>
    call<{ summary?: Record<string, ReviewSummary> }>('reviews?summary=1').then((d) => d.summary ?? {}),

  getRecentReviews: () => call<{ reviews: Review[]; summary: ReviewSummary }>('reviews?recent=1'),

  getReviews: (productId: string) =>
    call<ProductReviewsResponse>(`reviews?productId=${encodeURIComponent(productId)}`),

  writeReview: (review: { productId: string; rating: number; title?: string; text: string }) =>
    call<{ review: Review }>('reviews', { method: 'POST', body: JSON.stringify(review) }).then((d) => d.review),

  moderateReview: (id: string, action: 'hide' | 'show') =>
    call<{ review: Review }>('reviews', { method: 'POST', body: JSON.stringify({ id, action }) }).then((d) => d.review),

  getOrder: (id: string) => call<{ order: Order }>(`orders?id=${encodeURIComponent(id)}`).then((d) => d.order),
};
