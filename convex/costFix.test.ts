import { describe, expect, it } from "vitest";
import { convexTest } from "convex-test";
import { api } from "./_generated/api";
import schema from "./schema";
import { modules } from "./tes.setup";

async function setup() {
  const t = convexTest(schema, modules);
  const ids = await t.run(async (ctx) => {
    const now = new Date().toISOString();
    const tenantId = await ctx.db.insert("tenants", { name: "Duka", code: "D", isActive: true, createdByToken: "t", createdAt: now });
    const boss = await ctx.db.insert("users", { name: "Boss", username: "boss", role: "super_admin", tenantId, isActive: true });
    const productId = await ctx.db.insert("products", { tenantId, itemCode: "A1", name: "Waya roll", sellingPrice: 2000, openingQty: 5, currentQty: 5, weightedAvgCost: 100000, lastPurchaseCost: 100000, isActive: true });
    const negative = await ctx.db.insert("products", { tenantId, itemCode: "B1", name: "Switch", sellingPrice: 3000, openingQty: 0, currentQty: -2, weightedAvgCost: 50000, isActive: true });
    return { boss, productId, negative };
  });
  return { t, ...ids, me: t.withIdentity({ subject: ids.boss, tokenIdentifier: "x|1" }) };
}
const rows = [{ name: "Waya roll", itemCode: "A1", buyingPrice: 1000 }, { name: "Switch", itemCode: "B1", buyingPrice: 500 }];

describe("correct a wrong buying price of existing items from Excel", () => {
  it("changes only the cost, keeps quantity, and keeps the ledger in step", async () => {
    const { t, me, productId, negative } = await setup();
    const res = await me.mutation(api.products.importBatch, { rows, dryRun: false, updateExisting: true, updateCosts: true });
    expect(res.costsFixed).toBe(2);
    const a = await t.run((ctx) => ctx.db.get("products", productId));
    const b = await t.run((ctx) => ctx.db.get("products", negative));
    expect(a?.weightedAvgCost).toBe(1000); expect(a?.lastPurchaseCost).toBe(1000); expect(a?.currentQty).toBe(5);
    expect(b?.weightedAvgCost).toBe(500); expect(b?.currentQty).toBe(-2);
    const entries = await t.run((ctx) => ctx.db.query("journalEntries").collect());
    const fix = entries.filter((e) => e.sourceType === "cost_fix");
    expect(fix).toHaveLength(1);
    expect(fix[0].totalDebit).toBe(495000); // 5 on hand x (100000 - 1000); the minus item adds nothing
    expect(fix[0].totalCredit).toBe(495000);
  });

  it("the preview shows the change but saves nothing, and without the option costs are untouched", async () => {
    const { t, me, productId } = await setup();
    const dry = await me.mutation(api.products.importBatch, { rows, dryRun: true, updateExisting: true, updateCosts: true });
    expect(dry.results[0].message).toContain("100000 -> 1000");
    expect((await t.run((ctx) => ctx.db.get("products", productId)))?.weightedAvgCost).toBe(100000);
    const off = await me.mutation(api.products.importBatch, { rows, dryRun: false, updateExisting: true });
    expect(off.costsFixed).toBe(0);
    expect((await t.run((ctx) => ctx.db.get("products", productId)))?.weightedAvgCost).toBe(100000);
  });
});
