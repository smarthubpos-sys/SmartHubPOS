import { ingredientOnlyIds, onSalesMenu } from "./menuVisibility";
import { lastCostOf } from "./costing";
import { isMenuItem } from "./autoProduce";
import { mutation, query, type MutationCtx, type QueryCtx } from "./_generated/server";
import { v, ConvexError } from "convex/values";
import type { Doc, Id } from "./_generated/dataModel";
import { canAccessRecord, filterScoped, logAudit, normalizeRole, requireActiveUser, resolveWriteScope, requirePermission, scopedRows } from "./access";
import { allocateSellingPointInvoiceNo, deductStockOnce, removeStockTakeOrder } from "./waiterOrders";
import { orderHasPayment } from "./waiterRefund";
import { shortageCharges, splitByAmount, splitShortage } from "./shortageSplit";
import { assertDate, assertFinite, getSystemAccount, postSystemJournal, roundMoney } from "./ledger";
const validQty = (n: number) => Number.isFinite(n) && n >= 0;
export const listMovements = query({ args: { productId: v.optional(v.id("products")) }, handler: async (ctx, args) => { const user = await requirePermission(ctx, "stock.view", "stock");
  // Without a product only the newest movements are ever drawn: read 500 through the date index, never every movement the business ever made.
  if (!args.productId && user.tenantId) { const tenantId = user.tenantId; return filterScoped(user, await ctx.db.query("stockMovements").withIndex("by_tenant_date", (q) => q.eq("tenantId", tenantId)).order("desc").take(500)); }
  const all = args.productId ? await ctx.db.query("stockMovements").withIndex("by_product", q => q.eq("productId", args.productId!)).collect() : await scopedRows(ctx, user, "stockMovements"); return filterScoped(user, all).sort((a,b)=>b.movementDate.localeCompare(a.movementDate)); } });
type AdjustCtx = MutationCtx;
type AdjustUser = Doc<"users">;
type AdjustScope = Awaited<ReturnType<typeof resolveWriteScope>>;

/** One stock correction: product quantity, adjustment record, stock movement, ledger entry and audit line. Shared by Quantity Adjustment and Stock Take. */
async function applyAdjustment(ctx: AdjustCtx, user: AdjustUser, scope: AdjustScope, args: { productId: Doc<"products">["_id"]; newQty: number; reason: string; adjustmentDate: string; reference?: string; baseQty?: number }) {
  assertFinite(args.newQty, "Stock mpya");
  if (!validQty(args.newQty) || !args.reason.trim()) throw new ConvexError("Weka stock halali na sababu ya marekebisho.");
  const p = await ctx.db.get("products", args.productId);
  if (!canAccessRecord(user, p) || !p) throw new ConvexError("Bidhaa haipatikani kwenye branch yako.");
  if (isMenuItem(p)) throw new ConvexError(`${p.name} ni bidhaa ya menu (si stock item): haina idadi ya kurekebisha. Rekebisha stock ya malighafi zake.`);
  // baseQty = what the system showed on the adjustment date (stock take of a past day); the difference is then carried to today's quantity.
  const before = args.baseQty ?? p.currentQty;
  const delta = Math.round((args.newQty - before) * 1e8) / 1e8;
  if (delta === 0) throw new ConvexError("Kiasi kipya ni sawa na kilichopo; hakuna cha kurekebisha.");
  const finalQty = args.baseQty === undefined ? args.newQty : Math.round((p.currentQty + delta) * 1e8) / 1e8;
  if (!validQty(finalQty)) throw new ConvexError(`Marekebisho ya tarehe hii yangeshusha stock ya sasa ya ${p.name} chini ya sifuri; angalia mauzo ya baada ya tarehe hiyo.`);
  const unitCost = lastCostOf(p);
  await ctx.db.patch("products", args.productId, { currentQty: finalQty });
  const id = await ctx.db.insert("stockAdjustments", { ...scope, adjustmentDate: args.adjustmentDate, productId: args.productId, qtyBefore: before, adjustmentQty: delta, qtyAfter: args.newQty, reason: args.reason, reference: args.reference, status: "approved", requestedBy: user._id, approvedBy: user._id, approvedAt: new Date().toISOString() });
  await ctx.db.insert("stockMovements", { ...scope, movementDate: args.adjustmentDate, productId: args.productId, movementType: "adjustment", referenceId: String(id), referenceType: "stockAdjustment", qtyIn: Math.max(delta, 0), qtyOut: Math.max(-delta, 0), runningBalance: finalQty, unitCost, notes: args.reason, createdBy: user._id });
  const value = roundMoney(Math.abs(delta) * unitCost);
  if (value > 0) {
    const inventory = await getSystemAccount(ctx, scope, "1200", "Inventory", "asset");
    const adjustment = await getSystemAccount(ctx, scope, delta > 0 ? "5100" : "5200", delta > 0 ? "Stock adjustment gain" : "Stock shrinkage expense", "expense");
    await postSystemJournal(ctx, { scope, userId: user._id, date: args.adjustmentDate, reference: `STOCK-${String(id)}`, description: `Stock adjustment: ${p.name} — ${args.reason}`, sourceType: "stock_adjustment", sourceId: String(id), lines: delta > 0 ? [{ accountId: inventory, debit: value, credit: 0, description: "Stock increase" }, { accountId: adjustment, debit: 0, credit: value, description: "Stock adjustment gain" }] : [{ accountId: adjustment, debit: value, credit: 0, description: "Stock shrinkage" }, { accountId: inventory, debit: 0, credit: value, description: "Stock decrease" }] });
  }
  await ctx.db.insert("auditLogs", { userId: user._id, userName: user.name ?? user.email ?? "user", action: "stock_adjustment", module: "inventory", referenceId: String(id), referenceType: "stockAdjustment", details: `${p.name}: ${before} -> ${args.newQty}. ${args.reason}`, timestamp: new Date().toISOString(), result: "success" });
  return { id, delta, value };
}

export const adjust = mutation({
  args: { productId: v.id("products"), newQty: v.number(), reason: v.string(), adjustmentDate: v.string() },
  handler: async (ctx, args) => {
    const user = await requirePermission(ctx, "stock.adjust", "stock");
    const scope = await resolveWriteScope(ctx, user);
    assertDate(args.adjustmentDate, "Tarehe ya marekebisho");
    return (await applyAdjustment(ctx, user, scope, args)).id;
  },
});

const MAX_TAKE_LINES = 400; // each line writes ~5 documents; stays far below the per-mutation write limit
const MAX_SHORTAGE_STAFF = 12;
const takeShare = v.object({ userId: v.id("users"), weight: v.optional(v.number()), amount: v.optional(v.number()) }); // weight = part of the shortage (1 each = even split); amount = the exact money this person is charged
const takeArgs = {
  adjustmentDate: v.string(), reason: v.string(),
  lines: v.array(v.object({ productId: v.id("products"), counted: v.number() })),
  sellShortageTo: v.optional(v.id("users")), // one person (kept for older callers)
  sellShortageSplit: v.optional(v.array(takeShare)), // two or more people: the shortage is shared between them
  offsetOverage: v.optional(v.boolean()), // the value of what was found EXTRA (selling price) is taken off the money charged for the shortage
};
type TakeInput = {
  adjustmentDate: string; reason: string; lines: Array<{ productId: Id<"products">; counted: number }>;
  sellShortageTo?: Id<"users">; sellShortageSplit?: Array<{ userId: Id<"users">; weight?: number; amount?: number }>;
  offsetOverage?: boolean;
};
const TAKE_REF = /^ST-(\d{4})(\d{2})(\d{2})-[A-Z0-9]{1,8}$/;
const takeDateOf = (reference: string) => { const m = TAKE_REF.exec(reference); return m ? `${m[1]}-${m[2]}-${m[3]}` : null; };
const stripRef = (reason: string, reference: string) => reason.endsWith(` (${reference})`) ? reason.slice(0, -(reference.length + 3)) : reason;

