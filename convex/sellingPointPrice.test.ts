import { describe, expect, it } from "vitest";
import { convexTest } from "convex-test";
import { api } from "./_generated/api";
import schema from "./schema";
import type { Id } from "./_generated/dataModel";
import { modules } from "./tes.setup";

const base = { name: "Bar", code: "BAR", currency: "TZS" } as const;

async function setup() {
  const t = convexTest(schema, modules);
  const ids = await t.run(async (ctx) => {
    const now = new Date().toISOString();
    const tenantId = await ctx.db.insert("tenants", { name: "Bar", code: "BAR", isActive: true, createdByToken: "t", createdAt: now });
    const boss = await ctx.db.insert("users", { name: "Boss", username: "boss", role: "super_admin", isActive: true });
    const waiter = await ctx.db.insert("users", { name: "juma", username: "juma", role: "waiter", tenantId, isActive: true, staffCode: "W01" });
    const bia = await ctx.db.insert("products", { tenantId, itemCode: "P1", name: "Bia", sellingPrice: 2000, openingQty: 10, currentQty: 10, isActive: true });
    return { tenantId, boss, waiter, bia };
  });
  const as = (id: Id<"users">, n: number) => t.withIdentity({ subject: id, tokenIdentifier: `x|${n}` });
  const asBoss = as(ids.boss, 1);
  await asBoss.mutation(api.tenants.update, { tenantId: ids.tenantId, ...base, waiterEnabled: true, waitressEnabled: true });
  return { t, ...ids, asBoss, asWaiter: as(ids.waiter, 2) };
}

const orders = async (t: Awaited<ReturnType<typeof setup>>["t"]) => t.run(async (ctx) => ctx.db.query("waiterOrders").collect());

describe("Selling Point: change the sale price (special permission per business)", () => {
  it("is OFF by default: the product price is used and a typed different price is refused", async () => {
    const { t, tenantId, asBoss, asWaiter, bia } = await setup();
    expect((await asBoss.query(api.tenants.getEditable, { tenantId }))?.sellingPointPriceChangeEnabled).toBe(false);
    await expect(asWaiter.mutation(api.waiterOrders.submit, { clientKey: "key-price-0001", mode: "send", lines: [{ productId: bia, qty: 1, unitPrice: 1500 }] })).rejects.toThrow(/haijaruhusiwa kubadilisha bei/);
    expect(await orders(t)).toHaveLength(0);
    // The product's own price (or no price at all) is always fine.
    await asWaiter.mutation(api.waiterOrders.submit, { clientKey: "key-price-0002", mode: "send", lines: [{ productId: bia, qty: 1, unitPrice: 2000 }] });
    expect((await orders(t))[0].lines[0].unitPrice).toBe(2000);
  });

  it("only a Super Admin switches it on; then the typed price is sold, billed and totalled, and the product price in Stock stays unchanged", async () => {
    const { t, tenantId, asBoss, asWaiter, bia } = await setup();
    await expect(asWaiter.mutation(api.tenants.update, { tenantId, ...base, sellingPointPriceChangeEnabled: true })).rejects.toThrow();
    await asBoss.mutation(api.tenants.update, { tenantId, ...base, sellingPointPriceChangeEnabled: true });
    expect((await asBoss.query(api.tenants.getEditable, { tenantId }))?.sellingPointPriceChangeEnabled).toBe(true);
    await asWaiter.mutation(api.waiterOrders.submit, { clientKey: "key-price-0003", mode: "send", lines: [{ productId: bia, qty: 2, unitPrice: 1500 }] });
    const [o] = await orders(t);
    expect(o.lines[0]).toMatchObject({ unitPrice: 1500, lineTotal: 3000 });
    expect(o.total).toBe(3000);
    expect((await t.run(async (ctx) => ctx.db.get("products", bia)))?.sellingPrice).toBe(2000);
    await expect(asWaiter.mutation(api.waiterOrders.submit, { clientKey: "key-price-0004", mode: "send", lines: [{ productId: bia, qty: 1, unitPrice: -5 }] })).rejects.toThrow(/si sahihi/);
  });

  it("saving other Edit Business details does not reset the permission", async () => {
    const { tenantId, asBoss } = await setup();
    await asBoss.mutation(api.tenants.update, { tenantId, ...base, sellingPointPriceChangeEnabled: true });
    await asBoss.mutation(api.tenants.update, { tenantId, ...base, name: "Bar 2" });
    expect((await asBoss.query(api.tenants.getEditable, { tenantId }))?.sellingPointPriceChangeEnabled).toBe(true);
    await asBoss.mutation(api.tenants.update, { tenantId, ...base, sellingPointPriceChangeEnabled: false });
    expect((await asBoss.query(api.tenants.getEditable, { tenantId }))?.sellingPointPriceChangeEnabled).toBe(false);
  });
});
