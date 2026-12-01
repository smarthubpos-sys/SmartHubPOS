import { ConvexError } from "convex/values";
import type { Doc } from "./_generated/dataModel";

/**
 * Per-business permission "Badilisha bei kwenye Selling Point" (tenantSettings.sellingPointPriceChangeEnabled).
 * Only a Super Admin can switch it on (Edit Business). A business without a saved value = OFF: waiters and cashiers sell at the product's price only.
 */
export function sellingPointPriceChangeEnabledFor(s: { sellingPointPriceChangeEnabled?: boolean } | null | undefined): boolean {
  return s?.sellingPointPriceChangeEnabled === true;
}

export const PRICE_CHANGE_OFF_MESSAGE = "Biashara hii haijaruhusiwa kubadilisha bei kwenye Selling Point. Wasiliana na Super Admin.";

/**
 * The unit price to sell at. Without a typed price (or with the product's own price) it is the product price.
 * A different price is accepted only when the business has the permission, and must be a real number that is not negative.
 */
export function chosenUnitPrice(product: Pick<Doc<"products">, "sellingPrice" | "name">, typed: number | undefined, allowed: boolean): number {
  if (typed === undefined || Math.abs(typed - product.sellingPrice) < 1e-9) return product.sellingPrice;
  if (!allowed) throw new ConvexError(PRICE_CHANGE_OFF_MESSAGE);
  if (!Number.isFinite(typed) || typed < 0) throw new ConvexError(`Bei ya ${product.name} si sahihi.`);
  return Math.round(typed * 100) / 100;
}
