import { action, internalMutation, internalQuery, mutation, query } from "./_generated/server";
import type { MutationCtx, QueryCtx } from "./_generated/server";
import type { Doc, Id } from "./_generated/dataModel";
import { internal } from "./_generated/api";
import { v, ConvexError } from "convex/values";
import { hashStaffPin, PIN_PATTERN, pinLookupKey } from "./pinCrypto";
import { surfaceError } from "./surfaceError";
import { assertUserSeatFree, businessUserQuota } from "./userQuota";
import { createAccount, invalidateSessions, modifyAccountCredentials, retrieveAccount } from "@convex-dev/auth/server";
import {
  activeDepartments, findRoleRow, resolveDepartmentAccess, filterScoped, getCurrentProfile, isSuperAdmin, logAudit, normalizeRole, requireActiveUser, requirePermission,
  requireSuperAdminUser, resolveWriteScope, roleHasPermission, scopedRows, effectivePermissionsOf, permissionsOfRole } from "./access";
import type { UserLike } from "./access";
import { ALL_PERMISSION_KEYS, NOT_PER_USER_PERMISSIONS, SETTING_KEYS, SUPER_ADMIN_ONLY_PERMISSIONS, SYSTEM_ROLES, USER_GRANTABLE_PERMISSIONS, cleanModules, permissionsWithNewDefaults } from "./permissions";

const LOGIN_DOMAIN = "login.smarthub.invalid";
/**
 * Each business has its OWN login namespace: "admin" of business A and "admin" of business B are two different people.
 * The sign-in identity of a business user is therefore username@<businessId>.login.smarthub.invalid (the business id is unique and never changes).
 * Accounts created before this change keep their old username@login.smarthub.invalid identity and keep working.
 */
const scopedLoginEmail = (username: string, tenantId: string) => `${username}@${String(tenantId).toLowerCase()}.${LOGIN_DOMAIN}`;
const DEFAULT_SECURITY = { minPasswordLength: 10, sessionTimeoutMinutes: 15, requirePasswordChangeForNewUsers: true };

/**
 * Maintenance tools (backup, health check, clear data, assign unscoped) work on tables chosen at run time, so the
 * generated per-table types cannot describe them. This is the single, documented boundary where the database is
 * viewed through a loose interface; every call still passes the table name explicitly and Convex validates that the
 * id belongs to that table.
 */
type DynamicDoc = { _id: string } & Record<string, unknown>;
interface DynamicIndexRange { eq(field: string, value: unknown): DynamicIndexRange }
interface DynamicQuery {
  take(n: number): Promise<DynamicDoc[]>;
  collect(): Promise<DynamicDoc[]>;
  withIndex(index: string, range: (q: DynamicIndexRange) => unknown): DynamicQuery;
  paginate(opts: { numItems: number; cursor: string | null }): Promise<{ page: DynamicDoc[]; isDone: boolean; continueCursor: string }>;
}
interface DynamicDb {
  query(table: string): DynamicQuery;
  patch(table: string, id: string, value: Record<string, unknown>): Promise<void>;
  delete(table: string, id: string): Promise<void>;
}
const dynamicDb = (db: unknown): DynamicDb => db as DynamicDb;

/** JSON setting value: an object whose members are plain values, lists or small nested objects (3 levels is all the screens use). */
const jsonPrim = v.union(v.string(), v.number(), v.boolean(), v.null());
const jsonLeaf = v.union(jsonPrim, v.array(jsonPrim), v.record(v.string(), jsonPrim));
const settingValue = v.record(v.string(), v.union(jsonPrim, v.array(jsonLeaf), v.record(v.string(), jsonLeaf)));
type SettingsMap = Record<string, unknown> & { security?: Partial<typeof DEFAULT_SECURITY> };
async function readSettingsMap(ctx: QueryCtx, scope: { tenantId?: Id<"tenants">; branchId?: Id<"branches"> }) {
  const rows = (await ctx.db.query("appSettings").withIndex("by_scope", (q) => q.eq("tenantId", scope.tenantId)).collect()).filter((r) => r.branchId === scope.branchId);
  const out: SettingsMap = {};
  for (const r of rows) { try { out[r.key] = JSON.parse(r.value); } catch { /* ignore corrupt value */ } }
  return out;
}

async function securityPolicy(ctx: QueryCtx, user: UserLike) {
  const scope = await resolveWriteScope(ctx, user, { tenantWide: true }).catch(() => ({} as Awaited<ReturnType<typeof resolveWriteScope>>));
  const map = await readSettingsMap(ctx, scope);
  return { ...DEFAULT_SECURITY, ...(map.security ?? {}) };
}

/* ───────────────────────── Settings (company, system, hardware, tax, numbering, language, security) ───────────────────────── */

export const getSettings = query({
  args: {},
  handler: async (ctx) => {
    const user = await requireActiveUser(ctx);
    const scope = await resolveWriteScope(ctx, user, { tenantWide: true }).catch(() => ({} as Awaited<ReturnType<typeof resolveWriteScope>>));
    const companyRows = await scopedRows(ctx, user, "companySettings");
    const first = companyRows[0] ?? null;
    // the logo belongs to the business: use the one saved on any of its rows when this row has none
    const tenantId = user.tenantId;
    const allRows = first && !first.logoUrl && tenantId ? await ctx.db.query("companySettings").withIndex("by_tenant", (q) => q.eq("tenantId", tenantId)).collect() : [];
    const logoUrl = first && !first.logoUrl ? allRows.find((r) => r.logoUrl)?.logoUrl : undefined;
    const company = first && logoUrl ? { ...first, logoUrl } : first;
    const app = await readSettingsMap(ctx, scope);
    // Printer setup is saved once for the business. A cashier tied to a department/branch must still see it,
    // otherwise Print asks to "choose a QZ Tray printer" although one is already configured.
    if (scope.tenantId && scope.branchId && app.hardware === undefined) {
      const shared = await readSettingsMap(ctx, { tenantId: scope.tenantId });
      if (shared.hardware !== undefined) app.hardware = shared.hardware;
    }
    // Printer setup belongs to the till, not to one department. If this user's own scope has none (saved by the Super Admin under
    // another department, or business-wide), fall back to the business-wide one, then to the newest one saved anywhere in the business.
    if (scope.tenantId && app.hardware === undefined) {
      const tenantId = scope.tenantId;
      const rows = (await ctx.db.query("appSettings").withIndex("by_scope", (q) => q.eq("tenantId", tenantId)).collect()).filter((r) => r.key === "hardware");
      const pick = rows.find((r) => r.branchId === undefined) ?? rows.sort((a, b) => b._creationTime - a._creationTime)[0];
      if (pick) { try { app.hardware = JSON.parse(pick.value); } catch { /* ignore corrupt value */ } }
    }
    const canEdit: Record<string, boolean> = {};
    for (const key of [...Object.values(SETTING_KEYS), "maintenance.company"]) canEdit[key] = await roleHasPermission(ctx, user, key);
    return { company, app, canEdit, hasOffice: !!scope.tenantId };
  },
});

export const saveCompany = mutation({
  args: {
    companyName: v.optional(v.string()), address: v.optional(v.string()), phone: v.optional(v.string()),
    email: v.optional(v.string()), taxId: v.optional(v.string()), website: v.optional(v.string()),
    logoUrl: v.optional(v.string()), currency: v.optional(v.string()), currencySymbol: v.optional(v.string()),
    decimalPlaces: v.optional(v.number()), taxRate: v.optional(v.number()), taxName: v.optional(v.string()),
    financialYearStart: v.optional(v.string()), invoicePrefix: v.optional(v.string()), purchasePrefix: v.optional(v.string()),
    allowNegativeStock: v.optional(v.boolean()), inventoryCostingMethod: v.optional(v.string()),
    traIntegrationEnabled: v.optional(v.boolean()), stockControlEnabled: v.optional(v.boolean()),
  },
  handler: async (ctx, args) => {
    const user = await requirePermission(ctx, "maintenance.company");
    const scope = await resolveWriteScope(ctx, user, { tenantWide: true });
    if (args.decimalPlaces !== undefined && (args.decimalPlaces < 0 || args.decimalPlaces > 6)) throw new ConvexError("Decimal places lazima iwe 0–6.");
    if (args.taxRate !== undefined && (args.taxRate < 0 || args.taxRate > 100)) throw new ConvexError("Tax rate lazima iwe 0–100.");
    const patch = Object.fromEntries(Object.entries(args).filter(([, val]) => val !== undefined));
    const existing = (await scopedRows(ctx, user, "companySettings")).find((r) => r.branchId === scope.branchId); // the row of THIS scope (business-wide, or the chosen department), never another department's
    let id;
    if (existing) { await ctx.db.patch("companySettings", existing._id, patch); id = existing._id; }
    else {
      id = await ctx.db.insert("companySettings", {
        companyName: "Your Business Name", currency: "TZS", currencySymbol: "TSh", decimalPlaces: 2,
        invoicePrefix: "INV-", purchasePrefix: "PUR-", allowNegativeStock: false, inventoryCostingMethod: "weighted_average",
        ...patch, ...scope,
      });
    }
    await logAudit(ctx, user, { action: "update_company_settings", module: "maintenance", details: Object.keys(patch).join(", ") });
    return id;
  },
});

export const saveSetting = mutation({
  args: { key: v.string(), value: settingValue },
  handler: async (ctx, args) => {
    const permission = SETTING_KEYS[args.key];
    if (!permission) throw new ConvexError("Setting key haitambuliki.");
    const user = await requirePermission(ctx, permission);
    const scope = await resolveWriteScope(ctx, user, { tenantWide: true });
    const value = args.value ?? {};
    if (args.key === "security") {
      const s: { minPasswordLength?: unknown; sessionTimeoutMinutes?: unknown } = typeof value === "object" && value !== null ? value : {};
      if (!(typeof s.minPasswordLength === "number" && s.minPasswordLength >= 8 && s.minPasswordLength <= 64)) throw new ConvexError("Urefu wa password uwe 8–64.");
      if (!(typeof s.sessionTimeoutMinutes === "number" && s.sessionTimeoutMinutes >= 0 && s.sessionTimeoutMinutes <= 1440)) throw new ConvexError("Session timeout iwe 0–1440 dakika (0 = imezimwa).");
    }
    if (args.key === "system" && typeof value === "object" && value !== null) { // receipt footer and payment details: plain text, bounded length
      const limits: Record<string, number> = { receiptFooter: 500, mobileMoneyProvider: 40, mobileMoneyNumber: 30, bankName: 60, bankAccountName: 80, bankAccountNumber: 40, paymentInstructions: 300 };
      for (const [field, max] of Object.entries(limits)) {
        const x = (value as Record<string, unknown>)[field];
        if (x === undefined) continue;
        if (typeof x !== "string" || x.length > max) throw new ConvexError(`Maandishi ya "${field}" si sahihi au ni marefu kuliko herufi ${max}.`);
      }
    }
    if (args.key === "language" && !["sw", "en"].includes(String((typeof value === "object" && value !== null ? (value as { language?: unknown }).language : undefined)))) throw new ConvexError("Lugha lazima iwe sw au en.");
    const rows = (await ctx.db.query("appSettings").withIndex("by_key", (q) => q.eq("key", args.key)).collect())
      .filter((r) => r.tenantId === scope.tenantId && r.branchId === scope.branchId);
    const doc = { value: JSON.stringify(value), updatedAt: new Date().toISOString(), updatedBy: user._id };
    if (rows[0]) await ctx.db.patch("appSettings", rows[0]._id, doc);
    else await ctx.db.insert("appSettings", { ...scope, key: args.key, ...doc });
    await logAudit(ctx, user, { action: `update_${args.key}_settings`, module: "maintenance" });
    return true;
  },
});

/* ───────────────────────── Financial periods ───────────────────────── */

export const listPeriods = query({
  args: {},
  handler: async (ctx) => {
    const user = await requireActiveUser(ctx);
    return (await scopedRows(ctx, user, "financialPeriods")).sort((a, b) => b.startDate.localeCompare(a.startDate));
  },
});

const iso = (d: Date) => d.toISOString().slice(0, 10);

export const createPeriod = mutation({
  args: { name: v.string(), startDate: v.string(), endDate: v.string() },
  handler: async (ctx, a) => {
    const user = await requirePermission(ctx, "maintenance.periods");
    const scope = await resolveWriteScope(ctx, user, { tenantWide: true });
    if (!a.name.trim()) throw new ConvexError("Jina la period linahitajika.");
    if (!/^\d{4}-\d{2}-\d{2}$/.test(a.startDate) || !/^\d{4}-\d{2}-\d{2}$/.test(a.endDate)) throw new ConvexError("Tarehe si sahihi.");
    if (a.endDate < a.startDate) throw new ConvexError("Tarehe ya mwisho lazima iwe baada ya ya mwanzo.");
    const overlap = (await scopedRows(ctx, user, "financialPeriods")).find((p) => a.startDate <= p.endDate && a.endDate >= p.startDate);
    if (overlap) throw new ConvexError(`Period inagongana na "${overlap.name}".`);
    const id = await ctx.db.insert("financialPeriods", { ...scope, name: a.name.trim(), startDate: a.startDate, endDate: a.endDate, status: "open" });
    await logAudit(ctx, user, { action: "create_period", module: "maintenance", referenceId: String(id), details: a.name });
    return id;
  },
});

