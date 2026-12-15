import { mutation, query } from "./_generated/server";
import { ConvexError, v } from "convex/values";
import type { Id } from "./_generated/dataModel";
import { logAudit, requireSuperAdminUser } from "./access";
import { CHILD_TABLES, DIRECT_TABLES, SECRET_FIELDS, backupSteps } from "./businessBackupPlan";

/**
 * BACKUP OF ONE BUSINESS (Super Admin only).
 *
 * The whole point is that nothing is left behind: every table that belongs to the business is either listed in
 * DIRECT_TABLES / CHILD_TABLES (and therefore exported) or in EXCLUDED_TABLES with the reason. A test fails when a new
 * table is added to the schema and is in none of the three lists, so a future table can never be silently forgotten.
 *
 * Money is exported exactly as stored (JSON numbers keep every cent); nothing is rounded or reformatted here.
 * Documents keep their `_id`, `_creationTime` and the ids they point to, so the file can be restored later.
 * Passwords, sessions, PIN hashes and device secrets are never exported.
 */

const DIRECT_PAGE = 400;
/** One answer never carries more than about this many rows, so a very large business is read in many small steps. */
const CHILD_BUDGET = 1500;
const PARENT_PAGE = 50;

/** Tables are chosen at run time, so the generated per-table types cannot describe them (same boundary as maintenance.ts). */
type DynamicDoc = { _id: string; _creationTime: number } & Record<string, unknown>;
interface DynamicIndexRange { eq(field: string, value: unknown): DynamicIndexRange; gt(field: string, value: unknown): DynamicIndexRange }
interface DynamicQuery {
  take(n: number): Promise<DynamicDoc[]>;
  withIndex(index: string, range: (q: DynamicIndexRange) => unknown): DynamicQuery;
  paginate(opts: { numItems: number; cursor: string | null }): Promise<{ page: DynamicDoc[]; isDone: boolean; continueCursor: string }>;
}
interface DynamicDb { get(id: string): Promise<DynamicDoc | null>; query(table: string): DynamicQuery }
const dynamicDb = (db: unknown): DynamicDb => db as DynamicDb;

function clean(table: string, doc: DynamicDoc): DynamicDoc {
  const secrets = SECRET_FIELDS[table];
  if (!secrets) return doc;
  const copy: DynamicDoc = { ...doc };
  for (const f of secrets) delete copy[f];
  return copy;
}

/** A Super Admin is a platform account that happens to be attached to a business: it is not part of that business's data. */
function isPlatformAccount(table: string, doc: DynamicDoc) {
  return table === "users" && typeof doc.role === "string" && doc.role.toLowerCase().replace(/[\s-]+/g, "_") === "super_admin";
}

export const plan = query({
  args: { tenantId: v.id("tenants") },
  handler: async (ctx, a) => {
    await requireSuperAdminUser(ctx);
    const tenant = await ctx.db.get("tenants", a.tenantId);
    if (!tenant) throw new ConvexError("Biashara haipo.");
    return { tenantName: tenant.name, tenantCode: tenant.code, steps: backupSteps() };
  },
});

/**
 * One page of one table of one business. `cursor`/`skip`/`childAfter` are the position handed back by the previous
 * page (start with null/0/null); the export of a table is finished when `isDone` is true.
 */
export const page = query({
  args: {
    tenantId: v.id("tenants"),
    table: v.string(),
    cursor: v.union(v.string(), v.null()),
    skip: v.number(),
    childAfter: v.union(v.number(), v.null()),
  },
  handler: async (ctx, a) => {
    await requireSuperAdminUser(ctx);
    const db = dynamicDb(ctx.db);
    const tenantId: Id<"tenants"> = a.tenantId;

    if (a.table === "tenants") {
      const doc = await db.get(tenantId);
      return { rows: doc ? [clean("tenants", doc)] : [], isDone: true, cursor: null as string | null, skip: 0, childAfter: null as number | null };
    }

    const direct = DIRECT_TABLES.find((d) => d.table === a.table);
    if (direct) {
      const res = await db.query(direct.table).withIndex(direct.index, (q) => q.eq("tenantId", tenantId)).paginate({ numItems: DIRECT_PAGE, cursor: a.cursor });
      const rows = res.page.filter((d) => !isPlatformAccount(direct.table, d)).map((d) => clean(direct.table, d));
      return { rows, isDone: res.isDone, cursor: res.isDone ? null : res.continueCursor, skip: 0, childAfter: null as number | null };
    }

    const child = CHILD_TABLES.find((c) => c.table === a.table);
    if (!child) throw new ConvexError("Table hairuhusiwi.");
    const parentIndex = DIRECT_TABLES.find((d) => d.table === child.parent)?.index;
    if (!parentIndex) throw new ConvexError("Table hairuhusiwi.");

    const parents = await db.query(child.parent).withIndex(parentIndex, (q) => q.eq("tenantId", tenantId)).paginate({ numItems: PARENT_PAGE, cursor: a.cursor });
    const todo = parents.page.slice(a.skip);
    const rows: DynamicDoc[] = [];
    let processed = 0;
    let childAfter = a.childAfter;
    for (const p of todo) {
      const room = CHILD_BUDGET - rows.length;
      if (room <= 0) break;
      const kids = await db.query(child.table).withIndex(child.index, (q) => {
        const r = q.eq(child.field, p._id);
        return childAfter === null ? r : r.gt("_creationTime", childAfter);
      }).take(room + 1);
      if (kids.length > room) {
        // This one parent alone fills the answer: hand back the part read and continue after its last row next time.
        const part = kids.slice(0, room);
        rows.push(...part);
        return { rows, isDone: false, cursor: a.cursor, skip: a.skip + processed, childAfter: part[part.length - 1]._creationTime };
      }
      rows.push(...kids);
      childAfter = null;
      processed++;
    }
    if (processed === todo.length) {
      return { rows, isDone: parents.isDone, cursor: parents.isDone ? null : parents.continueCursor, skip: 0, childAfter: null as number | null };
    }
    return { rows, isDone: false, cursor: a.cursor, skip: a.skip + processed, childAfter: null as number | null };
  },
});

/** Written to the audit trail when a backup file has been downloaded. */
export const record = mutation({
  args: { tenantId: v.id("tenants"), tables: v.number(), rows: v.number() },
  handler: async (ctx, a) => {
    const user = await requireSuperAdminUser(ctx);
    const tenant = await ctx.db.get("tenants", a.tenantId);
    await logAudit(ctx, user, { action: "business_backup_export", module: "maintenance", details: `${tenant?.name ?? a.tenantId}: ${a.tables} tables, ${a.rows} rows`, referenceId: String(a.tenantId), referenceType: "tenants" });
  },
});