/** The saved parts of one stock take: its approved corrections and the orders that sold its shortage. */
async function loadTake(ctx: QueryCtx, user: Doc<"users">, scope: AdjustScope, reference: string, date: string) {
  const adjRows = await ctx.db.query("stockAdjustments").withIndex("by_date", (q) => q.eq("adjustmentDate", date)).collect();
  const adjustments = filterScoped(user, adjRows).filter((x) => x.reference === reference && x.tenantId === scope.tenantId);
  const orders = new Map<string, Doc<"waiterOrders">>();
  if (scope.tenantId) {
    const tenantId = scope.tenantId;
    for (const o of await ctx.db.query("waiterOrders").withIndex("by_tenant_take", (q) => q.eq("tenantId", tenantId).eq("stockTakeRef", reference)).collect()) orders.set(String(o._id), o);
    // Shortage orders made before the stock-take number was stored on them are found by their customer name.
    for (const o of await ctx.db.query("waiterOrders").withIndex("by_tenant_created", (q) => q.eq("tenantId", tenantId).gte("createdAt", `${date}T00:00:00.000Z`)).collect()) {
      if (o.customerName === `Stock take ${reference}`) orders.set(String(o._id), o);
    }
  }
  return { adjustments, orders: [...orders.values()] };
}

/**
 * The counting itself, shared by a new Stock Take and by editing one. Only products whose count differs from the system are corrected
 * (system quantity -> counted), each as a normal Quantity Adjustment with its ledger entry, all under one stock-take reference.
 * The shortage can be SOLD at the selling price to one person or SHARED between two or more people (each gets one Selling Point order).
 */
async function runStockTake(ctx: MutationCtx, user: Doc<"users">, scope: AdjustScope, a: TakeInput, reference: string) {
  assertDate(a.adjustmentDate, "Tarehe ya stock take");
  const reason = a.reason.trim();
  if (!reason) throw new ConvexError("Weka sababu au jina la stock take (mfano: Stock take ya mwisho wa mwezi).");
  if (a.lines.length === 0) throw new ConvexError("Hakuna bidhaa zilizohesabiwa.");
  if (a.lines.length > MAX_TAKE_LINES) throw new ConvexError(`Hifadhi bidhaa zisizozidi ${MAX_TAKE_LINES} kwa mara moja; chagua group moja moja.`);
  const seen = new Set<string>();
  for (const l of a.lines) {
    if (seen.has(String(l.productId))) throw new ConvexError("Bidhaa moja imeorodheshwa mara mbili.");
    seen.add(String(l.productId));
    assertFinite(l.counted, "Kiasi kilichohesabiwa");
    if (!validQty(l.counted)) throw new ConvexError("Kiasi kilichohesabiwa lazima kiwe sifuri au zaidi.");
  }
  let adjusted = 0, unchanged = 0, shortageValue = 0, overageValue = 0;
  // SELL THE SHORTAGE: what is missing on the shelf (counted < system) is sold, at the SELLING price, to the chosen staff.
  // With 2+ people it is shared by their parts (equal by default). Each person gets one Selling Point order on his account, so the
  // cashier receives the money through "Receive waiters' money". Overages are never sold: they are only added to stock as a normal adjustment.
  const soldLines: Array<{ productId: Id<"products">; productName: string; qty: number; unitPrice: number; lineTotal: number }> = [];
  const rawShares = a.sellShortageSplit?.length ? a.sellShortageSplit : a.sellShortageTo ? [{ userId: a.sellShortageTo, weight: 1 }] : [];
  if (rawShares.length > MAX_SHORTAGE_STAFF) throw new ConvexError(`Upungufu unaweza kugawiwa watu wasiozidi ${MAX_SHORTAGE_STAFF}.`);
  const sellers: Array<{ user: Doc<"users">; weight: number; amount?: number }> = [];
  if (rawShares.length) {
    await requirePermission(ctx, "waiterOrders.manage", "waiterOrders");
    const chosen = new Set<string>();
    for (const s of rawShares) {
      if (chosen.has(String(s.userId))) throw new ConvexError("Mtumiaji mmoja amechaguliwa mara mbili kwenye kugawa upungufu.");
      chosen.add(String(s.userId));
      const weight = s.weight ?? 1;
      if (!Number.isFinite(weight) || weight <= 0) throw new ConvexError("Sehemu ya kila mtu wa kugawiwa upungufu lazima iwe zaidi ya sifuri.");
      const u = await ctx.db.get("users", s.userId);
      if (!u || u.tenantId !== scope.tenantId || u.isActive === false || ["super_admin", "superadmin"].includes(normalizeRole(u.role))) throw new ConvexError("Mtumiaji aliyechaguliwa hayupo kwenye biashara hii.");
      sellers.push({ user: u, weight, amount: s.amount });
    }
  }
  // Stock on the stock-take date = today's quantity minus everything that moved AFTER that date (same basis as the Closing Stock report).
  const later = new Map<string, number>();
  if (scope.tenantId) {
    const tenantId = scope.tenantId;
    const after = await ctx.db.query("stockMovements").withIndex("by_tenant_date", (q) => q.eq("tenantId", tenantId).gt("movementDate", a.adjustmentDate)).collect();
    for (const m of after) later.set(String(m.productId), (later.get(String(m.productId)) ?? 0) + m.qtyIn - m.qtyOut);
  }
  // The money for the shortage is worked out first, because the extra items (which may come later in the list) reduce it.
  const counts: Array<{ l: TakeInput["lines"][number]; p: Doc<"products">; systemQty: number }> = [];
  let grossShortage = 0, extraValue = 0;
  for (const l of a.lines) {
    const p = await ctx.db.get("products", l.productId);
    if (!p || !canAccessRecord(user, p)) throw new ConvexError("Bidhaa haipatikani kwenye branch yako.");
    if (isMenuItem(p)) { unchanged++; continue; } // a menu item has no quantity to count
    const systemQty = Math.round((p.currentQty - (later.get(String(p._id)) ?? 0)) * 1e8) / 1e8;
    if (Math.round((l.counted - systemQty) * 1e8) === 0) { unchanged++; continue; }
    counts.push({ l, p, systemQty });
    const price = Number.isFinite(p.sellingPrice) && p.sellingPrice > 0 ? p.sellingPrice : 0;
    const value = roundMoney(Math.round(Math.abs(l.counted - systemQty) * 1e8) / 1e8 * price);
    if (l.counted < systemQty) grossShortage = roundMoney(grossShortage + value); else extraValue = roundMoney(extraValue + value);
  }
  const charge = roundMoney(Math.max(0, grossShortage - (a.offsetOverage ? extraValue : 0)));
  // When the extra items cover the whole shortage nobody is charged: the shortage is only corrected in stock.
  const covered = !!a.offsetOverage && grossShortage > 0 && charge <= 0;
  const selling = sellers.length > 0 && !covered;
  const byAmount = selling && sellers.some((s) => s.amount !== undefined);
  if (byAmount && grossShortage > 0) {
    if (sellers.some((s) => s.amount === undefined || !Number.isFinite(s.amount) || s.amount <= 0)) throw new ConvexError("Weka kiasi cha kila mtu (zaidi ya sifuri).");
    const typed = roundMoney(sellers.reduce((n, s) => n + s.amount!, 0));
    if (Math.abs(typed - charge) >= 1) throw new ConvexError(`Jumla ya kiasi cha watu (${typed}) lazima iwe sawa na deni la upungufu (${charge}).`);
  }
  for (const { l, p, systemQty } of counts) {
    if (selling && l.counted < systemQty) {
      const qty = Math.round((systemQty - l.counted) * 1e8) / 1e8;
      if (!Number.isFinite(p.sellingPrice) || p.sellingPrice <= 0) throw new ConvexError(`Bei ya kuuzia ya ${p.name} haijawekwa; weka bei kwanza kabla ya kuuza upungufu.`);
      soldLines.push({ productId: p._id, productName: p.name, qty, unitPrice: p.sellingPrice, lineTotal: roundMoney(qty * p.sellingPrice) });
      adjusted++;
      shortageValue += roundMoney(qty * lastCostOf(p));
      continue;
    }
    const r = await applyAdjustment(ctx, user, scope, { productId: l.productId, newQty: l.counted, reason: `${reason} (${reference})`, adjustmentDate: a.adjustmentDate, reference, baseQty: systemQty });
    adjusted++;
    if (r.delta < 0) shortageValue += r.value; else overageValue += r.value;
  }
  const sales: Array<{ userId: Id<"users">; name: string; invoiceNo: string; total: number }> = [];
  if (selling && soldLines.length) {
    const now = new Date().toISOString();
    const qtys = soldLines.map((l) => l.qty);
    // parts[line][person]. With typed amounts every product is shared in the same proportion as the money, so each order comes to exactly what was typed.
    const parts = byAmount ? splitByAmount(qtys, sellers.map((s) => s.amount!)) : splitShortage(qtys, sellers.map((s) => s.weight));
    const gross = sellers.map((_, i) => roundMoney(soldLines.reduce((n, l, li) => n + roundMoney(parts[li][i] * l.unitPrice), 0)));
    const totals = shortageCharges(gross, charge, byAmount ? sellers.map((s) => s.amount!) : undefined);
    for (let i = 0; i < sellers.length; i++) {
      const seller = sellers[i].user;
      const own = soldLines.flatMap((l, li) => parts[li][i] > 1e-9 ? [{ productId: l.productId, productName: l.productName, qty: parts[li][i], unitPrice: l.unitPrice, lineTotal: roundMoney(parts[li][i] * l.unitPrice) }] : []);
      // What is taken off (the extra items) is shown as a discount on the lines, so every report adds up the same money.
      const targets = shortageCharges(own.map((x) => x.lineTotal), totals[i]);
      const mine = own.map((x, j) => { const discount = roundMoney(x.lineTotal - targets[j]); return { ...x, ...(discount > 0 ? { discount } : {}), lineTotal: targets[j] }; });
      if (!mine.length) continue; // a person whose part came to less than one unit gets no order
      const invoiceNo = await allocateSellingPointInvoiceNo(ctx, user, scope.tenantId!);
      const total = roundMoney(mine.reduce((n, x) => n + x.lineTotal, 0));
      const orderId = await ctx.db.insert("waiterOrders", {
        tenantId: scope.tenantId!, branchId: scope.branchId, invoiceNo,
        customerName: `Stock take ${reference}`, waiterId: seller._id, waiterName: seller.name || seller.username || "Staff",
        status: "pending", sentAt: now, stockDeducted: false, lines: mine, total, stockTakeRef: reference,
        notes: `${reason} (${reference})`, createdAt: now, updatedAt: now,
      });
      const order = (await ctx.db.get("waiterOrders", orderId))!;
      await deductStockOnce(ctx, order, user, { tenantId: scope.tenantId, branchId: scope.branchId }); // takes the shortage out of stock; a failure rolls back the whole take
      await logAudit(ctx, user, { action: "stock_take_sell_shortage", module: "stock", referenceId: String(orderId), referenceType: "waiterOrder", details: `${reference}; ${invoiceNo}; jumla ${total}; mhudumu ${seller.name || seller.username || ""}${sellers.length > 1 ? `; wamegawana ${sellers.length}` : ""}` });
      sales.push({ userId: seller._id, name: seller.name || seller.username || "Staff", invoiceNo, total });
    }
  }
  const soldTotal = roundMoney(sales.reduce((n, x) => n + x.total, 0));
  return { reference, adjusted, unchanged, shortageValue: roundMoney(shortageValue), overageValue: roundMoney(overageValue), offsetValue: selling || covered ? roundMoney(grossShortage - charge) : 0, soldInvoiceNo: sales[0]?.invoiceNo, soldTotal, soldCount: soldLines.length, sales };
}

