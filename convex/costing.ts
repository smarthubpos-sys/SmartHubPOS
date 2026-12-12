type CostFields = { weightedAvgCost?: number | null; lastPurchaseCost?: number | null };

/**
 * The unit cost used for COST OF SALES and stock valuation: the LAST purchase cost (the newest price the stock was bought at,
 * also editable in Stock > Items > Edit > "Last Cost"), not the old average that was registered when the item was first entered.
 * Only when an item has no last cost at all does it fall back to the weighted average (and then to 0).
 * Sales already made keep the cost they were sold with (costAtSale / the stock movement's unitCost); only new sales use the new rule.
 */
export const lastCostOf = (p: CostFields | null | undefined): number => {
  const last = p?.lastPurchaseCost;
  if (typeof last === "number" && Number.isFinite(last) && last > 0) return last;
  const avg = p?.weightedAvgCost;
  return typeof avg === "number" && Number.isFinite(avg) && avg > 0 ? avg : 0;
};
