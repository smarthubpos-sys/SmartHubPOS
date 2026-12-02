import { query } from "./_generated/server";
import type { QueryCtx } from "./_generated/server";
import { v, ConvexError } from "convex/values";
import type { Doc, Id } from "./_generated/dataModel";
import { requireActiveUser, isOwnDataOnly, isManagerRole, roleHasPermission, getCompanySettings, filterScoped } from "./access";
import type { UserLike } from "./access";
import { daysBetween } from "./plans";
import { waiterOwes } from "./waiterMath";

/**
 * The main dashboard reads only small pre-computed roll-ups (see stats.ts) plus the 5 latest documents,
 * so it opens fast however many invoices, products or businesses exist.
 */

const round2 = (n: number) => Math.round((n + Number.EPSILON) * 100) / 100;
const sum = <K extends string>(rows: Array<Partial<Record<K, number>>>, k: K) => round2(rows.reduce((s: number, r) => s + (r[k] ?? 0), 0));

async function scopedStats(ctx: QueryCtx, user: UserLike) {
  const tenantId = user.tenantId;
  if (!tenantId) return [];
  const rows = await ctx.db.query("statsTotals").withIndex("by_tenant", (q) => q.eq("tenantId", tenantId)).collect();
  if (user.branchId) return rows.filter((r) => r.branchId === user.branchId);
  if (user.departmentsActive === true && user.allDepartments !== true) return rows.filter((r) => !r.branchId);
  return rows;
}

const eatDay = (iso: string) => new Date(Date.parse(iso) + 3 * 3600000).toISOString().slice(0, 10); // East Africa Time business day
const eatDayStartIso = (day: string) => new Date(Date.parse(`${day}T00:00:00Z`) - 3 * 3600000).toISOString(); // 00:00 EAT of that day, as UTC
const addOneDay = (day: string) => new Date(Date.parse(`${day}T00:00:00Z`) + 86400000).toISOString().slice(0, 10);
type DailyFigures = { date: string; sales: number; purchases: number; collected: number; invoices: number };
async function liveDailyFigures(ctx: QueryCtx, user: UserLike, from: string, to: string): Promise<DailyFigures[]> {
  const tenantId = user.tenantId;
  if (!tenantId) return [];
  const inScope = (row: { branchId?: Id<"branches"> }) =>
    user.branchId ? row.branchId === user.branchId :
      user.departmentsActive === true && user.allDepartments !== true ? row.branchId === undefined : true;
  const [invoices, purchases, payments, collections, waiterOrders] = await Promise.all([
    ctx.db.query("invoices").withIndex("by_tenant_date", q => q.eq("tenantId", tenantId).gte("invoiceDate", from).lte("invoiceDate", to)).collect(),
    ctx.db.query("purchases").withIndex("by_tenant_date", q => q.eq("tenantId", tenantId).gte("purchaseDate", from).lte("purchaseDate", to)).collect(),
    ctx.db.query("customerPayments").withIndex("by_tenant_date", q => q.eq("tenantId", tenantId).gte("paymentDate", from).lte("paymentDate", to)).collect(),
    ctx.db.query("waiterCollections").withIndex("by_tenant_date", q => q.eq("tenantId", tenantId).gte("date", from).lte("date", to)).collect(),
    // Selling Point bills are SALES from the moment the waiter enters them (business day in East Africa Time), paid or not.
    ctx.db.query("waiterOrders").withIndex("by_tenant_created", q => q.eq("tenantId", tenantId).gte("createdAt", eatDayStartIso(from)).lt("createdAt", eatDayStartIso(addOneDay(to)))).collect(),
  ]);
  const map = new Map<string, DailyFigures>();
  const get = (date: string) => {
    let row = map.get(date);
    if (!row) { row = { date, sales: 0, purchases: 0, collected: 0, invoices: 0 }; map.set(date, row); }
    return row;
  };
  for (const i of invoices) if (i.status === "posted" && inScope(i)) {
    const d = get(i.invoiceDate); d.sales += i.total; d.invoices += 1;
  }
  for (const p of purchases) if (p.status === "posted" && inScope(p)) get(p.purchaseDate).purchases += p.total;
  for (const p of payments) if (!p.voided && inScope(p)) get(p.paymentDate).collected += p.amount;
  // A bill sent/printed by a waiter is a sale today even if the money has not reached the cashier yet; cancelled bills and unsent drafts are not.
  for (const o of waiterOrders) if (!o.cancelledAt && (o.status === "pending" || o.status === "accepted" || o.status === "printed") && inScope(o)) {
    const d = get(eatDay(o.createdAt)); d.sales += o.total; d.invoices += 1;
  }
  // Money the cashier receives from a waiter later is only CASH RECEIVED (it reduces the waiter's debt); the sale was already counted above.
  for (const c of collections) if (inScope(c)) get(c.date).collected += c.total;
  return [...map.values()].map(d => ({ ...d, sales: round2(d.sales), purchases: round2(d.purchases), collected: round2(d.collected) }));
}