/** STOCK TAKE: the counted quantities of many products are saved at once; the whole take is refused (nothing saved) when any line is invalid. */
export const stockTake = mutation({
  args: takeArgs,
  handler: async (ctx, a) => {
    const user = await requirePermission(ctx, "stock.adjust", "stock");
    const scope = await resolveWriteScope(ctx, user);
    assertDate(a.adjustmentDate, "Tarehe ya stock take");
    const reference = `ST-${a.adjustmentDate.replace(/-/g, "")}-${Date.now().toString(36).toUpperCase().slice(-4)}`;
    return await runStockTake(ctx, user, scope, a, reference);
  },
});

/**
 * EDIT A SAVED STOCK TAKE (same stock-take number, same date). The old take is first taken back — its corrections are reversed (with their ledger
 * entries; the old rows stay in the history marked "reversed") and the orders that sold its shortage are removed (stock returns) — then the new counts
 * are applied exactly like a new take. It is all one step: if anything is refused (for example the shortage was already received by a cashier)
 * nothing changes at all.
 */
export const editStockTake = mutation({
  args: { reference: v.string(), ...takeArgs },
  handler: async (ctx, a) => {
    const user = await requirePermission(ctx, "stock.adjust", "stock");
    const scope = await resolveWriteScope(ctx, user);
    const reference = a.reference.trim();
    const date = takeDateOf(reference);
    if (!date) throw new ConvexError("Namba ya stock take si sahihi.");
    if (a.adjustmentDate !== date) throw new ConvexError("Tarehe ya stock take haibadilishwi wakati wa kuhariri. Kama tarehe ni potofu, anza stock take mpya.");
    const { adjustments, orders } = await loadTake(ctx, user, scope, reference, date);
    const live = adjustments.filter((x) => x.status === "approved");
    if (!live.length && !orders.length) throw new ConvexError("Stock take hii haipatikani au tayari imehaririwa kikamilifu.");
    for (const o of orders) await removeStockTakeOrder(ctx, user, o);
    for (const x of live) {
      const back = await applyAdjustment(ctx, user, scope, { productId: x.productId, newQty: x.qtyBefore, reason: `${stripRef(x.reason, reference)} — imebatilishwa kwa kuhariri (${reference})`, adjustmentDate: date, reference, baseQty: x.qtyAfter });
      await ctx.db.patch("stockAdjustments", x._id, { status: "reversed" });
      await ctx.db.patch("stockAdjustments", back.id, { status: "reversal" });
    }
    const result = await runStockTake(ctx, user, scope, a, reference);
    await logAudit(ctx, user, { action: "stock_take_edit", module: "stock", referenceId: reference, referenceType: "stockTake", details: `${reference}; marekebisho ${live.length} yalibatilishwa, oda za upungufu ${orders.length} zimerudishwa; sasa bidhaa ${result.adjusted}` });
    return result;
  },
});

/** Saved stock takes of a period (newest first) with what can be done to each: the Edit button reads this. */
export const stockTakeList = query({
  args: { startDate: v.string(), endDate: v.string() },
  handler: async (ctx, a) => {
    const user = await requirePermission(ctx, "stock.view", "stock");
    const scope = await resolveWriteScope(ctx, user, { tenantWide: true });
    const takes = new Map<string, { reference: string; date: string; reason: string; adjusted: number; soldTo: Array<{ name: string; invoiceNo: string; total: number }>; locked: boolean }>();
    const entry = (reference: string, date: string, reason: string) => { let t = takes.get(reference); if (!t) { t = { reference, date, reason, adjusted: 0, soldTo: [], locked: false }; takes.set(reference, t); } return t; };
    const adjRows = await ctx.db.query("stockAdjustments").withIndex("by_date", (q) => q.gte("adjustmentDate", a.startDate).lte("adjustmentDate", a.endDate)).collect();
    for (const x of filterScoped(user, adjRows)) {
      if (!x.reference || !TAKE_REF.test(x.reference) || x.tenantId !== scope.tenantId) continue;
      const t = entry(x.reference, x.adjustmentDate, stripRef(x.reason, x.reference));
      if (x.status === "approved") { t.adjusted += 1; t.reason = stripRef(x.reason, x.reference); } // the current name, not that of a reversed row
    }
    if (scope.tenantId) {
      const tenantId = scope.tenantId;
      for (const o of await ctx.db.query("waiterOrders").withIndex("by_tenant_take", (q) => q.eq("tenantId", tenantId).gt("stockTakeRef", "")).collect()) {
        const d = o.stockTakeRef ? takeDateOf(o.stockTakeRef) : null;
        if (!o.stockTakeRef || !d || d < a.startDate || d > a.endDate) continue;
        const t = entry(o.stockTakeRef, d, stripRef(o.notes ?? "", o.stockTakeRef) || o.stockTakeRef);
        t.soldTo.push({ name: o.waiterName, invoiceNo: o.invoiceNo ?? "", total: o.total });
        if (o.assignedInvoiceId || orderHasPayment(o)) t.locked = true;
      }
    }
    return [...takes.values()].filter((t) => t.adjusted > 0 || t.soldTo.length > 0).sort((x, y) => y.date.localeCompare(x.date) || y.reference.localeCompare(x.reference));
  },
});

