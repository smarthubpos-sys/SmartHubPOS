import { mutation, query } from "./_generated/server";
import { v, ConvexError } from "convex/values";
import { canAccessRecord, logAudit, requireManagerOrPermission, requirePermission, resolveWriteScope, scopedRows } from "./access";
import { isDate, round2 } from "./reportCore";

/**
 * DIRECTOR'S PURCHASE MONEY (Accounts > Expenses > "Pesa ya Mkurugenzi").
 * Money the director hands over for purchases, and what it was spent on. It is a record only: NO journal entry is posted,
 * so it never touches sales, expenses, profit or the cash / bank / mobile accounts.
 */
export const list = query({
  args: {},
  handler: async (ctx) => {
    const user = await requirePermission(ctx, "accounts.view", "accounts");
    const rows = (await scopedRows(ctx, user, "directorFunds")).filter((r) => !r.voided);
    const sum = (kind: "received" | "spent") => round2(rows.filter((r) => r.kind === kind).reduce((n, r) => n + r.amount, 0));
    const received = sum("received"), spent = sum("spent");
    rows.sort((a, b) => b.date.localeCompare(a.date) || b._creationTime - a._creationTime);
    return { received, spent, balance: round2(received - spent), rows: rows.slice(0, 300) };
  },
});

export const add = mutation({
  args: { kind: v.union(v.literal("received"), v.literal("spent")), date: v.string(), amount: v.number(), description: v.string(), person: v.optional(v.string()) },
  handler: async (ctx, a) => {
    const user = await requireManagerOrPermission(ctx, "accounts.manage", "accounts");
    const scope = await resolveWriteScope(ctx, user);
    if (!scope.tenantId) throw new ConvexError("Chagua biashara kwanza.");
    if (!isDate(a.date)) throw new ConvexError("Tarehe si sahihi.");
    const amount = round2(a.amount);
    if (!Number.isFinite(amount) || amount <= 0) throw new ConvexError("Kiasi lazima kiwe zaidi ya sifuri.");
    const description = a.description.trim().slice(0, 300);
    if (a.kind === "spent" && !description) throw new ConvexError("Andika maelezo ya manunuzi.");
    const id = await ctx.db.insert("directorFunds", { ...scope, kind: a.kind, date: a.date, amount, description, person: a.person?.trim().slice(0, 100) || undefined, createdBy: user._id });
    await logAudit(ctx, user, { action: "director_funds_add", module: "accounts", referenceId: String(id), details: `${a.kind} ${amount} ${a.date} ${description}` });
    return id;
  },
});

/** Cancels a wrong entry. The row is kept (marked) so there is always a trace. */
export const voidEntry = mutation({
  args: { id: v.id("directorFunds") },
  handler: async (ctx, a) => {
    const user = await requireManagerOrPermission(ctx, "accounts.manage", "accounts");
    const row = await ctx.db.get("directorFunds", a.id);
    if (!row || !canAccessRecord(user, row)) throw new ConvexError("Rekodi haipatikani.");
    if (row.voided) return;
    await ctx.db.patch("directorFunds", row._id, { voided: true });
    await logAudit(ctx, user, { action: "director_funds_void", module: "accounts", referenceId: String(row._id), details: `${row.kind} ${row.amount} ${row.date} ${row.description}` });
  },
});
