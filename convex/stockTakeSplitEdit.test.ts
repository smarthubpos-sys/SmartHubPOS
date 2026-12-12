import { describe, expect, it } from "vitest";
import { convexTest } from "convex-test";
import { api } from "./_generated/api";
import schema from "./schema";
import type { Id } from "./_generated/dataModel";
import { modules } from "./tes.setup";
import { lastCostOf } from "./costing";
import { splitQty, splitShortage } from "./shortageSplit";

const base = { name: "Bar", code: "BAR", currency: "TZS" } as const;
const day = new Date(Date.now() + 3 * 3600000).toISOString().slice(0, 10);

async function setup() {
  const t = convexTest(schema, modules);
  const ids = await t.run(async (ctx) => {
    const now = new Date().toISOString();
    const tenantId = await ctx.db.insert("tenants", { name: "Bar", code: "BAR", isActive: true, createdByToken: "t", createdAt: now });
    const user = (username: string, role: string, extra: object = {}) => ctx.db.insert("users", { name: username, username, role, tenantId, isActive: true, ...extra });
    const boss = await ctx.db.insert("users", { name: "Boss", username: "boss", role: "super_admin", isActive: true });
    const taker = await user("taker", "manager", { extraPermissions: ["stock.view", "stock.adjust", "waiterOrders.manage"] });
    const w1 = await user("juma", "waiter", { staffCode: "W01" });
    const w2 = await user("neema", "waiter", { staffCode: "W02" });
    const w3 = await user("asha", "waiter", { staffCode: "W03" });
    const group = await ctx.db.insert("productGroups", { tenantId, code: "DR", name: "Vinywaji", isActive: true });
    // registered (old) average 1500, but the newest purchase cost 2200
    const bia = await ctx.db.insert("products", { tenantId, itemCode: "P1", name: "Bia", groupId: group, sellingPrice: 3000, openingQty: 10, currentQty: 10, weightedAvgCost: 1500, lastPurchaseCost: 2200, isActive: true });
    const soda = await ctx.db.insert("products", { tenantId, itemCode: "P2", name: "Soda", groupId: group, sellingPrice: 1000, openingQty: 10, currentQty: 10, weightedAvgCost: 600, isActive: true });
    return { tenantId, boss, taker, w1, w2, w3, bia, soda };
  });
  const as = (id: Id<"users">, n: number) => t.withIdentity({ subject: id, tokenIdentifier: `x|${n}` });
  await as(ids.boss, 1).mutation(api.tenants.update, { tenantId: ids.tenantId, ...base, waiterEnabled: true, waitressEnabled: true });
  const qty = async (id: Id<"products">) => (await t.run(async (ctx) => ctx.db.get("products", id)))!.currentQty;
  const orders = async () => await t.run(async (ctx) => ctx.db.query("waiterOrders").collect());
  return { t, ...ids, asTaker: as(ids.taker, 2), qty, orders };
}

describe("last cost is the cost used for sales and stock value", () => {
  it("prefers the last purchase cost, falls back to the average, then 0", () => {
    expect(lastCostOf({ weightedAvgCost: 1500, lastPurchaseCost: 2200 })).toBe(2200);
    expect(lastCostOf({ weightedAvgCost: 1500 })).toBe(1500);
    expect(lastCostOf({ weightedAvgCost: 0, lastPurchaseCost: 900 })).toBe(900);
    expect(lastCostOf({ weightedAvgCost: 1500, lastPurchaseCost: 0 })).toBe(1500);
    expect(lastCostOf(undefined)).toBe(0);
  });

  it("a stock correction is valued at the last cost, not the old average", async () => {
    const s = await setup();
    await s.asTaker.mutation(api.inventory.stockTake, { adjustmentDate: day, reason: "Hesabu", lines: [{ productId: s.bia, counted: 8 }] });
    const moves = await s.t.run(async (ctx) => ctx.db.query("stockMovements").collect());
    const adj = moves.filter((m) => m.movementType === "adjustment");
    expect(adj).toHaveLength(1);
    expect(adj[0].unitCost).toBe(2200);
  });
});