/**
 * Everything the screen needs to open a saved stock take for editing: its counts, the people the shortage was shared with, and
 * `restore` = how much to add to each product's quantity on that date to get the stock BEFORE this take (the screen compares new counts with that).
 */
export const stockTakeDetail = query({
  args: { reference: v.string() },
  handler: async (ctx, a) => {
    const user = await requirePermission(ctx, "stock.adjust", "stock");
    const scope = await resolveWriteScope(ctx, user, { tenantWide: true });
    const reference = a.reference.trim();
    const date = takeDateOf(reference);
    if (!date) throw new ConvexError("Namba ya stock take si sahihi.");
    const { adjustments, orders } = await loadTake(ctx, user, scope, reference, date);
    const live = adjustments.filter((x) => x.status === "approved");
    if (!live.length && !orders.length) throw new ConvexError("Stock take hii haipatikani.");
    const counted = new Map<string, number>(); // product -> counted
    const restore = new Map<string, number>(); // product -> quantity to add back to get the stock before the take
    for (const x of live) { counted.set(String(x.productId), x.qtyAfter); restore.set(String(x.productId), (restore.get(String(x.productId)) ?? 0) - x.adjustmentQty); }
    const soldQty = new Map<string, number>();
    for (const o of orders) for (const l of o.lines) soldQty.set(String(l.productId), (soldQty.get(String(l.productId)) ?? 0) + l.qty);
    const orderIds = new Set(orders.map((o) => String(o._id)));
    for (const [pid, qty] of soldQty) {
      const productId = pid as Id<"products">;
      const p = await ctx.db.get("products", productId);
      if (!p) continue;
      const moves = (await ctx.db.query("stockMovements").withIndex("by_product", (q) => q.eq("productId", productId)).collect()).filter((m) => m.movementDate > date);
      const laterAll = moves.reduce((n, m) => n + m.qtyIn - m.qtyOut, 0);
      const saleInLater = moves.filter((m) => m.referenceType === "waiterOrder" && orderIds.has(String(m.referenceId))).reduce((n, m) => n + m.qtyOut - m.qtyIn, 0);
      const sysNow = p.currentQty - laterAll; // what the system shows for that date now
      const before = sysNow + (qty - saleInLater); // ...plus the part of the sale that sysNow has already lost
      counted.set(pid, Math.round((before - qty) * 1e8) / 1e8);
      restore.set(pid, (restore.get(pid) ?? 0) + (qty - saleInLater));
    }
    const names = new Map<string, string>();
    for (const pid of counted.keys()) names.set(pid, (await ctx.db.get("products", pid as Id<"products">))?.name ?? "Bidhaa");
    const reasonRow = live[0] ? stripRef(live[0].reason, reference) : stripRef(orders[0]?.notes ?? "", reference);
    return {
      reference, date, reason: reasonRow || reference,
      lines: [...counted].map(([productId, c]) => ({ productId: productId as Id<"products">, productName: names.get(productId) ?? "", counted: c })),
      restore: [...restore].map(([productId, add]) => ({ productId: productId as Id<"products">, add: Math.round(add * 1e8) / 1e8 })),
      offsetOverage: orders.some((o) => o.lines.some((l) => (l.discount ?? 0) > 0)),
      hasOverage: live.some((x) => x.adjustmentQty > 0),
      shares: orders.map((o) => ({ userId: o.waiterId, name: o.waiterName, total: o.total, invoiceNo: o.invoiceNo ?? "", locked: !!(o.assignedInvoiceId || orderHasPayment(o)) })),
    };
  },
});

const round2 = (n: number) => Math.round((n + Number.EPSILON) * 100) / 100;
const round8 = (n: number) => Math.round((n + Number.EPSILON) * 1e8) / 1e8;
const costOf = (p: Pick<Doc<"products">, "weightedAvgCost" | "lastPurchaseCost"> | undefined) => lastCostOf(p);

/**
 * Single source of truth for every Stock screen and report.
 * Quantities come from the product ledger (products.currentQty) and are cross-checked
 * against the sum of stock movements, so differences are visible instead of hidden.
 */