/** Creates 12 monthly periods for a calendar/financial year starting on the given month (1-12). */
export const generateYear = mutation({
  args: { year: v.number(), startMonth: v.number() },
  handler: async (ctx, a) => {
    const user = await requirePermission(ctx, "maintenance.periods");
    const scope = await resolveWriteScope(ctx, user, { tenantWide: true });
    if (a.year < 2000 || a.year > 2100 || a.startMonth < 1 || a.startMonth > 12) throw new ConvexError("Mwaka au mwezi si sahihi.");
    const existing = (await scopedRows(ctx, user, "financialPeriods"));
    let created = 0;
    for (let i = 0; i < 12; i++) {
      const start = new Date(Date.UTC(a.year, a.startMonth - 1 + i, 1));
      const end = new Date(Date.UTC(a.year, a.startMonth + i, 0));
      const startDate = iso(start), endDate = iso(end);
      if (existing.some((p) => startDate <= p.endDate && endDate >= p.startDate)) continue;
      const name = start.toLocaleString("en-US", { month: "short", year: "numeric", timeZone: "UTC" });
      await ctx.db.insert("financialPeriods", { ...scope, name, startDate, endDate, status: "open" });
      created++;
    }
    await logAudit(ctx, user, { action: "generate_periods", module: "maintenance", details: `${a.year} (+${created})` });
    return created;
  },
});

export const setPeriodStatus = mutation({
  args: { id: v.id("financialPeriods"), status: v.union(v.literal("open"), v.literal("closed"), v.literal("locked")) },
  handler: async (ctx, a) => {
    const user = await requirePermission(ctx, "maintenance.periods");
    const period = await ctx.db.get("financialPeriods", a.id);
    if (!period) throw new ConvexError("Period haipo.");
    if (!isSuperAdmin(user) && (!user.tenantId || period.tenantId !== user.tenantId)) throw new ConvexError("Forbidden: period nje ya ofisi yako.");
    if (period.status === "locked" && !isSuperAdmin(user)) throw new ConvexError("Period iliyofungwa (locked) inafunguliwa na Super Admin tu.");
    await ctx.db.patch("financialPeriods", a.id, a.status === "open"
      ? { status: "open", closedBy: undefined, closedAt: undefined }
      : { status: a.status, closedBy: user._id, closedAt: new Date().toISOString() });
    await logAudit(ctx, user, { action: `period_${a.status}`, module: "maintenance", referenceId: String(a.id), details: period.name });
    return true;
  },
});

export const deletePeriod = mutation({
  args: { id: v.id("financialPeriods") },
  handler: async (ctx, a) => {
    const user = await requirePermission(ctx, "maintenance.periods");
    const period = await ctx.db.get("financialPeriods", a.id);
    if (!period) return false;
    if (!isSuperAdmin(user) && (!user.tenantId || period.tenantId !== user.tenantId)) throw new ConvexError("Forbidden: period nje ya ofisi yako.");
    if (period.status !== "open") throw new ConvexError("Futa period iliyo 'open' tu.");
    await ctx.db.delete("financialPeriods", a.id);
    await logAudit(ctx, user, { action: "delete_period", module: "maintenance", details: period.name });
    return true;
  },
});

/* ───────────────────────── Roles ───────────────────────── */

/** Roles of ONE business: its own rows, with the old shared rows (no tenantId) used only for names the business has not saved itself. */
async function rolesOfBusiness(ctx: QueryCtx, tenantId: Id<"tenants"> | undefined): Promise<Doc<"roles">[]> {
  const legacy = await ctx.db.query("roles").withIndex("by_tenant_name", (q) => q.eq("tenantId", undefined)).collect();
  const own = tenantId ? await ctx.db.query("roles").withIndex("by_tenant_name", (q) => q.eq("tenantId", tenantId)).collect() : [];
  const byName = new Map<string, Doc<"roles">>();
  for (const r of legacy) byName.set(r.name, r);
  for (const r of own) byName.set(r.name, r);
  return [...byName.values()];
}

/** Gives a business its own copy of every old shared role it does not have yet (nothing changes for its users). */
async function copyLegacyRolesToBusiness(ctx: MutationCtx, tenantId: Id<"tenants">): Promise<number> {
  const legacy = await ctx.db.query("roles").withIndex("by_tenant_name", (q) => q.eq("tenantId", undefined)).collect();
  const own = new Set((await ctx.db.query("roles").withIndex("by_tenant_name", (q) => q.eq("tenantId", tenantId)).collect()).map((r) => r.name));
  let n = 0;
  for (const r of legacy) {
    if (own.has(r.name)) continue;
    await ctx.db.insert("roles", { name: r.name, displayName: r.displayName, permissions: r.permissions, isSystem: r.isSystem, knownKeys: r.knownKeys, tenantId });
    n++;
  }
  return n;
}

/**
 * One-time migration (run once after deploying):  npx convex run maintenance:splitRolesPerBusiness
 * Copies the old shared roles into every business and removes the shared rows, so no business depends on another any more.
 */
export const splitRolesPerBusiness = internalMutation({
  args: {},
  handler: async (ctx) => {
    let copied = 0;
    for (const t of await ctx.db.query("tenants").collect()) copied += await copyLegacyRolesToBusiness(ctx, t._id);
    const legacy = await ctx.db.query("roles").withIndex("by_tenant_name", (q) => q.eq("tenantId", undefined)).collect();
    for (const r of legacy) await ctx.db.delete("roles", r._id);
    return { copied, sharedRowsRemoved: legacy.length };
  },
});

export const listRoles = query({
  args: {},
  handler: async (ctx) => {
    const user = await requirePermission(ctx, "maintenance.roles");
    const rows = await rolesOfBusiness(ctx, user.tenantId);
    const byName = new Map(rows.map((r) => [r.name, r]));
    const system = SYSTEM_ROLES.map((r) => {
      const row = byName.get(r.name);
      return {
        name: r.name,
        displayName: row?.displayName ?? r.displayName,
        permissions: row
          ? permissionsWithNewDefaults(r.name, row.permissions, row.knownKeys)
          : r.permissions,
        isSystem: true,
        customized: !!row,
      };
    });
    const custom = rows
      .filter((r) => !SYSTEM_ROLES.some((s) => s.name === r.name))
      .map((r) => ({
        name: r.name,
        displayName: r.displayName,
        permissions: r.permissions,
        isSystem: false,
        customized: true,
      }));
    return [...system, ...custom];
  },
});
export const saveRole = mutation({
  args: { name: v.string(), displayName: v.string(), permissions: v.array(v.string()) },
  handler: async (ctx, a) => {
    const user = await requirePermission(ctx, "maintenance.roles");
    const tenantId = user.tenantId;
    if (!tenantId) throw new ConvexError("Chagua biashara kwanza: roles ni za kila biashara peke yake.");
    const name = normalizeRole(a.name);
    if (!/^[a-z][a-z0-9_]{1,30}$/.test(name)) throw new ConvexError("Jina la role: herufi ndogo/namba/underscore (2–31), likianza na herufi.");
    if (["super_admin", "superadmin"].includes(name)) throw new ConvexError("Role ya Super Admin imehifadhiwa na haiwezi kubadilishwa.");
    if (!a.displayName.trim()) throw new ConvexError("Display name inahitajika.");
    const bad = a.permissions.filter((p) => !ALL_PERMISSION_KEYS.includes(p));
    if (bad.length) throw new ConvexError(`Permission zisizojulikana: ${bad.join(", ")}`);
    const permissions = [...new Set(a.permissions)];
    await copyLegacyRolesToBusiness(ctx, tenantId);
    const existing = await ctx.db.query("roles").withIndex("by_tenant_name", (q) => q.eq("tenantId", tenantId).eq("name", name)).first();
    const isSystem = SYSTEM_ROLES.some((r) => r.name === name);
    assertSuperAdminKeysUnchanged(user, existing?.permissions ?? SYSTEM_ROLES.find((r) => r.name === name)?.permissions, permissions);
    if (existing) await ctx.db.patch("roles", existing._id, { displayName: a.displayName.trim(), permissions, knownKeys: ALL_PERMISSION_KEYS });
    else await ctx.db.insert("roles", { name, displayName: a.displayName.trim(), permissions, isSystem, knownKeys: ALL_PERMISSION_KEYS, tenantId });
    await logAudit(ctx, user, { action: "save_role", module: "maintenance", referenceId: name, details: `${permissions.length} permissions` });
    return name;
  },
});

export const deleteRole = mutation({
  args: { name: v.string() },
  handler: async (ctx, a) => {
    const user = await requirePermission(ctx, "maintenance.roles");
    const tenantId = user.tenantId;
    if (!tenantId) throw new ConvexError("Chagua biashara kwanza: roles ni za kila biashara peke yake.");
    const name = normalizeRole(a.name);
    const inUse = (await ctx.db.query("users").withIndex("by_scope", (q) => q.eq("tenantId", tenantId)).collect()).some((u) => u.tokenIdentifier === undefined && normalizeRole(u.role) === name);
    if (inUse) throw new ConvexError("Role hii inatumika na watumiaji. Wabadilishie role kwanza.");
    await copyLegacyRolesToBusiness(ctx, tenantId);
    const existing = await ctx.db.query("roles").withIndex("by_tenant_name", (q) => q.eq("tenantId", tenantId).eq("name", name)).first();
    if (!existing) return false;
    await ctx.db.delete("roles", existing._id); // for system roles this resets them to built-in defaults
    await logAudit(ctx, user, { action: "delete_role", module: "maintenance", referenceId: name });
    return true;
  },
});

/** Permissions such as stock.adjust can be given or taken away by a Super Admin only (role or single user). */
function assertSuperAdminKeysUnchanged(actor: Parameters<typeof isSuperAdmin>[0], before: string[] | undefined, after: string[] | undefined) {
  if (isSuperAdmin(actor)) return;
  const only = (keys: string[] | undefined) => (keys ?? []).filter((k) => SUPER_ADMIN_ONLY_PERMISSIONS.includes(k)).sort().join(",");
  if (only(before) !== only(after)) throw new ConvexError("Ruhusa ya kubadili / kufuta stock inatolewa na kuondolewa na Super Admin pekee.");
}

/** Keeps only permissions that may be given to a single user (unknown keys are refused, not silently dropped). */
function cleanExtraPermissions(keys: string[]) {
  const ok = ALL_PERMISSION_KEYS.filter((key) => !SUPER_ADMIN_ONLY_PERMISSIONS.includes(key));
  const bad = keys.filter((k) => !ok.includes(k));
  if (bad.length) throw new ConvexError(`Ruhusa isiyojulikana kwa mtumiaji: ${bad.join(", ")}`);
  return [...new Set(keys)];
}

/** Permissions of his role that are switched OFF for one person. Unknown keys are refused; keys that are never per-person (manager, roles, kiosk, Super-Admin-only) are ignored. */
function cleanDeniedPermissions(keys: string[]) {
  const bad = keys.filter((k) => !ALL_PERMISSION_KEYS.includes(k));
  if (bad.length) throw new ConvexError(`Ruhusa isiyojulikana kwa mtumiaji: ${bad.join(", ")}`);
  return [...new Set(keys.filter((k) => !NOT_PER_USER_PERMISSIONS.includes(k)))];
}

async function allowedMenu(ctx: QueryCtx, tenantId: Id<"tenants"> | undefined, wanted: string[]) {
  const tenant = tenantId ? await ctx.db.get("tenants", tenantId) : null;
  const keys = cleanModules(wanted);
  return tenant?.modules ? keys.filter((k) => (tenant.modules as string[]).includes(k)) : keys;
}

/**
 * A user who was given "maintenance.users" (e.g. a cashier the owner trusted) must never become more powerful than he is:
 *  - he cannot give a role / direct permission that carries something he does not have himself;
 *  - he cannot change, reset or deactivate a user who has more power than he has (otherwise he could take over the owner's account).
 * Super Admin is never limited. Permissions only a Super Admin may give (stock.adjust) are left out of the comparison (they have their own rule).
 */
/**
 * Manager hierarchy. A Manager who was allowed to manage users (maintenance.users) registers and manages Accountant, Cashier, Waiter,
 * Waitress and Viewer as his own staff. He never hands out (or touches) Administrator, Owner or Super Admin. Any other role, such as
 * a custom one, still follows the general rule: nothing above his own permissions.
 */