/**
 * Money RECEIVED on one day, split by payment channel (cash / bank / mobile / other) and by the business's own payment methods
 * (e.g. "M-Pesa 5551234", "CRDB"). Same sources and rules as Cash Received: customer payments (voided ones are not money) plus what the
 * cashier received from waiters. Channels with nothing received are simply absent, so the dashboard shows a card only for a channel that received money.
 */
type Channel = "cash" | "bank" | "mobile" | "other";
const channelOfMethodKind = (kind?: string): Channel => kind === "cash" ? "cash" : kind === "bank" ? "bank" : kind === "mobile" ? "mobile" : "other";
/** Old payments carry only a typed name (e.g. "cash", "M-Pesa", "CRDB bank"); guess the channel from it. */
function channelOfName(name: string): Channel {
  const n = name.toLowerCase();
  if (/cash|taslimu|pesa taslimu/.test(n)) return "cash";
  if (/bank|benki|crdb|nmb|nbc|equity|stanbic|absa|exim|kcb|dtb|azania|tpb/.test(n)) return "bank";
  if (/mobile|lipa|pesa|m-?pesa|mpesa|tigo|mix|airtel|halo|vodacom|selcom|azam/.test(n)) return "mobile";
  return "other";
}
export type ReceivedBreakdown = {
  total: number;
  channels: Array<{ channel: Channel; amount: number; methods: Array<{ name: string; amount: number }> }>;
};
async function liveReceivedByChannel(ctx: QueryCtx, user: UserLike, date: string): Promise<ReceivedBreakdown> {
  const tenantId = user.tenantId;
  if (!tenantId) return { total: 0, channels: [] };
  const inScope = (row: { branchId?: Id<"branches"> }) =>
    user.branchId ? row.branchId === user.branchId :
      user.departmentsActive === true && user.allDepartments !== true ? row.branchId === undefined : true;
  const [payments, collections, methods] = await Promise.all([
    ctx.db.query("customerPayments").withIndex("by_tenant_date", q => q.eq("tenantId", tenantId).eq("paymentDate", date)).collect(),
    ctx.db.query("waiterCollections").withIndex("by_tenant_date", q => q.eq("tenantId", tenantId).eq("date", date)).collect(),
    ctx.db.query("paymentMethods").withIndex("by_scope", q => q.eq("tenantId", tenantId)).collect(),
  ]);
  const byId = new Map(methods.map(m => [String(m._id), m]));
  const byName = new Map(methods.map(m => [m.name.trim().toLowerCase(), m]));
  const acc = new Map<Channel, Map<string, number>>();
  const add = (methodId: Id<"paymentMethods"> | undefined, typedName: string | undefined, amount: number) => {
    if (!(amount > 0)) return;
    const typed = (typedName ?? "").trim();
    const m = (methodId ? byId.get(String(methodId)) : undefined) ?? (typed ? byName.get(typed.toLowerCase()) : undefined);
    const channel: Channel = m ? channelOfMethodKind(m.kind) : channelOfName(typed);
    const name = m?.name ?? (typed || (channel === "cash" ? "Cash" : "—"));
    const inner = acc.get(channel) ?? new Map<string, number>();
    inner.set(name, (inner.get(name) ?? 0) + amount);
    acc.set(channel, inner);
  };
  for (const p of payments) if (!p.voided && inScope(p)) add(p.paymentMethodId, p.paymentMethod, p.amount);
  for (const c of collections) if (inScope(c)) {
    const splitTotal = c.splits.reduce((s, x) => s + x.amount, 0);
    for (const sp of c.splits) add(sp.methodId, sp.method, sp.amount);
    // Old receipts without a method split were always taken in cash.
    if (c.splits.length === 0) add(undefined, "cash", c.total);
    else if (c.total - splitTotal > 0.005) add(undefined, "cash", c.total - splitTotal);
  }
  const order: Channel[] = ["cash", "bank", "mobile", "other"];
  const channels = order.filter(ch => acc.has(ch)).map(ch => {
    const ms = [...acc.get(ch)!.entries()].map(([name, amount]) => ({ name, amount: round2(amount) })).filter(x => x.amount > 0).sort((x, y) => y.amount - x.amount);
    return { channel: ch, amount: round2(ms.reduce((s, x) => s + x.amount, 0)), methods: ms };
  }).filter(c => c.amount > 0);
  return { total: round2(channels.reduce((s, c) => s + c.amount, 0)), channels };
}