export const stockRegisters = query({
  args: { startDate: v.optional(v.string()), endDate: v.optional(v.string()), light: v.optional(v.boolean()), noEarnings: v.optional(v.boolean()) },
  handler: async (ctx, a) => {
    const user = await requirePermission(ctx, "stock.view", "stock");
    // A product list without dates (light) draws no earnings, adjustments or movements: do not read every invoice, invoice line,
    // waiter collection and adjustment of the business just to throw them away.
    const productsOnly = (a.light === true && !a.startDate && !a.endDate) || a.noEarnings === true; // noEarnings: the quantity reports compare stock with movements but never draw earnings
    // Fast path: only the movements from the period start onwards are read (opening balance = stock now minus those movements).
    // Screens that list products only read no movements at all. Callers that do not ask for `light` get the full, reconciled history.
    const fullHistory = a.light !== true;
    const needMovements = fullHistory || !!a.startDate || !!a.endDate;
    const partial = needMovements && !fullHistory && !!a.startDate && !!user.tenantId;
    const inRange = (d: string) => (!a.startDate || d >= a.startDate) && (!a.endDate || d <= a.endDate);
    const [productsRaw, groupsRaw, unitsRaw, movementsRaw, adjustmentsRaw, invoicesRaw] = await Promise.all([
      scopedRows(ctx, user, "products"), scopedRows(ctx, user, "productGroups"), scopedRows(ctx, user, "unitsOfMeasure"),
      !needMovements ? Promise.resolve([] as Doc<"stockMovements">[]) : partial
        ? ctx.db.query("stockMovements").withIndex("by_tenant_date", (q) => q.eq("tenantId", user.tenantId!).gte("movementDate", a.startDate!)).collect()
        : scopedRows(ctx, user, "stockMovements"),
      productsOnly ? Promise.resolve([] as Doc<"stockAdjustments">[]) : scopedRows(ctx, user, "stockAdjustments"),
      productsOnly ? Promise.resolve([] as Doc<"invoices">[]) : user.tenantId
        ? ctx.db.query("invoices").withIndex("by_tenant_date", (q) => { const b = q.eq("tenantId", user.tenantId!); if (a.startDate && a.endDate) return b.gte("invoiceDate", a.startDate).lte("invoiceDate", a.endDate); if (a.startDate) return b.gte("invoiceDate", a.startDate); if (a.endDate) return b.lte("invoiceDate", a.endDate); return b; }).collect()
        : scopedRows(ctx, user, "invoices"),
    ]);
    const products = filterScoped(user, productsRaw);
    const hiddenByDefault = await ingredientOnlyIds(ctx, user.tenantId);
    const groups = filterScoped(user, groupsRaw);
    const units = filterScoped(user, unitsRaw);
    const movements = filterScoped(user, movementsRaw).sort((x, y) => x.movementDate.localeCompare(y.movementDate) || x._creationTime - y._creationTime);
    const groupName = new Map(groups.map((g) => [String(g._id), g.name]));
    const unitName = new Map(units.map((u) => [String(u._id), u.name]));
    const pById = new Map(products.map((p) => [String(p._id), p]));

    // Per-product movement totals: before the period, inside the period, and all time.
    const agg = new Map<string, { before: number; inQty: number; outQty: number; all: number; running: number }>();
    for (const p of products) agg.set(String(p._id), { before: 0, inQty: 0, outQty: 0, all: 0, running: 0 });
    for (const m of movements) {
      const g = agg.get(String(m.productId)); if (!g) continue;
      const net = m.qtyIn - m.qtyOut;
      g.all += net;
      if (a.startDate && m.movementDate < a.startDate) g.before += net;
      else if (inRange(m.movementDate)) { g.inQty += m.qtyIn; g.outQty += m.qtyOut; }
    }
    // Without the full history there is nothing to compare against, so no false "difference" is reported.
    if (!fullHistory) for (const [id, g] of agg) { const cur = pById.get(id)?.currentQty ?? 0; if (partial) g.before = round8(cur - g.all); g.all = cur; }
    for (const g of agg.values()) g.running = g.before;

    // Resolve document numbers for the movements shown.
    const refCache = new Map<string, string>();
    const refOf = async (m: Doc<"stockMovements">) => {
      const key = `${m.referenceType}:${m.referenceId}`;
      if (refCache.has(key)) return refCache.get(key)!;
      let label = m.notes ?? "";
      try {
        if (m.referenceType === "invoice") { const id = ctx.db.normalizeId("invoices", m.referenceId ?? ""); const d = id ? await ctx.db.get("invoices", id) : null; label = d?.invoiceNo ?? label; }
        else if (m.referenceType === "purchase") { const id = ctx.db.normalizeId("purchases", m.referenceId ?? ""); const d = id ? await ctx.db.get("purchases", id) : null; label = d?.invoiceNo ? `Purchase #${d.invoiceNo}` : d?.internalRef ?? label; }
        else if (m.referenceType === "goodsReceivedNote" || m.referenceType === "purchaseReturn") label = m.notes ?? label;
        else if (m.referenceType === "stockAdjustment") label = m.notes ?? "Adjustment";
        else if (m.referenceType === "waiterOrder") { const id = ctx.db.normalizeId("waiterOrders", m.referenceId ?? ""); const d = id ? await ctx.db.get("waiterOrders", id) : null; label = d ? `Selling Point${d.tableNumber ? ` meza ${d.tableNumber}` : ""} - ${d.waiterName}` : label || "Selling Point"; }
      } catch { /* keep fallback label */ }
      refCache.set(key, label); return label;
    };
    const rows: Array<{ _id: Doc<"stockMovements">["_id"]; date: string; productId: Doc<"stockMovements">["productId"]; itemCode: string; productName: string; type: string; qtyIn: number; qtyOut: number; balance: number; unitCost: number; reference: string; notes: string }> = [];
    for (const m of movements) {
      const g = agg.get(String(m.productId)); const p = pById.get(String(m.productId)); if (!g || !p || isMenuItem(p)) continue; // a menu item has no stock history to show
      g.running = round8(g.running + m.qtyIn - m.qtyOut);
      if (!inRange(m.movementDate)) continue;
      rows.push({ _id: m._id, date: m.movementDate, productId: m.productId, itemCode: p.itemCode, productName: p.name, type: m.movementType, qtyIn: m.qtyIn, qtyOut: m.qtyOut, balance: g.running, unitCost: m.unitCost ?? 0, reference: await refOf(m), notes: m.notes ?? "" });
    }

    const productRows = products.map((p) => {
      const g = agg.get(String(p._id))!; const cost = costOf(p);
      if (isMenuItem(p)) return {
        _id: p._id, itemCode: p.itemCode, partNumber: p.partNumber ?? "", name: p.name, description: p.description ?? "", barcode: p.barcode ?? "",
        groupId: p.groupId, groupName: p.groupId ? groupName.get(String(p.groupId)) ?? "—" : "—", unitId: p.unitId, unitName: p.unitId ? unitName.get(String(p.unitId)) ?? "Unit" : "Unit",
        openingQty: 0, currentQty: 0, sellingPrice: p.sellingPrice, cost, lastPurchaseCost: p.lastPurchaseCost ?? 0, lastPurchaseDate: p.lastPurchaseDate ?? "",
        stockValue: 0, retailValue: 0, reorderLevel: null, minStockLevel: null, isActive: p.isActive, isMenuItem: true,
        trackExpiry: false, trackSerialNumbers: false, trackBatchNumbers: false, onMenu: onSalesMenu(p, hiddenByDefault),
        qtyBefore: 0, qtyIn: 0, qtyOut: 0, qtyEnd: 0, movementBalance: 0, difference: 0,
      };
      return {
        _id: p._id, itemCode: p.itemCode, partNumber: p.partNumber ?? "", name: p.name, description: p.description ?? "", barcode: p.barcode ?? "",
        groupId: p.groupId, groupName: p.groupId ? groupName.get(String(p.groupId)) ?? "—" : "—", unitId: p.unitId, unitName: p.unitId ? unitName.get(String(p.unitId)) ?? "Unit" : "Unit",
        openingQty: p.openingQty, currentQty: p.currentQty, sellingPrice: p.sellingPrice, cost, lastPurchaseCost: p.lastPurchaseCost ?? 0, lastPurchaseDate: p.lastPurchaseDate ?? "",
        stockValue: round2(Math.max(0, p.currentQty) * cost), retailValue: round2(Math.max(0, p.currentQty) * p.sellingPrice), // minus stock is worth 0, never a negative value
        reorderLevel: p.reorderLevel ?? null, minStockLevel: p.minStockLevel ?? null, isActive: p.isActive,
        trackExpiry: !!p.trackExpiry, trackSerialNumbers: !!p.trackSerialNumbers, trackBatchNumbers: !!p.trackBatchNumbers, onMenu: onSalesMenu(p, hiddenByDefault), isMenuItem: false,
        qtyBefore: round8(g.before), qtyIn: round8(g.inQty), qtyOut: round8(g.outQty), qtyEnd: round8(g.before + g.inQty - g.outQty),
        movementBalance: round8(g.all), difference: round8(p.currentQty - g.all),
      };
    }).sort((x, y) => x.name.localeCompare(y.name));

    // Earnings per item from posted invoices (invoice-level discount is spread across lines; tax excluded).
    const invoices = filterScoped(user, invoicesRaw).filter((i) => i.status === "posted" && inRange(i.invoiceDate));
    const earn = new Map<string, { qty: number; sales: number; cost: number; invoices: Set<string> }>();
    for (const inv of invoices) {
      const lines = await ctx.db.query("invoiceLines").withIndex("by_invoice", (q) => q.eq("invoiceId", inv._id)).collect();
      const factor = inv.subtotal > 0 ? (inv.subtotal - inv.discount) / inv.subtotal : 1;
      for (const l of lines) {
        const kept = Math.max(0, l.qty - (l.returnedQty ?? 0)); if (kept <= 1e-8) continue; // goods taken back by a partial return are not "sold"
        const keep = l.qty > 0 ? kept / l.qty : 1;
        const e = earn.get(String(l.productId)) ?? { qty: 0, sales: 0, cost: 0, invoices: new Set<string>() };
        e.qty += kept; e.sales += l.lineTotal * keep * factor; e.cost += kept * l.costAtSale; e.invoices.add(String(inv._id));
        earn.set(String(l.productId), e);
      }
    }
    // Selling Point (waiter) sales: their stock left the shelf when the waiter sent / printed the order; the sale counts on the day the cashier received the money.
    if (user.tenantId && !productsOnly) {
      const tenantId = user.tenantId;
      const collections = filterScoped(user, await ctx.db.query("waiterCollections").withIndex("by_tenant_date", (q) => {
        const b = q.eq("tenantId", tenantId);
        if (a.startDate && a.endDate) return b.gte("date", a.startDate).lte("date", a.endDate);
        if (a.startDate) return b.gte("date", a.startDate);
        if (a.endDate) return b.lte("date", a.endDate);
        return b;
      }).collect());
      for (const c of collections) {
        for (const orderId of c.orderIds) {
          const o = await ctx.db.get("waiterOrders", orderId); if (!o) continue;
          const part = c.allocations?.find((x) => x.orderId === orderId)?.amount; // partial payment: only the paid share of the order is earned now
          const share = part !== undefined && o.total > 0 ? Math.min(1, part / o.total) : 1;
          const moves = await ctx.db.query("stockMovements").withIndex("by_reference", (q) => q.eq("referenceType", "waiterOrder").eq("referenceId", String(o._id))).collect();
          const unitCostOf = (productId: string) => {
            let qty = 0, cost = 0;
            for (const m of moves) if (String(m.productId) === productId) { qty += m.qtyOut - m.qtyIn; cost += (m.qtyOut - m.qtyIn) * (m.unitCost ?? 0); }
            return qty > 1e-8 ? cost / qty : costOf(pById.get(productId));
          };
          for (const l of o.lines) {
            const e = earn.get(String(l.productId)) ?? { qty: 0, sales: 0, cost: 0, invoices: new Set<string>() };
            e.qty += l.qty * share; e.sales += l.lineTotal * share; e.cost += l.qty * share * unitCostOf(String(l.productId)); e.invoices.add(String(o._id));
            earn.set(String(l.productId), e);
          }
        }
      }
    }
    const earnings = [...earn.entries()].map(([id, e]) => {
      const p = pById.get(id); const profit = e.sales - e.cost;
      return { productId: id, itemCode: p?.itemCode ?? "—", productName: p?.name ?? "Bidhaa iliyofutwa", qtySold: round8(e.qty), invoices: e.invoices.size, sales: round2(e.sales), cost: round2(e.cost), profit: round2(profit), marginPct: e.sales > 0 ? round2((profit / e.sales) * 100) : 0 };
    }).sort((x, y) => y.profit - x.profit);

    const adjustments = filterScoped(user, adjustmentsRaw).filter((x) => inRange(x.adjustmentDate)).sort((x, y) => y.adjustmentDate.localeCompare(x.adjustmentDate))
      .map((x) => ({ _id: x._id, date: x.adjustmentDate, productName: pById.get(String(x.productId))?.name ?? "Bidhaa", itemCode: pById.get(String(x.productId))?.itemCode ?? "—", qtyBefore: x.qtyBefore, counted: x.qtyAfter, difference: x.adjustmentQty, reason: x.reason, reference: x.reference ?? "", status: x.status, cost: costOf(pById.get(String(x.productId))) }));

    const active = productRows.filter((p) => p.isActive && !p.isMenuItem); // menu items are not stock: they never count in stock value, out of stock or reorder
    return {
      products: productRows, groups: groups.map((g) => ({ _id: g._id, code: g.code, name: g.name, description: g.description ?? "", isActive: g.isActive })), units: units.map((u) => ({ _id: u._id, code: u.code, name: u.name, isActive: u.isActive })),
      movements: rows, adjustments, earnings,
      totals: {
        items: active.length, stockValue: round2(active.reduce((n, p) => n + p.stockValue, 0)), retailValue: round2(active.reduce((n, p) => n + p.retailValue, 0)),
        outOfStock: active.filter((p) => p.currentQty <= 0).length, belowReorder: active.filter((p) => p.reorderLevel !== null && p.currentQty <= p.reorderLevel).length,
        mismatches: productRows.filter((p) => Math.abs(p.difference) > 1e-6).length,
      },
    };
  },
});