const MANAGER_STAFF_ROLES = ["accountant", "cashier", "waiter", "waitress", "viewer"];
const ROLES_ABOVE_MANAGER = ["super_admin", "superadmin", "admin", "administrator", "owner", "business_owner"];
const isManagerActor = (actor: UserLike) => normalizeRole(actor.role) === "manager";
const managerStaffRole = (actor: UserLike, role?: string) => isManagerActor(actor) && !!role && MANAGER_STAFF_ROLES.includes(normalizeRole(role));
function assertManagerStaysBelowAdmin(actor: UserLike, role: string | undefined, what: string) {
  if (isManagerActor(actor) && role && ROLES_ABOVE_MANAGER.includes(normalizeRole(role))) throw new ConvexError(`Manager hawezi ${what} Administrator au Super Admin.`);
}
const withoutSuperOnly = (keys: Iterable<string>) => [...new Set(keys)].filter((k) => !SUPER_ADMIN_ONLY_PERMISSIONS.includes(k));
async function assertNotMorePowerful(ctx: QueryCtx, actor: UserLike, wanted: Iterable<string>, message: string) {
  if (isSuperAdmin(actor)) return;
  const mine = new Set(withoutSuperOnly(await effectivePermissionsOf(ctx, actor)));
  const over = withoutSuperOnly(wanted).filter((k) => !mine.has(k));
  if (over.length) throw new ConvexError(`${message} (${over.slice(0, 4).join(", ")}${over.length > 4 ? ", ..." : ""})`);
}
/** Role and direct permissions a user administrator wants to hand out. */
async function assertNoEscalation(ctx: QueryCtx, actor: UserLike, a: { role?: string; tenantId?: Id<"tenants">; extraPermissions?: string[] }) {
  if (isSuperAdmin(actor)) return;
  assertManagerStaysBelowAdmin(actor, a.role, "kumpa mtu role ya");
  const wanted = new Set<string>(a.extraPermissions ?? []);
  // A Manager's own staff roles (Accountant, Cashier, Waiter, Waitress, Viewer) are his to give; direct extra permissions are still compared.
  if (a.role && !managerStaffRole(actor, a.role)) for (const k of await permissionsOfRole(ctx, a.tenantId ?? actor.tenantId, a.role)) wanted.add(k);
  await assertNotMorePowerful(ctx, actor, wanted, "Huwezi kutoa ruhusa ambazo wewe mwenyewe huna");
}
/** The account being managed (edit, reset password, PIN, staff code ...). */
async function assertCanManageTarget(ctx: QueryCtx, actor: UserLike, target: UserLike, requestedRole?: string) {
  if (isSuperAdmin(actor)) return;
  assertManagerStaysBelowAdmin(actor, target.role, "kusimamia");
  assertManagerStaysBelowAdmin(actor, requestedRole, "kumpa mtu role ya");
  // A Manager manages his own staff roles whatever the role's permission list says; only what was given to that one person directly is compared.
  const ownStaff = managerStaffRole(actor, target.role) && (!requestedRole || managerStaffRole(actor, requestedRole));
  const comparable = ownStaff ? (target.extraPermissions ?? []) : await effectivePermissionsOf(ctx, target);
  await assertNotMorePowerful(ctx, actor, comparable, "Huwezi kusimamia mtumiaji mwenye ruhusa nyingi kuliko wewe");
}

/**
 * Roles for the Users form. Needs only "maintenance.users" (NOT "maintenance.roles"): before, the form read the role list through
 * listRoles, which is refused to a staff member who was given user management only, so his Users page could not even load.
 * Only names are returned (no permission lists); \`assignable\` says whether this user may give the role (never more than he has himself).
 */
export const listAssignableRoles = query({
  args: {},
  handler: async (ctx) => {
    const actor = await requirePermission(ctx, "maintenance.users");
    const rows = await rolesOfBusiness(ctx, actor.tenantId);
    const byName = new Map(rows.map((r) => [r.name, r]));
    const names = [...SYSTEM_ROLES.map((r) => ({ name: r.name, displayName: byName.get(r.name)?.displayName ?? r.displayName })), ...rows.filter((r) => !SYSTEM_ROLES.some((x) => x.name === r.name)).map((r) => ({ name: r.name, displayName: r.displayName }))];
    const out: { name: string; displayName: string; assignable: boolean; permissions: string[] }[] = [];
    for (const r of names) {
      let assignable = true;
      if (!isSuperAdmin(actor)) {
        const mine = new Set(withoutSuperOnly(await effectivePermissionsOf(ctx, actor)));
        const rolePermissions = withoutSuperOnly(await permissionsOfRole(ctx, actor.tenantId, r.name));
        assignable = isManagerActor(actor) && ROLES_ABOVE_MANAGER.includes(normalizeRole(r.name)) ? false : managerStaffRole(actor, r.name) || rolePermissions.every((k) => mine.has(k));
      }
      // The permission list lets the Users form pre-tick what the role already gives (and show what was switched off for one person).
      out.push({ ...r, assignable, permissions: withoutSuperOnly(await permissionsOfRole(ctx, actor.tenantId, r.name)) });
    }
    return out;
  },
});

export const listUsers = query({
  args: {},
  handler: async (ctx) => {
    const user = await requirePermission(ctx, "maintenance.users");
    const rows = (await ctx.db.query("users").collect()).filter((r) => r.tokenIdentifier === undefined && (r.username !== undefined || r.email !== undefined));
    // Super Admin who has entered a business sees only that business's users; outside any business he sees everyone.
    const tenantRows = isSuperAdmin(user) && !user.tenantId ? rows : rows.filter((r) => r.tenantId && r.tenantId === user.tenantId);
    // A user tied to one department only manages (and sees) the users of that department.
    const limit = departmentLimit(user);
    const visible = limit ? tenantRows.filter((r) => insideLimit(departmentScope(r), limit)) : tenantRows;
    return visible.map((r) => ({ _id: r._id, name: r.name, username: r.username, role: r.role ?? "viewer", tenantId: r.tenantId, branchId: r.branchId, branchPicked: r.branchPicked === true, branchIds: r.branchIds ?? null, allDepartments: r.allDepartments === true, isActive: r.isActive !== false, requirePasswordChange: !!r.requirePasswordChange, lastLogin: r.lastLogin, menuAccess: r.menuAccess ?? null, extraPermissions: r.extraPermissions ?? [], deniedPermissions: r.deniedPermissions ?? [], ownDataOnly: r.ownDataOnly === true, pinLoginEnabled: r.pinLoginEnabled === true, hasPin: !!r.pinHash, staffCode: r.staffCode ?? "" }));
  },
});

/** How many user places this business uses and how many it may have (max null = no limit). Shown on the Users page. */
export const userQuota = query({
  args: {},
  handler: async (ctx) => {
    const user = await requirePermission(ctx, "maintenance.users");
    return await businessUserQuota(ctx, user.tenantId);
  },
});

/** PIN-only sign-in. The PIN itself identifies the person; failures are counted for the whole system (not per user). */
const PIN_GUARD_KEY = "pin-login";
const PIN_WINDOW_MS = 10 * 60 * 1000; // failures are counted inside this window
const PIN_MAX_FAILURES = 30; // this many wrong PINs in the window pause PIN sign-in for everybody
const PIN_PAUSE_MS = 5 * 60 * 1000; // password sign-in is never paused

export const pinLoginState = internalQuery({
  args: { now: v.number() },
  handler: async (ctx, a) => {
    const guard = await ctx.db.query("pinLoginGuard").withIndex("by_key", (q) => q.eq("key", PIN_GUARD_KEY)).first();
    return { locked: (guard?.lockedUntil ?? 0) > a.now };
  },
});

/** Everybody (active) who owns this PIN fingerprint. More than one = ambiguous = nobody signs in with it. */
export const findPinOwners = internalQuery({
  args: { lookup: v.string(), tenantId: v.optional(v.id("tenants")) },
  handler: async (ctx, a) => {
    const rows = await ctx.db.query("users").withIndex("by_pin_lookup", (q) => q.eq("pinLookup", a.lookup)).take(300);
    return rows
      .filter((u) => (!a.tenantId || u.tenantId === a.tenantId) && u.tokenIdentifier === undefined && u.isActive !== false && u.pinLoginEnabled === true)
      .map((u) => ({ userId: u._id, pinHash: u.pinHash }));
  },
});

/** PINs saved before PIN-only sign-in existed have no fingerprint yet; they are matched once and then upgraded. Skipped for good when none are left. */
export const legacyPinUsers = internalQuery({
  args: { tenantId: v.optional(v.id("tenants")) },
  handler: async (ctx, a) => {
    const done = await ctx.db.query("pinLoginGuard").withIndex("by_key", (q) => q.eq("key", "legacy-done")).first();
    if (done) return { done: true as const, users: [] as Array<{ userId: Id<"users">; pinHash: string }> };
    const rows = await ctx.db.query("users").withIndex("by_pin_lookup", (q) => q.eq("pinLookup", undefined)).take(3000);
    const legacy = rows.filter((u) => (!a.tenantId || u.tenantId === a.tenantId) && u.tokenIdentifier === undefined && !!u.pinHash && u.pinLoginEnabled === true && u.isActive !== false);
    return { done: legacy.length === 0, users: legacy.slice(0, 12).map((u) => ({ userId: u._id, pinHash: u.pinHash! })) };
  },
});

export const markLegacyPinsDone = internalMutation({
  args: {},
  handler: async (ctx) => {
    const done = await ctx.db.query("pinLoginGuard").withIndex("by_key", (q) => q.eq("key", "legacy-done")).first();
    if (!done) await ctx.db.insert("pinLoginGuard", { key: "legacy-done", failures: 0, windowStart: 0 });
  },
});

export const recordPinLogin = internalMutation({
  args: { userId: v.optional(v.id("users")), success: v.boolean(), now: v.number(), upgradeLookup: v.optional(v.string()) },
  handler: async (ctx, a) => {
    const guard = await ctx.db.query("pinLoginGuard").withIndex("by_key", (q) => q.eq("key", PIN_GUARD_KEY)).first();
    if (a.success && a.userId) {
      const user = await ctx.db.get("users", a.userId);
      if (!user || user.tokenIdentifier !== undefined || user.isActive === false || user.pinLoginEnabled !== true) return false;
      await ctx.db.patch("users", user._id, { lastLogin: new Date(a.now).toISOString(), ...(a.upgradeLookup && !user.pinLookup ? { pinLookup: a.upgradeLookup } : {}) });
      if (guard && guard.failures > 0) await ctx.db.patch("pinLoginGuard", guard._id, { failures: 0, windowStart: a.now });
      return true;
    }
    if (!guard) { await ctx.db.insert("pinLoginGuard", { key: PIN_GUARD_KEY, failures: 1, windowStart: a.now }); return false; }
    const fresh = a.now - guard.windowStart > PIN_WINDOW_MS;
    const failures = (fresh ? 0 : guard.failures) + 1;
    await ctx.db.patch("pinLoginGuard", guard._id, failures >= PIN_MAX_FAILURES
      ? { failures: 0, windowStart: a.now, lockedUntil: a.now + PIN_PAUSE_MS }
      : { failures, windowStart: fresh ? a.now : guard.windowStart });
    return false;
  },
});

/** Business id for a typed business code (case-insensitive). Used by PIN sign-in and by the login screen. */
export const tenantIdByCode = internalQuery({
  args: { code: v.string() },
  handler: async (ctx, a) => {
    const code = a.code.trim().toUpperCase();
    if (!code) return null;
    const t = await ctx.db.query("tenants").withIndex("by_code", (q) => q.eq("code", code)).first();
    return t ? t._id : null;
  },
});

/** Used before a PIN is saved: is it already somebody else's IN THE SAME BUSINESS? (never says whose; other businesses are invisible) */
export const assertPinFree = internalQuery({
  args: { lookup: v.string(), tenantId: v.optional(v.id("tenants")), exceptUserId: v.optional(v.id("users")) },
  handler: async (ctx, a) => {
    const rows = await ctx.db.query("users").withIndex("by_pin_lookup", (q) => q.eq("pinLookup", a.lookup)).take(300);
    if (rows.some((u) => u.tenantId === a.tenantId && u.tokenIdentifier === undefined && u.isActive !== false && (!a.exceptUserId || u._id !== a.exceptUserId))) {
      throw new ConvexError("PIN hii tayari inatumika na mtu mwingine kwenye biashara hii. Chagua PIN nyingine.");
    }
    return true;
  },
});

export const listOffices = query({
  args: {},
  handler: async (ctx) => {
    const user = await requireActiveUser(ctx);
    const tenants = (await ctx.db.query("tenants").collect()).filter((t) => isSuperAdmin(user) || t._id === user.tenantId);
    const branches = (await ctx.db.query("branches").collect()).filter((b) => tenants.some((t) => t._id === b.tenantId));
    return { tenants, branches };
  },
});

/** Departments a user belongs to: a list when he was given several, one id when tied to one, null = all departments. */
function departmentScope(user: UserLike): string[] | null {
  if (user.branchIds && user.branchIds.length > 1) return user.branchIds.map(String);
  if (user.branchId && !user.branchPicked) return [String(user.branchId)];
  return null;
}
const sameScope = (x: string[] | null, y: string[] | null) => (x === null || y === null ? x === y : [...x].sort().join() === [...y].sort().join());
const insideLimit = (scope: string[] | null, limit: string[]) => !!scope && scope.every((id) => limit.includes(id));
/** What an actor may manage: null = every department; otherwise only users whose departments are all in this list. */
const departmentLimit = (actor: UserLike) => (isSuperAdmin(actor) ? null : departmentScope(actor));

/** Roles that may work across all departments of a business without an explicit grant. */
const FLOATING_ROLES = ["super_admin", "superadmin", "admin", "administrator", "manager", "owner", "business_owner"];

/** Every department given to a user must exist in the SAME business (a form could send an id from another business). */
async function assertBranchesBelong(ctx: QueryCtx, tenantId: Id<"tenants"> | undefined, ids: Id<"branches">[]) {
  for (const id of ids) {
    const branch = await ctx.db.get("branches", id);
    if (!branch || (tenantId && branch.tenantId !== tenantId)) throw new ConvexError("Branch haihusiani na ofisi iliyochaguliwa.");
  }
}

/**
 * Department rules for creating / changing a user (scope: null = all departments):
 *  1. A user tied to one or a few departments manages only users inside those departments, and can only give them those.
 *  2. In a business WITH departments, staff (cashier, accountant, viewer...) need either department(s) ticked or an explicit
 *     "all departments" grant. Managers/admins may work across all departments without it.
 */