/**
 * The business dashboard shows purchases, supplier debt, stock value and totals of everybody, so it is for managers and for people who hold a
 * report permission (e.g. the Accountant). Everyone else (waiter, waitress, cashier ...) gets the personal dashboard with their own sales only.
 */
export async function canSeeBusinessDashboard(ctx: QueryCtx, user: UserLike) {
  if (isOwnDataOnly(user)) return false;
  if (await isManagerRole(ctx, user)) return true;
  for (const p of ["accounts.reports.view", "sales.reports.view", "purchasing.reports.view", "stock.reports.view"]) if (await roleHasPermission(ctx, user, p)) return true;
  return false;
}
async function forbidPersonalOnly(ctx: QueryCtx, user: UserLike) {
  if (!(await canSeeBusinessDashboard(ctx, user))) throw new ConvexError("Forbidden: personal dashboard only");
}

export const getMetrics = query({
  args: { date: v.string() },
  handler: async (ctx, args) => {
    const user = await requireActiveUser(ctx, "dashboard");
    await forbidPersonalOnly(ctx, user);
    const empty = { ready: false, received: { total: 0, channels: [] } as ReceivedBreakdown, todaySales: 0, todayCash: 0, todayPurchaseTotal: 0, totalOutstandingCustomer: 0, totalOutstandingSupplier: 0, lowStockItems: 0, outOfStockItems: 0, inventoryValue: 0, waiterOwing: 0, waiterOwingOrders: 0, recentInvoices: [] as Doc<"invoices">[], recentPurchases: [] as Doc<"purchases">[], totalProducts: 0 };
    const tenantId = user.tenantId;
    if (!tenantId) return empty;

    const totals = await scopedStats(ctx, user);
    const days = await liveDailyFigures(ctx, user, args.date, args.date);
    const received = await liveReceivedByChannel(ctx, user, args.date);

    const recentInvoices = user.branchId
      ? await ctx.db.query("invoices").withIndex("by_scope", (q) => q.eq("tenantId", tenantId).eq("branchId", user.branchId)).order("desc").take(25)
      : await ctx.db.query("invoices").withIndex("by_tenant_date", (q) => q.eq("tenantId", tenantId)).order("desc").take(25);
    const recentPurchases = user.branchId
      ? await ctx.db.query("purchases").withIndex("by_scope", (q) => q.eq("tenantId", tenantId).eq("branchId", user.branchId)).order("desc").take(25)
      : await ctx.db.query("purchases").withIndex("by_tenant_date", (q) => q.eq("tenantId", tenantId)).order("desc").take(25);

    const inDepartmentScope = <T extends { branchId?: Id<"branches"> }>(r: T) =>
      user.branchId ? r.branchId === user.branchId :
        user.departmentsActive === true && user.allDepartments !== true ? !r.branchId : true;
    // Selling Point bills sent/printed but not yet paid to the cashier: already counted in Today Sales above; this is the money the waiters still owe (it goes down as they pay).
    const open = (await ctx.db.query("waiterOrders").withIndex("by_scope_status", (q) => q.eq("tenantId", tenantId)).collect())
      .filter((o) => inDepartmentScope(o) && !o.settledAt && (o.status === "pending" || o.status === "accepted" || o.status === "printed"));
    const posted = <T extends { status?: string; branchId?: Id<"branches"> }>(rows: T[]) =>
      rows.filter((r) => (r.status === undefined || r.status === "posted") && inDepartmentScope(r)).slice(0, 5);
    return {
      ready: totals.length > 0,
      todaySales: sum(days, "sales"),
      todayCash: sum(days, "collected"),
      received,
      todayPurchaseTotal: sum(days, "purchases"),
      totalOutstandingCustomer: sum(totals, "receivable"),
      totalOutstandingSupplier: sum(totals, "payable"),
      lowStockItems: sum(totals, "lowStock"),
      outOfStockItems: sum(totals, "outOfStock"),
      inventoryValue: sum(totals, "inventoryValue"),
      recentInvoices: posted(recentInvoices),
      recentPurchases: posted(recentPurchases),
      totalProducts: sum(totals, "productCount"),
      waiterOwing: round2(open.reduce((s, o) => s + waiterOwes(o), 0)),
      waiterOwingOrders: open.length,
    };
  },
});