/**
 * LIGHT query for the Stock Taking screen. It returns ONLY what that screen draws: the countable products, the groups and the
 * adjustments of the history period. It never reads invoices, invoice lines, receipts or stock movements (stockRegisters does, for
 * its earnings and movement tables), so it opens fast and is not re-run by every sale. The quantity "on the chosen day" comes from stockTakeDay.
 */
export const stockTakeSheet = query({
  args: { startDate: v.string(), endDate: v.string() },
  handler: async (ctx, a) => {
    const user = await requirePermission(ctx, "stock.view", "stock");
    const [productsRaw, groupsRaw, unitsRaw] = await Promise.all([
      scopedRows(ctx, user, "products"), scopedRows(ctx, user, "productGroups"), scopedRows(ctx, user, "unitsOfMeasure"),
    ]);
    const allProducts = filterScoped(user, productsRaw);
    const groups = filterScoped(user, groupsRaw);
    const groupName = new Map(groups.map((g) => [String(g._id), g.name]));
    const unitName = new Map(filterScoped(user, unitsRaw).map((u) => [String(u._id), u.name]));
    const pById = new Map(allProducts.map((p) => [String(p._id), p]));
    const products = allProducts.filter((p) => p.isActive && !isMenuItem(p)).map((p) => ({
      _id: p._id, itemCode: p.itemCode, name: p.name, barcode: p.barcode ?? "",
      groupId: p.groupId, groupName: p.groupId ? groupName.get(String(p.groupId)) ?? "—" : "—", unitName: p.unitId ? unitName.get(String(p.unitId)) ?? "Unit" : "Unit",
      currentQty: p.currentQty, sellingPrice: p.sellingPrice, cost: costOf(p), isActive: p.isActive, isMenuItem: false as const,
    })).sort((x, y) => x.name.localeCompare(y.name));
    // Only the adjustments inside the chosen period are read (by date), not the whole adjustment history of the business.
    const adjRaw = await ctx.db.query("stockAdjustments").withIndex("by_date", (q) => q.gte("adjustmentDate", a.startDate).lte("adjustmentDate", a.endDate)).collect();
    const adjustments = filterScoped(user, adjRaw).sort((x, y) => y.adjustmentDate.localeCompare(x.adjustmentDate))
      .map((x) => ({ _id: x._id, date: x.adjustmentDate, productName: pById.get(String(x.productId))?.name ?? "Bidhaa", itemCode: pById.get(String(x.productId))?.itemCode ?? "—", qtyBefore: x.qtyBefore, counted: x.qtyAfter, difference: x.adjustmentQty, reason: x.reason, reference: x.reference ?? "", status: x.status, cost: costOf(pById.get(String(x.productId))) }));
    return { products, groups: groups.map((g) => ({ _id: g._id, name: g.name })), adjustments };
  },
});

/**
 * SLIM catalog for the Add / Modify Stock list, Quantity Adjustment, Group Maintenance and barcode printing - the same idea as the
 * Selling Point's listForSelling. It returns ONLY what those screens draw (code, name, barcode, group, unit, price, cost, quantity, flags)
 * plus the groups and units. It never reads invoices, invoice lines, receipts, adjustments or stock movements (stockRegisters does, for
 * its earnings and movement tables), so it opens fast with thousands of products. The full record of ONE item is fetched with
 * products.getById only when that item is opened for editing. `withProducts: false` returns just the groups and units.
 */
export const stockCatalog = query({
  args: { withProducts: v.optional(v.boolean()) },
  handler: async (ctx, a) => {
    const user = await requirePermission(ctx, "stock.view", "stock");
    const withProducts = a.withProducts !== false;
    const [productsRaw, groupsRaw, unitsRaw] = await Promise.all([
      withProducts ? scopedRows(ctx, user, "products") : Promise.resolve([] as Doc<"products">[]), scopedRows(ctx, user, "productGroups"), scopedRows(ctx, user, "unitsOfMeasure"),
    ]);
    const groups = filterScoped(user, groupsRaw);
    const units = filterScoped(user, unitsRaw);
    const groupName = new Map(groups.map((g) => [String(g._id), g.name]));
    const unitName = new Map(units.map((u) => [String(u._id), u.name]));
    const hiddenByDefault = withProducts ? await ingredientOnlyIds(ctx, user.tenantId) : new Set<string>();
    const products = filterScoped(user, productsRaw).map((p) => {
      const menu = isMenuItem(p); // a menu item shows no quantity anywhere
      return {
        _id: p._id, itemCode: p.itemCode, name: p.name, barcode: p.barcode ?? "", partNumber: p.partNumber ?? "",
        groupId: p.groupId, groupName: p.groupId ? groupName.get(String(p.groupId)) ?? "—" : "—", unitName: p.unitId ? unitName.get(String(p.unitId)) ?? "Unit" : "Unit",
        sellingPrice: p.sellingPrice, cost: costOf(p), currentQty: menu ? 0 : p.currentQty,
        isActive: p.isActive, isMenuItem: menu, onMenu: onSalesMenu(p, hiddenByDefault),
      };
    }).sort((x, y) => x.name.localeCompare(y.name));
    return {
      products,
      groups: groups.map((g) => ({ _id: g._id, code: g.code, name: g.name, description: g.description ?? "", isActive: g.isActive })),
      units: units.map((u) => ({ _id: u._id, code: u.code, name: u.name, isActive: u.isActive })),
    };
  },
});

/** The document a stock movement came from (invoice number, purchase, Selling Point bill ...), read once per document. */
async function movementLabel(ctx: QueryCtx, m: Doc<"stockMovements">, cache: Map<string, string>) {
  const key = `${m.referenceType}:${m.referenceId}`;
  const hit = cache.get(key);
  if (hit !== undefined) return hit;
  let label = m.notes ?? "";
  try {
    if (m.referenceType === "invoice") { const id = ctx.db.normalizeId("invoices", m.referenceId ?? ""); const d = id ? await ctx.db.get("invoices", id) : null; label = d?.invoiceNo ?? label; }
    else if (m.referenceType === "purchase") { const id = ctx.db.normalizeId("purchases", m.referenceId ?? ""); const d = id ? await ctx.db.get("purchases", id) : null; label = d?.invoiceNo ? `Purchase #${d.invoiceNo}` : d?.internalRef ?? label; }
    else if (m.referenceType === "stockAdjustment") label = m.notes ?? "Adjustment";
    else if (m.referenceType === "waiterOrder") { const id = ctx.db.normalizeId("waiterOrders", m.referenceId ?? ""); const d = id ? await ctx.db.get("waiterOrders", id) : null; label = d ? `Selling Point${d.tableNumber ? ` meza ${d.tableNumber}` : ""} - ${d.waiterName}` : label || "Selling Point"; }
  } catch { /* keep fallback label */ }
  cache.set(key, label);
  return label;
}