async function assertDepartmentRules(
  ctx: QueryCtx, actor: UserLike,
  next: { role?: string; tenantId?: Id<"tenants">; scope: string[] | null; allDepartments?: boolean },
  existing?: UserLike | null,
  requireDepartment = true,
) {
  const limit = departmentLimit(actor);
  if (limit) {
    if (existing && !insideLimit(departmentScope(existing), limit)) throw new ConvexError("Akaunti yako imefungwa kwenye idara moja (au idara chache ulizopewa); huwezi kusimamia watumiaji wa idara nyingine.");
    if (!insideLimit(next.scope, limit)) throw new ConvexError("Unaweza kuweka watumiaji kwenye idara yako tu (idara ulizopewa).");
  }
  if (!requireDepartment || next.scope || next.allDepartments || !next.tenantId) return;
  const role = normalizeRole(next.role);
  if (FLOATING_ROLES.includes(role) || (role && (await roleHasPermission(ctx, { role }, "system.manager")))) return;
  if ((await activeDepartments(ctx, next.tenantId)).length > 0) {
    throw new ConvexError("Biashara hii ina idara. Chagua idara za mtumiaji huyu (tiki moja au zaidi) au washa 'Idara zote'.");
  }
}

async function assertCanAssign(ctx: QueryCtx, actor: UserLike, target: { role?: string; tenantId?: Id<"tenants">; branchId?: Id<"branches"> }, existing?: UserLike | null) {
  const role = target.role === undefined ? undefined : normalizeRole(target.role);
  assertManagerStaysBelowAdmin(actor, role, "kumpa mtu role ya");
  if (role && ["super_admin", "superadmin"].includes(role) && !isSuperAdmin(actor)) throw new ConvexError("Super Admin pekee ndiye anaweza kutoa role ya Super Admin.");
  // Nobody is ever PROMOTED to Super Admin (not even by a Super Admin): that account belongs to SUPER_ADMIN_USERNAME on the server.
  // Saving an account that already is Super Admin with the same role stays allowed.
  if (role && ["super_admin", "superadmin"].includes(role) && !(existing && isSuperAdmin(existing))) throw new ConvexError("Hakuna anayeweza kupandishwa kuwa Super Admin. Akaunti ya Super Admin imefungwa kwenye SUPER_ADMIN_USERNAME pekee.");
  if (existing && isSuperAdmin(existing) && !isSuperAdmin(actor)) throw new ConvexError("Huwezi kubadilisha akaunti ya Super Admin.");
  if (role && !["super_admin", "superadmin"].includes(role)) {
    const known = SYSTEM_ROLES.some((r) => r.name === role) || (await findRoleRow(ctx, target.tenantId ?? actor.tenantId, role));
    if (!known) throw new ConvexError(`Role "${role}" haipo.`);
  }
  if (!isSuperAdmin(actor)) {
    const tenantId = target.tenantId ?? actor.tenantId;
    if (!actor.tenantId || tenantId !== actor.tenantId) throw new ConvexError("Unaweza kusimamia watumiaji wa ofisi yako tu.");
  }
  if (target.branchId) {
    const branch = await ctx.db.get("branches", target.branchId);
    const tenantId = target.tenantId ?? actor.tenantId;
    if (!branch || (tenantId && branch.tenantId !== tenantId)) throw new ConvexError("Branch haihusiani na ofisi iliyochaguliwa.");
  }
}

/**
 * Change a user's login name WITHOUT touching the password or creating a second account.
 * The login key lives in two places that must change together: users.username/email and the Convex Auth password account
 * (authAccounts.providerAccountId). Both are patched in ONE mutation, so any failure rolls everything back and the old
 * username keeps working; after success the old username no longer exists as a login. The password hash is never read or returned.
 */
export const renameUsername = mutation({
  args: { userId: v.id("users"), newUsername: v.string() },
  handler: async (ctx, a): Promise<{ username: string }> => {
    const username = a.newUsername.trim().toLowerCase();
    if (!/^[a-z0-9][a-z0-9._-]{2,31}$/.test(username)) throw new ConvexError("Username: herufi ndogo/namba 3–32, bila nafasi.");
    const auth = await ctx.runQuery(internal.maintenance.authorizeUserAdmin, { targetUserId: a.userId }); // active actor + maintenance.users + same business/department rules
    const target = await ctx.db.get("users", a.userId);
    if (!target) throw new ConvexError("Mtumiaji hapatikani.");
    if (normalizeRole(target.role) === "super_admin" || normalizeRole(target.role) === "superadmin") throw new ConvexError("Username ya Super Admin haibadilishwi hapa; inafungamana na SUPER_ADMIN_USERNAME kwenye Convex.");
    if (target.username === username) return { username };
    if (username === (process.env.SUPER_ADMIN_USERNAME ?? "").trim().toLowerCase()) throw new ConvexError(`Username "${username}" imehifadhiwa kwa Super Admin.`);
    // Unique only inside the target's own business (a user with no business: global).
    const sameName = target.tenantId
      ? await ctx.db.query("users").withIndex("by_tenant_username", (q) => q.eq("tenantId", target.tenantId).eq("username", username)).first()
      : await ctx.db.query("users").withIndex("by_username", (q) => q.eq("username", username)).first();
    if (sameName && sameName._id !== target._id) throw new ConvexError(`Username "${username}" tayari inatumika ndani ya biashara hii. Chagua jina lingine.`);
    const newEmail = target.tenantId ? scopedLoginEmail(username, target.tenantId) : `${username}@${LOGIN_DOMAIN}`;
    if (await ctx.db.query("authAccounts").withIndex("providerAndAccountId", (q) => q.eq("provider", "password").eq("providerAccountId", newEmail)).first()) throw new ConvexError(`Username "${username}" tayari inatumika. Chagua jina lingine.`);
    const account = await ctx.db.query("authAccounts").withIndex("userIdAndProvider", (q) => q.eq("userId", a.userId).eq("provider", "password")).first();
    if (!account) throw new ConvexError("Akaunti hii haina login ya password; badilisha username haiwezekani bila kuiharibu.");
    const old = target.username;
    await ctx.db.patch("authAccounts", account._id, { providerAccountId: newEmail });
    await ctx.db.patch("users", a.userId, { username, email: newEmail, name: target.name === old ? username : target.name });
    await logAudit(ctx, await requireActiveUser(ctx), { action: "rename_username", module: "maintenance", referenceId: String(a.userId), referenceType: "user", details: `${old ?? "?"} -> ${username}` });
    return { username };
  },
});

export const updateUser = mutation({
  args: {
    userId: v.id("users"), name: v.optional(v.string()), role: v.optional(v.string()),
    tenantId: v.optional(v.id("tenants")), branchId: v.optional(v.id("branches")), clearBranch: v.optional(v.boolean()),
    // Department access from the Users form: ticked departments (1 = tied to it, 2+ = may switch between them) or all departments.
    branchIds: v.optional(v.array(v.id("branches"))), allDepartments: v.optional(v.boolean()),
    isActive: v.optional(v.boolean()), requirePasswordChange: v.optional(v.boolean()),
    menuAccess: v.optional(v.array(v.string())), clearMenuAccess: v.optional(v.boolean()), ownDataOnly: v.optional(v.boolean()), extraPermissions: v.optional(v.array(v.string())),
    deniedPermissions: v.optional(v.array(v.string())), // permissions of his role switched off for this one person
  },
  handler: async (ctx, a) => {
    const actor = await requirePermission(ctx, "maintenance.users");
    const target = await ctx.db.get("users", a.userId);
    if (!target || target.tokenIdentifier !== undefined) throw new ConvexError("Mtumiaji hapatikani.");
    await assertCanAssign(ctx, actor, { role: a.role, tenantId: a.tenantId ?? target.tenantId, branchId: a.branchId }, target);
    await assertCanManageTarget(ctx, actor, target, a.role);
    {
      // Only what is NEW is checked: saving the form with the same role / permissions must keep working for any user administrator.
      const roleChanged = a.role !== undefined && normalizeRole(a.role) !== normalizeRole(target.role);
      const addedExtra = (a.extraPermissions ?? []).filter((k) => !(target.extraPermissions ?? []).includes(k));
      await assertNoEscalation(ctx, actor, { role: roleChanged ? a.role : undefined, tenantId: a.tenantId ?? target.tenantId, extraPermissions: addedExtra });
    }
    const nextRole = a.role !== undefined ? a.role : target.role;
    const nextTenant = a.tenantId ?? target.tenantId;
    // Department access after this edit. The form sends ticked departments / "all departments"; older callers send branchId / clearBranch.
    const viaForm = a.branchIds !== undefined || a.allDepartments !== undefined;
    const legacyChanged = a.clearBranch ? target.branchId !== undefined : a.branchId !== undefined && a.branchId !== target.branchId;
    const deptTouched = viaForm || legacyChanged;
    const next = !deptTouched
      ? { branchId: target.branchId, branchIds: target.branchIds, allDepartments: target.allDepartments, branchPicked: target.branchPicked }
      : viaForm
        ? resolveDepartmentAccess({ branchId: target.branchId, branchIds: a.branchIds, allDepartments: a.allDepartments })
        : { branchId: a.clearBranch ? undefined : a.branchId, branchIds: undefined, allDepartments: undefined, branchPicked: false };
    const touchesDepartment = a.role !== undefined || deptTouched || a.tenantId !== undefined;
    const nextScope = departmentScope(next);
    if (deptTouched) await assertBranchesBelong(ctx, nextTenant, [...(next.branchIds ?? []), ...(next.branchId ? [next.branchId] : [])]);
    if (String(actor._id) === String(target._id)) {
      if (a.isActive === false) throw new ConvexError("Huwezi kuzima akaunti yako mwenyewe.");
      if (a.role !== undefined && normalizeRole(a.role) !== normalizeRole(target.role)) throw new ConvexError("Huwezi kubadilisha role yako mwenyewe.");
      // Otherwise a user tied to one department could free himself by choosing "Zote" on his own account.
      if (deptTouched && (!sameScope(departmentScope(target), nextScope) || !!next.allDepartments !== !!target.allDepartments)) throw new ConvexError("Huwezi kubadilisha idara ya akaunti yako mwenyewe.");
    }
    // Authority (own departments only) is always checked; "must have a department" only when role/department is being changed.
    if (!isSuperAdmin(target)) {
      await assertDepartmentRules(ctx, actor, { role: nextRole, tenantId: nextTenant, scope: nextScope, allDepartments: !!next.allDepartments }, target, touchesDepartment);
    }
    if (isSuperAdmin(target) && (a.isActive === false || (a.role !== undefined && !isSuperAdmin({ role: a.role })))) {
      const others = (await ctx.db.query("users").collect()).filter((u) => u._id !== target._id && u.tokenIdentifier === undefined && isSuperAdmin(u) && u.isActive !== false);
      if (!others.length) throw new ConvexError("Lazima abaki angalau Super Admin mmoja aliye active.");
    }
    const patch: Record<string, unknown> = {};
    if (a.name !== undefined) patch.name = a.name.trim();
    if (a.role !== undefined) patch.role = normalizeRole(a.role);
    if (a.tenantId !== undefined) patch.tenantId = a.tenantId;
    if (deptTouched) { patch.branchId = next.branchId; patch.branchIds = next.branchIds; patch.allDepartments = next.allDepartments; patch.branchPicked = next.branchPicked; }
    if (a.isActive === true && target.isActive === false && target.pinLookup) {
      const owners = await ctx.db.query("users").withIndex("by_pin_lookup", (q) => q.eq("pinLookup", target.pinLookup)).take(300);
      if (owners.some((u) => u._id !== target._id && u.tenantId === target.tenantId && u.tokenIdentifier === undefined && u.isActive !== false)) throw new ConvexError("PIN ya mtumiaji huyu sasa inatumiwa na mtu mwingine. Mwekee PIN mpya kabla ya kumwasha.");
    }
    if (a.isActive === true && target.isActive === false && !isSuperAdmin(actor) && !isSuperAdmin(target)) await assertUserSeatFree(ctx, target.tenantId); // switching a user back on takes a place again
    if (a.isActive !== undefined) patch.isActive = a.isActive;
    if (a.requirePasswordChange !== undefined) patch.requirePasswordChange = a.requirePasswordChange;
    if (a.menuAccess !== undefined || a.clearMenuAccess || a.ownDataOnly !== undefined || a.extraPermissions !== undefined || a.deniedPermissions !== undefined) {
      if (String(actor._id) === String(target._id)) throw new ConvexError("Huwezi kubadilisha menyu au ruhusa za data za akaunti yako mwenyewe.");
      if (isSuperAdmin(target)) throw new ConvexError("Huwezi kubadilisha menyu ya Super Admin.");
    }
    if (a.clearMenuAccess) patch.menuAccess = undefined;
    else if (a.menuAccess !== undefined) patch.menuAccess = await allowedMenu(ctx, a.tenantId ?? target.tenantId, a.menuAccess);
    if (a.ownDataOnly !== undefined) patch.ownDataOnly = a.ownDataOnly ? true : undefined;
    if (a.deniedPermissions !== undefined) patch.deniedPermissions = a.deniedPermissions.length ? cleanDeniedPermissions(a.deniedPermissions) : undefined;
    if (a.extraPermissions !== undefined) {
      assertSuperAdminKeysUnchanged(actor, target.extraPermissions, a.extraPermissions);
      const extras = cleanExtraPermissions(a.extraPermissions);
      patch.extraPermissions = extras;
      // A direct permission must also expose its module in the sidebar, while respecting the business subscription.
      const moduleByPermission: Record<string, string> = {
        "accounts.view": "accounts", "accounts.manage": "accounts",
        "payroll.view": "payroll", "payroll.manage": "payroll",
        "stock.view": "stock", "stock.manage": "stock",
        "purchasing.view": "purchasing", "purchasing.manage": "purchasing",
        "suppliers.view": "purchasing", "suppliers.manage": "purchasing",
        "sales.view": "sales", "sales.manage": "sales",
        "waiterOrders.view": "waiterOrders", "waiterOrders.manage": "waiterOrders",
        "maintenance.users": "maintenance",
      };
      const grantedModules = [...new Set(extras.map(k => moduleByPermission[k]).filter((x): x is string => !!x))];
      if (grantedModules.length) {
        const currentMenu = a.menuAccess ?? target.menuAccess ?? [];
        patch.menuAccess = await allowedMenu(ctx, a.tenantId ?? target.tenantId, [...currentMenu, ...grantedModules]);
      }
    }
    await ctx.db.patch("users", a.userId, patch);
    await logAudit(ctx, actor, { action: "update_user", module: "maintenance", referenceId: String(a.userId), referenceType: "user", details: `${target.username ?? target.name}: ${Object.keys(patch).join(", ")}` });
    return true;
  },
});


