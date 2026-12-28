import React from 'react';
import { Loader2, Lock } from './icons';
import type { PaymentStep } from '../hooks/useRazorpay';

const LABELS: Record<Exclude<PaymentStep, 'idle'>, string> = {
  starting: 'Preparing secure payment…',
  paying: 'Complete payment in the Razorpay window…',
  confirming: 'Confirming your payment…',
};

interface PaymentButtonProps {
  amount: number;
  step: PaymentStep;
  disabled?: boolean;
  onClick: () => void;
}

/** The "Pay ₹X" button with the payment progress inline. */
const PaymentButton: React.FC<PaymentButtonProps> = ({ amount, step, disabled, onClick }) => {
  const busy = step !== 'idle';
  const price = amount.toLocaleString('en-IN', { minimumFractionDigits: amount % 1 ? 2 : 0, maximumFractionDigits: 2 });
  return (
    <div>
      <button
        type="button"
        onClick={onClick}
        disabled={disabled || busy}
        className="w-full h-14 rounded-xl bg-primary text-white font-semibold text-lg flex items-center justify-center gap-2 shadow-lg hover:bg-primary/90 disabled:bg-foreground/30 disabled:shadow-none disabled:cursor-not-allowed"
        data-testid="pay-button"
      >
        {busy ? <Loader2 className="h-5 w-5 animate-spin" /> : <Lock className="h-5 w-5" />}
        {busy ? LABELS[step] : `Pay ₹${price}`}
      </button>
      <p className="mt-2 text-center text-xs text-foreground/60">UPI, cards, net banking and wallets · Secured by Razorpay</p>
    </div>
  );
};

export default PaymentButton;