export const getSettings = query({
  args: {},
  handler: async (ctx) => {
    const user = await requireActiveUser(ctx);
    return await getCompanySettings(ctx, user);
  },
});

/** Data for the dashboard graphs: daily trend, top products, stock health and receivables vs payables. */
export const getCharts = query({
  args: { from: v.string(), today: v.string() },
  handler: async (ctx, a) => {
    const user = await requireActiveUser(ctx, "dashboard");
    await forbidPersonalOnly(ctx, user);
    const tenantId = user.tenantId;
    const noData = { ready: false, daily: [] as Array<{ date: string; sales: number; purchases: number; collected: number; invoices: number }>, topProducts: [] as Array<{ name: string; total: number }>, stockHealth: { ok: 0, low: 0, out: 0 }, receivable: 0, payable: 0, billsDue: 0, totals: { sales: 0, purchases: 0, invoices: 0 } };
    if (!tenantId) return noData;

    const totals = await scopedStats(ctx, user);
    const rows = await liveDailyFigures(ctx, user, a.from, a.today);

    const daily = new Map<string, { date: string; sales: number; purchases: number; collected: number; invoices: number }>();
    const span = Math.min(Math.max(daysBetween(a.from, a.today), 0), 366);
    for (let i = 0; i <= span; i++) {
      const d = new Date(Date.parse(a.from) + i * 86400000).toISOString().slice(0, 10);
      daily.set(d, { date: d, sales: 0, purchases: 0, collected: 0, invoices: 0 });
    }
    for (const r of rows) {
      const d = daily.get(r.date) ?? { date: r.date, sales: 0, purchases: 0, collected: 0, invoices: 0 };
      d.sales = round2(d.sales + r.sales); d.purchases = round2(d.purchases + r.purchases); d.collected = round2(d.collected + r.collected); d.invoices += r.invoices;
      daily.set(r.date, d);
    }

    const range = span + 1 <= 7 ? "topD7" : span + 1 <= 30 ? "topD30" : "topD90";
    const merged = new Map<string, number>();
    for (const t of totals) for (const p of t[range]) merged.set(p.name, (merged.get(p.name) ?? 0) + p.total);
    const topProducts = [...merged.entries()].sort((x, y) => y[1] - x[1]).slice(0, 6).map(([name, total]) => ({ name, total: round2(total) }));

    const n = sum(totals, "productCount"), out = sum(totals, "outOfStock"), low = sum(totals, "lowStock");
    const list = [...daily.values()].sort((x, y) => x.date.localeCompare(y.date));
    return {
      ready: totals.length > 0,
      daily: list,
      topProducts,
      stockHealth: { ok: Math.max(n - out - low, 0), low, out },
      receivable: sum(totals, "receivable"),
      payable: sum(totals, "payable"),
      billsDue: sum(totals, "billsDue"),
      totals: { sales: sum(list, "sales"), purchases: sum(list, "purchases"), invoices: list.reduce((s, d) => s + d.invoices, 0) },
    };
  },
});