/** User Settings: the unique staff code the cashier types to find this person's sales. Unique inside one business (case-insensitive). */
export const setStaffCode = mutation({
  args: { userId: v.id("users"), staffCode: v.string() },
  handler: async (ctx, a) => {
    try { // plain Errors are hidden in production ("Server Error"): surfaceError keeps the real reason (e.g. "Staff code hii inatumika...") visible
    const actor = await requirePermission(ctx, "maintenance.users");
    const target = await ctx.db.get("users", a.userId);
    if (!target || target.tokenIdentifier !== undefined) throw new ConvexError("Mtumiaji hapatikani.");
    if (!isSuperAdmin(actor) && (!actor.tenantId || target.tenantId !== actor.tenantId)) throw new ConvexError("Mtumiaji hapatikani.");
    await assertCanManageTarget(ctx, actor, target);
    const code = a.staffCode.trim().toUpperCase();
    if (code && !/^[A-Z0-9_-]{2,20}$/.test(code)) throw new ConvexError("Staff code: herufi/namba 2-20 (bila nafasi).");
    if (code && target.tenantId) {
      const tenantId = target.tenantId;
      // by_scope is (tenantId, branchId): a prefix query on tenantId alone returns EVERY department of the business, so the code is unique business-wide
      const sameTenant = await ctx.db.query("users").withIndex("by_scope", (q) => q.eq("tenantId", tenantId)).collect();
      if (sameTenant.some((u) => u._id !== target._id && (u.staffCode ?? "").toUpperCase() === code)) throw new ConvexError("Staff code hii inatumika na mtu mwingine.");
    }
    await ctx.db.patch("users", a.userId, { staffCode: code || undefined });
    await logAudit(ctx, actor, { action: "set_staff_code", module: "maintenance", referenceId: String(a.userId), referenceType: "user", details: `${target.username ?? target.name}: ${code ? "staff code imewekwa" : "staff code imeondolewa"}` });
    return true;
    } catch (e) { throw surfaceError(e); }
  },
});

export const saveStaffPin = internalMutation({
  args: { userId: v.id("users"), actorId: v.id("users"), pinHash: v.optional(v.string()), pinLookup: v.optional(v.string()), enabled: v.boolean() },
  handler: async (ctx, a) => {
    const target = await ctx.db.get("users", a.userId);
    if (!target || target.tokenIdentifier !== undefined) throw new ConvexError("Mtumiaji hapatikani.");
    if (a.enabled && !(a.pinHash ?? target.pinHash)) throw new ConvexError("Weka PIN ya tarakimu 4 hadi 6 kabla ya kuwasha Staff PIN.");
    // One PIN = one person INSIDE a business (sign-in asks for the business code + PIN). Other businesses may use the same PIN.
    const lookup = a.pinLookup ?? target.pinLookup;
    if (lookup) {
      const owners = await ctx.db.query("users").withIndex("by_pin_lookup", (q) => q.eq("pinLookup", lookup)).take(300);
      if (owners.some((u) => u._id !== target._id && u.tenantId === target.tenantId && u.tokenIdentifier === undefined && u.isActive !== false)) throw new ConvexError("PIN hii tayari inatumika na mtu mwingine kwenye biashara hii. Chagua PIN nyingine.");
    }
    await ctx.db.patch("users", a.userId, {
      ...(a.pinHash ? { pinHash: a.pinHash } : {}),
      ...(a.pinLookup ? { pinLookup: a.pinLookup } : {}),
      pinLoginEnabled: a.enabled,
      pinFailedAttempts: 0,
      pinLockedUntil: undefined,
    });
    const actor = await ctx.db.get("users", a.actorId);
    await logAudit(ctx, actor, { action: "configure_staff_pin", module: "maintenance", referenceId: String(a.userId), referenceType: "user", details: `${target.username ?? target.name}: ${a.enabled ? "enabled" : "disabled"}${a.pinHash ? ", PIN reset" : ""}` });
    return true;
  },
});

export const setStaffPin = action({
  args: { userId: v.id("users"), pin: v.optional(v.string()), enabled: v.boolean() },
  handler: async (ctx, a) => {
    if (a.pin !== undefined && !PIN_PATTERN.test(a.pin)) throw new ConvexError("PIN lazima iwe tarakimu 4 hadi 6.");
    const auth = await ctx.runQuery(internal.maintenance.authorizeUserAdmin, { targetUserId: a.userId });
    const pinHash = a.pin === undefined ? undefined : await hashStaffPin(a.pin);
    const pinLookup = a.pin === undefined ? undefined : await pinLookupKey(a.pin);
    if (pinLookup) await ctx.runQuery(internal.maintenance.assertPinFree, { lookup: pinLookup, tenantId: auth.targetTenantId, exceptUserId: a.userId });
    await ctx.runMutation(internal.maintenance.saveStaffPin, { userId: a.userId, actorId: auth.actorId, pinHash, pinLookup, enabled: a.enabled });
    return true;
  },
});

export const authorizeUserAdmin = internalQuery({
  args: { targetUserId: v.optional(v.id("users")), role: v.optional(v.string()), tenantId: v.optional(v.id("tenants")), branchId: v.optional(v.id("branches")), branchIds: v.optional(v.array(v.id("branches"))), allDepartments: v.optional(v.boolean()), extraPermissions: v.optional(v.array(v.string())) },
  handler: async (ctx, a) => {
    const actor = await requirePermission(ctx, "maintenance.users");
    if (!a.targetUserId) assertSuperAdminKeysUnchanged(actor, [], a.extraPermissions);
    const target = a.targetUserId ? await ctx.db.get("users", a.targetUserId) : undefined;
    if (a.targetUserId && (!target || target.tokenIdentifier !== undefined)) throw new ConvexError("Mtumiaji hapatikani.");
    await assertCanAssign(ctx, actor, { role: a.role, tenantId: a.tenantId ?? target?.tenantId, branchId: a.branchId }, target);
    if (target) await assertCanManageTarget(ctx, actor, target, a.role); // password reset, rename, PIN: never on an account stronger than the actor's own
    if (!target) await assertNoEscalation(ctx, actor, { role: a.role, tenantId: a.tenantId ?? actor.tenantId, extraPermissions: a.extraPermissions }); // creating: never hand out more than he has
    // The Super Admin sets how many users a business may have; its administrators cannot go past it.
    if (!target && !isSuperAdmin(actor) && !["super_admin", "superadmin"].includes(normalizeRole(a.role))) await assertUserSeatFree(ctx, a.tenantId ?? actor.tenantId);
    if (target) await assertDepartmentRules(ctx, actor, { tenantId: target.tenantId, role: target.role, scope: departmentScope(target) }, target, false); // e.g. password reset
    else if (!["super_admin", "superadmin"].includes(normalizeRole(a.role))) {
      const acc = resolveDepartmentAccess({ branchId: a.branchId, branchIds: a.branchIds, allDepartments: a.allDepartments });
      const tenantId = a.tenantId ?? actor.tenantId;
      await assertBranchesBelong(ctx, tenantId, [...(acc.branchIds ?? []), ...(acc.branchId ? [acc.branchId] : [])]);
      await assertDepartmentRules(ctx, actor, { role: a.role, tenantId, scope: departmentScope(acc), allDepartments: !!acc.allDepartments });
    }
    const policy = await securityPolicy(ctx, actor);
    return { actorId: actor._id, minLength: policy.minPasswordLength as number, forceChange: !!policy.requirePasswordChangeForNewUsers, email: target?.email as string | undefined, username: target?.username as string | undefined, actorTenantId: actor.tenantId, targetTenantId: target?.tenantId };
  },
});

/**
 * Login names are unique INSIDE one business only. "admin" of business A and "admin" of business B are different people and never see each other.
 * This tells createUser whether the name is free in THIS business, reuses a half-created account (setup that never finished),
 * and suggests free alternatives such as "admin1".
 */
export const usernameStatus = internalQuery({
  args: { username: v.string(), tenantId: v.optional(v.id("tenants")), email: v.string() },
  handler: async (ctx, a) => {
    const inBusiness = async (name: string) => a.tenantId
      ? await ctx.db.query("users").withIndex("by_tenant_username", (q) => q.eq("tenantId", a.tenantId).eq("username", name)).first()
      : await ctx.db.query("users").withIndex("by_username", (q) => q.eq("username", name)).first(); // no business (Super Admin): global
    const existing = await inBusiness(a.username);
    // An earlier attempt that created the login but never finished has no business/role yet: found by its own sign-in identity.
    // (Older half-created accounts used the plain global identity, so they are also found by username.)
    const byEmail = await ctx.db.query("users").withIndex("email", (q) => q.eq("email", a.email)).first();
    const byName = await ctx.db.query("users").withIndex("by_username", (q) => q.eq("username", a.username)).first();
    const half = [byEmail, byName].find((u) => u && u.role === undefined && !u.tenantId && u.tokenIdentifier === undefined);
    const orphanId = half?._id;
    const orphanEmail = half?.email;
    if (!existing) return { taken: false as const, orphanId, orphanEmail, suggestions: [] as string[] };
    const free: string[] = [];
    for (const n of [1, 2, 3, 4, 5]) {
      const name = `${a.username}${n}`.slice(0, 32);
      if (/^[a-z0-9][a-z0-9._-]{2,31}$/.test(name) && !(await inBusiness(name))) free.push(name);
      if (free.length === 3) break;
    }
    return { taken: true as const, orphanId: undefined, orphanEmail: undefined, suggestions: free };
  },
});

export const finishUserSetup = internalMutation({
  args: { userId: v.id("users"), actorId: v.id("users"), name: v.string(), username: v.string(), role: v.string(), tenantId: v.optional(v.id("tenants")), branchId: v.optional(v.id("branches")), branchIds: v.optional(v.array(v.id("branches"))), allDepartments: v.optional(v.boolean()), requirePasswordChange: v.boolean(), menuAccess: v.optional(v.array(v.string())), ownDataOnly: v.optional(v.boolean()), extraPermissions: v.optional(v.array(v.string())), deniedPermissions: v.optional(v.array(v.string())) },
  handler: async (ctx, a) => {
    const acc = resolveDepartmentAccess({ branchId: a.branchId, branchIds: a.branchIds, allDepartments: a.allDepartments });
    await ctx.db.patch("users", a.userId, {
      name: a.name, username: a.username, role: normalizeRole(a.role), tenantId: a.tenantId, branchId: acc.branchId, branchIds: acc.branchIds, allDepartments: acc.allDepartments, branchPicked: acc.branchPicked, isActive: true, requirePasswordChange: a.requirePasswordChange,
      menuAccess: a.menuAccess ? await allowedMenu(ctx, a.tenantId, a.menuAccess) : undefined, ownDataOnly: a.ownDataOnly ? true : undefined, extraPermissions: a.extraPermissions?.length ? cleanExtraPermissions(a.extraPermissions) : undefined,
      deniedPermissions: a.deniedPermissions?.length ? cleanDeniedPermissions(a.deniedPermissions) : undefined,
    });
    const actor = await ctx.db.get("users", a.actorId);
    await logAudit(ctx, actor, { action: "create_user", module: "maintenance", referenceId: String(a.userId), referenceType: "user", details: `${a.username} (${a.role})` });
  },
});

export const logUserEvent = internalMutation({
  args: { actorId: v.id("users"), action: v.string(), details: v.string(), result: v.optional(v.string()) },
  handler: async (ctx, a) => { await logAudit(ctx, await ctx.db.get("users", a.actorId), { action: a.action, module: "maintenance", details: a.details, result: a.result }); },
});

