import { describe, expect, it } from "vitest";
import { convexTest } from "convex-test";
import { api } from "./_generated/api";
import schema from "./schema";
import type { Id } from "./_generated/dataModel";
import { modules } from "./tes.setup";

/**
 * A cashier who is given "manage accounts" (accounts.manage) works in Accounts without being a manager, and a cashier who is given the
 * sales reports (sales.reports.view) sees every invoice / every waiter's bills in the Invoice Finder - while a plain cashier does not.
 */
const NOW = new Date().toISOString();
const DAY = NOW.slice(0, 10);

async function setup() {
  const t = convexTest(schema, modules);
  const ids = await t.run(async (ctx) => {
    const tenant = await ctx.db.insert("tenants", { name: "Shop", code: "S", isActive: true, createdByToken: "t", createdAt: NOW });
    const mk = (username: string, role: string, extra: Record<string, unknown> = {}) => ctx.db.insert("users", { name: username, username, role, tenantId: tenant, isActive: true, ...extra });
    const manager = await mk("mgr", "manager");
    const cashier = await mk("cash", "cashier");
    const cashierAccounts = await mk("cashacc", "cashier", { extraPermissions: ["accounts.manage"] });
    const staffCashier = await mk("staff", "cashier", { ownDataOnly: true });
    const auditCashier = await mk("audit", "cashier", { ownDataOnly: true, extraPermissions: ["sales.reports.view"] });
    const asha = await mk("Asha", "waitress");
    const juma = await mk("Juma", "waitress");
    const client = await ctx.db.insert("clients", { tenantId: tenant, code: "C1", name: "Hotel Kuu", openingBalance: 0, creditPolicy: "allow", isActive: true });
    const product = await ctx.db.insert("products", { tenantId: tenant, itemCode: "P1", name: "Beer", openingQty: 100, currentQty: 100, sellingPrice: 100, isActive: true });
    const bill = (waiterId: Id<"users">, waiterName: string, invoiceNo: string, sent: boolean) => ctx.db.insert("waiterOrders", {
      tenantId: tenant, customerName: "Meza 1", waiterId, waiterName, status: sent ? "pending" : "placed", paidAmount: 0, lines: [], total: 1000, invoiceNo,
      ...(sent ? { billSentAt: NOW } : {}), createdAt: NOW, updatedAt: NOW,
    } as never);
    await bill(asha, "Asha", "INV-00101", true);   // sent to the cashier
    await bill(juma, "Juma", "INV-00102", false);  // still with the waiter
    return { manager, cashier, cashierAccounts, staffCashier, auditCashier, client, product };
  });
  const as = (id: Id<"users">) => t.withIdentity({ subject: id, tokenIdentifier: `x|${id}` });
  return { t, as, ...ids };
}

describe("cashier with accounts.manage works in Accounts", () => {
  it("a plain cashier is refused, the same cashier with accounts.manage is not", async () => {
    const { as, cashier, cashierAccounts } = await setup();
    await expect(as(cashier).mutation(api.bills.addCategory, { name: "Usafiri wa mizigo" })).rejects.toThrow(/manager permission required/);
    await expect(as(cashierAccounts).mutation(api.bills.addCategory, { name: "Usafiri wa mizigo" })).resolves.toBe("Usafiri wa mizigo");
  });
});

describe("Invoice Finder for a cashier", () => {
  it("staff mode sees only his own invoices; with sales.reports.view he sees every invoice of the business", async () => {
    const { as, manager, staffCashier, auditCashier, client, product } = await setup();
    await as(manager).mutation(api.sales.createInvoice, { clientId: client, invoiceDate: DAY, lines: [{ productId: product, qty: 1, unitPrice: 100 }] });
    expect(await as(staffCashier).query(api.sales.searchInvoices, { invoiceNo: "1" })).toEqual([]);
    expect(await as(auditCashier).query(api.sales.searchInvoices, { invoiceNo: "1" })).toHaveLength(1);
  });

  it("finds a waiter's bills by the waiter's name: a plain cashier the sent ones, the audit cashier every one", async () => {
    const { as, cashier, auditCashier } = await setup();
    expect((await as(cashier).query(api.waiterOrders.searchBillsForFinder, { search: "Asha" })).map((b) => b.invoiceNo)).toEqual(["INV-00101"]);
    expect(await as(cashier).query(api.waiterOrders.searchBillsForFinder, { search: "Juma" })).toEqual([]);
    expect((await as(auditCashier).query(api.waiterOrders.searchBillsForFinder, { search: "Juma" })).map((b) => b.invoiceNo)).toEqual(["INV-00102"]);
    expect((await as(auditCashier).query(api.waiterOrders.searchBillsForFinder, { search: "00102" })).map((b) => b.waiterName)).toEqual(["Juma"]);
  });
});

describe("slim stock queries", () => {
  it("stockCatalog lists the products, groups and units without reading invoices; itemHistory returns one item's movements", async () => {
    const { t, as, manager, product } = await setup();
    const cat = await as(manager).query(api.inventory.stockCatalog, {});
    expect(cat.products.map((p) => p.name)).toEqual(["Beer"]);
    expect((await as(manager).query(api.inventory.stockCatalog, { withProducts: false })).products).toEqual([]);
    await t.run((ctx) => ctx.db.insert("stockMovements", { tenantId: undefined, movementDate: DAY, productId: product, movementType: "purchase", qtyIn: 5, qtyOut: 0, runningBalance: 100, createdBy: manager } as never));
    const h = await as(manager).query(api.inventory.itemHistory, { productId: product, startDate: "2000-01-01", endDate: DAY });
    expect(h?.name).toBe("Beer");
  });
});
