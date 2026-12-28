// Loads Razorpay's checkout window and opens it for an order created on our server.
import type { RazorpayOptions, RazorpayResponse } from '../types/razorpay';

let scriptPromise: Promise<void> | null = null;

export function loadRazorpay(): Promise<void> {
  if (window.Razorpay) return Promise.resolve();
  scriptPromise ||= new Promise<void>((resolve, reject) => {
    const script = document.createElement('script');
    script.src = 'https://checkout.razorpay.com/v1/checkout.js';
    script.async = true;
    const timer = setTimeout(() => fail(), 15000);
    const fail = () => {
      clearTimeout(timer);
      script.remove();
      scriptPromise = null; // allow a retry
      reject(new Error('The payment window could not load. Please check your connection and try again.'));
    };
    script.onload = () => {
      clearTimeout(timer);
      resolve();
    };
    script.onerror = fail;
    document.head.appendChild(script);
  });
  return scriptPromise;
}

export class PaymentCancelled extends Error {
  constructor() {
    super('Payment was cancelled. Your cart is saved, so you can try again anytime.');
  }
}

/**
 * Opens the payment window. Resolves with Razorpay's signed response once the
 * customer has paid, rejects with PaymentCancelled if they close it.
 */
export async function openRazorpay(options: Omit<RazorpayOptions, 'handler' | 'modal'>): Promise<RazorpayResponse> {
  await loadRazorpay();
  return new Promise((resolve, reject) => {
    const rzp = new window.Razorpay({
      ...options,
      handler: resolve,
      modal: { ondismiss: () => reject(new PaymentCancelled()), confirm_close: true },
      retry: { enabled: true, max_count: 3 },
      theme: { color: '#8B7355' },
    });
    // A failed attempt keeps the window open so the customer can try another method.
    rzp.on('payment.failed', (r: { error?: { description?: string } }) =>
      console.warn('Razorpay payment attempt failed:', r.error?.description)
    );
    rzp.open();
  });
}