export const createUser = action({
  args: {
    name: v.string(), username: v.string(), password: v.optional(v.string()), role: v.string(),
    tenantId: v.optional(v.id("tenants")), branchId: v.optional(v.id("branches")),
    branchIds: v.optional(v.array(v.id("branches"))), allDepartments: v.optional(v.boolean()),
    menuAccess: v.optional(v.array(v.string())), ownDataOnly: v.optional(v.boolean()), extraPermissions: v.optional(v.array(v.string())),
    deniedPermissions: v.optional(v.array(v.string())),
    // Staff who sign in with a PIN only (waiter / waitress): the PIN is saved together with the account, after the system checked nobody else has it.
    pin: v.optional(v.string()), pinLoginEnabled: v.optional(v.boolean()),
  },
  handler: async (ctx, a): Promise<string> => {
    const username = a.username.trim().toLowerCase();
    if (!/^[a-z0-9][a-z0-9._-]{2,31}$/.test(username)) throw new ConvexError("Username: herufi ndogo/namba 3–32, bila nafasi.");
    const auth = await ctx.runQuery(internal.maintenance.authorizeUserAdmin, { role: a.role, tenantId: a.tenantId, branchId: a.branchId, branchIds: a.branchIds, allDepartments: a.allDepartments, extraPermissions: a.extraPermissions });
    const pinOnlyRole = ["waiter", "waitress"].includes(normalizeRole(a.role));
    if (a.pin !== undefined && a.pin !== "" && !PIN_PATTERN.test(a.pin)) throw new ConvexError("PIN lazima iwe tarakimu 4 hadi 6.");
    if (pinOnlyRole && !a.pin) throw new ConvexError("Mhudumu husajiliwa kwa PIN: weka PIN ya tarakimu 4 hadi 6.");
    const newPin = a.pin ? a.pin : undefined;
    const newPinLookup = newPin ? await pinLookupKey(newPin) : undefined;
    // A PIN-only person has no password to remember: the account gets a long random one nobody knows (an administrator can still reset it).
    const password = pinOnlyRole && !a.password ? `${crypto.randomUUID()}${crypto.randomUUID()}` : (a.password ?? "");
    if (!pinOnlyRole && password.length < auth.minLength) throw new ConvexError(`Password iwe angalau herufi ${auth.minLength}.`);
    const tenantId = a.tenantId ?? auth.actorTenantId;
    if (!["super_admin", "superadmin"].includes(normalizeRole(a.role)) && !tenantId) throw new ConvexError("Chagua ofisi kwa mtumiaji huyu.");
    if (newPinLookup) await ctx.runQuery(internal.maintenance.assertPinFree, { lookup: newPinLookup, tenantId }); // refuse BEFORE any account is created (same business only)
    // A business user gets a business-scoped login identity; only a user with no business (Super Admin) uses the plain global one.
    const email = tenantId ? scopedLoginEmail(username, tenantId) : `${username}@${LOGIN_DOMAIN}`;
    if (username === (process.env.SUPER_ADMIN_USERNAME ?? "").trim().toLowerCase()) throw new ConvexError(`Username "${username}" imehifadhiwa kwa Super Admin. Chagua jina lingine.`);
    const status = await ctx.runQuery(internal.maintenance.usernameStatus, { username, tenantId, email });
    if (status.taken) {
      const hint = status.suggestions.length ? ` Jaribu: ${status.suggestions.join(", ")}.` : "";
      throw new ConvexError(`Username "${username}" tayari inatumika ndani ya biashara hii (jina la mtumiaji ni la kipekee ndani ya biashara moja; biashara nyingine zinaweza kutumia jina hilo hilo).${hint}`);
    }
    let userId: Id<"users">;
    if (status.orphanId) {
      // An earlier attempt created the login but never finished: complete it with the new password instead of failing forever.
      try { await modifyAccountCredentials(ctx, { provider: "password", account: { id: status.orphanEmail ?? email, secret: password } }); }
      catch (e) { throw new ConvexError(`Username "${username}" imeshatumika bila kukamilika. Tumia jina lingine. Sababu: ${String((e as Error)?.message ?? e)}`); }
      userId = status.orphanId;
    } else {
      try {
        const { user } = await createAccount(ctx, {
          provider: "password", account: { id: email, secret: password },
          profile: { email, name: a.name.trim() || username, username },
        });
        userId = user._id;
      } catch (e) {
        if (/already exists|exists/i.test(String((e as Error)?.message ?? e))) { const err = new Error(`Username "${username}" tayari inatumika. Chagua jina lingine. Sababu: ${String((e as Error)?.message ?? e)}`) as Error & { cause?: unknown }; err.cause = e; throw err; }
        throw e;
      }
    }
    await ctx.runMutation(internal.maintenance.finishUserSetup, {
      userId, actorId: auth.actorId, name: a.name.trim() || username, username, role: a.role,
      tenantId, branchId: a.branchId, branchIds: a.branchIds, allDepartments: a.allDepartments, requirePasswordChange: pinOnlyRole ? false : auth.forceChange, menuAccess: a.menuAccess, ownDataOnly: a.ownDataOnly, extraPermissions: a.extraPermissions, deniedPermissions: a.deniedPermissions,
    });
    if (newPin && newPinLookup) {
      await ctx.runMutation(internal.maintenance.saveStaffPin, { userId, actorId: auth.actorId, pinHash: await hashStaffPin(newPin), pinLookup: newPinLookup, enabled: a.pinLoginEnabled ?? true });
    }
    return String(userId);
  },
});

export const resetUserPassword = action({
  args: { userId: v.id("users"), newPassword: v.string() },
  handler: async (ctx, a) => {
    const auth = await ctx.runQuery(internal.maintenance.authorizeUserAdmin, { targetUserId: a.userId });
    if (a.newPassword.length < auth.minLength) throw new ConvexError(`Password iwe angalau herufi ${auth.minLength}.`);
    const email = auth.email ?? (auth.username ? `${auth.username}@${LOGIN_DOMAIN}` : undefined);
    if (!email) throw new ConvexError("Mtumiaji huyu hana account ya password.");
    await modifyAccountCredentials(ctx, { provider: "password", account: { id: email, secret: a.newPassword } });
    await invalidateSessions(ctx, { userId: a.userId });
    await ctx.runMutation(internal.maintenance.logUserEvent, { actorId: auth.actorId, action: "reset_password", details: auth.username ?? email });
    return true;
  },
});

export const changeOwnPassword = action({
  args: { currentPassword: v.string(), newPassword: v.string() },
  handler: async (ctx, a) => {
    const me = await ctx.runQuery(internal.maintenance.whoAmI, {});
    if (a.newPassword.length < me.minLength) throw new ConvexError(`Password mpya iwe angalau herufi ${me.minLength}.`);
    if (a.newPassword === a.currentPassword) throw new ConvexError("Password mpya lazima itofautiane na ya sasa.");
    try {
      await retrieveAccount(ctx, { provider: "password", account: { id: me.email, secret: a.currentPassword } });
    } catch {
      throw new ConvexError("Password ya sasa si sahihi.");
    }
    await modifyAccountCredentials(ctx, { provider: "password", account: { id: me.email, secret: a.newPassword } });
    // Anyone else holding the old password (other devices / browsers) is signed out; this session stays.
    await invalidateSessions(ctx, { userId: me.userId, ...(me.sessionId ? { except: [me.sessionId as Id<"authSessions">] } : {}) });
    await ctx.runMutation(internal.maintenance.markPasswordChanged, { userId: me.userId });
    return true;
  },
});

export const whoAmI = internalQuery({
  args: {},
  handler: async (ctx) => {
    const user = await requireActiveUser(ctx, undefined, { allowPasswordChange: true }); // the one call a user who must change the password is allowed to make
    const identity = await ctx.auth.getUserIdentity();
    const sessionId = String(identity?.subject ?? "").split("|")[1];
    const policy = await securityPolicy(ctx, user);
    const email = user.email ?? (user.username ? `${user.username}@${LOGIN_DOMAIN}` : undefined);
    if (!email) throw new ConvexError("Akaunti haina login ya password.");
    return { userId: user._id, email, sessionId: sessionId || undefined, minLength: policy.minPasswordLength as number };
  },
});

export const markPasswordChanged = internalMutation({
  args: { userId: v.id("users") },
  handler: async (ctx, a) => {
    await ctx.db.patch("users", a.userId, { requirePasswordChange: false });
    await logAudit(ctx, await ctx.db.get("users", a.userId), { action: "change_own_password", module: "maintenance" });
  },
});

/* ───────────────────────── Audit trail ───────────────────────── */

export const listAudit = query({
  args: { module: v.optional(v.string()), limit: v.optional(v.number()), tenantId: v.optional(v.id("tenants")) },
  handler: async (ctx, a) => {
    const user = await requirePermission(ctx, "maintenance.audit.view");
    const limit = Math.min(Math.max(a.limit ?? 300, 1), 1000);
    const mod = a.module;
    // Business-level logs are read through the (tenantId, timestamp) index so a business only ever scans its OWN logs.
    // Super Admin: the business he chose in the filter, else the business he is working in, else every business.
    // Without this a busy business filled the newest rows and the quieter ones never appeared.
    const tenantId = isSuperAdmin(user) ? (a.tenantId ?? user.tenantId) : user.tenantId;
    let rows;
    if (tenantId) {
      const q = ctx.db.query("auditLogs").withIndex("by_scope", (i) => i.eq("tenantId", tenantId)).order("desc");
      rows = await (mod ? q.filter((f) => f.eq(f.field("module"), mod)) : q).take(limit);
    } else if (isSuperAdmin(user)) {
      const q = ctx.db.query("auditLogs").withIndex("by_timestamp").order("desc");
      rows = await (mod ? q.filter((f) => f.eq(f.field("module"), mod)) : q).take(limit);
    } else {
      return [];
    }
    // Every row says which business it belongs to (Super Admin looks at many).
    const names = new Map<string, string>();
    for (const t of await ctx.db.query("tenants").collect()) names.set(String(t._id), t.name);
    // Deleted orders / cancelled invoices are recorded for Super Admin only: everybody else does not see those rows.
    const hiddenActions = new Set(["cancel_waiter_order", "cancel_selling_point_bill", "void_invoice"]);
    const shown = isSuperAdmin(user) ? rows : rows.filter((r) => !hiddenActions.has(r.action));
    return shown.map((r) => ({ ...r, tenantName: r.tenantId ? names.get(String(r.tenantId)) ?? "—" : "—" }));
  },
});

/* ───────────────────────── Backup (export) ───────────────────────── */

export const BACKUP_TABLES = [
  "tenants", "branches", "tenantSettings", "users", "roles", "companySettings", "financialPeriods", "appSettings", "paymentMethods",
  "productGroups", "unitsOfMeasure", "products", "purchasePriceHistory", "suppliers", "purchaseSequences",
  "purchases", "purchaseLines", "purchaseOrders", "purchaseOrderLines", "goodsReceivedNotes", "grnLines",
  "supplierPayments", "purchaseReturns", "purchaseReturnLines", "clients", "invoices", "invoiceLines",
  "customerPayments", "salesReturns", "stockMovements", "stockAdjustments", "stockLots", "stockSerials", "stockLotAllocations", "employees", "attendance",
  "workSchedules", "offDays", "attendanceRules", "payrollPeriods", "payrollRecords", "accounts", "journalEntries", "journalLines", "expenses", "auditLogs",
] as const;

export const backupTables = query({
  args: {},
  handler: async (ctx) => { await requireSuperAdminUser(ctx); return [...BACKUP_TABLES]; },
});

/** Paged export of one table. Password hashes/sessions (auth* tables) are never exported. */
export const exportTable = query({
  args: { table: v.string(), cursor: v.union(v.string(), v.null()) },
  handler: async (ctx, a) => {
    await requireSuperAdminUser(ctx);
    if (!(BACKUP_TABLES as readonly string[]).includes(a.table)) throw new ConvexError("Table hairuhusiwi.");
    const page = await dynamicDb(ctx.db).query(a.table).paginate({ numItems: 400, cursor: a.cursor });
    return { rows: page.page, isDone: page.isDone, cursor: page.continueCursor };
  },
});

export const recordBackup = mutation({
  args: { tables: v.number(), rows: v.number() },
  handler: async (ctx, a) => {
    const user = await requireSuperAdminUser(ctx);
    await logAudit(ctx, user, { action: "backup_export", module: "maintenance", details: `${a.tables} tables, ${a.rows} rows` });
  },
});

/* ───────────────────────── Database maintenance ───────────────────────── */

const SCOPED_TABLES = [
  "suppliers", "products", "clients", "productGroups", "unitsOfMeasure", "purchases", "purchaseOrders", "goodsReceivedNotes",
  "supplierPayments", "purchaseReturns", "invoices", "customerPayments", "stockMovements", "stockAdjustments",
  "employees", "accounts", "expenses", "companySettings", "financialPeriods",
] as const;

export const healthCheck = query({
  args: {},
  handler: async (ctx) => {
    await requireSuperAdminUser(ctx);
    const counts: { table: string; count: number; capped: boolean }[] = [];
    for (const t of BACKUP_TABLES) {
      const rows = await dynamicDb(ctx.db).query(t).take(5001);
      counts.push({ table: t, count: Math.min(rows.length, 5000), capped: rows.length > 5000 });
    }
    const unscoped: { table: string; count: number }[] = [];
    for (const t of SCOPED_TABLES) {
      const rows = await dynamicDb(ctx.db).query(t).take(2000);
      const n = rows.filter((r) => r.tenantId === undefined).length;
      if (n) unscoped.push({ table: t, count: n });
    }
    const users = await ctx.db.query("users").collect();
    const profiles = users.filter((u) => u.tokenIdentifier === undefined && (u.username !== undefined || u.email !== undefined));
    const suppliers = await ctx.db.query("suppliers").take(2000);
    const seen = new Map<string, number>();
    for (const s of suppliers) seen.set(s.code, (seen.get(s.code) ?? 0) + 1);
    return {
      counts, unscoped,
      legacyProfiles: users.filter((u) => u.tokenIdentifier !== undefined).length,
      usersWithoutRole: profiles.filter((u) => !u.role).length,
      usersWithoutOffice: profiles.filter((u) => !isSuperAdmin(u) && !u.tenantId).length,
      duplicateSupplierCodes: [...seen.entries()].filter(([, n]) => n > 1).map(([code]) => code),
      superAdmins: profiles.filter((u) => isSuperAdmin(u) && u.isActive !== false).length,
    };
  },
});

