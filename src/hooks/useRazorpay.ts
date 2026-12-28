import { useCallback, useState } from 'react';
import { accountApi, type CheckoutRequest, type Order } from '../services/accountApi';
import { openRazorpay, PaymentCancelled } from '../services/razorpay';

export type PaymentStep = 'idle' | 'starting' | 'paying' | 'confirming';

/**
 * Checkout payment in three steps: the server prices the cart and creates a
 * Razorpay order, the customer pays in Razorpay's window, and the server checks
 * Razorpay's signature and saves the order. Resolves with the saved order.
 */
export function useRazorpayCheckout() {
  const [step, setStep] = useState<PaymentStep>('idle');
  const [error, setError] = useState<string | null>(null);

  const pay = useCallback(async (request: CheckoutRequest): Promise<Order | null> => {
    setError(null);
    try {
      setStep('starting');
      const checkout = await accountApi.startCheckout(request);

      setStep('paying');
      const c = request.customer;
      const proof = await openRazorpay({
        key: checkout.keyId,
        order_id: checkout.razorpayOrderId,
        amount: checkout.amount,
        currency: checkout.currency,
        name: 'Cafe at Once',
        description: `Order ${checkout.orderId}`,
        image: '/coffee-icon.svg',
        prefill: { name: `${c.firstName} ${c.lastName}`.trim(), email: c.email, contact: c.phone },
        notes: { orderId: checkout.orderId },
      });

      setStep('confirming');
      // The payment has gone through. If confirming fails (e.g. the connection drops),
      // Razorpay's webhook still saves the order, so say so instead of "payment failed".
      try {
        return await accountApi.confirmPayment(proof);
      } catch (err) {
        console.error('Could not confirm payment:', err);
        throw new Error(
          `Your payment went through (ID ${proof.razorpay_payment_id}) and your order ${checkout.orderId} is being saved. ` +
            'You will get a confirmation email shortly. Please do not pay again.'
        );
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Payment failed. Please try again.');
      if (!(err instanceof PaymentCancelled)) console.error('Payment error:', err);
      return null;
    } finally {
      setStep('idle');
    }
  }, []);

  return { pay, step, error, clearError: () => setError(null) };
}
