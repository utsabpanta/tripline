export interface LineItem {
  sku: string;
  /** Price of one unit, in cents. */
  unitPrice: number;
  quantity: number;
}

/** Orders at or above this many dollars ship free. */
export const FREE_SHIPPING_THRESHOLD = 50;

/** Sum of unit price times quantity, in cents. Lines with no quantity are ignored. */
export function subtotal(items: LineItem[]): number {
  let total = 0;
  for (const item of items) {
    if (item.quantity <= 0) continue;
    total += item.unitPrice * item.quantity;
  }
  return total;
}

/**
 * The discount a code is worth on an amount, in cents.
 * WELCOME5 takes $5 off. SAVE10 takes 10% off orders of $100 or more.
 */
export function discount(amount: number, code?: string): number {
  if (!code) return 0;
  const normalized = code.trim().toUpperCase();
  if (normalized === "WELCOME5") return Math.min(500, amount);
  if (normalized === "SAVE10" && amount >= 10000) return Math.round(amount * 0.1);
  return 0;
}

/** Shipping in cents: free from $50, otherwise $5.99 in the US and $14.99 elsewhere. */
export function shipping(amount: number, country: string): number {
  if (amount >= FREE_SHIPPING_THRESHOLD * 100) return 0;
  return country === "US" ? 599 : 1499;
}

/** What the customer pays, in cents. */
export function total(items: LineItem[], country: string, code?: string): number {
  const sub = subtotal(items);
  const afterDiscount = sub - discount(sub, code);
  const result = afterDiscount + shipping(afterDiscount, country);
  return result < 0 ? 0 : result;
}
