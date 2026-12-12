import { describe, expect, it } from "vitest";
import { convexTest } from "convex-test";
import { api } from "./_generated/api";
import schema from "./schema";
import { modules } from "./tes.setup";

describe("director's purchase money", () => {
  it("is recorded and reported on its own, without touching journals or expenses", async () => {
    const t = convexTest(schema, modules);
    const admin = await t.run(async (ctx) => {
      const T = await ctx.db.insert("tenants", { name: "H", code: "H", isActive: true, createdByToken: "t", createdAt: "2026-12-01" });
      await ctx.db.insert("bills", { tenantId: T, billNumber: "BILL-1", vendor: "Boda", category: "transport", billDate: "2026-12-10", dueDate: "2026-12-10", amount: 500, paidAmount: 0, status: "unpaid", notes: "Kubeba mchele", createdBy: await ctx.db.insert("users", { name: "x", tenantId: T, isActive: true }) });
      return ctx.db.insert("users", { name: "Admin", username: "admin", role: "admin", tenantId: T, isActive: true });
    });
    const as = t.withIdentity({ subject: `${admin}|s` });
    await as.mutation(api.directorFunds.add, { kind: "received", date: "2026-12-01", amount: 1000, description: "" });
    await as.mutation(api.directorFunds.add, { kind: "spent", date: "2026-12-10", amount: 300, description: "Sukari" });
    expect((await as.query(api.directorFunds.list, {})).balance).toBe(700);
    const dir = await as.query(api.periodReport.directorMoney, { from: "2026-12-10", to: "2026-12-10" });
    expect(dir.opening).toBe(1000);
    expect(dir.rows).toHaveLength(1);
    const report = await as.query(api.periodReport.chunk, { from: "2026-12-10", to: "2026-12-10" });
    expect(report.sections[0].items).toEqual([expect.objectContaining({ a: 500, t: "Bill BILL-1: Boda — Kubeba mchele" })]);
    expect(await t.run((ctx) => ctx.db.query("journalEntries").collect())).toHaveLength(0);
  });
});
