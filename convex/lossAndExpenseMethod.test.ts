import { describe, expect, it } from "vitest";
import { convexTest } from "convex-test";
import { api } from "./_generated/api";
import schema from "./schema";
import type { Id } from "./_generated/dataModel";
import { modules } from "./tes.setup";
import { methodBalances } from "./reportCore";

const day = new Date(Date.now() + 3 * 3600000).toISOString().slice(0, 10);

async function setup() {
  const t = convexTest(schema, modules);
  const ids = await t.run(async (ctx) => {
    const tenantId = await ctx.db.insert("tenants", { name: "Bar", code: "BAR", isActive: true, createdByToken: "t", createdAt: day });
    const user = (username: string, role: string) => ctx.db.insert("users", { name: username, username, role, tenantId, isActive: true, ...(role === "admin" ? { extraPermissions: ["stock.view", "stock.adjust", "waiterOrders.manage", "accounts.manage", "accounts.view", "accounts.reports.view"] } : {}) });
    const boss = await ctx.db.insert("users", { name: "Boss", username: "boss", role: "super_admin", isActive: true });
    const admin = await user("admin", "admin");
    const w1 = await user("juma", "waiter");
    const w2 = await user("neema", "waiter");
    const product = (itemCode: string, price: number) => ctx.db.insert("products", { tenantId, itemCode, name: itemCode, sellingPrice: price, openingQty: 20, currentQty: 20, weightedAvgCost: price / 2, isActive: true });
    return { tenantId, boss, admin, w1, w2, bia: await product("BIA", 1000), soda: await product("SODA", 500) };
  });
  const as = (id: Id<"users">, n: number) => t.withIdentity({ subject: id, tokenIdentifier: `x|${n}` });
  await as(ids.boss, 1).mutation(api.tenants.update, { tenantId: ids.tenantId, name: "Bar", code: "BAR", currency: "TZS", waiterEnabled: true, waitressEnabled: true });
  const orders = async () => await t.run(async (ctx) => ctx.db.query("waiterOrders").collect());
  const qty = async (id: Id<"products">) => (await t.run(async (ctx) => ctx.db.get("products", id)))!.currentQty;
  return { t, ...ids, asAdmin: as(ids.admin, 2), orders, qty };
}
// bia: 10 missing = 10,000; soda: 10 extra = 5,000 (listed AFTER the shortage)
const counts = (s: Awaited<ReturnType<typeof setup>>) => [{ productId: s.bia, counted: 10 }, { productId: s.soda, counted: 30 }];

describe("shortage less the extra items, with typed amounts", () => {
  it("charges 10,000 - 5,000 = 5,000, exactly as typed per person, and keeps the stock right", async () => {
    const s = await setup();
    const r = await s.asAdmin.mutation(api.inventory.stockTake, { adjustmentDate: day, reason: "Hesabu", lines: counts(s), offsetOverage: true, sellShortageSplit: [{ userId: s.w1, amount: 3500 }, { userId: s.w2, amount: 1500 }] });
    expect(r.soldTotal).toBe(5000);
    expect(r.sales.map((x) => x.total)).toEqual([3500, 1500]);
    expect(await s.qty(s.bia)).toBe(10);
    expect(await s.qty(s.soda)).toBe(30);
    for (const o of await s.orders()) expect(o.lines.reduce((n, l) => n + l.lineTotal, 0)).toBe(o.total);
    const d = await s.asAdmin.query(api.inventory.stockTakeDetail, { reference: r.reference });
    expect([d.offsetOverage, d.hasOverage]).toEqual([true, true]);
    // editing with equal parts gives the same total again, never doubled
    const e = await s.asAdmin.mutation(api.inventory.editStockTake, { reference: r.reference, adjustmentDate: day, reason: "Hesabu", lines: counts(s), offsetOverage: true, sellShortageSplit: [{ userId: s.w1 }, { userId: s.w2 }] });
    expect(e.sales.map((x) => x.total)).toEqual([2500, 2500]);
    expect(await s.qty(s.bia)).toBe(10);
  });

  it("refuses amounts that do not add up, and saves nothing", async () => {
    const s = await setup();
    await expect(s.asAdmin.mutation(api.inventory.stockTake, { adjustmentDate: day, reason: "Hesabu", lines: counts(s), offsetOverage: true, sellShortageSplit: [{ userId: s.w1, amount: 3000 }, { userId: s.w2, amount: 1000 }] })).rejects.toThrow(/sawa na deni/);
    expect(await s.qty(s.bia)).toBe(20);
  });

  it("charges nobody when the extra items cover the whole shortage", async () => {
    const s = await setup();
    const r = await s.asAdmin.mutation(api.inventory.stockTake, { adjustmentDate: day, reason: "Hesabu", lines: [{ productId: s.bia, counted: 18 }, { productId: s.soda, counted: 30 }], offsetOverage: true, sellShortageTo: s.w1 });
    expect(r.soldTotal).toBe(0);
    expect(await s.orders()).toHaveLength(0);
    expect(await s.qty(s.bia)).toBe(18);
  });
});

describe("expenses by payment method", () => {
  it("shows 20,000 received by bank, 5,000 spent, 15,000 left", async () => {
    const s = await setup();
    const body = { vendor: "Luku", category: "electricity", billDate: day, dueDate: day, amount: 5000 };
    await s.asAdmin.mutation(api.bills.create, { ...body, paidMethod: "bank" });
    await s.asAdmin.mutation(api.bills.create, { ...body, vendor: "Maji" }); // not paid: not taken off
    const bills = await s.asAdmin.query(api.bills.list, {});
    expect(bills.map((b) => [b.status, b.paidWith]).sort()).toEqual([["paid", ["bank"]], ["unpaid", []]]);
    const r = await s.asAdmin.query(api.periodReport.staffSales, { from: day, to: day });
    expect(r.paidOut.map((p) => [p.method, p.amount])).toEqual([["bank", 5000]]);
    expect(methodBalances([{ method: "bank", amount: 20000 }], r.paidOut)).toEqual([{ method: "bank", received: 20000, paid: 5000, left: 15000 }]);
  });
});
