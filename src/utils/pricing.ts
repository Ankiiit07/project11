// One place that prices a cart. Checkout uses it to show the total, and the
// server (netlify/functions/create-order.mjs) uses the same code to decide what
// Razorpay charges, so the two can never disagree and nobody can change a price
// from the browser.
import { getProductById } from '../data/products.ts';
import { calculateShipping, getShippingOptions, isValidPincode, type ShippingMethod } from './shippingCalculator.ts';

/** Discount codes and their percentage off the item subtotal (not shipping). */
export const DISCOUNT_CODES: Record<string, number> = {
  WELCOME10: 10,
  SAVE10: 10,
  FIRST10: 10,
};

export const MAX_QUANTITY = 50;

export interface CartLine {
  id: string;
  quantity: number;
  type?: 'single' | 'subscription';
}

export interface PricedLine {
  id: string;
  name: string;
  image: string;
  quantity: number;
  price: number;
  type: 'single' | 'subscription';
  preOrder: boolean;
}

export interface Quote {
  items: PricedLine[];
  subtotal: number;
  discount: number;
  discountCode: string;
  shipping: number;
  shippingMethod: ShippingMethod;
  tax: number;
  total: number;
}

export class PricingError extends Error {}

const round2 = (n: number) => Math.round(n * 100) / 100;

export function normalizeDiscountCode(code: string | undefined | null): string {
  const c = String(code || '').trim().toUpperCase();
  return c in DISCOUNT_CODES ? c : '';
}

/**
 * Price a cart from the product catalogue. Unknown products, bad quantities and an
 * invalid PIN code throw a PricingError with a message the customer can act on.
 */
export function priceCart(
  lines: CartLine[],
  { discountCode, shippingMethod = 'standard', pincode }: { discountCode?: string; shippingMethod?: string; pincode: string }
): Quote {
  if (!Array.isArray(lines) || lines.length === 0) throw new PricingError('Your cart is empty');
  if (!isValidPincode(String(pincode || ''))) throw new PricingError('Please enter a valid 6-digit PIN code');

  // The same product added twice (e.g. once as a subscription) is priced per line.
  const items: PricedLine[] = lines.map((line) => {
    const product = getProductById(String(line?.id || ''));
    if (!product) throw new PricingError('An item in your cart is no longer available. Please remove it and try again.');
    if (!product.inStock && !product.isPreOrder) throw new PricingError(`${product.name} is out of stock`);
    const quantity = Math.round(Number(line.quantity));
    if (!Number.isFinite(quantity) || quantity < 1 || quantity > MAX_QUANTITY) {
      throw new PricingError(`Please choose between 1 and ${MAX_QUANTITY} of ${product.name}`);
    }
    return {
      id: product.id,
      name: product.name,
      image: product.image,
      quantity,
      price: product.price,
      type: line.type === 'subscription' ? 'subscription' : 'single',
      preOrder: Boolean(product.isPreOrder),
    };
  });

  const subtotal = round2(items.reduce((sum, i) => sum + i.price * i.quantity, 0));
  const code = normalizeDiscountCode(discountCode);
  const discount = code ? round2((subtotal * DISCOUNT_CODES[code]) / 100) : 0;

  const weights = items.map((i) => ({ weight: getProductById(i.id)!.weight, quantity: i.quantity, price: i.price }));
  const base = calculateShipping(weights, subtotal).shippingCharge;
  const options = getShippingOptions(String(pincode), subtotal, base);
  const option = options.find((o) => o.id === shippingMethod) || options[0];

  return {
    items,
    subtotal,
    discount,
    discountCode: code,
    shipping: option.charge,
    shippingMethod: option.id,
    tax: 0,
    total: round2(subtotal - discount + option.charge),
  };
}