/** Attach legacy records that have no office/branch to the Super Admin's default office/branch (batched). */
export const assignUnscoped = mutation({
  args: {},
  handler: async (ctx) => {
    const user = await requireSuperAdminUser(ctx);
    const scope = await resolveWriteScope(ctx, user, { tenantWide: true });
    if (!scope.tenantId) throw new ConvexError("Unda ofisi kwanza (Super Admin > Ofisi) kisha jaribu tena.");
    let updated = 0;
    for (const t of SCOPED_TABLES) {
      if (updated >= 400) break;
      const rows = await dynamicDb(ctx.db).query(t).take(500);
      for (const r of rows) {
        if (r.tenantId !== undefined || updated >= 400) continue;
        await dynamicDb(ctx.db).patch(t, r._id, { ...scope });
        updated++;
      }
    }
    await logAudit(ctx, user, { action: "assign_unscoped_records", module: "maintenance", details: `${updated} records` });
    return { updated, more: updated >= 400 };
  },
});

export const purgeAuditLogs = mutation({
  args: { olderThanDays: v.number() },
  handler: async (ctx, a) => {
    const user = await requireSuperAdminUser(ctx);
    if (!(a.olderThanDays >= 30)) throw new ConvexError("Futa logs zilizo za zaidi ya siku 30 tu.");
    const cutoff = new Date(Date.now() - a.olderThanDays * 86400000).toISOString();
    const old = await ctx.db.query("auditLogs").withIndex("by_timestamp", (q) => q.lt("timestamp", cutoff)).take(500);
    for (const r of old) await ctx.db.delete("auditLogs", r._id);
    await logAudit(ctx, user, { action: "purge_audit_logs", module: "maintenance", details: `${old.length} older than ${a.olderThanDays} days` });
    return { deleted: old.length, more: old.length === 500 };
  },
});

/* ───────────────────────── Clear Data File (Super Admin + Super Admin password) ───────────────────────── */

/**
 * `journalSources` = delete the journal entries (and their lines) that were posted by these kinds of documents (sales, purchases ...),
 * `movementTypes` = delete the stock movements written by these kinds of documents. Reports (Profit & Loss, stock history, item history...)
 * are calculated from those rows, so a category is only really "cleared, nothing left" when they go too.
 */
type ClearStep = { table: string; index?: string; children?: { table: string; index: string; field: string }[]; via?: "clients" | "products"; resetStock?: boolean; resetBalances?: boolean; resetOpening?: boolean; journalSources?: string[]; movementTypes?: string[]; restoreStock?: boolean };
type ClearCategory = { label: string; description: string; steps: ClearStep[]; resetSequences?: ("salesSequences" | "purchaseSequences")[]; rebuildStats?: boolean };

/** What the Super Admin can wipe. Child tables (lines) are removed together with their parent record. */
export const CLEAR_CATEGORIES: Record<string, ClearCategory> = {
  invoices: {
    label: "Sales Invoices", description: "Invoices za mauzo, malipo ya wateja, sales returns, bili za wateja, mauzo ya Selling Point, madeni ya kuanzia ya wateja (opening balance), PAMOJA na ripoti zake zote (journals za mauzo, historia ya stock ya mauzo, ripoti za kipindi). Ukichagua Sales peke yake, idadi ya stock inarudishwa kama mauzo hayajawahi kutokea; ukichagua pia Stock au Products, vyote vinafutwa. Hakuna kinachobaki.",
    steps: [
      { table: "customerPayments" },
      { table: "salesReturns", via: "clients" },
      { table: "customerBills" },
      { table: "waiterCollections", index: "by_tenant_date" },
      { table: "waiterOrders", index: "by_scope_status" },
      { table: "invoices", children: [{ table: "invoiceLines", index: "by_invoice", field: "invoiceId" }] },
      // What the reports read: sales journals (profit & loss, cash, receivables), the stock the sales took out (item history) and saved period reports.
      { table: "journalEntries", journalSources: ["sale", "sale_edit", "sale_return", "sale_void", "sale_unpay", "payment", "waiter_sale"] },
      { table: "stockMovements", movementTypes: ["sale", "sale_return", "waiter_order", "waiter_order_cancel"], restoreStock: true },
      // Customer reports and statements add the customer's opening (carried-over) debt to what the invoices left: it goes to 0 too, or the debt would still show.
      { table: "clients", resetOpening: true },
      { table: "reportRuns", index: "by_tenant" },
    ],
    resetSequences: ["salesSequences"], rebuildStats: true,
  },
  purchases: {
    label: "Purchases", description: "Manunuzi, purchase orders, GRN, malipo ya suppliers na purchase returns, madeni ya kuanzia ya suppliers (opening balance), PAMOJA na ripoti zake zote (journals za manunuzi, historia ya stock ya manunuzi, ripoti za kipindi). Hakuna kinachobaki.",
    steps: [
      { table: "supplierPayments" },
      { table: "purchaseReturns", children: [{ table: "purchaseReturnLines", index: "by_return", field: "returnId" }] },
      { table: "goodsReceivedNotes", children: [{ table: "grnLines", index: "by_grn", field: "grnId" }] },
      { table: "purchaseOrders", children: [{ table: "purchaseOrderLines", index: "by_order", field: "orderId" }] },
      { table: "purchases", children: [{ table: "purchaseLines", index: "by_purchase", field: "purchaseId" }] },
      { table: "purchasePriceHistory", via: "products" },
      { table: "journalEntries", journalSources: ["purchase", "purchase_edit", "purchase_void", "grn", "grn_void", "purchase_return", "purchase_return_void", "supplier_payment"] },
      { table: "stockMovements", movementTypes: ["purchase", "purchase_edit", "purchase_void", "grn", "grn_void", "purchase_return", "purchase_return_void"] },
      // Supplier statements and purchase reports add the supplier's opening (carried-over) debt: it goes to 0 too.
      { table: "suppliers", resetOpening: true },
      { table: "reportRuns", index: "by_tenant" },
    ],
    resetSequences: ["purchaseSequences"], rebuildStats: true,
  },
  suppliers: { label: "Suppliers", description: "Orodha ya suppliers wote", steps: [{ table: "suppliers" }] },
  customers: { label: "Customers", description: "Orodha ya wateja wote (clients)", steps: [{ table: "salesReturns", via: "clients" }, { table: "clients" }], rebuildStats: true },
  stock: {
    label: "Stock", description: "Stock movements, adjustments, Store/Ghala (stock, transfers na movements), journals za stock, ripoti zote za stock na idadi ya bidhaa zote kuwa 0. Hakuna kinachobaki.",
    steps: [
      { table: "stockMovements" }, { table: "stockAdjustments" },
      { table: "warehouseMovements", index: "by_tenant_date" }, { table: "stockTransferLines", index: "by_tenant" }, { table: "stockTransfers", index: "by_tenant" }, { table: "warehouseStock", index: "by_tenant" },
      { table: "journalEntries", journalSources: ["stock_adjustment", "opening_stock", "cost_fix"] },
      { table: "products", resetStock: true },
      { table: "reportRuns", index: "by_tenant" },
    ], rebuildStats: true,
  },
  products: {
    label: "Products", description: "Bidhaa zote, makundi (groups) na units",
    steps: [{ table: "purchasePriceHistory", via: "products" }, { table: "products" }, { table: "productGroups" }, { table: "unitsOfMeasure" }], rebuildStats: true,
  },
  bills: {
    label: "Bills (gharama)", description: "Bili za gharama (umeme, kodi, usafiri...), malipo yake, journals zake na ripoti za kipindi zilizohifadhiwa. Zinazodaiwa kwenye dashibodi zinakuwa 0. (Bili za wateja zinafutwa na Sales Invoices.)",
    steps: [
      { table: "billPayments" }, { table: "bills" },
      { table: "journalEntries", journalSources: ["bill", "bill_payment", "bill_void", "bill_edit"] },
      { table: "reportRuns", index: "by_tenant" },
    ],
    rebuildStats: true,
  },
  transactions: {
    label: "Transaction Files", description: "Journal entries ZOTE (ndizo zinazotengeneza Profit & Loss, Trial Balance, Balance Sheet na ripoti za kipindi), expenses, capital receipts, bills za gharama na salio la accounts kuwa 0",
    steps: [
      { table: "journalLines" }, { table: "journalEntries" }, { table: "expenses" }, { table: "capitalReceipts" }, { table: "directorFunds" },
      { table: "billPayments" }, { table: "bills" }, { table: "accounts", resetBalances: true },
      { table: "reportRuns", index: "by_tenant" },
    ],
    rebuildStats: true,
  },
  auditLogs: { label: "Audit Logs", description: "Kumbukumbu zote za shughuli (audit trail)", steps: [{ table: "auditLogs" }] },
};

const CLEAR_BATCH = 60;

/** Super Admin check + selected business, used by the clear action before it asks for the password. */
export const authorizeClear = internalQuery({
  args: { categories: v.array(v.string()), branchId: v.optional(v.id("branches")), wholeBusiness: v.optional(v.boolean()) },
  handler: async (ctx, a) => {
    const user = await requireSuperAdminUser(ctx);
    if (!user.tenantId) throw new ConvexError("Chagua biashara kwanza kabla ya kufuta data.");
    // Department scope: the department chosen on the form, else the one the Super Admin is working in. Only an explicit "whole business" wipes every department.
    if (a.wholeBusiness && a.branchId) throw new ConvexError("Chagua idara moja AU biashara nzima, si vyote viwili.");
    // NEVER fall back to "whole business": with no department and no explicit whole-business flag nothing is deleted.
    const branchId = a.wholeBusiness ? undefined : a.branchId;
    if (!a.wholeBusiness && !branchId) throw new ConvexError("Chagua idara moja AU bonyeza waziwazi 'Biashara nzima'. Bila uchaguzi huu hakuna kinachofutwa.");
    const branch = branchId ? await ctx.db.get("branches", branchId) : null;
    if (branchId && (!branch || branch.tenantId !== user.tenantId)) throw new ConvexError("Idara haihusiani na biashara iliyochaguliwa.");
    if (branchId && a.categories.includes("auditLogs")) throw new ConvexError("Audit Logs ni za biashara nzima (hazigawanywi kwa idara). Chagua 'Biashara nzima' ili kuzifuta.");
    if (!a.categories.length) throw new ConvexError("Chagua angalau kundi moja la data.");
    const unknown = a.categories.filter((c) => !CLEAR_CATEGORIES[c]);
    if (unknown.length) throw new ConvexError(`Kundi lisilojulikana: ${unknown.join(", ")}`);
    const email = user.email ?? (user.username ? `${user.username}@${LOGIN_DOMAIN}` : undefined);
    if (!email) throw new ConvexError("Akaunti haina login ya password.");
    const tenant = await ctx.db.get("tenants", user.tenantId);
    return { actorId: user._id, tenantId: user.tenantId, email, tenantName: tenant?.name ?? "", branchId, branchName: branch?.name ?? "" };
  },
});