/**
 * Item History of ONE product. It reads only that product's own movements (by_product index), never the movements, invoices and
 * earnings of the whole business as stockRegisters does, so it opens at once however big the business is.
 */
export const itemHistory = query({
  args: { productId: v.id("products"), startDate: v.string(), endDate: v.string() },
  handler: async (ctx, a) => {
    const user = await requirePermission(ctx, "stock.view", "stock");
    const p = await ctx.db.get("products", a.productId);
    if (!p || !canAccessRecord(user, p) || isMenuItem(p)) return null; // a menu item has no stock history
    const unit = p.unitId ? await ctx.db.get("unitsOfMeasure", p.unitId) : null;
    const all = filterScoped(user, await ctx.db.query("stockMovements").withIndex("by_product", (q) => q.eq("productId", a.productId)).collect())
      .sort((x, y) => x.movementDate.localeCompare(y.movementDate) || x._creationTime - y._creationTime);
    // Opening balance = stock now minus everything from the period start onwards (the same basis as stockRegisters).
    const fromStart = all.filter((m) => m.movementDate >= a.startDate);
    const before = round8(p.currentQty - fromStart.reduce((n, m) => n + m.qtyIn - m.qtyOut, 0));
    const cache = new Map<string, string>();
    const rows: Array<{ date: string; type: string; reference: string; qtyIn: number; qtyOut: number; balance: number }> = [];
    let running = before;
    for (const m of fromStart) {
      running = round8(running + m.qtyIn - m.qtyOut);
      if (m.movementDate > a.endDate) continue;
      rows.push({ date: m.movementDate, type: m.movementType, reference: await movementLabel(ctx, m, cache), qtyIn: m.qtyIn, qtyOut: m.qtyOut, balance: running });
    }
    return { productId: p._id, name: p.name, itemCode: p.itemCode, unitName: unit?.name ?? "Unit", sellingPrice: p.sellingPrice, cost: costOf(p), currentQty: p.currentQty, qtyBefore: before, rows };
  },
});

/** Historical inventory valuation reconstructed from dated stock movements using FIFO layers. */
export const historicalStockValue = query({
  args: { asOfDate: v.string(), groupId: v.optional(v.id("productGroups")) },
  handler: async (ctx, a) => {
    const user = await requirePermission(ctx, "stock.view", "stock");
    assertDate(a.asOfDate, "Tarehe ya valuation");
    const products = filterScoped(user, await scopedRows(ctx, user, "products"))
      .filter((p) => p.isActive && (!a.groupId || p.groupId === a.groupId));
    const groups = filterScoped(user, await scopedRows(ctx, user, "productGroups"));
    const groupNames = new Map(groups.map((g) => [String(g._id), g.name]));
    const productIds = new Set(products.map((p) => String(p._id)));
    const allMoves = filterScoped(user, await scopedRows(ctx, user, "stockMovements"))
      .filter((m) => productIds.has(String(m.productId)) && m.movementDate <= a.asOfDate)
      .sort((x, y) => x.movementDate.localeCompare(y.movementDate) || x._creationTime - y._creationTime);
    const layers = new Map<string, Array<{ qty: number; cost: number }>>();
    for (const p of products) layers.set(String(p._id), []);
    for (const m of allMoves) {
      const q = layers.get(String(m.productId)); if (!q) continue;
      if (m.qtyIn > 0) q.push({ qty: m.qtyIn, cost: m.unitCost ?? 0 });
      let out = m.qtyOut;
      while (out > 1e-8 && q.length) {
        const first = q[0]; const used = Math.min(first.qty, out);
        first.qty = round8(first.qty - used); out = round8(out - used);
        if (first.qty <= 1e-8) q.shift();
      }
      // If outbound history predates the first recorded receipt, retain an explicit zero-cost layer
      // rather than fabricating a historical purchase cost.
      if (out > 1e-8) q.unshift({ qty: out, cost: 0 });
    }
    const rows = products.map((p) => {
      const remaining = layers.get(String(p._id)) ?? [];
      const qty = round8(remaining.reduce((n, x) => n + x.qty, 0));
      const value = round2(remaining.reduce((n, x) => n + x.qty * x.cost, 0));
      const unknownQty = round8(remaining.filter((x) => x.cost <= 0).reduce((n, x) => n + x.qty, 0));
      return { productId: p._id, code: p.itemCode, name: p.name, groupName: p.groupId ? groupNames.get(String(p.groupId)) ?? "—" : "—", quantity: qty, value, averageCost: qty > 0 ? round2(value / qty) : 0, unknownCostQty: unknownQty };
    }).sort((x, y) => y.value - x.value);
    return { asOfDate: a.asOfDate, method: "FIFO", rows, totals: {
      quantity: round8(rows.reduce((n, x) => n + x.quantity, 0)),
      value: round2(rows.reduce((n, x) => n + x.value, 0)),
      unknownCostQty: round8(rows.reduce((n, x) => n + x.unknownCostQty, 0)),
    }};
  },
});

/** Lot/expiry register for goods already received. This is a traceability record; it does not change stock quantity. */
export const listTrackedLots = query({
  args: { startDate: v.optional(v.string()), endDate: v.optional(v.string()), productId: v.optional(v.id("products")) },
  handler: async (ctx, a) => {
    const user = await requirePermission(ctx, "stock.view", "stock");
    const products = filterScoped(user, await scopedRows(ctx, user, "products"));
    const names = new Map(products.map((p) => [String(p._id), { name: p.name, code: p.itemCode }]));
    const rows = filterScoped(user, await scopedRows(ctx, user, "stockLots"))
      .filter((x) => (!a.productId || x.productId === a.productId) && (!a.startDate || (x.expiryDate ?? "") >= a.startDate) && (!a.endDate || (x.expiryDate ?? "") <= a.endDate))
      .map((x) => ({ ...x, productName: names.get(String(x.productId))?.name ?? "Bidhaa", itemCode: names.get(String(x.productId))?.code ?? "—" }))
      .sort((x, y) => (x.expiryDate ?? "9999").localeCompare(y.expiryDate ?? "9999"));
    return rows;
  },
});

export const registerStockLot = mutation({
  args: { productId: v.id("products"), lotNumber: v.string(), receivedDate: v.string(), expiryDate: v.optional(v.string()), quantity: v.number(), unitCost: v.number(), reference: v.optional(v.string()), notes: v.optional(v.string()) },
  handler: async (ctx, a) => {
    const user = await requirePermission(ctx, "stock.adjust", "stock");
    const scope = await resolveWriteScope(ctx, user);
    assertDate(a.receivedDate, "Tarehe ya kupokea");
    if (a.expiryDate) { assertDate(a.expiryDate, "Tarehe ya mwisho wa matumizi"); if (a.expiryDate < a.receivedDate) throw new ConvexError("Expiry date haiwezi kuwa kabla ya tarehe ya kupokea."); }
    if (!a.lotNumber.trim() || !(a.quantity > 0) || !(a.unitCost >= 0)) throw new ConvexError("Jaza lot number, quantity na unit cost sahihi.");
    const product = await ctx.db.get("products", a.productId);
    if (!product || !canAccessRecord(user, product) || !product.trackExpiry && !product.trackBatchNumbers) throw new ConvexError("Bidhaa hii haijawezeshwa Batch/Expiry tracking.");
    const duplicate = await ctx.db.query("stockLots").withIndex("by_lot", q => q.eq("tenantId", scope.tenantId).eq("productId", a.productId).eq("lotNumber", a.lotNumber.trim())).first();
    if (duplicate) throw new ConvexError("Lot number hii tayari imesajiliwa kwa bidhaa hii.");
    const existing = filterScoped(user, await scopedRows(ctx, user, "stockLots")).filter((x) => x.productId === a.productId).reduce((n, x) => n + x.quantityRemaining, 0);
    if (existing + a.quantity > product.currentQty + 1e-8) throw new ConvexError("Kiasi cha batch kinazidi stock iliyopo. Sajili kiasi kilichopokelewa tu.");
    return await ctx.db.insert("stockLots", { ...scope, productId: a.productId, lotNumber: a.lotNumber.trim(), receivedDate: a.receivedDate, expiryDate: a.expiryDate, quantityReceived: a.quantity, quantityRemaining: a.quantity, unitCost: a.unitCost, reference: a.reference, notes: a.notes, createdBy: user._id });
  },
});