/**
 * Personal dashboard for staff (waiters / cashiers): only the user's OWN sales and bills.
 * Reads that user's invoices of the period through the by_tenant_user_date index, so it stays small and fast.
 */
export const getMyDashboard = query({
  args: { from: v.string(), today: v.string() },
  handler: async (ctx, a) => {
    const user = await requireActiveUser(ctx, "dashboard");
    if (["waiter", "waitress"].includes(String(user.role ?? "").toLowerCase())) throw new ConvexError("Forbidden: Selling Point staff have no Dashboard access");
    const tenantId = user.tenantId;
    const empty = { today: { sales: 0, collected: 0, outstanding: 0, invoices: 0 }, range: { sales: 0, collected: 0, outstanding: 0, invoices: 0 }, openBills: 0, daily: [] as Array<{ date: string; sales: number; collected: number }>, recent: [] as Array<{ _id: Id<"invoices">; invoiceNo: string; invoiceDate: string; total: number; outstanding: number; paymentStatus: Doc<"invoices">["paymentStatus"]; clientName: string }> };
    if (!tenantId) return empty;

    const mine = filterScoped(user, await ctx.db.query("invoices")
      .withIndex("by_tenant_user_date", (q) => q.eq("tenantId", tenantId).eq("createdBy", user._id).gte("invoiceDate", a.from).lte("invoiceDate", a.today))
      .order("desc").take(1500)).filter((i) => i.status === "posted");

    const daily = new Map<string, { date: string; sales: number; collected: number }>();
    const span = Math.min(Math.max(daysBetween(a.from, a.today), 0), 90);
    for (let i = 0; i <= span; i++) {
      const d = new Date(Date.parse(a.from) + i * 86400000).toISOString().slice(0, 10);
      daily.set(d, { date: d, sales: 0, collected: 0 });
    }
    const today = { sales: 0, collected: 0, outstanding: 0, invoices: 0 };
    const range = { sales: 0, collected: 0, outstanding: 0, invoices: 0 };
    let openBills = 0;
    for (const i of mine) {
      range.sales += i.total; range.collected += i.amountPaid; range.outstanding += i.outstanding; range.invoices += 1;
      if (i.outstanding > 0) openBills += 1;
      if (i.invoiceDate === a.today) { today.sales += i.total; today.collected += i.amountPaid; today.outstanding += i.outstanding; today.invoices += 1; }
      const d = daily.get(i.invoiceDate); if (d) { d.sales = round2(d.sales + i.total); d.collected = round2(d.collected + i.amountPaid); }
    }
    const clientName = new Map<string, string>();
    const recent = [];
    for (const i of [...mine].sort((x, y) => y.invoiceDate.localeCompare(x.invoiceDate) || y._creationTime - x._creationTime).slice(0, 8)) {
      const key = String(i.clientId);
      if (!clientName.has(key)) clientName.set(key, ((await ctx.db.get("clients", i.clientId)) as { name?: string } | null)?.name ?? "—");
      recent.push({ _id: i._id, invoiceNo: i.invoiceNo, invoiceDate: i.invoiceDate, total: i.total, outstanding: i.outstanding, paymentStatus: i.paymentStatus, clientName: clientName.get(key)! });
    }
    const r2 = (o: typeof today) => ({ sales: round2(o.sales), collected: round2(o.collected), outstanding: round2(o.outstanding), invoices: o.invoices });
    return { today: r2(today), range: r2(range), openBills, daily: [...daily.values()].sort((x, y) => x.date.localeCompare(y.date)), recent };
  },
});