/** Deletes up to one batch of a single step for one business. Returns `done: true` once the step has nothing left. */
export const clearStepBatch = internalMutation({
  args: { actorId: v.id("users"), tenantId: v.id("tenants"), category: v.string(), step: v.number(), restoreStock: v.optional(v.boolean()), branchId: v.optional(v.id("branches")) },
  handler: async (ctx, a) => {
    const actor = await ctx.db.get("users", a.actorId);
    if (!actor || !isSuperAdmin(actor) || actor.isActive === false) throw new ConvexError("Forbidden: Super Admin only");
    const step = CLEAR_CATEGORIES[a.category]?.steps[a.step];
    if (!step) throw new ConvexError("Hatua haipo.");
    const db = dynamicDb(ctx.db);
    let deleted = 0;
    // With a department chosen, ONLY that department's rows go (tenant-wide master data and the other departments stay untouched).
    const branchId = a.branchId;
    if (branchId) {
      const b = await ctx.db.get("branches", branchId);
      if (!b || b.tenantId !== a.tenantId) throw new ConvexError("Idara haihusiani na biashara.");
    }

    const removeWithChildren = async (doc: DynamicDoc) => {
      for (const c of step.children ?? []) {
        const kids = await db.query(c.table).withIndex(c.index, (q) => q.eq(c.field, doc._id)).collect();
        for (const k of kids) await db.delete(c.table, k._id);
      }
      await db.delete(step.table, doc._id);
    };

    // A customer that another department has invoiced (a Super Admin may sell across departments) must survive this department's wipe.
    const usedByOtherDepartment = async (clientId: Id<"clients">) => {
      if (!branchId) return false;
      const invs = await ctx.db.query("invoices").withIndex("by_client", (q) => q.eq("clientId", clientId)).collect();
      return invs.some((i) => i.branchId !== branchId);
    };

    if (step.via) {
      // Tables without their own tenantId: reach them through the business's clients / products.
      const [childTable, index, field] = step.table === "salesReturns" ? ["salesReturns", "by_client", "clientId"] : ["purchasePriceHistory", "by_product", "productId"];
      const parents = await db.query(step.via).withIndex("by_scope", (q) => (branchId ? q.eq("tenantId", a.tenantId).eq("branchId", branchId) : q.eq("tenantId", a.tenantId))).collect();
      for (const p of parents) {
        if (childTable === "salesReturns" && await usedByOtherDepartment(p._id as Id<"clients">)) continue;
        const rows = await db.query(childTable).withIndex(index, (q) => q.eq(field, p._id)).take(200);
        for (const r of rows) {
          if (branchId && childTable === "salesReturns" && r.branchId !== branchId) continue; // another department's return stays
          if (childTable === "salesReturns") for (const l of await db.query("salesReturnLines").withIndex("by_return", (q) => q.eq("returnId", r._id)).collect()) await db.delete("salesReturnLines", l._id);
          await db.delete(childTable, r._id); deleted++;
        }
        if (deleted >= 400) return { done: false, deleted };
      }
      return { done: true, deleted };
    }

    if (step.journalSources) {
      // Journal entries posted by these documents, with their lines.
      const sources = step.journalSources;
      // eslint-disable-next-line @convex-dev/no-filter-in-query -- one-off Super Admin wipe: the document kind has no index, the scan stops after one batch of matches
      const entries = await ctx.db.query("journalEntries").withIndex("by_scope", (q) => (branchId ? q.eq("tenantId", a.tenantId).eq("branchId", branchId) : q.eq("tenantId", a.tenantId))).filter((q) => q.or(...sources.map((src) => q.eq(q.field("sourceType"), src)))).take(CLEAR_BATCH);
      for (const e of entries) {
        for (const l of await ctx.db.query("journalLines").withIndex("by_entry", (q) => q.eq("entryId", e._id)).collect()) await ctx.db.delete("journalLines", l._id);
        await ctx.db.delete("journalEntries", e._id); deleted++;
      }
      return { done: entries.length < CLEAR_BATCH, deleted };
    }

    if (step.movementTypes) {
      const types = step.movementTypes;
      // eslint-disable-next-line @convex-dev/no-filter-in-query -- one-off Super Admin wipe: the document kind has no index, the scan stops after one batch of matches
      const moves = await ctx.db.query("stockMovements").withIndex("by_scope", (q) => (branchId ? q.eq("tenantId", a.tenantId).eq("branchId", branchId) : q.eq("tenantId", a.tenantId))).filter((q) => q.or(...types.map((t) => q.eq(q.field("movementType"), t)))).take(CLEAR_BATCH);
      for (const m of moves) {
        // Sales cleared on their own: the goods the sales took out go back on the shelf (a return that was put back comes off again),
        // so the quantities look as if these sales never happened. Not done when Stock / Products are cleared in the same run: that wipes the quantities anyway.
        if (step.restoreStock && a.restoreStock === true) {
          const product = await ctx.db.get("products", m.productId);
          // Department wipe: only products that belong to THIS department get their quantity back. A business-wide (shared) product
          // is also sold by other departments, so its quantity is never changed by one department's wipe.
          if (product && product.tenantId === a.tenantId && (!branchId || product.branchId === branchId)) {
            const back = (m.qtyOut ?? 0) - (m.qtyIn ?? 0);
            if (back !== 0) await ctx.db.patch("products", product._id, { currentQty: Math.round((product.currentQty + back) * 1e6) / 1e6 });
          }
        }
        await ctx.db.delete("stockMovements", m._id); deleted++;
      }
      return { done: moves.length < CLEAR_BATCH, deleted };
    }

    if (step.resetStock || step.resetBalances || step.resetOpening) {
      const rows = await db.query(step.table).withIndex("by_scope", (q) => (branchId ? q.eq("tenantId", a.tenantId).eq("branchId", branchId) : q.eq("tenantId", a.tenantId))).collect();
      for (const r of rows) {
        if (step.resetStock && (r.currentQty !== 0 || r.openingQty !== 0)) { await db.patch(step.table, r._id, { currentQty: 0, openingQty: 0 }); deleted++; }
        if (step.resetBalances && r.balance !== 0) { await db.patch(step.table, r._id, { balance: 0 }); deleted++; }
        if (step.resetOpening && r.openingBalance !== 0) { await db.patch(step.table, r._id, { openingBalance: 0 }); deleted++; }
        if (deleted >= 400) return { done: false, deleted };
      }
      return { done: true, deleted };
    }

    if (branchId) {
      // Tables whose index does not start with (tenant, department): read the business's rows and keep only this department's.
      const byTenantOnly = ["waiterCollections", "warehouseMovements", "stockTransferLines", "stockTransfers", "warehouseStock", "reportRuns"];
      if (byTenantOnly.includes(step.table)) {
        const all = await db.query(step.table).withIndex(step.index ?? "by_tenant", (q) => q.eq("tenantId", a.tenantId)).collect();
        const mine: DynamicDoc[] = [];
        for (const doc of all) {
          let belongs: boolean;
          if (step.table === "reportRuns") belongs = doc.scope === String(branchId) || doc.scope === "all"; // saved reports of this department AND the "all departments" ones (they still hold this department's figures; they are only cached copies and are rebuilt on demand)
          else if (step.table === "stockTransferLines") { const t = await ctx.db.get("stockTransfers", doc.transferId as Id<"stockTransfers">); belongs = t?.branchId === branchId; }
          else belongs = doc.branchId === branchId;
          if (belongs) mine.push(doc);
          if (mine.length > CLEAR_BATCH) break;
        }
        for (const doc of mine.slice(0, CLEAR_BATCH)) { await removeWithChildren(doc); deleted++; }
        return { done: mine.length <= CLEAR_BATCH, deleted };
      }
      if (step.table === "clients") {
        // Customers: keep the ones another department has invoiced, delete the rest of this department's.
        const mine = await db.query("clients").withIndex("by_scope", (q) => q.eq("tenantId", a.tenantId).eq("branchId", branchId)).collect();
        const del: DynamicDoc[] = [];
        for (const c of mine) { if (await usedByOtherDepartment(c._id as Id<"clients">)) continue; del.push(c); if (del.length >= CLEAR_BATCH) break; }
        for (const c of del) { await removeWithChildren(c); deleted++; }
        return { done: del.length < CLEAR_BATCH, deleted };
      }
      const rows = await db.query(step.table).withIndex(step.index ?? "by_scope", (q) => q.eq("tenantId", a.tenantId).eq("branchId", branchId)).take(CLEAR_BATCH);
      for (const doc of rows) { await removeWithChildren(doc); deleted++; }
      return { done: rows.length < CLEAR_BATCH, deleted };
    }
    const batch = await db.query(step.table).withIndex(step.index ?? "by_scope", (q) => q.eq("tenantId", a.tenantId)).take(CLEAR_BATCH);
    for (const doc of batch) { await removeWithChildren(doc); deleted++; }
    return { done: batch.length < CLEAR_BATCH, deleted };
  },
});

export const finishClear = internalMutation({
  args: { actorId: v.id("users"), tenantId: v.id("tenants"), categories: v.array(v.string()), counts: v.string(), branchId: v.optional(v.id("branches")) },
  handler: async (ctx, a) => {
    const actor = await ctx.db.get("users", a.actorId);
    const branchId = a.branchId;
    for (const key of a.categories) {
      for (const seq of CLEAR_CATEGORIES[key]?.resetSequences ?? []) {
        const rows = await ctx.db.query(seq).withIndex("by_scope", (q) => q.eq("tenantId", a.tenantId)).collect();
        // Department wipe: only that department's own counter goes. The business-wide invoice counter stays, so numbers of the invoices the other departments still have are never reused.
        for (const r of rows) if (!branchId || r.branchId === branchId) await dynamicDb(ctx.db).delete(seq, r._id);
      }
    }
    if (a.categories.some((k) => CLEAR_CATEGORIES[k]?.rebuildStats)) {
      // Dashboard numbers come from small pre-computed rows. Empty them NOW (every day, not only the rebuilt window) so the dashboard
      // shows zeros immediately; the rebuild below then recalculates whatever data is really left (e.g. stock when only invoices were cleared).
      await clearStatsDailyPage(ctx, a.tenantId, branchId, null); // first page right now (dashboard shows zeros at once); a big business continues page by page
      const totals = await ctx.db.query("statsTotals").withIndex("by_tenant", (q) => q.eq("tenantId", a.tenantId)).collect();
      for (const t of totals) {
        if (branchId && t.branchId !== branchId) continue;
        await ctx.db.patch("statsTotals", t._id, { receivable: 0, payable: 0, billsDue: 0, topD7: [], topD30: [], topD90: [] });
      }
      // The rebuild is started by the last page of clearStatsDailyBatch, so it never runs while old rows are still being removed.
    }
    const dept = branchId ? await ctx.db.get("branches", branchId) : null;
    await logAudit(ctx, actor, { action: "clear_data_file", module: "maintenance", details: `${a.categories.join(", ")} — ${a.counts}${dept ? ` — idara: ${dept.name}` : " — biashara nzima"}` });
  },
});

/** Deletes one page of the pre-computed daily dashboard rows of one department (or the whole business). A big business is never cut off by a read limit:
 *  the next page is scheduled, and the dashboard rebuild starts only after the LAST page, so it never runs while old rows are still being removed. */
async function clearStatsDailyPage(ctx: MutationCtx, tenantId: Id<"tenants">, branchId: Id<"branches"> | undefined, cursor: string | null) {
  const page = await ctx.db.query("statsDaily").withIndex("by_tenant_date", (q) => q.eq("tenantId", tenantId)).paginate({ numItems: 2000, cursor });
  for (const d of page.page) if (!branchId || d.branchId === branchId) await ctx.db.delete("statsDaily", d._id);
  if (!page.isDone) await ctx.scheduler.runAfter(0, internal.maintenance.clearStatsDailyBatch, { tenantId, branchId, cursor: page.continueCursor });
  else await ctx.scheduler.runAfter(0, internal.stats.requestRebuild, { tenantId });
}

export const clearStatsDailyBatch = internalMutation({
  args: { tenantId: v.id("tenants"), branchId: v.optional(v.id("branches")), cursor: v.optional(v.union(v.string(), v.null())) },
  handler: async (ctx, a) => { await clearStatsDailyPage(ctx, a.tenantId, a.branchId, a.cursor ?? null); },
});

export const logClearFailure = internalMutation({
  args: { actorId: v.id("users"), details: v.string() },
  handler: async (ctx, a) => { await logAudit(ctx, await ctx.db.get("users", a.actorId), { action: "clear_data_file", module: "maintenance", details: a.details, result: "failure" }); },
});

/** Wipes the chosen data of the SELECTED business after re-checking the Super Admin's own password. */
export const clearData = action({
  args: { categories: v.array(v.string()), password: v.string(), branchId: v.optional(v.id("branches")), wholeBusiness: v.optional(v.boolean()) },
  handler: async (ctx, a): Promise<{ deleted: number }> => {
    const auth = await ctx.runQuery(internal.maintenance.authorizeClear, { categories: a.categories, branchId: a.branchId, wholeBusiness: a.wholeBusiness });
    if (!a.password) throw new ConvexError("Weka password ya Super Admin.");
    try {
      await retrieveAccount(ctx, { provider: "password", account: { id: auth.email, secret: a.password } });
    } catch {
      await ctx.runMutation(internal.maintenance.logClearFailure, { actorId: auth.actorId, details: "Password ya Super Admin si sahihi" });
      throw new ConvexError("Password ya Super Admin si sahihi.");
    }
    // Audit logs go last so the record of this very action is kept.
    const ordered = [...a.categories].sort((x, y) => Number(x === "auditLogs") - Number(y === "auditLogs"));
    // Sales alone: put the sold stock back. Sales together with Stock / Products: everything is wiped, nothing to put back.
    const restoreStock = ordered.includes("invoices") && !ordered.includes("stock") && !ordered.includes("products");
    let total = 0;
    const perCategory: string[] = [];
    for (const category of ordered) {
      let count = 0;
      const steps = CLEAR_CATEGORIES[category].steps;
      for (let step = 0; step < steps.length; step++) {
        for (let guard = 0; guard < 5000; guard++) {
          const r: { done: boolean; deleted: number } = await ctx.runMutation(internal.maintenance.clearStepBatch, { actorId: auth.actorId, tenantId: auth.tenantId, category, step, restoreStock, branchId: auth.branchId });
          count += r.deleted;
          if (r.done) break;
        }
      }
      perCategory.push(`${category}: ${count}`);
      total += count;
    }
    await ctx.runMutation(internal.maintenance.finishClear, { actorId: auth.actorId, tenantId: auth.tenantId, categories: ordered, counts: perCategory.join(", "), branchId: auth.branchId });
    return { deleted: total };
  },
});

/** Lets the Clear Data File card show what exists and which business will be affected. */
export const clearDataOverview = query({
  args: {},
  handler: async (ctx) => {
    const user = await requireActiveUser(ctx);
    if (!isSuperAdmin(user)) return { isSuperAdmin: false as const, tenantName: null, currentBranchId: null, departments: [] as { _id: Id<"branches">; name: string }[], categories: [] as { key: string; label: string; description: string }[] };
    const tenant = user.tenantId ? await ctx.db.get("tenants", user.tenantId) : null;
    return {
      isSuperAdmin: true as const,
      tenantName: tenant?.name ?? null,
      currentBranchId: user.branchId ?? null,
      departments: user.tenantId ? (await activeDepartments(ctx, user.tenantId)).map((b) => ({ _id: b._id, name: b.name })) : [],
      categories: Object.entries(CLEAR_CATEGORIES).map(([key, c]) => ({ key, label: c.label, description: c.description })),
    };
  },
});

/** Used by the sidebar/top bar to know what the current user may open. */
export const myPermissions = query({
  args: {},
  handler: async (ctx) => {
    // The shell asks for this right after sign-in, even for a user who must first change the password. That user sees only the
    // change-password screen, so he gets an empty list (no menu, nothing leaked) instead of an error that crashes the page.
    const user = await requireActiveUser(ctx, undefined, { allowPasswordChange: true });
    if (user.requirePasswordChange === true) return [] as string[];
    const out: string[] = [];

    for (const key of ALL_PERMISSION_KEYS) {
      if (await roleHasPermission(ctx, user, key)) {
        out.push(key);
      }
    }

    return out;
  },
});
