import { describe, expect, it } from "vitest";
import { convexTest } from "convex-test";
import { api } from "./_generated/api";
import schema from "./schema";
import { modules } from "./tes.setup";

const eat = (offsetDays = 0) => new Date(Date.now() + 3 * 3_600_000 + offsetDays * 86_400_000).toISOString().slice(0, 10);

async function setup(withPayments: boolean) {
  const t = convexTest(schema, modules);
  const ids = await t.run(async (ctx) => {
    const now = new Date().toISOString();
    const tenantId = await ctx.db.insert("tenants", { name: "Bar", code: "BAR", isActive: true, createdByToken: "t", createdAt: now });
    const boss = await ctx.db.insert("users", { name: "Boss", username: "boss", role: "manager", tenantId, isActive: true });
    const clientId = await ctx.db.insert("clients", { tenantId, code: "C1", name: "Walk-in", openingBalance: 0, creditPolicy: "allow", isActive: true });
    const mpesa = await ctx.db.insert("paymentMethods", { tenantId, name: "M-Pesa 5551", kind: "mobile", isActive: true, sortOrder: 1 });
    const tigo = await ctx.db.insert("paymentMethods", { tenantId, name: "Tigo 7777", kind: "mobile", isActive: true, sortOrder: 2 });
    const crdb = await ctx.db.insert("paymentMethods", { tenantId, name: "CRDB", kind: "bank", isActive: true, sortOrder: 3 });
    if (withPayments) {
      const pay = (amount: number, paymentMethod: string, paymentMethodId?: typeof mpesa, paymentDate = eat(0), voided?: boolean) =>
        ctx.db.insert("customerPayments", { tenantId, paymentDate, clientId, amount, paymentMethod, paymentMethodId, createdBy: boss, voided });
      await pay(5000, "cash");
      await pay(2000, "M-Pesa 5551", mpesa);
      await pay(3000, "Tigo 7777", tigo);
      await pay(4000, "CRDB", crdb);
      await pay(9000, "cash", undefined, eat(0), true); // refunded: not money received
      await pay(8000, "CRDB", crdb, eat(-1)); // yesterday: not today
      await ctx.db.insert("waiterCollections", { tenantId, staffId: boss, staffName: "W", cashierId: boss, cashierName: "Boss", date: eat(0), total: 1500, splits: [{ method: "Cash", amount: 1000 }, { method: "M-Pesa 5551", methodId: mpesa, amount: 500 }], orderIds: [], createdAt: now });
    }
    return { boss };
  });
  return t.withIdentity({ subject: ids.boss, tokenIdentifier: "x|1" });
}

describe("dashboard: money received today is split per payment channel", () => {
  it("shows a card per channel that received money, with the right amounts", async () => {
    const me = await setup(true);
    const m = await me.query(api.dashboard.getMetrics, { date: eat(0) });
    expect(m.todayCash).toBe(15500); // total received today is unchanged
    expect(m.received.total).toBe(15500);
    const by = Object.fromEntries(m.received.channels.map((c) => [c.channel, c]));
    expect(by.cash.amount).toBe(6000); // 5000 payment + 1000 from a waiter; the voided 9000 is not money
    expect(by.bank.amount).toBe(4000); // yesterday's 8000 is not today
    expect(by.mobile.amount).toBe(5500); // 2000 + 3000 + 500 over two different lipa numbers
    expect(by.mobile.methods.map((x) => x.name).sort()).toEqual(["M-Pesa 5551", "Tigo 7777"]);
    expect(by.other).toBeUndefined();
  });

  it("shows no card at all when nothing was received today", async () => {
    const me = await setup(false);
    const m = await me.query(api.dashboard.getMetrics, { date: eat(0) });
    expect(m.received.channels).toEqual([]);
    expect(m.received.total).toBe(0);
  });
});

describe("Stock value ignores stock that went minus", () => {
  it("a product sold below zero (no stock control) is worth 0, not a negative value", async () => {
    const t = convexTest(schema, modules);
    const boss = await t.run(async (ctx) => {
      const now = new Date().toISOString();
      const tenantId = await ctx.db.insert("tenants", { name: "Bar", code: "BAR", isActive: true, createdByToken: "t", createdAt: now });
      const id = await ctx.db.insert("users", { name: "Boss", username: "boss", role: "manager", tenantId, isActive: true });
      const p = (itemCode: string, currentQty: number) => ctx.db.insert("products", { tenantId, itemCode, name: itemCode, sellingPrice: 2000, openingQty: 0, currentQty, weightedAvgCost: 1000, isActive: true } as never);
      await p("A", 10); // 10 x 1000
      await p("B", -4); // sold 4 more than it had: counts as 0
      return id;
    });
    const me = t.withIdentity({ subject: boss, tokenIdentifier: "x|1" });
    const r = await me.query(api.inventory.stockRegisters, { light: true });
    expect(r.totals.stockValue).toBe(10000);
    expect(r.totals.retailValue).toBe(20000);
    const b = r.products.find((x) => x.itemCode === "B")!;
    expect(b.currentQty).toBe(-4); // the real (minus) quantity is still shown
    expect(b.stockValue).toBe(0);
  });
});