describe("sharing a shortage", () => {
  it("shares whole units without fractions and the parts always add up", () => {
    expect(splitQty(5, [1, 1])).toEqual([3, 2]);
    expect(splitQty(5, [1, 1], 1)).toEqual([2, 3]); // the extra unit rotates between lines
    expect(splitQty(7, [1, 1, 1]).reduce((a, b) => a + b, 0)).toBe(7);
    expect(splitQty(10, [3, 1])).toEqual([8, 2]); // 7.5 / 2.5 -> largest remainder rule
    expect(splitQty(1, [1, 1, 1]).reduce((a, b) => a + b, 0)).toBe(1);
    const half = splitQty(2.5, [1, 1]);
    expect(half[0] + half[1]).toBeCloseTo(2.5, 8);
    expect(splitShortage([4, 3], [1, 1])).toEqual([[2, 2], [1, 2]]);
    expect(() => splitQty(3, [1, 0])).toThrow();
  });

  it("sells the shortage to 3 people at the selling price, one order each, and takes the stock out once", async () => {
    const s = await setup();
    const r = await s.asTaker.mutation(api.inventory.stockTake, {
      adjustmentDate: day, reason: "Mwisho wa mwezi", lines: [{ productId: s.bia, counted: 4 }],
      sellShortageSplit: [{ userId: s.w1 }, { userId: s.w2 }, { userId: s.w3 }],
    });
    expect(await s.qty(s.bia)).toBe(4); // 10 -> 4, taken out exactly once (6 missing)
    expect(r.sales).toHaveLength(3);
    expect(r.soldTotal).toBe(18000); // 6 x 3,000 selling price
    const orders = await s.orders();
    expect(orders).toHaveLength(3);
    expect(orders.map((o) => o.lines.reduce((n, l) => n + l.qty, 0)).sort()).toEqual([2, 2, 2]);
    expect(orders.every((o) => o.stockTakeRef === r.reference && o.status === "pending" && o.stockDeducted === true)).toBe(true);
    expect(new Set(orders.map((o) => o.invoiceNo)).size).toBe(3);
  });

  it("shares by the parts given (3 : 1) and refuses a person twice or a zero part", async () => {
    const s = await setup();
    const r = await s.asTaker.mutation(api.inventory.stockTake, {
      adjustmentDate: day, reason: "x", lines: [{ productId: s.bia, counted: 6 }], sellShortageSplit: [{ userId: s.w1, weight: 3 }, { userId: s.w2, weight: 1 }],
    });
    expect(r.sales.map((x) => x.total)).toEqual([9000, 3000]);
    await expect(s.asTaker.mutation(api.inventory.stockTake, { adjustmentDate: day, reason: "y", lines: [{ productId: s.soda, counted: 5 }], sellShortageSplit: [{ userId: s.w1 }, { userId: s.w1 }] })).rejects.toThrow();
    await expect(s.asTaker.mutation(api.inventory.stockTake, { adjustmentDate: day, reason: "y", lines: [{ productId: s.soda, counted: 5 }], sellShortageSplit: [{ userId: s.w1, weight: 0 }, { userId: s.w2 }] })).rejects.toThrow();
    expect(await s.qty(s.soda)).toBe(10);
  });

  it("one person still works with the old argument", async () => {
    const s = await setup();
    const r = await s.asTaker.mutation(api.inventory.stockTake, { adjustmentDate: day, reason: "x", lines: [{ productId: s.bia, counted: 8 }], sellShortageTo: s.w1 });
    expect(r.soldTotal).toBe(6000);
    expect(await s.orders()).toHaveLength(1);
  });
});