export const listTrackedSerials = query({
  args: { startDate: v.optional(v.string()), endDate: v.optional(v.string()), productId: v.optional(v.id("products")), status: v.optional(v.string()) },
  handler: async (ctx, a) => {
    const user = await requirePermission(ctx, "stock.view", "stock");
    const products = filterScoped(user, await scopedRows(ctx, user, "products"));
    const names = new Map(products.map((p) => [String(p._id), { name: p.name, code: p.itemCode }]));
    return filterScoped(user, await scopedRows(ctx, user, "stockSerials"))
      .filter((x) => (!a.productId || x.productId === a.productId) && (!a.status || x.status === a.status) && (!a.startDate || x.receivedDate >= a.startDate) && (!a.endDate || x.receivedDate <= a.endDate))
      .map((x) => ({ ...x, productName: names.get(String(x.productId))?.name ?? "Bidhaa", itemCode: names.get(String(x.productId))?.code ?? "—" }))
      .sort((x, y) => y.receivedDate.localeCompare(x.receivedDate));
  },
});

export const registerStockSerials = mutation({
  args: { productId: v.id("products"), serialNumbers: v.array(v.string()), receivedDate: v.string(), unitCost: v.number(), lotId: v.optional(v.id("stockLots")), reference: v.optional(v.string()), notes: v.optional(v.string()) },
  handler: async (ctx, a) => {
    const user = await requirePermission(ctx, "stock.adjust", "stock");
    const scope = await resolveWriteScope(ctx, user);
    assertDate(a.receivedDate, "Tarehe ya kupokea");
    const serials = [...new Set(a.serialNumbers.map((x) => x.trim()).filter(Boolean))];
    if (!serials.length || serials.length !== a.serialNumbers.length || serials.length > 200 || !(a.unitCost >= 0)) throw new ConvexError("Weka serial numbers za kipekee (zisizozidi 200) na unit cost sahihi.");
    const product = await ctx.db.get("products", a.productId);
    if (!product || !canAccessRecord(user, product) || !product.trackSerialNumbers) throw new ConvexError("Bidhaa hii haijawezeshwa Serial Number tracking.");
    let linkedLot: Doc<"stockLots"> | null = null;
    if (product.trackExpiry || product.trackBatchNumbers) {
      if (!a.lotId) throw new ConvexError("Chagua batch/lot inayohusiana na serial numbers hizi.");
      linkedLot = await ctx.db.get("stockLots", a.lotId);
      if (!linkedLot || linkedLot.productId !== a.productId || linkedLot.tenantId !== scope.tenantId || linkedLot.branchId !== scope.branchId) throw new ConvexError("Batch/lot haipatikani kwenye biashara au tawi hili.");
      if (a.receivedDate < linkedLot.receivedDate) throw new ConvexError("Tarehe ya serial haiwezi kuwa kabla ya tarehe ya batch.");
      const inStockForLot = (await ctx.db.query("stockSerials").withIndex("by_product", q => q.eq("productId", a.productId)).collect()).filter(x => x.lotId === linkedLot!._id && x.status === "in_stock").length;
      if (inStockForLot + serials.length > linkedLot.quantityRemaining + 1e-8) throw new ConvexError("Serial numbers zinazidi vipande vilivyobaki kwenye batch hii.");
    }
    const existing = filterScoped(user, await scopedRows(ctx, user, "stockSerials")).filter((x) => x.productId === a.productId && x.status === "in_stock");
    if (existing.length + serials.length > Math.floor(product.currentQty)) throw new ConvexError("Serial numbers zinazidi vipande vya stock vilivyopo.");
    for (const serialNumber of serials) {
      const found = await ctx.db.query("stockSerials").withIndex("by_serial", q => q.eq("tenantId", scope.tenantId).eq("serialNumber", serialNumber)).first();
      if (found) throw new ConvexError(`Serial number ${serialNumber} tayari imesajiliwa.`);
    }
    for (const serialNumber of serials) await ctx.db.insert("stockSerials", { ...scope, productId: a.productId, serialNumber, receivedDate: a.receivedDate, status: "in_stock", unitCost: a.unitCost, lotId: linkedLot?._id, supplierId: linkedLot?.supplierId, reference: a.reference ?? linkedLot?.reference, receivedReference: a.reference ?? linkedLot?.reference, notes: a.notes, createdBy: user._id });
    return { created: serials.length };
  },
});

export const updateStockSerialStatus = mutation({
  args: { serialId: v.id("stockSerials"), status: v.string(), soldDate: v.optional(v.string()) },
  handler: async (ctx, a) => {
    const user = await requirePermission(ctx, "stock.adjust", "stock");
    if (!["in_stock", "sold", "returned", "scrapped"].includes(a.status)) throw new ConvexError("Hali ya serial si sahihi.");
    const row = await ctx.db.get("stockSerials", a.serialId);
    if (!row || !canAccessRecord(user, row)) throw new ConvexError("Serial number haipatikani.");
    if (a.soldDate) assertDate(a.soldDate, "Tarehe ya mauzo");
    await ctx.db.patch("stockSerials", a.serialId, { status: a.status, soldDate: a.status === "sold" ? (a.soldDate ?? new Date().toISOString().slice(0, 10)) : undefined });
  },
});

/** Repairs old products whose movement history does not add up to the current quantity (e.g. opening stock saved before movements existed). */
export const reconcileMovements = mutation({
  args: {},
  handler: async (ctx) => {
    const user = await requirePermission(ctx, "stock.adjust", "stock"); const scope = await resolveWriteScope(ctx, user);
    const products = (await scopedRows(ctx, user, "products"));
    const movements = (await scopedRows(ctx, user, "stockMovements"));
    const today = new Date().toISOString().slice(0, 10);
    let fixed = 0;
    const byProduct = new Map<string, typeof movements>();
    for (const m of movements) { const k = String(m.productId); const list = byProduct.get(k); if (list) list.push(m); else byProduct.set(k, [m]); }
    for (const p of products) {
      if (isMenuItem(p)) continue;
      const mine = byProduct.get(String(p._id)) ?? [];
      const net = round8(mine.reduce((n, m) => n + m.qtyIn - m.qtyOut, 0));
      const diff = round8(p.currentQty - net);
      if (Math.abs(diff) <= 1e-6) continue;
      const firstDate = mine.length ? mine.map((m) => m.movementDate).sort()[0] : today;
      const isOpening = mine.length === 0 || (mine.every((m) => m.movementType !== "opening") && diff > 0);
      await ctx.db.insert("stockMovements", { ...scope, movementDate: isOpening ? firstDate : today, productId: p._id, movementType: isOpening ? "opening" : "adjustment", referenceId: String(p._id), referenceType: "reconcile", qtyIn: Math.max(diff, 0), qtyOut: Math.max(-diff, 0), runningBalance: p.currentQty, unitCost: costOf(p), notes: isOpening ? "Opening stock (reconciled)" : "Reconciliation to system quantity", createdBy: user._id });
      fixed++;
    }
    await ctx.db.insert("auditLogs", { userId: user._id, userName: user.name ?? user.email ?? "user", action: "reconcile_stock_movements", module: "inventory", details: `${fixed} product(s) reconciled`, timestamp: new Date().toISOString(), result: "success" });
    return { fixed };
  },
});

/** Staff the stock-taker can charge the missing stock to (active users of the business, never the Super Admin). */
export const sellableStaff = query({
  args: {},
  handler: async (ctx) => {
    const user = await requirePermission(ctx, "stock.adjust", "stock");
    const scope = await resolveWriteScope(ctx, user, { tenantWide: true });
    if (!scope.tenantId) return [];
    const rows = await ctx.db.query("users").withIndex("by_scope", (q) => q.eq("tenantId", scope.tenantId!)).collect();
    return rows.filter((u) => u.isActive !== false && !["super_admin", "superadmin"].includes(normalizeRole(u.role))).map((u) => ({ _id: u._id, name: u.name ?? u.username ?? "", role: u.role ?? "" })).sort((x, y) => x.name.localeCompare(y.name));
  },
});
