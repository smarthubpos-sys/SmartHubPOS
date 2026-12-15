import { describe, expect, it } from "vitest";
import { convexTest } from "convex-test";
import { api } from "./_generated/api";
import schema from "./schema";
import type { Id } from "./_generated/dataModel";
import { modules } from "./tes.setup";
import { CHILD_TABLES, DIRECT_TABLES, EXCLUDED_TABLES, backupSteps } from "./businessBackupPlan";

async function setup() {
  const t = convexTest(schema, modules);
  const ids = await t.run(async (ctx) => {
    const now = new Date().toISOString();
    const tenantA = await ctx.db.insert("tenants", { name: "Bar A", code: "BARA", isActive: true, createdByToken: "secret-token", createdAt: now });
    const tenantB = await ctx.db.insert("tenants", { name: "Bar B", code: "BARB", isActive: true, createdByToken: "t", createdAt: now });
    const boss = await ctx.db.insert("users", { name: "Boss", username: "boss", role: "super_admin", isActive: true });
    const staff = await ctx.db.insert("users", { name: "Staff", username: "staff", role: "cashier", tenantId: tenantA, isActive: true, pinHash: "HASH", pinLookup: "LOOK", pinFailedAttempts: 2 });
    const staffB = await ctx.db.insert("users", { name: "StaffB", username: "staffb", role: "cashier", tenantId: tenantB, isActive: true });
    return { tenantA, tenantB, boss, staff, staffB };
  });
  const as = (id: Id<"users">, n: number) => t.withIdentity({ subject: id, tokenIdentifier: `x|${n}` });
  return { t, ...ids, asBoss: as(ids.boss, 1), asStaff: as(ids.staff, 2) };
}

type Pos = { cursor: string | null; skip: number; childAfter: number | null };
/** Reads a whole table the way the screen does: page after page until `isDone`. */
async function readAll(as: Awaited<ReturnType<typeof setup>>["asBoss"], tenantId: Id<"tenants">, table: string) {
  const rows: Record<string, unknown>[] = [];
  let pos: Pos = { cursor: null, skip: 0, childAfter: null };
  for (let i = 0; i < 500; i++) {
    const p: { rows: Record<string, unknown>[]; isDone: boolean } & Pos = await as.query(api.businessBackup.page, { tenantId, table, ...pos });
    rows.push(...p.rows);
    if (p.isDone) return rows;
    pos = { cursor: p.cursor, skip: p.skip, childAfter: p.childAfter };
  }
  throw new Error("did not finish");
}