describe("editing a saved stock take", () => {
  it("changes the counts of a normal take and keeps the stock and history right", async () => {
    const s = await setup();
    const r = await s.asTaker.mutation(api.inventory.stockTake, { adjustmentDate: day, reason: "Hesabu", lines: [{ productId: s.bia, counted: 8 }, { productId: s.soda, counted: 12 }] });
    expect(await s.qty(s.bia)).toBe(8);
    const detail = await s.asTaker.query(api.inventory.stockTakeDetail, { reference: r.reference });
    expect(detail.lines.find((l) => l.productId === s.bia)?.counted).toBe(8);
    expect(detail.restore.find((x) => x.productId === s.bia)?.add).toBe(2); // system before the take = 8 + 2
    const e = await s.asTaker.mutation(api.inventory.editStockTake, { reference: r.reference, adjustmentDate: day, reason: "Hesabu (imesahihishwa)", lines: [{ productId: s.bia, counted: 6 }] });
    expect(e.reference).toBe(r.reference);
    expect(await s.qty(s.bia)).toBe(6);
    expect(await s.qty(s.soda)).toBe(10); // dropped from the take: back to the system quantity
    const adj = await s.t.run(async (ctx) => ctx.db.query("stockAdjustments").collect());
    expect(adj.filter((x) => x.status === "approved")).toHaveLength(1);
    expect(adj.filter((x) => x.status === "approved")[0].qtyAfter).toBe(6);
    expect(adj.filter((x) => x.status === "reversed").length).toBe(2);
    const list = await s.asTaker.query(api.inventory.stockTakeList, { startDate: day, endDate: day });
    expect(list).toHaveLength(1);
    expect(list[0].reason).toBe("Hesabu (imesahihishwa)");
  });

  it("re-shares a sold shortage: old orders go back to stock, new ones are made for the new people", async () => {
    const s = await setup();
    const r = await s.asTaker.mutation(api.inventory.stockTake, { adjustmentDate: day, reason: "Hesabu", lines: [{ productId: s.bia, counted: 4 }], sellShortageSplit: [{ userId: s.w1 }, { userId: s.w2 }] });
    expect(await s.qty(s.bia)).toBe(4);
    const detail = await s.asTaker.query(api.inventory.stockTakeDetail, { reference: r.reference });
    expect(detail.lines.find((l) => l.productId === s.bia)?.counted).toBe(4);
    expect(detail.restore.find((x) => x.productId === s.bia)?.add).toBe(6);
    expect(detail.shares).toHaveLength(2);
    const e = await s.asTaker.mutation(api.inventory.editStockTake, { reference: r.reference, adjustmentDate: day, reason: "Hesabu", lines: [{ productId: s.bia, counted: 7 }], sellShortageSplit: [{ userId: s.w2 }, { userId: s.w3 }] });
    expect(await s.qty(s.bia)).toBe(7); // 3 missing, taken out exactly once
    expect(e.soldTotal).toBe(9000);
    const orders = await s.orders();
    expect(orders).toHaveLength(2);
    expect(new Set(orders.map((o) => o.waiterId))).toEqual(new Set([s.w2, s.w3]));
    const moves = await s.t.run(async (ctx) => ctx.db.query("stockMovements").collect());
    expect(moves.filter((m) => m.referenceType === "waiterOrder" && m.movementType === "waiter_order").reduce((n, m) => n + m.qtyOut, 0)).toBe(3);
  });

  it("is refused, changing nothing, once a cashier has received money for the shortage", async () => {
    const s = await setup();
    const r = await s.asTaker.mutation(api.inventory.stockTake, { adjustmentDate: day, reason: "Hesabu", lines: [{ productId: s.bia, counted: 8 }], sellShortageTo: s.w1 });
    const [order] = await s.orders();
    await s.t.run(async (ctx) => { await ctx.db.patch("waiterOrders", order._id, { paidAmount: 1000 }); });
    const detail = await s.asTaker.query(api.inventory.stockTakeDetail, { reference: r.reference });
    expect(detail.shares[0].locked).toBe(true);
    await expect(s.asTaker.mutation(api.inventory.editStockTake, { reference: r.reference, adjustmentDate: day, reason: "x", lines: [{ productId: s.bia, counted: 5 }] })).rejects.toThrow();
    expect(await s.qty(s.bia)).toBe(8);
    expect(await s.orders()).toHaveLength(1);
  });

  it("cannot change the date, or edit a take that does not exist", async () => {
    const s = await setup();
    const r = await s.asTaker.mutation(api.inventory.stockTake, { adjustmentDate: day, reason: "Hesabu", lines: [{ productId: s.bia, counted: 8 }] });
    await expect(s.asTaker.mutation(api.inventory.editStockTake, { reference: r.reference, adjustmentDate: "2020-01-01", reason: "x", lines: [{ productId: s.bia, counted: 5 }] })).rejects.toThrow();
    await expect(s.asTaker.mutation(api.inventory.editStockTake, { reference: "ST-20200101-ZZZZ", adjustmentDate: "2020-01-01", reason: "x", lines: [{ productId: s.bia, counted: 5 }] })).rejects.toThrow();
    expect(await s.qty(s.bia)).toBe(8);
  });
});
