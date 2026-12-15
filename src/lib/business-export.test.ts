import { describe, expect, it } from "vitest";
import { buildBackup, backupFileName, type BackupPage, type BackupPosition } from "./business-export.ts";

const business = { id: "t1", name: "Bar A", code: "BAR A" };
const page = (rows: unknown[], more?: Partial<BackupPosition>): BackupPage => ({ rows, isDone: !more, cursor: more?.cursor ?? null, skip: more?.skip ?? 0, childAfter: more?.childAfter ?? null });

describe("business backup file", () => {
  it("writes every table, keeps every cent, and records counts and control totals", async () => {
    const pages: Record<string, BackupPage[]> = {
      tenants: [page([{ _id: "t1", name: "Bar A" }])],
      invoices: [page([{ _id: "i1", total: 1234.56, amountPaid: 0.1 }], { cursor: "c1" }), page([{ _id: "i2", total: 0.07, amountPaid: 0.2 }])],
      expenses: [page([])],
    };
    const calls: string[] = [];
    const result = await buildBackup({
      business,
      steps: [{ table: "tenants", kind: "tenant" }, { table: "invoices", kind: "direct" }, { table: "expenses", kind: "direct" }],
      fetchPage: async (table, pos) => { calls.push(`${table}:${pos.cursor}`); return pages[table].shift()!; },
      now: new Date("2026-12-16T10:30:00Z"),
    });
    expect(calls).toEqual(["tenants:null", "invoices:null", "invoices:c1", "expenses:null"]);
    const file = JSON.parse(await result.blob.text());
    expect(file.format).toBe("smarthubpos-business-backup");
    expect(file.tables.invoices.map((r: { total: number }) => r.total)).toEqual([1234.56, 0.07]); // exact, not rounded
    expect(file.tables.expenses).toEqual([]); // an empty table is still listed
    expect(file.manifest.counts).toEqual({ tenants: 1, invoices: 2, expenses: 0 });
    expect(file.manifest.totalRows).toBe(3);
    expect(file.manifest.controlTotals.invoices.total).toEqual({ cents: 123463, amount: 1234.63 });
    expect(file.manifest.controlTotals.invoices.amountPaid).toEqual({ cents: 30, amount: 0.3 }); // 0.1 + 0.2 without drift
    expect(result.fileName).toBe("smarthubpos-backup-BARA-2026-12-16-10-30.json");
  });

  it("writes a row sent twice only once and says so", async () => {
    const result = await buildBackup({
      business,
      steps: [{ table: "invoices", kind: "direct" }],
      fetchPage: (() => { const q = [page([{ _id: "i1", total: 5 }], { cursor: "c" }), page([{ _id: "i1", total: 5 }, { _id: "i2", total: 6 }])]; return async () => q.shift()!; })(),
    });
    const file = JSON.parse(await result.blob.text());
    expect(file.tables.invoices).toHaveLength(2);
    expect(file.manifest.duplicatesSkipped).toEqual({ invoices: 1 });
    expect(file.manifest.controlTotals.invoices.total.cents).toBe(1100);
  });

  it("retries a page that fails once, and stops with an error (no partial file) when it keeps failing", async () => {
    let n = 0;
    const ok = await buildBackup({ business, steps: [{ table: "invoices", kind: "direct" }], fetchPage: async () => { if (n++ === 0) throw new Error("network"); return page([{ _id: "i1" }]); } });
    expect(JSON.parse(await ok.blob.text()).tables.invoices).toHaveLength(1);
    await expect(buildBackup({ business, steps: [{ table: "invoices", kind: "direct" }], fetchPage: async () => { throw new Error("down"); } })).rejects.toThrow("down");
  }, 15000);

  it("stops instead of looping forever when a page does not move forward", async () => {
    await expect(buildBackup({ business, steps: [{ table: "invoiceLines", kind: "child" }], fetchPage: async () => page([], { cursor: null, skip: 0, childAfter: null }) })).rejects.toThrow(/invoiceLines/);
  });

  it("makes a safe file name", () => {
    expect(backupFileName("a/b c", new Date("2026-01-02T03:04:00Z"))).toBe("smarthubpos-backup-abc-2026-01-02-03-04.json");
  });
});