describe("business backup", () => {
  it("covers every table in the schema: exported or excluded on purpose", () => {
    const covered = new Set([...DIRECT_TABLES.map((d) => d.table), ...CHILD_TABLES.map((c) => c.table), ...Object.keys(EXCLUDED_TABLES)]);
    const authTables = new Set(["authAccounts", "authSessions", "authRefreshTokens", "authVerificationCodes", "authVerifiers", "authRateLimits"]);
    const missing = Object.keys(schema.tables).filter((n) => !covered.has(n) && !authTables.has(n));
    expect(missing).toEqual([]);
  });

  it("only Super Admin may read a backup", async () => {
    const { asStaff, tenantA } = await setup();
    await expect(asStaff.query(api.businessBackup.plan, { tenantId: tenantA })).rejects.toThrow(/Super Admin/);
    await expect(asStaff.query(api.businessBackup.page, { tenantId: tenantA, table: "invoices", cursor: null, skip: 0, childAfter: null })).rejects.toThrow(/Super Admin/);
  });

  it("refuses a table that is not part of the backup", async () => {
    const { asBoss, tenantA } = await setup();
    await expect(asBoss.query(api.businessBackup.page, { tenantId: tenantA, table: "rateLimits", cursor: null, skip: 0, childAfter: null })).rejects.toThrow(/hairuhusiwi/);
    await expect(asBoss.query(api.businessBackup.page, { tenantId: tenantA, table: "authAccounts", cursor: null, skip: 0, childAfter: null })).rejects.toThrow(/hairuhusiwi/);
  });

  it("exports the business record and users without any secret, and never another business's rows", async () => {
    const { asBoss, tenantA } = await setup();
    const tenant = await readAll(asBoss, tenantA, "tenants");
    expect(tenant).toHaveLength(1);
    expect(tenant[0]).not.toHaveProperty("createdByToken");
    const users = await readAll(asBoss, tenantA, "users");
    expect(users.map((u) => u.username)).toEqual(["staff"]); // not staffB, not the Super Admin account
    expect(users[0]).not.toHaveProperty("pinHash");
    expect(users[0]).not.toHaveProperty("pinLookup");
    expect(users[0]).not.toHaveProperty("pinFailedAttempts");
  });

  it("keeps every cent exactly as stored, and keeps businesses apart", async () => {
    const { t, asBoss, tenantA, tenantB, boss } = await setup();
    const totals = [1234.56, 0.1, 99999999.99, 0.07];
    await t.run(async (ctx) => {
      const seed = async (tenantId: Id<"tenants">, amounts: number[]) => {
        const clientId = await ctx.db.insert("clients", { tenantId, code: `C-${amounts[0]}`, name: "Client", openingBalance: 0, creditPolicy: "allow", isActive: true });
        let n = 0;
        for (const total of amounts) {
          await ctx.db.insert("invoices", { tenantId, invoiceNo: `INV-${tenantId}-${n++}`, invoiceDate: "2026-10-01", clientId, subtotal: total, discount: 0, taxAmount: 0, total, amountPaid: total, outstanding: 0, paymentStatus: "paid", status: "posted", createdBy: boss });
          await ctx.db.insert("customerPayments", { tenantId, paymentDate: "2026-10-01", clientId, amount: total, paymentMethod: "cash", createdBy: boss });
        }
      };
      await seed(tenantA, totals);
      await seed(tenantB, [777.77]);
    });
    const invoices = await readAll(asBoss, tenantA, "invoices");
    expect(invoices.map((r) => r.total).sort()).toEqual([...totals].sort());
    const payments = await readAll(asBoss, tenantA, "customerPayments");
    expect(payments.map((r) => r.amount).sort()).toEqual([...totals].sort());
    expect((await readAll(asBoss, tenantB, "invoices")).map((r) => r.total)).toEqual([777.77]);
  });

  it("loses no child row, even when one invoice alone has more lines than one answer can carry", async () => {
    const { t, asBoss, tenantA, tenantB, boss } = await setup();
    const BIG = 1700; // more than the 1500 rows one answer may carry
    const expected = await t.run(async (ctx) => {
      const ids: string[] = [];
      const seed = async (tenantId: Id<"tenants">, tag: string, lineCounts: number[]) => {
        const clientId = await ctx.db.insert("clients", { tenantId, code: `C-${tag}`, name: "Client", openingBalance: 0, creditPolicy: "allow", isActive: true });
        const productId = await ctx.db.insert("products", { tenantId, itemCode: `P-${tag}`, name: `Prod ${tag}`, openingQty: 5, currentQty: 5, sellingPrice: 100, isActive: true });
        let n = 0;
        for (const lines of lineCounts) {
          const invoiceId = await ctx.db.insert("invoices", { tenantId, invoiceNo: `INV-${tag}-${n++}`, invoiceDate: "2026-10-01", clientId, subtotal: 1, discount: 0, taxAmount: 0, total: 1, amountPaid: 0, outstanding: 1, paymentStatus: "unpaid", status: "posted", createdBy: boss });
          for (let i = 0; i < lines; i++) {
            const id = await ctx.db.insert("invoiceLines", { invoiceId, productId, qty: 1, qtyStr: "1", unitPrice: 0.35, unitPriceStr: "0.35", lineTotal: 0.35, lineTotalStr: "0.35", costAtSale: 0.2, discount: 0 });
            if (tenantId === tenantA) ids.push(String(id));
          }
        }
      };
      // small invoices before and after the huge one, so the position is handed over in the middle of a page of invoices
      await seed(tenantA, "A", [3, BIG, 2, 120, 0, 5]);
      await seed(tenantB, "B", [4]);
      return ids;
    });
    const lines = await readAll(asBoss, tenantA, "invoiceLines");
    const got = lines.map((l) => String(l._id));
    expect(got).toHaveLength(expected.length);
    expect(new Set(got).size).toBe(got.length); // nothing twice
    expect([...got].sort()).toEqual([...expected].sort()); // nothing missing, nothing from the other business
    expect(lines.every((l) => l.unitPrice === 0.35 && l.lineTotalStr === "0.35")).toBe(true);
  });

  it("lists the steps in the order tenant, direct tables, child tables", () => {
    const steps = backupSteps();
    expect(steps[0]).toEqual({ table: "tenants", kind: "tenant" });
    expect(steps.filter((s) => s.kind === "direct")).toHaveLength(DIRECT_TABLES.length);
    expect(steps.filter((s) => s.kind === "child")).toHaveLength(CHILD_TABLES.length);
  });
});
