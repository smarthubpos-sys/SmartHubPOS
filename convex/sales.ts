import { surfaceError } from "./surfaceError";
import { internalMutation, mutation, query, type MutationCtx } from "./_generated/server";
import { v, type Infer, ConvexError } from "convex/values";
import type { Doc, Id } from "./_generated/dataModel";
import type { QueryCtx } from "./_generated/server";
import type { UserLike } from "./access";
import { canAccessRecord, isSuperAdmin, filterScoped, isOwnDataOnly, isManagerRole, roleHasPermission, normalizeRole, requireActiveUser, requirePermission, requireSellingPointOrSales, resolveWriteScope, getCompanySettings, logAudit } from "./access";
import { bumpStats } from "./stats";
import { waiterOwes } from "./waiterMath";
import { autoProduceForSale, isMenuItem } from "./autoProduce";
import { visibleClients } from "./clients";
import { assertDate, assertFinite, assertPeriodOpen, getSystemAccount, methodAccount, postSystemJournal, roundMoney } from "./ledger";
import { normaliseSplits, splitValidator } from "./paymentMethods";
import { tzToday } from "./plans";

const sameBusiness = (user: { tenantId?: unknown }, record: { tenantId?: unknown } | null | undefined) => !!record && record.tenantId === user.tenantId;

const lineValidator = v.object({ productId: v.id("products"), qty: v.number(), unitPrice: v.number(), discount: v.optional(v.number()) });
const money = (n: number) => Math.round((n + Number.EPSILON) * 100) / 100;
/** Staff mode (users.ownDataOnly): only invoices this user created. */
const mine = <T extends { createdBy?: Id<"users"> }>(user: UserLike, rows: T[]): T[] => (isOwnDataOnly(user) ? rows.filter((r) => r.createdBy === user._id) : rows);

/** Newest invoices first through an index (default 200, max 1000) - never the whole history. Returned oldest -> newest. */
export const listInvoices = query({
  args: { limit: v.optional(v.number()) },
  handler: async (ctx, a) => {
    const user = await requirePermission(ctx, "sales.view", "sales");
    if (!user.tenantId) return [];
    const tenantId = user.tenantId;
    const limit = Math.min(Math.max(Math.floor(a.limit ?? 200), 1), 1000);
    const q = ctx.db.query("invoices");
    const rows = isOwnDataOnly(user)
      ? await q.withIndex("by_tenant_user_date", (i) => i.eq("tenantId", tenantId).eq("createdBy", user._id)).order("desc").take(limit)
      : user.branchId
        ? await q.withIndex("by_scope", (i) => i.eq("tenantId", tenantId).eq("branchId", user.branchId)).order("desc").take(limit)
        : await q.withIndex("by_tenant_date", (i) => i.eq("tenantId", tenantId)).order("desc").take(limit);
    return mine(user, filterScoped(user, rows)).reverse();
  },
});
/** Recent invoices for sales screens; requires sales.view, not report access. */
export const recentInvoices = query({
  args: {
    startDate: v.optional(v.string()),
    endDate: v.optional(v.string()),
    limit: v.optional(v.number()),
  },
  handler: async (ctx, a) => {
    const user = await requirePermission(ctx, "sales.view", "sales");
    if (!user.tenantId) {
      return { invoices: [], totals: { sales: 0, paid: 0, outstanding: 0 } };
    }

    const tenantId = user.tenantId;
    const limit = Math.min(Math.max(Math.floor(a.limit ?? 200), 1), 1000);

    const raw = isOwnDataOnly(user)
      ? await ctx.db.query("invoices").withIndex("by_tenant_user_date", (q) => {
          const b = q.eq("tenantId", tenantId).eq("createdBy", user._id);
          if (a.startDate && a.endDate) return b.gte("invoiceDate", a.startDate).lte("invoiceDate", a.endDate);
          if (a.startDate) return b.gte("invoiceDate", a.startDate);
          if (a.endDate) return b.lte("invoiceDate", a.endDate);
          return b;
        }).order("desc").take(limit + 1)
      : user.branchId
        ? await ctx.db.query("invoices").withIndex("by_scope_date", (q) => {
            const b = q.eq("tenantId", tenantId).eq("branchId", user.branchId);
            if (a.startDate && a.endDate) return b.gte("invoiceDate", a.startDate).lte("invoiceDate", a.endDate);
            if (a.startDate) return b.gte("invoiceDate", a.startDate);
            if (a.endDate) return b.lte("invoiceDate", a.endDate);
            return b;
          }).order("desc").take(limit + 1)
        : await ctx.db.query("invoices").withIndex("by_tenant_date", (q) => {
            const b = q.eq("tenantId", tenantId);
            if (a.startDate && a.endDate) return b.gte("invoiceDate", a.startDate).lte("invoiceDate", a.endDate);
            if (a.startDate) return b.gte("invoiceDate", a.startDate);
            if (a.endDate) return b.lte("invoiceDate", a.endDate);
            return b;
          }).order("desc").take(limit + 1);

    const invoices = mine(user, filterScoped(user, raw.slice(0, limit)))
      .filter((inv) => inv.status === "posted");

    const clients = await visibleClients(ctx, user);
    const clientNames = new Map(clients.map((client) => [String(client._id), client.name]));

    return {
      invoices: invoices.map((inv) => ({
        _id: inv._id,
        invoiceNo: inv.invoiceNo,
        date: inv.invoiceDate,
        clientId: inv.clientId,
        clientName: clientNames.get(String(inv.clientId)) ?? "Mteja",
        total: inv.total,
        amountPaid: inv.amountPaid,
        outstanding: inv.outstanding,
        paymentStatus: inv.paymentStatus,
      })),
      totals: {
        sales: money(invoices.reduce((sum, inv) => sum + inv.total, 0)),
        paid: money(invoices.reduce((sum, inv) => sum + inv.amountPaid, 0)),
        outstanding: money(invoices.reduce((sum, inv) => sum + inv.outstanding, 0)),
      },
    };
  },
});
export const invoiceDetails = query({ args: { id: v.id("invoices") }, handler: async (ctx, { id }) => { const user = await requirePermission(ctx, "sales.view", "sales"); const invoice = await ctx.db.get("invoices", id); if (!canAccessRecord(user, invoice) || (isOwnDataOnly(user) && invoice?.createdBy !== user._id)) return null; const lines = await ctx.db.query("invoiceLines").withIndex("by_invoice", q => q.eq("invoiceId", id)).collect();
  // Cost of goods is financial data: only managers and people holding a report permission see it (a waiter / cashier gets the lines without it).
  const seesCost = (await isManagerRole(ctx, user)) || (await roleHasPermission(ctx, user, "sales.reports.view")) || (await roleHasPermission(ctx, user, "accounts.reports.view"));
  return { invoice, lines: seesCost ? lines : lines.map(({ costAtSale: _cost, ...rest }) => rest) }; } });

export const createInvoice = mutation({
  args: { clientId: v.id("clients"), invoiceDate: v.string(), lines: v.array(lineValidator), discount: v.optional(v.number()), taxRate: v.optional(v.number()), paymentAmount: v.optional(v.number()), paymentMethod: v.optional(v.string()), paymentMethodId: v.optional(v.id("paymentMethods")), notes: v.optional(v.string()), salesSource: v.optional(v.string()), requestKey: v.optional(v.string()) },
  handler: async (ctx, args) => {
    try {
    const user = await requirePermission(ctx, "sales.manage", "sales"); const scope = await resolveWriteScope(ctx, user);
    // Idempotency: a retried / double-clicked submit with the same requestKey returns the invoice already made instead of selling twice.
    const requestKey = args.requestKey?.trim() || undefined;
    if (requestKey) {
      if (requestKey.length > 100) throw new ConvexError("requestKey ni ndefu mno.");
      const prior = (await ctx.db.query("invoices").withIndex("by_tenant_request_key", (q) => q.eq("tenantId", scope.tenantId).eq("requestKey", requestKey)).collect())
        .find((i) => i.branchId === scope.branchId && i.createdBy === user._id);
      if (prior) return { invoiceId: prior._id, invoiceNo: prior.invoiceNo, subtotal: prior.subtotal, taxAmount: prior.taxAmount, total: prior.total, amountPaid: prior.amountPaid, outstanding: prior.outstanding, creditWarning: false, duplicate: true };
    }
    if (!args.lines.length) throw new ConvexError("Invoice lazima iwe na angalau bidhaa moja.");
    assertDate(args.invoiceDate, "Tarehe ya invoice");
    assertFinite(args.discount, "Discount ya invoice"); assertFinite(args.taxRate, "Tax rate"); assertFinite(args.paymentAmount, "Kiasi kilicholipwa");
    const client = await ctx.db.get("clients", args.clientId);
    const manager = await isManagerRole(ctx, user);
    const clientVisible = isSuperAdmin(user) ? sameBusiness(user, client) : canAccessRecord(user, client) && (manager || client?.createdByUser === undefined || client?.createdByUser === user._id);
    if (!clientVisible) throw new ConvexError("Mteja hayupo kwenye ofisi/branch yako au si mteja wako.");
    const company = await getCompanySettings(ctx, user);
    const allowNegativeStock = !!company?.allowNegativeStock;
    const invoicePrefix = company?.invoicePrefix ?? "INV-"; // an empty prefix saved in Document Numbering gives plain 00001, 00002 ...
    const requested = new Map<string, number>(); // same product on several lines must be checked together
    for (const line of args.lines) requested.set(String(line.productId), (requested.get(String(line.productId)) ?? 0) + (Number.isFinite(line.qty) ? line.qty : 0));
    // Recipe products are produced from their ingredients here if the stock lacks them (cost then reflects the real ingredients).
    await autoProduceForSale(ctx, user, scope, requested, allowNegativeStock, { id: "invoice", label: "invoice" });
    const prepared: Array<{ productId: Id<"products">; qty: number; unitPrice: number; discount: number; lineTotal: number; cost: number }> = [];
    let subtotal = 0;
    for (const line of args.lines) {
      if (!Number.isFinite(line.qty) || line.qty <= 0 || !Number.isFinite(line.unitPrice) || line.unitPrice < 0) throw new ConvexError("Kiasi au bei si sahihi.");
      const product = await ctx.db.get("products", line.productId);
      // A product is sellable in the user's own department, or when it was saved for "all departments" (no branch) in this business.
      const productAllowed = !!product && product.isActive && (canAccessRecord(user, product) || (product.branchId === undefined && sameBusiness(user, product)));
      if (!product || !productAllowed) throw new ConvexError("Bidhaa haipatikani kwenye branch hii.");
      if (!allowNegativeStock && product.currentQty + 1e-8 < (requested.get(String(line.productId)) ?? line.qty)) throw new ConvexError(`Stock haitoshi kwa ${product.name}. Iliyopo: ${product.currentQty}, unayouza: ${requested.get(String(line.productId))}`);
      assertFinite(line.discount, "Discount"); const discount = money(line.discount ?? 0); const gross = money(line.qty * line.unitPrice); if (discount < 0 || discount > gross) throw new ConvexError("Discount si sahihi.");
      const lineTotal = money(gross - discount); subtotal += lineTotal; prepared.push({ productId: line.productId, qty: line.qty, unitPrice: line.unitPrice, discount, lineTotal, cost: product.weightedAvgCost ?? product.lastPurchaseCost ?? 0 });
    }
    subtotal = money(subtotal); const discount = money(args.discount ?? 0); if (discount < 0 || discount > subtotal) throw new ConvexError("Discount ya invoice si sahihi.");
    const taxable = money(subtotal - discount); const taxRate = args.taxRate ?? 0; if (taxRate < 0 || taxRate > 100) throw new ConvexError("Tax rate lazima iwe kati ya 0 na 100.");
    const taxAmount = money(taxable * taxRate / 100); const total = money(taxable + taxAmount); const paid = money(args.paymentAmount ?? 0); if (paid !== 0 && normalizeRole(user.role) !== "cashier" && !(await isManagerRole(ctx, user))) throw new ConvexError("Malipo ya invoice yafanywe na cashier kupitia Cashier — Pokea Malipo."); if (paid < 0 || paid > total) throw new ConvexError("Kiasi kilicholipwa si sahihi.");
    // Credit limit of the customer (Sales > Clients): what he already owes + this invoice's unpaid part must stay inside it.
    const newDebt = money(total - paid);
    let creditWarning = false;
    if (client && newDebt > 0 && client.creditPolicy !== "allow") {
      const limit = client.creditLimit ?? (client.creditPolicy === "block" ? 0 : null); // "block" with no limit = no credit at all
      if (limit !== null) {
        const open = (await ctx.db.query("invoices").withIndex("by_client", (q) => q.eq("clientId", args.clientId)).collect()).filter((i) => i.status === "posted" && i.outstanding > 0).reduce((n, i) => n + i.outstanding, 0);
        const exposure = money((client.openingBalance ?? 0) + open + newDebt);
        if (exposure > limit + 1e-8) {
          const info = `Deni la mteja lingekuwa ${exposure}, kikomo cha mkopo ni ${limit}.`;
          if (client.creditPolicy === "block") throw new ConvexError(`Mteja amefikia kikomo cha mkopo. ${info} Lipa sehemu ya deni kwanza.`);
          if (client.creditPolicy === "require_approval" && !(await isManagerRole(ctx, user))) throw new ConvexError(`Invoice hii inahitaji idhini ya meneja. ${info}`);
          creditWarning = true;
        }
      }
    }
    const initialPay = paid > 0 ? (await normaliseSplits(ctx, user, [{ method: args.paymentMethod ?? "cash", methodId: args.paymentMethodId, amount: paid }])).splits[0] : null;
    // ONE counter per business: numbers follow each other (00001, 00002, 00003 ...) across all departments, so an invoice number is unique
    // inside the business and can be searched without guessing the department. Old per-department counters only seed the start
    // (the counter begins after the highest of them), and a number that already exists is never reused.
    const seqRows = await ctx.db.query("salesSequences").withIndex("by_scope", q => q.eq("tenantId", scope.tenantId)).collect();
    const sequence = seqRows.find(x => x.branchId === undefined);
    let nextNo = Math.max(sequence?.nextNumber ?? 1, ...seqRows.map(x => x.nextNumber));
    let invoiceNo = `${invoicePrefix}${String(nextNo).padStart(5, "0")}`;
    for (;;) {
      const clash = await ctx.db.query("invoices").withIndex("by_tenant_no", q => q.eq("tenantId", scope.tenantId).eq("invoiceNo", invoiceNo)).first();
      const sellingPointClash = await ctx.db.query("waiterOrders").withIndex("by_tenant_invoice_no", q => q.eq("tenantId", scope.tenantId).eq("invoiceNo", invoiceNo)).first();
      if (!clash && !sellingPointClash) break;
      nextNo++;
      invoiceNo = `${invoicePrefix}${String(nextNo).padStart(5, "0")}`;
    }
    if (sequence) await ctx.db.patch("salesSequences", sequence._id, { nextNumber: nextNo + 1 }); else await ctx.db.insert("salesSequences", { tenantId: scope.tenantId, nextNumber: nextNo + 1 });
    const invoiceId = await ctx.db.insert("invoices", { ...scope, invoiceNo, invoiceDate: args.invoiceDate, clientId: args.clientId, subtotal, discount, taxAmount, total, amountPaid: paid, outstanding: money(total-paid), paymentStatus: paid === total ? "paid" : paid > 0 ? "partial" : "unpaid", status: "posted", salespersonId: user._id, salesSource: args.salesSource, notes: args.notes, createdBy: user._id, postedAt: new Date().toISOString(), requestKey });
    await bumpStats(ctx, scope, { receivable: money(total - paid), date: args.invoiceDate, sales: total, collected: paid, invoices: 1 });
    for (const line of prepared) {
      await ctx.db.insert("invoiceLines", { invoiceId, productId: line.productId, qty: line.qty, qtyStr: String(line.qty), unitPrice: line.unitPrice, unitPriceStr: String(line.unitPrice), lineTotal: line.lineTotal, lineTotalStr: String(line.lineTotal), costAtSale: line.cost, discount: line.discount });
      const product = await ctx.db.get("products", line.productId); if (!product) throw new ConvexError("Bidhaa haipatikani."); const balance = product.currentQty - line.qty;
      await ctx.db.patch("products", line.productId, { currentQty: balance });
      await ctx.db.insert("stockMovements", { ...scope, movementDate: args.invoiceDate, productId: line.productId, movementType: "sale", referenceId: String(invoiceId), referenceType: "invoice", qtyIn: 0, qtyOut: line.qty, runningBalance: balance, unitCost: line.cost, clientId: args.clientId, createdBy: user._id });
      // Keep tracked lot balances in sync with ordinary invoice stock-out (FEFO).
      const allocatedLotIds = new Set<string>();
      if (product.trackExpiry || product.trackBatchNumbers) {
        const lots = (await ctx.db.query("stockLots").withIndex("by_product", (q) => q.eq("productId", line.productId)).collect())
          .filter((x) => x.tenantId === scope.tenantId && x.branchId === scope.branchId && x.quantityRemaining > 0)
          .sort((a, b) => (a.expiryDate ?? "9999-12-31").localeCompare(b.expiryDate ?? "9999-12-31") || a.receivedDate.localeCompare(b.receivedDate));
        const trackedQty = lots.reduce((n, x) => n + x.quantityRemaining, 0);
        if (trackedQty + 1e-8 < line.qty) throw new ConvexError(`Batch stock haitoshi kwa ${product.name}. Batch zilizorekodiwa: ${trackedQty}, unayouza: ${line.qty}.`);
        let remaining = line.qty;
        for (const lot of lots) {
          if (remaining <= 1e-8) break;
          const used = Math.min(remaining, lot.quantityRemaining);
          await ctx.db.patch("stockLots", lot._id, { quantityRemaining: Math.max(0, lot.quantityRemaining - used) });
          allocatedLotIds.add(String(lot._id));
          await ctx.db.insert("stockLotAllocations", { ...scope, invoiceId, productId: line.productId, lotId: lot._id, quantity: used, returnedQuantity: 0 });
          remaining -= used;
        }
      }
      // Serial-tracked items are assigned oldest in-stock serials automatically at invoice posting.
      if (product.trackSerialNumbers && !Number.isInteger(line.qty)) throw new ConvexError(`Bidhaa ${product.name} inafuatilia serial number; idadi ya mauzo lazima iwe namba kamili.`);
      if (product.trackSerialNumbers && Number.isInteger(line.qty)) {
        const serialRows = (await ctx.db.query("stockSerials").withIndex("by_product", (q) => q.eq("productId", line.productId)).collect())
          .filter((x) => x.tenantId === scope.tenantId && x.branchId === scope.branchId && x.status === "in_stock" && (!(product.trackExpiry || product.trackBatchNumbers) || !allocatedLotIds.size || (!!x.lotId && allocatedLotIds.has(String(x.lotId)))))
          .sort((a, b) => a.receivedDate.localeCompare(b.receivedDate) || a._creationTime - b._creationTime);
        if (serialRows.length < line.qty) throw new ConvexError(`Serial stock haitoshi kwa ${product.name}. Serial zilizopo: ${serialRows.length}, unayouza: ${line.qty}.`);
        for (const serial of serialRows.slice(0, line.qty)) await ctx.db.patch("stockSerials", serial._id, { status: "sold", soldDate: args.invoiceDate, reference: String(invoiceId) });
      }
    }
    if (paid > 0) await ctx.db.insert("customerPayments", { ...scope, paymentDate: args.invoiceDate, clientId: args.clientId, invoiceId, amount: paid, paymentMethod: initialPay?.method ?? "cash", paymentMethodId: initialPay?.methodId, createdBy: user._id, notes: "Malipo ya awali ya invoice" });
    // Post revenue, receivable/cash, tax and cost of goods sold atomically with invoice and stock.
    const cash = initialPay ? await methodAccount(ctx, scope, { methodId: initialPay.methodId, method: initialPay.method }) : await getSystemAccount(ctx, scope, "1000", "Cash and equivalents", "asset"); // money goes to the account of the method it was paid with
    const receivable = await getSystemAccount(ctx, scope, "1100", "Accounts receivable", "asset");
    const inventory = await getSystemAccount(ctx, scope, "1200", "Inventory", "asset");
    const taxPayable = await getSystemAccount(ctx, scope, "2150", "Tax payable", "liability");
    const revenue = await getSystemAccount(ctx, scope, "4000", "Sales revenue", "revenue");
    const cogs = await getSystemAccount(ctx, scope, "5000", "Cost of goods sold", "expense");
    const costTotal = roundMoney(prepared.reduce((n, l) => n + l.qty * l.cost, 0));
    const journalLines: Array<{ accountId: Id<"accounts">; debit: number; credit: number; description: string }> = [
      { accountId: cash, debit: paid, credit: 0, description: `Payment received for sale${initialPay ? ` - ${initialPay.method}` : ""}` },
      { accountId: receivable, debit: money(total-paid), credit: 0, description: "Customer receivable" },
      { accountId: revenue, debit: 0, credit: money(total-taxAmount), description: "Sales revenue" },
      { accountId: taxPayable, debit: 0, credit: taxAmount, description: "Tax collected" },
      { accountId: cogs, debit: costTotal, credit: 0, description: "Cost of goods sold" },
      { accountId: inventory, debit: 0, credit: costTotal, description: "Inventory relieved" },
    ];
    await postSystemJournal(ctx, { scope, userId: user._id, date: args.invoiceDate, reference: `SALE-${invoiceNo}`, description: `Automatic posting for ${invoiceNo}`, sourceType: "sale", sourceId: String(invoiceId), lines: journalLines });
    await ctx.db.insert("auditLogs", { tenantId: scope.tenantId, userId: user._id, userName: user.name ?? user.email ?? "user", action: "create_and_post", module: "sales", referenceId: String(invoiceId), referenceType: "invoice", details: `Invoice ${invoiceNo}; total ${total}`, timestamp: new Date().toISOString(), result: "success" });
    return { invoiceId, invoiceNo, subtotal, taxAmount, total, amountPaid: paid, outstanding: money(total-paid), creditWarning, duplicate: false };
    } catch (e) { throw surfaceError(e); }
  }
});

/**
 * Unpay a posted invoice before it is corrected or cancelled. This refunds the recorded net
 * payments to their original payment accounts, re-opens the full invoice balance, and keeps
 * the sale and stock intact. Returns and customer-bill invoices must be resolved first.
 */
export const unpayInvoice = mutation({
  args: { invoiceId: v.id("invoices") },
  handler: async (ctx, a) => {
    const user = await requireActiveUser(ctx, "sales");
    if (!(await roleHasPermission(ctx, user, "sales.edit")) && !(await roleHasPermission(ctx, user, "sales.void"))) throw new ConvexError("Forbidden: huna ruhusa ya kurejesha malipo ya invoice.");
    const invoice = await ctx.db.get("invoices", a.invoiceId);
    if (!invoice || !canAccessRecord(user, invoice) || (isOwnDataOnly(user) && invoice.createdBy !== user._id)) throw new ConvexError(invoiceHiddenReason(user, invoice));
    if (invoice.status !== "posted") throw new ConvexError("Invoice hii imebatilishwa; haiwezi kufanyiwa Unpay.");
    if (invoice.customerBillId) throw new ConvexError("Invoice hii ipo kwenye Customer Bill. Iondoe kwenye bill kwanza.");
    const lines = await ctx.db.query("invoiceLines").withIndex("by_invoice", (q) => q.eq("invoiceId", a.invoiceId)).collect();
    if (lines.some((l) => (l.returnedQty ?? 0) > 0)) throw new ConvexError("Invoice hii ina marejesho ya bidhaa; haiwezi kufanyiwa Unpay.");
    if (!(invoice.amountPaid > 0)) throw new ConvexError("Invoice hii haina malipo ya kurudisha.");
    const payments = (await ctx.db.query("customerPayments").withIndex("by_invoice", (q) => q.eq("invoiceId", a.invoiceId)).collect()).filter((p) => !p.voided);
    const paidFromRows = money(payments.reduce((n, p) => n + p.amount, 0));
    if (Math.abs(paidFromRows - invoice.amountPaid) > 0.01) throw new ConvexError("Malipo ya invoice hayalingani na kumbukumbu za malipo. Tafadhali kagua ledger kabla ya Unpay.");
    const scope = { tenantId: invoice.tenantId, branchId: invoice.branchId };
    const journalLines: Array<{ accountId: Id<"accounts">; debit: number; credit: number; description: string }> = [];
    const receivable = await getSystemAccount(ctx, scope, "1100", "Accounts receivable", "asset");
    journalLines.push({ accountId: receivable, debit: invoice.amountPaid, credit: 0, description: `Invoice ${invoice.invoiceNo} payment reversed to receivable` });
    for (const payment of payments) {
      if (!payment.amount) continue;
      const accountId = await methodAccount(ctx, scope, { methodId: payment.paymentMethodId, method: payment.paymentMethod });
      journalLines.push({ accountId, debit: payment.amount < 0 ? -payment.amount : 0, credit: payment.amount > 0 ? payment.amount : 0, description: `Unpay invoice ${invoice.invoiceNo} - refund via ${payment.paymentMethod}` });
    }
    await postSystemJournal(ctx, { scope, userId: user._id, date: tzToday(), reference: `SALEUNPAY-${invoice.invoiceNo}`, description: `Unpay invoice ${invoice.invoiceNo}`, sourceType: "sale_unpay", sourceId: String(a.invoiceId), lines: journalLines });
    for (const payment of payments) await ctx.db.patch("customerPayments", payment._id, { voided: true });
    await ctx.db.patch("invoices", a.invoiceId, { amountPaid: 0, outstanding: invoice.total, paymentStatus: "unpaid", notes: [invoice.notes, `Unpay: malipo ${invoice.amountPaid} yamerejeshwa; ${new Date().toISOString()}`].filter(Boolean).join(" | ") });
    await bumpStats(ctx, scope, { receivable: invoice.amountPaid, date: invoice.invoiceDate });
    const paidByDay = new Map<string, number>();
    for (const payment of payments) paidByDay.set(payment.paymentDate, money((paidByDay.get(payment.paymentDate) ?? 0) + payment.amount));
    for (const [day, amount] of paidByDay) if (amount) await bumpStats(ctx, scope, { date: day, collected: -amount });
    await ctx.db.insert("auditLogs", { tenantId: invoice.tenantId, userId: user._id, userName: user.name ?? user.email ?? "user", action: "unpay_invoice", module: "sales", referenceId: String(a.invoiceId), referenceType: "invoice", details: `Invoice ${invoice.invoiceNo} unpaid; refunded ${invoice.amountPaid} to original payment methods`, timestamp: new Date().toISOString(), result: "success" });
    return { invoiceNo: invoice.invoiceNo, refunded: invoice.amountPaid, outstanding: invoice.total };
  },
});

/**
 * Cancel a posted invoice made by mistake (only roles / users given the "sales.void" permission). Stock goes back, the sale and its cost are reversed in the ledger,
 * and any money already received on it is refunded from the SAME account(s) it was paid into. The invoice record is deleted for good
 * (no "cancelled" / void record is left) and disappears from every Sales list, report, balance and total.
 */
export const voidInvoice = mutation({
  args: {
    invoiceId: v.id("invoices"),
    reason: v.string(),
    reasonDetails: v.optional(v.string()),
  },
  handler: async (ctx, a) => {
    const user = await requireActiveUser(ctx, "sales");

    if (!(await roleHasPermission(ctx, user, "sales.void"))) {
      throw new ConvexError(
        "Forbidden: huna ruhusa ya kufuta / kubatilisha oda. Muombe msimamizi akupe ruhusa (Role Management au User Settings).",
      );
    }

    const invoice = await ctx.db.get("invoices", a.invoiceId);

    if (
      !invoice ||
      !canAccessRecord(user, invoice) ||
      (isOwnDataOnly(user) && invoice.createdBy !== user._id)
    ) {
      throw new ConvexError(invoiceHiddenReason(user, invoice));
    }

    if (invoice.status !== "posted") {
      throw new ConvexError("Invoice hii tayari imebatilishwa.");
    }

    if (invoice.total <= 0) {
      throw new ConvexError(
        "Invoice hii imerudishwa yote kupitia marejesho; haihitaji kubatilishwa.",
      );
    }

    const reason = a.reason.trim();

    const allowedReasons = [
      "Kosa la kuingiza invoice",
      "Mteja amebadilisha mawazo",
      "Bidhaa ime-expire",
      "Kosa la bei au kiasi",
      "Mteja amebadilisha oda",
      "Sababu nyingine",
    ];

    if (!allowedReasons.includes(reason)) {
      throw new ConvexError("Chagua sababu halali ya kubatilisha invoice.");
    }

    const reasonDetails = a.reasonDetails?.trim() ?? "";
    if (reason === "Sababu nyingine" && !reasonDetails) {
      throw new ConvexError("Eleza sababu nyingine kabla ya kubatilisha invoice.");
    }
    const cancellationReason =
      reason === "Sababu nyingine" ? `${reason}: ${reasonDetails}` : reason;

    const scope = {
      tenantId: invoice.tenantId,
      branchId: invoice.branchId,
    };
    const lines = await ctx.db.query("invoiceLines").withIndex("by_invoice", (q) => q.eq("invoiceId", a.invoiceId)).collect();
    const payments = (await ctx.db.query("customerPayments").withIndex("by_invoice", (q) => q.eq("invoiceId", a.invoiceId)).collect()).filter((p) => !p.voided);
    const refunded = money(payments.reduce((n, p) => n + p.amount, 0));

    // 1. Stock back on the shelf, with a movement for the history.
    // Quantities already taken back by partial returns (returnItems) are already on the shelf: only the rest goes back now.
    const stillSold = (l: { qty: number; returnedQty?: number }) => Math.max(0, l.qty - (l.returnedQty ?? 0));
    for (const l of lines) {
      const qty = stillSold(l); if (qty <= 1e-8) continue;
      const product = await ctx.db.get("products", l.productId); if (!product) continue;
      const balance = isMenuItem(product) ? 0 : product.currentQty + qty; // a menu item never keeps a quantity
      await ctx.db.patch("products", l.productId, { currentQty: balance });
      const serialsToRestore = await ctx.db.query("stockSerials").withIndex("by_product", (q) => q.eq("productId", l.productId)).collect();
      for (const serial of serialsToRestore.filter((x) => x.reference === String(a.invoiceId) && x.status === "sold").slice(0, Math.floor(qty))) {
        await ctx.db.patch("stockSerials", serial._id, { status: "in_stock", soldDate: undefined, reference: serial.receivedReference });
      }
    }

    const lotAllocations = await ctx.db.query("stockLotAllocations").withIndex("by_invoice", (q) => q.eq("invoiceId", a.invoiceId)).collect();
    for (const allocation of lotAllocations) {
      const qtyBack = Math.max(0, allocation.quantity - allocation.returnedQuantity);
      if (qtyBack > 0) {
        const lot = await ctx.db.get("stockLots", allocation.lotId);
        if (lot) await ctx.db.patch("stockLots", lot._id, { quantityRemaining: lot.quantityRemaining + qtyBack });
        await ctx.db.patch("stockLotAllocations", allocation._id, { returnedQuantity: allocation.quantity });
      }
    }

    // 2. Remove the invoice for good: nothing stays behind as "cancelled" / void. Its ledger entries, payments, lines, returns and stock history are deleted.
    // Closed periods stay closed: the invoice date and every payment date must fall in an open period.
    await assertPeriodOpen(ctx, scope, invoice.invoiceDate);
    const allPayments = await ctx.db.query("customerPayments").withIndex("by_invoice", (q) => q.eq("invoiceId", a.invoiceId)).collect();
    for (const day of new Set(allPayments.map((p) => p.paymentDate))) await assertPeriodOpen(ctx, scope, day);
    await deleteInvoiceRecords(ctx, scope, invoice);

    // 3. Keep the dashboard totals in step.
    await bumpStats(ctx, scope, { receivable: -money(invoice.outstanding), date: invoice.invoiceDate, sales: -invoice.total, invoices: -1 });
    // Cash collected is reported on the day each payment was made, so it is taken back on those same days.
    const paidByDay = new Map<string, number>(); for (const p of payments) paidByDay.set(p.paymentDate, money((paidByDay.get(p.paymentDate) ?? 0) + p.amount));
    for (const [day, amt] of paidByDay) if (amt) await bumpStats(ctx, scope, { date: day, collected: -amt });
    // Only the admin audit trail keeps a line (who deleted what); no screen of Sales, Bills or Reports lists the invoice any more.
    await ctx.db.insert("auditLogs", { tenantId: scope.tenantId, userId: user._id, userName: user.name ?? user.email ?? "user", action: "delete_invoice", module: "sales", referenceId: String(a.invoiceId), referenceType: "invoice", details: `Invoice ${invoice.invoiceNo} deleted; total ${invoice.total}; refunded ${refunded}${cancellationReason ? `; ${cancellationReason}` : ""}`, timestamp: new Date().toISOString(), result: "success" });
    return { invoiceNo: invoice.invoiceNo, refunded };
  },
});

/**
 * One-off cleanup (run from the terminal, never from the app): invoices cancelled BEFORE deleting became permanent are still stored with status "cancelled".
 * Their stock and money were already put back when they were cancelled, so only the records are removed here. Pass the business (tenantId) to clean one business at a time.
 *   npx convex run sales:purgeCancelledInvoices '{"tenantId":"<id>"}'
 */
export const purgeCancelledInvoices = internalMutation({
  args: { tenantId: v.id("tenants"), limit: v.optional(v.number()) },
  handler: async (ctx, a) => {
    // eslint-disable-next-line @convex-dev/no-filter-in-query -- one-off cleanup run by hand, never on a user request
    const rows = (await ctx.db.query("invoices").filter((q) => q.and(q.eq(q.field("tenantId"), a.tenantId), q.eq(q.field("status"), "cancelled"))).take(Math.max(1, Math.min(a.limit ?? 50, 200))));
    for (const inv of rows) await deleteInvoiceRecords(ctx, { tenantId: inv.tenantId, branchId: inv.branchId }, inv);
    return { removed: rows.length, moreMayRemain: rows.length === Math.max(1, Math.min(a.limit ?? 50, 200)) };
  },
});


/** Deletes every record that belongs to one invoice: ledger entries, payments, lines, returns, stock history, lot allocations, its place in a customer bill and the invoice itself. */
async function deleteInvoiceRecords(ctx: MutationCtx, scope: { tenantId?: Id<"tenants">; branchId?: Id<"branches"> }, invoice: Doc<"invoices">): Promise<void> {
  const a = { invoiceId: invoice._id };
  const lines = await ctx.db.query("invoiceLines").withIndex("by_invoice", (q) => q.eq("invoiceId", a.invoiceId)).collect();
  const lotAllocations = await ctx.db.query("stockLotAllocations").withIndex("by_invoice", (q) => q.eq("invoiceId", a.invoiceId)).collect();
  const allPayments = await ctx.db.query("customerPayments").withIndex("by_invoice", (q) => q.eq("invoiceId", a.invoiceId)).collect();
    const returns = await ctx.db.query("salesReturns").withIndex("by_invoice", (q) => q.eq("invoiceId", a.invoiceId)).collect();
    const refs = new Set<string>([`SALE-${invoice.invoiceNo}`, `SALEUNPAY-${invoice.invoiceNo}`, `SALEVOID-${invoice.invoiceNo}`]);
    for (let n = 0; n <= (invoice.revision ?? 0) + 1; n++) refs.add(`SALEEDIT-${invoice.invoiceNo}-${n}`);
    for (const r of returns) refs.add(`SALERET-${r.returnRef}`);
    for (const p of allPayments) { refs.add(`PAY-${String(p._id)}`); refs.add(`PAYEDIT-${String(p._id)}`); refs.add(`PAYUNDO-${String(p._id)}`); }
    for (const ref of refs) {
      const entries = await ctx.db.query("journalEntries").withIndex("by_tenant_ref", (q) => q.eq("tenantId", scope.tenantId).eq("reference", ref)).collect();
      for (const e of entries) {
        if (e.branchId !== scope.branchId) continue;
        for (const jl of await ctx.db.query("journalLines").withIndex("by_entry", (q) => q.eq("entryId", e._id)).collect()) await ctx.db.delete("journalLines", jl._id);
        await ctx.db.delete("journalEntries", e._id);
      }
    }
    // Stock history of this invoice (sale, correction, returns) goes too; the quantities were already put back on the shelf above.
    for (const type of ["invoice", "invoice_edit", "invoice_void"]) {
      for (const m of await ctx.db.query("stockMovements").withIndex("by_reference", (q) => q.eq("referenceType", type).eq("referenceId", String(a.invoiceId))).collect()) await ctx.db.delete("stockMovements", m._id);
    }
    for (const r of returns) {
      for (const m of await ctx.db.query("stockMovements").withIndex("by_reference", (q) => q.eq("referenceType", "sales_return").eq("referenceId", String(r._id))).collect()) await ctx.db.delete("stockMovements", m._id);
      for (const rl of await ctx.db.query("salesReturnLines").withIndex("by_return", (q) => q.eq("returnId", r._id)).collect()) await ctx.db.delete("salesReturnLines", rl._id);
      await ctx.db.delete("salesReturns", r._id);
    }
    for (const alloc of lotAllocations) await ctx.db.delete("stockLotAllocations", alloc._id);
    // A customer bill that held this invoice no longer lists it (an empty bill is removed).
    if (invoice.customerBillId) {
      const bill = await ctx.db.get("customerBills", invoice.customerBillId);
      if (bill) {
        const rest = bill.invoiceIds.filter((id) => String(id) !== String(a.invoiceId));
        if (rest.length === 0) await ctx.db.delete("customerBills", bill._id); else await ctx.db.patch("customerBills", bill._id, { invoiceIds: rest });
      }
    }
    for (const p of allPayments) await ctx.db.delete("customerPayments", p._id);
    for (const l of lines) await ctx.db.delete("invoiceLines", l._id);
    await ctx.db.delete("invoices", a.invoiceId);
}

/**
 * Lines of one invoice with what can still be returned (sold - already returned), the net unit value and the invoice's money position.
 * Feeds the partial-return screen (Sales > Invoicing > "Rejesha bidhaa").
 */
export const returnableLines = query({
  args: { invoiceId: v.id("invoices") },
  handler: async (ctx, a) => {
    const user = await requirePermission(ctx, "sales.view", "sales");
    const invoice = await ctx.db.get("invoices", a.invoiceId);
    if (!invoice || !canAccessRecord(user, invoice) || (isOwnDataOnly(user) && invoice.createdBy !== user._id)) return null;
    const lines = await ctx.db.query("invoiceLines").withIndex("by_invoice", (q) => q.eq("invoiceId", a.invoiceId)).collect();
    const factor = invoice.subtotal > 0 ? (invoice.subtotal - invoice.discount) / invoice.subtotal : 1;
    const out = [];
    for (const l of lines) {
      const p = await ctx.db.get("products", l.productId);
      const returned = l.returnedQty ?? 0;
      out.push({ _id: l._id, productName: p?.name ?? "Bidhaa", itemCode: p?.itemCode ?? "", qty: l.qty, returned, remaining: Math.max(0, l.qty - returned), unitNet: l.qty > 0 ? money((l.lineTotal / l.qty) * factor) : 0 });
    }
    const taxRate = invoice.subtotal - invoice.discount > 0 ? invoice.taxAmount / (invoice.subtotal - invoice.discount) : 0;
    return { invoiceNo: invoice.invoiceNo, status: invoice.status, total: invoice.total, amountPaid: invoice.amountPaid, outstanding: invoice.outstanding, taxRate, lines: out };
  },
});

/**
 * PARTIAL SALES RETURN (managers only): the customer brings back some of the goods of a posted invoice.
 *  - stock goes back for the returned quantities only (movement "sale_return");
 *  - the invoice shrinks by the value returned: what the customer still owed is reduced first, and only the rest is paid back
 *    (a negative customerPayments row, taken from the chosen payment method's own account);
 *  - ledger: Dr Sales returns (4100) + Dr Tax payable, Cr Receivable / Cr money account; Dr Inventory, Cr Cost of goods sold;
 *  - the sold quantity of every line is kept and `returnedQty` records what came back, so Sales reports count only what stayed sold.
 * A fully returned invoice stays in the records with total 0 (status "returned"); cancel it instead when the whole sale was a mistake.
 */
export const returnItems = mutation({
  args: {
    invoiceId: v.id("invoices"),
    lines: v.array(v.object({ invoiceLineId: v.id("invoiceLines"), qty: v.number() })),
    reason: v.optional(v.string()),
    returnDate: v.optional(v.string()),
    refundMethod: v.optional(v.string()),
    refundMethodId: v.optional(v.id("paymentMethods")),
  },
  handler: async (ctx, a) => {
    const user = await requireActiveUser(ctx, "sales");
    if (!(await isManagerRole(ctx, user))) throw new ConvexError("Forbidden: ni meneja pekee anayeweza kupokea marejesho ya bidhaa.");
    const invoice = await ctx.db.get("invoices", a.invoiceId);
    if (!invoice || !canAccessRecord(user, invoice)) throw new ConvexError("Invoice haipatikani.");
    if (invoice.status !== "posted") throw new ConvexError("Invoice hii imebatilishwa; haiwezi kupokea marejesho.");
    const today = new Date().toISOString().slice(0, 10);
    const returnDate = a.returnDate ?? today;
    assertDate(returnDate, "Tarehe ya marejesho");
    const wanted = a.lines.filter((l) => l.qty !== 0);
    if (!wanted.length) throw new ConvexError("Weka kiasi cha angalau bidhaa moja inayorudishwa.");
    if (new Set(wanted.map((l) => String(l.invoiceLineId))).size !== wanted.length) throw new ConvexError("Mstari mmoja umejirudia.");
    const scope = { tenantId: invoice.tenantId, branchId: invoice.branchId };
    const allLines = await ctx.db.query("invoiceLines").withIndex("by_invoice", (q) => q.eq("invoiceId", a.invoiceId)).collect();
    const byId = new Map(allLines.map((l) => [String(l._id), l]));

    // 1. Validate quantities and price each returned line at what the customer really paid (line discount and invoice discount share removed).
    const factor = invoice.subtotal > 0 ? (invoice.subtotal - invoice.discount) / invoice.subtotal : 1;
    const picked: Array<{ line: typeof allLines[number]; qty: number; gross: number; net: number; cost: number }> = [];
    for (const w of wanted) {
      const line = byId.get(String(w.invoiceLineId));
      if (!line) throw new ConvexError("Mstari huo si wa invoice hii.");
      if (!Number.isFinite(w.qty) || w.qty <= 0) throw new ConvexError("Kiasi cha kurudisha lazima kiwe zaidi ya sifuri.");
      const remaining = line.qty - (line.returnedQty ?? 0);
      if (w.qty > remaining + 1e-8) throw new ConvexError(`Huwezi kurudisha ${w.qty}; kilichobaki kurudishwa ni ${Math.max(0, remaining)}.`);
      const gross = money((w.qty / line.qty) * line.lineTotal);
      const net = money(gross * factor);
      picked.push({ line, qty: w.qty, gross, net, cost: roundMoney(w.qty * line.costAtSale) });
    }
    const fully = allLines.every((l) => { const p = picked.find((x) => x.line._id === l._id); return l.qty - (l.returnedQty ?? 0) - (p?.qty ?? 0) <= 1e-8; });
    // The last return clears the invoice exactly (no cent left behind by rounding).
    const grossReturned = fully ? invoice.subtotal : money(picked.reduce((n, x) => n + x.gross, 0));
    const discountReturned = fully ? invoice.discount : money(picked.reduce((n, x) => n + (x.gross - x.net), 0));
    const netReturned = money(grossReturned - discountReturned);
    const base = money(invoice.subtotal - invoice.discount);
    const taxReturned = fully ? invoice.taxAmount : base > 0 ? money(netReturned * invoice.taxAmount / base) : 0;
    const total = money(netReturned + taxReturned);
    const costReturned = roundMoney(picked.reduce((n, x) => n + x.cost, 0));
    if (total <= 0 && costReturned <= 0) throw new ConvexError("Thamani ya marejesho ni sifuri.");

    // 2. What the customer still owes is reduced first; only the rest is paid back, from the method chosen for the refund.
    const credit = money(Math.min(invoice.outstanding, total));
    const refund = money(total - credit);
    if (refund > invoice.amountPaid + 1e-8) throw new ConvexError("Kiasi cha kurudisha kimezidi kilichowahi kulipwa kwenye invoice hii.");
    const payout = refund > 0 ? (await normaliseSplits(ctx, user, [{ method: a.refundMethod ?? "cash", methodId: a.refundMethodId, amount: refund }])).splits[0] : null;

    // 3. Return record + number.
    const prior = (await ctx.db.query("salesReturns").withIndex("by_scope", (q) => q.eq("tenantId", scope.tenantId)).collect()).filter((r) => r.branchId === scope.branchId);
    const used = new Set(prior.map((r) => r.returnRef));
    let n = prior.length + 1; while (used.has(`SR-${String(n).padStart(5, "0")}`)) n++;
    const returnRef = `SR-${String(n).padStart(5, "0")}`;
    const returnId = await ctx.db.insert("salesReturns", { ...scope, returnDate, clientId: invoice.clientId, invoiceId: a.invoiceId, returnRef, total, subtotal: netReturned, taxAmount: taxReturned, creditedToDebt: credit, refunded: refund, refundMethod: payout?.method, reason: a.reason?.trim() || undefined, status: "posted", createdBy: user._id });

    // 4. Stock back on the shelf, line by line.
    for (const x of picked) {
      await ctx.db.insert("salesReturnLines", { returnId, invoiceLineId: x.line._id, productId: x.line.productId, qty: x.qty, value: x.net, cost: x.cost });
      await ctx.db.patch("invoiceLines", x.line._id, { returnedQty: (x.line.returnedQty ?? 0) + x.qty });
      const product = await ctx.db.get("products", x.line.productId); if (!product) continue;
      const balance = isMenuItem(product) ? 0 : product.currentQty + x.qty; // a menu item never keeps a quantity
      await ctx.db.patch("products", x.line.productId, { currentQty: balance });
      await ctx.db.insert("stockMovements", { ...scope, movementDate: returnDate, productId: x.line.productId, movementType: "sale_return", referenceId: String(returnId), referenceType: "sales_return", qtyIn: x.qty, qtyOut: 0, runningBalance: balance, unitCost: x.line.costAtSale, clientId: invoice.clientId, notes: a.reason, createdBy: user._id });
      let qtyToRestore = x.qty;
      const allocations = await ctx.db.query("stockLotAllocations").withIndex("by_invoice", (q) => q.eq("invoiceId", a.invoiceId)).collect();
      for (const allocation of allocations.filter((z) => z.productId === x.line.productId && z.returnedQuantity < z.quantity)) {
        if (qtyToRestore <= 1e-8) break;
        const available = allocation.quantity - allocation.returnedQuantity;
        const back = Math.min(available, qtyToRestore);
        const lot = await ctx.db.get("stockLots", allocation.lotId);
        if (lot) await ctx.db.patch("stockLots", lot._id, { quantityRemaining: lot.quantityRemaining + back });
        await ctx.db.patch("stockLotAllocations", allocation._id, { returnedQuantity: allocation.returnedQuantity + back });
        qtyToRestore -= back;
      }
      const returnedSerials = await ctx.db.query("stockSerials").withIndex("by_product", (q) => q.eq("productId", x.line.productId)).collect();
      for (const serial of returnedSerials.filter((z) => z.reference === String(a.invoiceId) && z.status === "sold").slice(0, Math.floor(x.qty))) {
        await ctx.db.patch("stockSerials", serial._id, { status: "in_stock", soldDate: undefined, reference: serial.receivedReference });
      }
    }

    // 5. Ledger (rejects a closed period before anything is committed - the whole mutation rolls back).
    const receivable = await getSystemAccount(ctx, scope, "1100", "Accounts receivable", "asset");
    const inventory = await getSystemAccount(ctx, scope, "1200", "Inventory", "asset");
    const taxPayable = await getSystemAccount(ctx, scope, "2150", "Tax payable", "liability");
    const salesReturns = await getSystemAccount(ctx, scope, "4100", "Sales returns and allowances", "revenue");
    const cogs = await getSystemAccount(ctx, scope, "5000", "Cost of goods sold", "expense");
    const journalLines: Array<{ accountId: Id<"accounts">; debit: number; credit: number; description: string }> = [
      { accountId: salesReturns, debit: netReturned, credit: 0, description: "Sales returned by customer" },
      { accountId: taxPayable, debit: taxReturned, credit: 0, description: "Tax on returned goods" },
      { accountId: receivable, debit: 0, credit: credit, description: "Customer receivable reduced" },
      { accountId: inventory, debit: costReturned, credit: 0, description: "Returned goods back in stock" },
      { accountId: cogs, debit: 0, credit: costReturned, description: "Cost of goods sold reversed" },
    ];
    if (payout) journalLines.push({ accountId: await methodAccount(ctx, scope, { methodId: payout.methodId, method: payout.method }), debit: 0, credit: refund, description: `Refund to customer - ${payout.method}` });
    await postSystemJournal(ctx, { scope, userId: user._id, date: returnDate, reference: `SALERET-${returnRef}`, description: `Partial return ${returnRef} of ${invoice.invoiceNo}${a.reason ? ` - ${a.reason}` : ""}`, sourceType: "sale_return", sourceId: String(returnId), lines: journalLines });

    // 6. The invoice shrinks by what came back; the refund is recorded as a negative payment so the customer statement stays right.
    if (payout) await ctx.db.insert("customerPayments", { ...scope, paymentDate: returnDate, clientId: invoice.clientId, invoiceId: a.invoiceId, amount: -refund, paymentMethod: payout.method, paymentMethodId: payout.methodId, receiptNo: returnRef, notes: `Refund - ${returnRef}`, createdBy: user._id });
    const subtotal = money(invoice.subtotal - grossReturned), discount = money(invoice.discount - discountReturned), taxAmount = money(invoice.taxAmount - taxReturned);
    const newTotal = money(subtotal - discount + taxAmount), amountPaid = money(invoice.amountPaid - refund), outstanding = money(invoice.outstanding - credit);
    await ctx.db.patch("invoices", a.invoiceId, { subtotal, discount, taxAmount, total: newTotal, amountPaid, outstanding, paymentStatus: newTotal <= 0 ? "returned" : outstanding <= 0 ? "paid" : amountPaid > 0 ? "partial" : "unpaid", notes: [invoice.notes, `Marejesho ${returnRef} ${returnDate}${a.reason ? `: ${a.reason}` : ""}`].filter(Boolean).join(" | ") });
    await bumpStats(ctx, scope, { receivable: -credit, date: invoice.invoiceDate, sales: -total });
    if (refund) await bumpStats(ctx, scope, { date: returnDate, collected: -refund }); // refund leaves the till on the return day
    await ctx.db.insert("auditLogs", { tenantId: scope.tenantId, userId: user._id, userName: user.name ?? user.email ?? "user", action: "sales_return", module: "sales", referenceId: String(returnId), referenceType: "salesReturn", details: `${returnRef} on ${invoice.invoiceNo}; value ${total}; debt reduced ${credit}; refunded ${refund}`, timestamp: new Date().toISOString(), result: "success" });
    return { returnRef, total, creditedToDebt: credit, refunded: refund, invoiceTotal: newTotal, fullyReturned: newTotal <= 0 };
  },
});

/**
 * Receive a customer payment on one invoice. One receipt may be split over several methods, e.g. a customer who owes
 * 30,000 pays 10,000 by phone + 10,000 by bank + 10,000 cash: pass `splits`. (`amount` + `paymentMethod` still work for a single method.)
 */
type PaymentArgs = { invoiceId: Id<"invoices">; amount?: number; paymentMethod?: string; splits?: Infer<typeof splitValidator>[]; paymentDate: string; reference?: string; notes?: string };
/** The ONE place a customer payment is validated and recorded (payments, journal, invoice balance, stats). Used by recordPayment and settleInvoices. */
export async function applyCustomerPayment(ctx: MutationCtx, args: PaymentArgs, opts: { tenantWide?: boolean } = {}) {
  const user = await requireSellingPointOrSales(ctx, "waiterOrders.manage"); // Selling Point alone is enough; the Sales module is not needed
  assertDate(args.paymentDate, "Tarehe ya malipo");
  const role = normalizeRole(user.role);
  if (role !== "cashier" && !(await isManagerRole(ctx, user)) && !(!["waiter", "waitress"].includes(normalizeRole(user.role)) && (await roleHasPermission(ctx, user, "waiterOrders.manage")))) throw new ConvexError("Forbidden: cashier permission required to receive customer payments");
  const invoice = await ctx.db.get("invoices", args.invoiceId);
  // `tenantWide` (repayments book): a cashier who works for the WHOLE business may take money for any department of his own business; a user tied to one department still only his own.
  const reach = (rec: Parameters<typeof canAccessRecord>[1]) => opts.tenantWide ? !!rec && !!user.tenantId && rec.tenantId === user.tenantId && (!user.branchId || rec.branchId === user.branchId) : canAccessRecord(user, rec);
  if (!reach(invoice) || !invoice || invoice.status !== "posted") throw new ConvexError("Invoice haipatikani au haijapostiwa.");
  // The money belongs to the department of the INVOICE being paid (a cashier who works for the whole business need not pick a department first).
  const own = await resolveWriteScope(ctx, user, { tenantWide: true }); const scope = { tenantId: own.tenantId, branchId: invoice.branchId };
  if (isOwnDataOnly(user) && invoice.createdBy !== user._id) throw new ConvexError("Invoice haipatikani au haijapostiwa.");
  const { splits, total: amount } = await normaliseSplits(ctx, user, args.splits ?? [{ method: args.paymentMethod ?? "cash", amount: args.amount ?? NaN, reference: args.reference }]);
  if (amount <= 0 || amount > invoice.outstanding + 1e-8) throw new ConvexError("Malipo lazima yawe zaidi ya sifuri na yasizidi deni.");
  const client = await ctx.db.get("clients", invoice.clientId); if (!(isSuperAdmin(user) ? sameBusiness(user, client) : reach(client))) throw new ConvexError("Mteja hayupo kwenye branch yako.");
  const refs = splits.map((s) => s.reference).filter((r): r is string => !!r);
  if (new Set(refs).size !== refs.length) throw new ConvexError("Reference moja imetumika mara mbili kwenye risiti hii.");
  if (refs.length) { const prior = await ctx.db.query("customerPayments").withIndex("by_client", q => q.eq("clientId", invoice.clientId)).collect(); if (prior.some(p => p.reference && refs.includes(p.reference) && p.tenantId === scope.tenantId && p.branchId === scope.branchId)) throw new ConvexError("Reference ya malipo imeshatumika; ombi linalofanana limezuiwa."); }
  const receiptNo = `RC-${Date.now().toString(36).toUpperCase()}`;
  const receivable = await getSystemAccount(ctx, scope, "1100", "Accounts receivable", "asset");
  for (const s of splits) {
    const cash = await methodAccount(ctx, scope, { methodId: s.methodId, method: s.method }); // each method -> its own account
    const paymentId = await ctx.db.insert("customerPayments", { ...scope, paymentDate: args.paymentDate, clientId: invoice.clientId, invoiceId: args.invoiceId, amount: s.amount, paymentMethod: s.method, paymentMethodId: s.methodId, receiptNo, reference: s.reference, notes: args.notes, createdBy: user._id });
    await postSystemJournal(ctx, { scope, userId: user._id, date: args.paymentDate, reference: `PAY-${String(paymentId)}`, description: `Customer payment for ${invoice.invoiceNo} (${s.method})`, sourceType: "payment", sourceId: String(paymentId), lines: [{ accountId: cash, debit: s.amount, credit: 0, description: `Customer payment received - ${s.method}` }, { accountId: receivable, debit: 0, credit: s.amount, description: "Reduce customer receivable" }] });
  }
  const paid = money(invoice.amountPaid + amount), outstanding = money(invoice.total - paid);
  await ctx.db.patch("invoices", args.invoiceId, { amountPaid: paid, outstanding, paymentStatus: outstanding === 0 ? "paid" : "partial" });
  await bumpStats(ctx, { tenantId: invoice.tenantId, branchId: invoice.branchId }, { receivable: -amount, date: args.paymentDate, collected: amount }); // collected counts on the payment day, not the invoice day
  return { amountPaid: paid, outstanding, receiptNo, amount, splits: splits.map((s) => ({ method: s.method, amount: s.amount })) };
}
export const recordPayment = mutation({ args: { invoiceId: v.id("invoices"), amount: v.optional(v.number()), paymentMethod: v.optional(v.string()), splits: v.optional(v.array(splitValidator)), paymentDate: v.string(), reference: v.optional(v.string()), notes: v.optional(v.string()) }, handler: async (ctx, args) => applyCustomerPayment(ctx, args) });

/**
 * Staff settlement over SEVERAL invoices in ONE transaction: either every invoice receives its payment, or (if any one is refused:
 * overpayment, cancelled invoice, other staff's invoice, bad split ...) nothing at all is recorded. Each invoice goes through the same
 * applyCustomerPayment as a normal payment, so split payments, journals, balances and stats stay identical. Cashier / manager only.
 */
export const settleInvoices = mutation({
  args: {
    staffId: v.id("users"),
    paymentDate: v.string(),
    notes: v.optional(v.string()),
    allocations: v.array(v.object({ invoiceId: v.id("invoices"), splits: v.array(splitValidator) })),
  },
  handler: async (ctx, args) => {
    try {
      const user = await requireSellingPointOrSales(ctx, "waiterOrders.manage");
      if (normalizeRole(user.role) !== "cashier" && !(await isManagerRole(ctx, user)) && !(!["waiter", "waitress"].includes(normalizeRole(user.role)) && (await roleHasPermission(ctx, user, "waiterOrders.manage")))) throw new ConvexError("Forbidden: cashier permission required to receive customer payments");
      if (args.allocations.length === 0) throw new ConvexError("Chagua angalau invoice moja.");
      if (args.allocations.length > 50) throw new ConvexError("Invoice nyingi mno kwa mara moja (kikomo 50).");
      if (new Set(args.allocations.map((a) => String(a.invoiceId))).size !== args.allocations.length) throw new ConvexError("Invoice moja imechaguliwa mara mbili.");
      const results = [];
      let total = 0;
      for (const a of args.allocations) {
        const inv = await ctx.db.get("invoices", a.invoiceId);
        if (!inv || inv.createdBy !== args.staffId) throw new ConvexError("Invoice hii si ya mhudumu aliyechaguliwa.");
        const r = await applyCustomerPayment(ctx, { invoiceId: a.invoiceId, splits: a.splits, paymentDate: args.paymentDate, notes: args.notes }); // throws -> everything rolls back
        total = roundMoney(total + r.amount);
        results.push({ invoiceId: a.invoiceId, invoiceNo: inv.invoiceNo, amount: r.amount, outstanding: r.outstanding, receiptNo: r.receiptNo });
      }
      await logAudit(ctx, user, { action: "staff_settlement", module: "sales", referenceId: String(args.staffId), referenceType: "user", details: `invoice ${results.length}; jumla ${total}; ${results.map((r) => `${r.invoiceNo}:${r.amount}`).join(", ")}` });
      return { total, results };
    } catch (e) { throw surfaceError(e); }
  },
});


/**
 * One query that feeds every Sales screen/report (same pattern as purchasing.purchasingRegisters).
 * Revenue lines already carry the invoice-level discount share, so product/client/staff reports add up to the invoice totals.
 *
 * Scales with the SELECTED PERIOD, not with the age of the business:
 *  - invoices / payments are read through (tenant, date) indexes for the period only (at most REG_CAP of each; `truncated` tells the screen);
 *  - products, groups, units and suppliers are looked up only for the products that actually appear on the period's lines
 *    (so a stock change no longer re-runs this query for every open Sales screen);
 *  - customer balances = opening balance + still-unpaid invoices (index by outstanding), corrected for anything dated after the period.
 */
const REG_CAP = 1500;
const OPEN_CAP = 5000;
type RegisterArgs = { startDate?: string; endDate?: string; withLines?: boolean };
/**
 * One reader for two different jobs, so the data rules cannot drift apart:
 *  - basic = false: the full REPORT data (invoice rows, lines with cost / profit / supplier). Caller must hold sales.reports.view.
 *  - basic = true : what the everyday Sales screens need (clients with balances, payments, unpaid invoices, headline totals).
 *    It never reads invoice lines, so cost, profit and supplier data cannot leak through it. Caller needs only sales.view.
 * Business, department and staff-mode (ownDataOnly) limits are applied identically in both.
 */
async function buildSalesRegister(ctx: QueryCtx, user: Doc<"users">, a: RegisterArgs, basic: boolean) {
    const tenantId = user.tenantId;
    // Only product-level reports need the invoice lines; every other screen skips reading them (much faster).
    const wantLines = !basic && a.withLines !== false;
    const endDate = a.endDate;
    const inRange = (d: string) => (!a.startDate || d >= a.startDate) && (!a.endDate || d <= a.endDate);

    const clients = tenantId ? await visibleClients(ctx, user) : [];
    // A user working in ONE department reads only that department's rows (per-department indexes), so another department's
    // volume can never fill the REG_CAP window and hide this department's invoices.
    const branchId = user.branchId;
    const invRaw: Doc<"invoices">[] = !tenantId ? [] : branchId
      ? await ctx.db.query("invoices").withIndex("by_scope_date", (q) => { const b = q.eq("tenantId", tenantId).eq("branchId", branchId); if (a.startDate && a.endDate) return b.gte("invoiceDate", a.startDate).lte("invoiceDate", a.endDate); if (a.startDate) return b.gte("invoiceDate", a.startDate); if (a.endDate) return b.lte("invoiceDate", a.endDate); return b; }).order("desc").take(REG_CAP + 1)
      : await ctx.db.query("invoices").withIndex("by_tenant_date", (q) => { const b = q.eq("tenantId", tenantId); if (a.startDate && a.endDate) return b.gte("invoiceDate", a.startDate).lte("invoiceDate", a.endDate); if (a.startDate) return b.gte("invoiceDate", a.startDate); if (a.endDate) return b.lte("invoiceDate", a.endDate); return b; }).order("desc").take(REG_CAP + 1);
    const payRaw: Doc<"customerPayments">[] = !tenantId ? [] : branchId
      ? await ctx.db.query("customerPayments").withIndex("by_scope_date", (q) => { const b = q.eq("tenantId", tenantId).eq("branchId", branchId); if (a.startDate && a.endDate) return b.gte("paymentDate", a.startDate).lte("paymentDate", a.endDate); if (a.startDate) return b.gte("paymentDate", a.startDate); if (a.endDate) return b.lte("paymentDate", a.endDate); return b; }).order("desc").take(REG_CAP + 1)
      : await ctx.db.query("customerPayments").withIndex("by_tenant_date", (q) => { const b = q.eq("tenantId", tenantId); if (a.startDate && a.endDate) return b.gte("paymentDate", a.startDate).lte("paymentDate", a.endDate); if (a.startDate) return b.gte("paymentDate", a.startDate); if (a.endDate) return b.lte("paymentDate", a.endDate); return b; }).order("desc").take(REG_CAP + 1);
    const openRaw: Doc<"invoices">[] = !tenantId ? [] : branchId
      ? await ctx.db.query("invoices").withIndex("by_scope_outstanding", (q) => q.eq("tenantId", tenantId).eq("branchId", branchId).gt("outstanding", 0)).take(OPEN_CAP + 1)
      : await ctx.db.query("invoices").withIndex("by_tenant_outstanding", (q) => q.eq("tenantId", tenantId).gt("outstanding", 0)).take(OPEN_CAP + 1);
    const afterInvRaw: Doc<"invoices">[] = !tenantId || !endDate ? [] : branchId
      ? await ctx.db.query("invoices").withIndex("by_scope_date", (q) => q.eq("tenantId", tenantId).eq("branchId", branchId).gt("invoiceDate", endDate)).take(REG_CAP + 1)
      : await ctx.db.query("invoices").withIndex("by_tenant_date", (q) => q.eq("tenantId", tenantId).gt("invoiceDate", endDate)).take(REG_CAP + 1);
    const afterPayRaw: Doc<"customerPayments">[] = !tenantId || !endDate ? [] : branchId
      ? await ctx.db.query("customerPayments").withIndex("by_scope_date", (q) => q.eq("tenantId", tenantId).eq("branchId", branchId).gt("paymentDate", endDate)).take(REG_CAP + 1)
      : await ctx.db.query("customerPayments").withIndex("by_tenant_date", (q) => q.eq("tenantId", tenantId).gt("paymentDate", endDate)).take(REG_CAP + 1);
    const truncated = invRaw.length > REG_CAP || payRaw.length > REG_CAP || openRaw.length > OPEN_CAP || afterInvRaw.length > REG_CAP || afterPayRaw.length > REG_CAP;

    const posted = (rows: Doc<"invoices">[], cap: number) => mine(user, filterScoped(user, rows.slice(0, cap))).filter((i) => i.status === "posted");
    const invoices = posted(invRaw, REG_CAP).sort((x, y) => y.invoiceDate.localeCompare(x.invoiceDate) || y._creationTime - x._creationTime);
    const openInvoicesRaw = posted(openRaw, OPEN_CAP).filter((i) => i.outstanding > 0);
    const afterInvoices = posted(afterInvRaw, REG_CAP);
    const periodPayments = mine(user, filterScoped(user, payRaw.slice(0, REG_CAP))).filter((p) => !p.voided);
    const afterPayments = mine(user, filterScoped(user, afterPayRaw.slice(0, REG_CAP))).filter((p) => !p.voided);
    const clientName = new Map(clients.map((c) => [String(c._id), c.name]));

    // Small lookup cache: only the documents that really appear on the screen are read.
    const docs = new Map<string, unknown>();
    const memo = async <D,>(key: string, load: () => Promise<D | null>): Promise<D | null> => { if (!docs.has(key)) docs.set(key, await load()); return docs.get(key) as D | null; };
    const getUser = async (id: Id<"users"> | null | undefined) => (id ? memo(`users:${id}`, () => ctx.db.get("users", id)) : null);
    const getProduct = async (id: Id<"products"> | null | undefined) => (id ? memo(`products:${id}`, () => ctx.db.get("products", id)) : null);
    const getGroup = async (id: Id<"productGroups"> | null | undefined) => (id ? memo(`productGroups:${id}`, () => ctx.db.get("productGroups", id)) : null);
    const getUnit = async (id: Id<"unitsOfMeasure"> | null | undefined) => (id ? memo(`unitsOfMeasure:${id}`, () => ctx.db.get("unitsOfMeasure", id)) : null);
    const getSupplier = async (id: Id<"suppliers"> | null | undefined) => (id ? memo(`suppliers:${id}`, () => ctx.db.get("suppliers", id)) : null);
    const getInvoice = async (id: Id<"invoices"> | null | undefined) => (id ? memo(`invoices:${id}`, () => ctx.db.get("invoices", id)) : null);
    const staffCache = new Map<string, { name: string; code: string }>();
    const staffOf = async (id: Id<"users"> | null | undefined) => {
      if (!id) return { name: "â€”", code: "" }; const key = String(id); if (staffCache.has(key)) return staffCache.get(key)!;
      const u = await getUser(id); const value = { name: u?.name ?? u?.username ?? u?.email ?? "Mtumiaji", code: u?.staffCode ?? "" }; staffCache.set(key, value); return value;
    };

    const invoiceRows = [] as Array<{ _id: Id<"invoices">; invoiceNo: string; date: string; clientId: Id<"clients">; clientName: string; subtotal: number; discount: number; taxAmount: number; total: number; amountPaid: number; outstanding: number; paymentStatus: string; staff: string; staffCode: string; source: string; notes: string }>;
    const lines = [] as Array<{ invoiceId: Id<"invoices">; invoiceNo: string; date: string; clientId: Id<"clients">; clientName: string; staff: string; staffCode: string; source: string; productId: Id<"products">; itemCode: string; productName: string; groupName: string; unit: string; supplierName: string; qty: number; unitPrice: number; discount: number; net: number; cost: number; profit: number }>;
    for (const inv of invoices) {
      if (basic) continue; // everyday screens get headline totals only, never per-invoice staff / line data
      const staff = await staffOf(inv.salespersonId ?? inv.createdBy);
      invoiceRows.push({ _id: inv._id, invoiceNo: inv.invoiceNo, date: inv.invoiceDate, clientId: inv.clientId, clientName: clientName.get(String(inv.clientId)) ?? "Mteja", subtotal: inv.subtotal, discount: inv.discount, taxAmount: inv.taxAmount, total: inv.total, amountPaid: inv.amountPaid, outstanding: inv.outstanding, paymentStatus: inv.paymentStatus, staff: staff.name, staffCode: staff.code, source: inv.salesSource ?? "â€”", notes: inv.notes ?? "" });
      if (!wantLines) continue;
      const factor = inv.subtotal > 0 ? (inv.subtotal - inv.discount) / inv.subtotal : 1;
      for (const l of await ctx.db.query("invoiceLines").withIndex("by_invoice", q => q.eq("invoiceId", inv._id)).collect()) {
        // Partial returns keep the sold quantity on the line; reports see only what stayed sold.
        const keptQty = Math.max(0, l.qty - (l.returnedQty ?? 0)); if (keptQty <= 1e-8) continue;
        const keep = l.qty > 0 ? keptQty / l.qty : 1;
        const p = await getProduct(l.productId); const net = money(l.lineTotal * keep * factor); const cost = money(keptQty * l.costAtSale);
        const group = await getGroup(p?.groupId); const unit = await getUnit(p?.unitId); const supplier = await getSupplier(p?.lastSupplierId);
        lines.push({ invoiceId: inv._id, invoiceNo: inv.invoiceNo, date: inv.invoiceDate, clientId: inv.clientId, clientName: clientName.get(String(inv.clientId)) ?? "Mteja", staff: staff.name, staffCode: staff.code, source: inv.salesSource ?? "â€”", productId: l.productId, itemCode: p?.itemCode ?? "â€”", productName: p?.name ?? "Bidhaa", groupName: p?.groupId ? group?.name ?? "â€”" : "â€”", unit: p?.unitId ? unit?.name ?? "Unit" : "Unit", supplierName: p?.lastSupplierId ? supplier?.name ?? "â€”" : "â€”", qty: keptQty, unitPrice: l.unitPrice, discount: money(l.discount * keep), net, cost, profit: money(net - cost) });
      }
    }

    // Selling Point (waiter) sales. They are not invoices, so they are added here to the report rows and the headline totals
    // (never to client balances or receivables).
    //  - SALES: every bill a waiter SENT / printed counts on the day of the bill (East Africa Time), paid or not. A sale is a sale, cash or credit.
    //  - MONEY: what the cashier received from waiters counts on the day it was received (spByMethod / totals.paid).
    const SP_CLIENT = "selling-point" as unknown as Id<"clients">;
    let spSales = 0, spCount = 0, spTruncated = false, spDebt = 0, spDebtOpen = 0, spReceived = 0;
    const spMethods = new Map<string, number>(); // money the cashier received from waiters, by payment method (for the day-end check)
    const openSeen = new Set<string>();
    const eatDayOf = (iso: string) => new Date(Date.parse(iso) + 3 * 3600000).toISOString().slice(0, 10);
    const dayStartIso = (day: string) => new Date(Date.parse(`${day}T00:00:00Z`) - 3 * 3600000).toISOString(); // 00:00 EAT of that day, as UTC
    const nextDay = (day: string) => new Date(Date.parse(`${day}T00:00:00Z`) + 86400000).toISOString().slice(0, 10);
    if (tenantId) {
      // 1) The bills sold in the period.
      const sold = await ctx.db.query("waiterOrders").withIndex("by_tenant_created", (q) => {
        const b = q.eq("tenantId", tenantId);
        if (a.startDate && a.endDate) return b.gte("createdAt", dayStartIso(a.startDate)).lt("createdAt", dayStartIso(nextDay(a.endDate)));
        if (a.startDate) return b.gte("createdAt", dayStartIso(a.startDate));
        if (a.endDate) return b.lt("createdAt", dayStartIso(nextDay(a.endDate)));
        return b;
      }).take(REG_CAP + 1);
      if (sold.length > REG_CAP) spTruncated = true;
      for (const o of sold.slice(0, REG_CAP)) {
        if (o.cancelledAt || !(o.status === "pending" || o.status === "accepted" || o.status === "printed")) continue; // drafts and cancelled bills are not sales
        if (branchId && o.branchId !== branchId) continue;
        if (isOwnDataOnly(user) && o.waiterId !== user._id) continue;
        // The part the cashier moved to a registered customer is that customer's invoice (counted with the invoices), so it is not counted twice here.
        const sale = money(o.total - (o.assignedAmount ?? 0));
        const paid = money(Math.min(sale, o.paidAmount ?? (o.settledAt && !o.assignedAmount ? o.total : 0)));
        const left = money(sale - paid);
        if (sale > 0) { spSales = money(spSales + sale); spCount++; spDebt = money(spDebt + left); }
        if (basic) continue;
        const no = o.invoiceNo ?? `SP-${String(o._id).slice(-6).toUpperCase()}`;
        const who = o.customerName || "Selling Point";
        const day = eatDayOf(o.createdAt);
        if (sale > 0) invoiceRows.push({ _id: o._id as unknown as Id<"invoices">, invoiceNo: no, date: day, clientId: SP_CLIENT, clientName: who, subtotal: sale, discount: 0, taxAmount: 0, total: sale, amountPaid: paid, outstanding: left, paymentStatus: left <= 0 ? "paid" : paid > 0 ? "partial" : "unpaid", staff: o.waiterName, staffCode: "", source: "Selling Point", notes: [o.tableNumber ? `Meza ${o.tableNumber}` : "", left > 0 ? `Deni la mhudumu lililobaki: ${left}` : ""].filter(Boolean).join(" · ") });
        if (!wantLines) continue;
        const moves = await ctx.db.query("stockMovements").withIndex("by_reference", (q) => q.eq("referenceType", "waiterOrder").eq("referenceId", String(o._id))).collect();
        for (const l of o.lines) {
          let mq = 0, mc = 0;
          for (const m of moves) if (m.productId === l.productId) { mq += m.qtyOut - m.qtyIn; mc += (m.qtyOut - m.qtyIn) * (m.unitCost ?? 0); }
          const p = await getProduct(l.productId);
          const unitCost = mq > 1e-8 ? mc / mq : (p?.weightedAvgCost ?? p?.lastPurchaseCost ?? 0);
          const group = await getGroup(p?.groupId); const unit = await getUnit(p?.unitId); const supplier = await getSupplier(p?.lastSupplierId);
          const net = money(l.lineTotal); const cost = money(l.qty * unitCost);
          lines.push({ invoiceId: o._id as unknown as Id<"invoices">, invoiceNo: no, date: day, clientId: SP_CLIENT, clientName: who, staff: o.waiterName, staffCode: (await staffOf(o.waiterId)).code, source: "Selling Point", productId: l.productId, itemCode: p?.itemCode ?? "—", productName: p?.name ?? l.productName, groupName: p?.groupId ? group?.name ?? "—" : "—", unit: p?.unitId ? unit?.name ?? "Unit" : "Unit", supplierName: p?.lastSupplierId ? supplier?.name ?? "—" : "—", qty: l.qty, unitPrice: l.unitPrice, discount: 0, net, cost, profit: money(net - cost) });
        }
      }

      // 2) The money the cashier received in the period (any bill, any day it was sold): payment methods + "received" total.
      const cols = await ctx.db.query("waiterCollections").withIndex("by_tenant_date", (q) => {
        const b = q.eq("tenantId", tenantId);
        if (a.startDate && a.endDate) return b.gte("date", a.startDate).lte("date", a.endDate);
        if (a.startDate) return b.gte("date", a.startDate);
        if (a.endDate) return b.lte("date", a.endDate);
        return b;
      }).take(REG_CAP + 1);
      if (cols.length > REG_CAP) spTruncated = true;
      for (const c of cols.slice(0, REG_CAP)) {
        const inScopeCol = !branchId || c.branchId === branchId;
        if (inScopeCol && !isOwnDataOnly(user)) for (const sp of c.splits) spMethods.set(sp.method, money((spMethods.get(sp.method) ?? 0) + sp.amount));
        for (const orderId of c.orderIds) {
          const o = await ctx.db.get("waiterOrders", orderId);
          if (!o || o.tenantId !== tenantId) continue;
          if (branchId && o.branchId !== branchId) continue;
          if (isOwnDataOnly(user) && o.waiterId !== user._id) continue;
          const part = c.allocations?.find((x) => x.orderId === orderId)?.amount; // partial payment: this receipt paid only a share of the order
          const share = part !== undefined && o.total > 0 ? Math.min(1, part / o.total) : 1;
          spReceived = money(spReceived + o.total * share);
          const left = o.paidAmount === undefined ? 0 : waiterOwes(o); // what the waiter still owes (not what a customer owes)
          if (left > 0 && !openSeen.has(String(o._id))) { openSeen.add(String(o._id)); spDebtOpen = money(spDebtOpen + left); } // still owed by the waiter today, counted once per order
        }
      }
    }

    const invNoCache = new Map<string, string>();
    for (const i of [...invoices, ...openInvoicesRaw]) invNoCache.set(String(i._id), i.invoiceNo);
    const payments = [] as Array<{ _id: Id<"customerPayments">; date: string; clientId: Id<"clients">; clientName: string; invoiceNo: string; amount: number; method: string; reference: string; notes: string }>;
    for (const p of periodPayments.filter((x) => inRange(x.paymentDate)).sort((x, y) => y.paymentDate.localeCompare(x.paymentDate) || y._creationTime - x._creationTime)) {
      let invoiceNo = "â€”";
      if (p.invoiceId) { const k = String(p.invoiceId); if (!invNoCache.has(k)) invNoCache.set(k, (await getInvoice(p.invoiceId))?.invoiceNo ?? "â€”"); invoiceNo = invNoCache.get(k)!; }
      payments.push({ _id: p._id, date: p.paymentDate, clientId: p.clientId, clientName: clientName.get(String(p.clientId)) ?? "Mteja", invoiceNo, amount: p.amount, method: p.paymentMethod, reference: p.reference ?? "", notes: p.notes ?? "" });
    }

    // Client balances: opening balance + invoices - payments, split into before / inside the selected period.
    // Today's balance = opening + what is still unpaid; the period's closing = today's balance minus anything dated after the period.
    const sumBy = <R extends { clientId: Id<"clients"> }>(rows: R[], f: (r: R) => number) => { const m = new Map<string, number>(); for (const r of rows) m.set(String(r.clientId), (m.get(String(r.clientId)) ?? 0) + f(r)); return m; };
    const unpaidBy = sumBy(openInvoicesRaw, (i) => i.outstanding);
    const afterBilledBy = sumBy(afterInvoices, (i) => i.total);
    const afterPaidBy = sumBy(afterPayments, (p) => p.amount);
    const billedBy = sumBy(invoices, (i) => i.total);
    const paidBy = sumBy(periodPayments.filter((p) => inRange(p.paymentDate)), (p) => p.amount);
    const balances = clients.map(c => {
      const k = String(c._id);
      const today = (c.openingBalance ?? 0) + (unpaidBy.get(k) ?? 0);
      const closing = money(today - (afterBilledBy.get(k) ?? 0) + (afterPaidBy.get(k) ?? 0));
      const billed = money(billedBy.get(k) ?? 0); const paid = money(paidBy.get(k) ?? 0);
      return { clientId: c._id, before: money(closing - billed + paid), billed, paid, closing };
    });

    const companyRow = await getCompanySettings(ctx, user);
    return {
      company: { name: companyRow?.companyName ?? "", address: companyRow?.address ?? "", phone: companyRow?.phone ?? "", currencySymbol: companyRow?.currencySymbol ?? "TSh", decimalPlaces: companyRow?.decimalPlaces ?? 0 },
      clients: clients.map(c => ({ _id: c._id, code: c.code, name: c.name, phone: c.phone ?? "", email: c.email ?? "", address: c.address ?? "", contactPerson: c.contactPerson ?? "", openingBalance: c.openingBalance, creditLimit: c.creditLimit ?? null, creditPolicy: c.creditPolicy, isActive: c.isActive })),
      invoices: invoiceRows, lines, payments, balances,
      spByMethod: [...spMethods.entries()].map(([method, amount]) => ({ method, amount })),
      openInvoices: openInvoicesRaw.sort((x, y) => x.invoiceDate.localeCompare(y.invoiceDate)).map(i => ({ _id: i._id, invoiceNo: i.invoiceNo, clientId: i.clientId, clientName: clientName.get(String(i.clientId)) ?? "Mteja", total: i.total, outstanding: i.outstanding, date: i.invoiceDate })),
      truncated: truncated || spTruncated,
      totals: { sales: money(invoices.reduce((n, i) => n + i.total, 0) + spSales), tax: money(invoices.reduce((n, i) => n + i.taxAmount, 0)), paid: money(invoices.reduce((n, i) => n + i.amountPaid, 0) + spReceived), outstanding: money(invoices.reduce((n, i) => n + i.outstanding, 0)), payments: money(payments.reduce((n, p) => n + p.amount, 0)), received: money(payments.reduce((n, p) => n + p.amount, 0) + [...spMethods.values()].reduce((n, x) => n + x, 0)), invoices: invoices.length + spCount, waiterDebt: spDebt, waiterDebtOpen: spDebtOpen },
    };
}

/** Sales reports (profit, cost, by supplier, by staff ...): report permission only. */
export const salesRegisters = query({
  args: { startDate: v.optional(v.string()), endDate: v.optional(v.string()), withLines: v.optional(v.boolean()) },
  handler: async (ctx, a) => buildSalesRegister(ctx, await requirePermission(ctx, "sales.reports.view", "sales"), a, false),
});

/** Everyday Sales screens (Sales Clients, Receive Payment, register totals): sales.view is enough; no cost / profit / supplier data. */
export const salesRegisterBasic = query({
  args: { startDate: v.optional(v.string()), endDate: v.optional(v.string()) },
  handler: async (ctx, a) => buildSalesRegister(ctx, await requirePermission(ctx, "sales.view", "sales"), a, true),
});


/* ───────────────────────── Find / open / edit an invoice by its number ───────────────────────── */

/** What the user may do with invoices (the same keys the server enforces on each action). */
async function invoiceRights(ctx: QueryCtx, user: UserLike) {
  return {
    canPrint: await roleHasPermission(ctx, user, "sales.print"),
    canEdit: await roleHasPermission(ctx, user, "sales.edit"),
    canVoid: await roleHasPermission(ctx, user, "sales.void"),
    canUnpay: (await roleHasPermission(ctx, user, "sales.edit")) || (await roleHasPermission(ctx, user, "sales.void")),
  };
}
/** The reason an invoice cannot be used by this person, in words he can act on (instead of a bare "not found"). */
function invoiceHiddenReason(user: UserLike, inv: Doc<"invoices"> | null): string {
  if (!inv || !user.tenantId || inv.tenantId !== user.tenantId) return "Invoice haipatikani.";
  if (user.departmentsActive === true && !user.branchId && user.allDepartments !== true && inv.branchId) return "Invoice haipatikani: ni ya idara maalum, lakini akaunti yako haijaunganishwa na idara. Muombe msimamizi akuunganishe na idara (Users) au akupe ruhusa ya idara zote.";
  if (user.branchId && inv.branchId !== user.branchId) return "Invoice haipatikani: ni ya idara nyingine. Fanya kazi kwenye idara yako, au muombe msimamizi.";
  if (isOwnDataOnly(user) && inv.createdBy !== user._id) return "Invoice haipatikani: iliandikwa na mtumiaji mwingine; akaunti yako inaona zako tu.";
  return "Invoice haipatikani.";
}

const canSeeInvoice = (user: UserLike, inv: Doc<"invoices"> | null): inv is Doc<"invoices"> => !!inv && canAccessRecord(user, inv) && !(isOwnDataOnly(user) && inv.createdBy !== user._id);

/**
 * Invoice Finder is an audit tool. A staff-mode user ("own data only") who was given the sales reports (sales.reports.view) searches ALL
 * the invoices of his business / department in the finder, not only the ones he wrote himself. Everywhere else staff mode still applies.
 */
async function finderViewer<U extends UserLike>(ctx: QueryCtx, user: U): Promise<U> {
  return isOwnDataOnly(user) && (await roleHasPermission(ctx, user, "sales.reports.view")) ? { ...user, ownDataOnly: false } : user;
}

/**
 * Search by invoice number ("1", "00001" and "INV-00001" all find INV-00001) or, when it is not a number of this business, by customer name / code / phone.
 * Only invoices of the user's own business (and department, when one is chosen) are ever returned.
 */
export const searchInvoices = query({
  args: { invoiceNo: v.string() },
  handler: async (ctx, a) => {
    const user = await finderViewer(ctx, await requirePermission(ctx, "sales.view", "sales"));
    if (!user.tenantId) return [];
    const tenantId = user.tenantId;
    const raw = a.invoiceNo.trim().replace(/^#/, "");
    if (!raw || raw.length > 40) return [];
    const prefix = (await getCompanySettings(ctx, user))?.invoicePrefix ?? "INV-";
    const wanted = new Set<string>([raw, raw.toUpperCase()]);
    if (/^\d+$/.test(raw)) { const padded = raw.padStart(5, "0"); wanted.add(padded); wanted.add(`${prefix}${padded}`); }
    const found = new Map<string, Doc<"invoices">>();
    for (const no of wanted) for (const inv of await ctx.db.query("invoices").withIndex("by_tenant_no", (q) => q.eq("tenantId", tenantId).eq("invoiceNo", no)).take(20)) if (canSeeInvoice(user, inv)) found.set(String(inv._id), inv);
    // Not an invoice number: look for the customer instead (name, code or phone) and list his latest invoices. Only this business, never a long list.
    if (found.size === 0 && raw.length >= 3) {
      // Every word typed must be in the customer's name, code or phone, in any order ("neema mama" finds "Mama Neema"). Up to 5000 customers are looked through.
      const words = raw.toLowerCase().split(/\s+/).filter(Boolean);
      const clients = (await ctx.db.query("clients").withIndex("by_scope", (q) => q.eq("tenantId", tenantId)).take(5000))
        .filter((c) => { const hay = `${c.name} ${c.code} ${c.phone ?? ""}`.toLowerCase(); return words.every((w) => hay.includes(w)); }).slice(0, 30);
      // ALL the invoices of each matching customer, newest first: up to 2,000 per customer and 5,000 in one search (the database read limit).
      let budget = 5000;
      for (const c of clients) {
        if (budget <= 0) break;
        const rows = await ctx.db.query("invoices").withIndex("by_client", (q) => q.eq("clientId", c._id)).order("desc").take(Math.min(2000, budget));
        budget -= rows.length;
        for (const inv of rows) if (inv.tenantId === tenantId && canSeeInvoice(user, inv)) found.set(String(inv._id), inv);
      }
    }
    const rights = await invoiceRights(ctx, user);
    const out = [];
    // Newest first across ALL matching customers, so the cut-off never drops a recent invoice of one customer in favour of an old one of another.
    const newestFirst = [...found.values()].filter((inv) => inv.status !== "cancelled").sort((x, y) => y.invoiceDate.localeCompare(x.invoiceDate) || y.invoiceNo.localeCompare(x.invoiceNo));
    const clientNames = new Map<string, string>(), deptNames = new Map<string, string>(); // one read per customer / department, not per invoice
    for (const inv of newestFirst.slice(0, 2000)) {
      if (!clientNames.has(String(inv.clientId))) clientNames.set(String(inv.clientId), (await ctx.db.get("clients", inv.clientId))?.name ?? "—");
      if (inv.branchId && !deptNames.has(String(inv.branchId))) deptNames.set(String(inv.branchId), (await ctx.db.get("branches", inv.branchId))?.name ?? "");
      out.push({ _id: inv._id, invoiceNo: inv.invoiceNo, invoiceDate: inv.invoiceDate, clientName: clientNames.get(String(inv.clientId)) ?? "—", department: inv.branchId ? deptNames.get(String(inv.branchId)) ?? "" : "", total: inv.total, amountPaid: inv.amountPaid, outstanding: inv.outstanding, status: inv.status, revision: inv.revision ?? 0, ...rights });
    }
    return out;
  },
});

/**
 * Why a search found nothing although the invoice exists in this business: it is hidden by department or by staff mode.
 * Only the reason is returned (never the invoice's content), so the screen can tell the cashier what to do instead of a bare "not found".
 */
export const invoiceSearchHint = query({
  args: { invoiceNo: v.string() },
  handler: async (ctx, a) => {
    const user = await finderViewer(ctx, await requirePermission(ctx, "sales.view", "sales"));
    if (!user.tenantId) return null;
    const tenantId = user.tenantId;
    const raw = a.invoiceNo.trim().replace(/^#/, "");
    if (!raw || raw.length > 40) return null;
    const prefix = (await getCompanySettings(ctx, user))?.invoicePrefix ?? "INV-";
    const wanted = new Set<string>([raw, raw.toUpperCase()]);
    if (/^\d+$/.test(raw)) { const padded = raw.padStart(5, "0"); wanted.add(padded); wanted.add(`${prefix}${padded}`); }
    for (const no of wanted) {
      for (const inv of await ctx.db.query("invoices").withIndex("by_tenant_no", (q) => q.eq("tenantId", tenantId).eq("invoiceNo", no)).take(5)) {
        if (canAccessRecord(user, inv) && !(isOwnDataOnly(user) && inv.createdBy !== user._id)) return null; // visible: the normal search already shows it
        const invDept = inv.branchId ? (await ctx.db.get("branches", inv.branchId))?.name ?? "" : "";
        const myDept = user.branchId ? (await ctx.db.get("branches", user.branchId))?.name ?? "" : "";
        const base = { invoiceNo: inv.invoiceNo, department: invDept, myDepartment: myDept };
        if (!canAccessRecord(user, inv)) {
          if (user.departmentsActive === true && !user.branchId && user.allDepartments !== true) return { ...base, reason: "not_linked" as const, canSwitch: false };
          if (user.branchId && !inv.branchId) return { ...base, reason: "no_department" as const, canSwitch: false };
          return { ...base, reason: "other_department" as const, canSwitch: !!inv.branchId && (user.branchIds ?? []).includes(inv.branchId) };
        }
        return { ...base, reason: "own_only" as const, canSwitch: false };
      }
    }
    return null;
  },
});

/** One invoice opened for viewing / printing / editing: lines with product names, stock that could still be used, payments and the user's rights. */
export const invoiceFull = query({
  args: { invoiceId: v.id("invoices") },
  handler: async (ctx, a) => {
    const user = await finderViewer(ctx, await requirePermission(ctx, "sales.view", "sales"));
    const invoice = await ctx.db.get("invoices", a.invoiceId);
    if (!canSeeInvoice(user, invoice)) return null;
    const rights = await invoiceRights(ctx, user);
    const seesCost = (await isManagerRole(ctx, user)) || (await roleHasPermission(ctx, user, "sales.reports.view"));
    const client = await ctx.db.get("clients", invoice.clientId);
    const dept = invoice.branchId ? await ctx.db.get("branches", invoice.branchId) : null;
    const rawLines = await ctx.db.query("invoiceLines").withIndex("by_invoice", (q) => q.eq("invoiceId", a.invoiceId)).collect();
    const soldByProduct = new Map<string, number>();
    for (const l of rawLines) soldByProduct.set(String(l.productId), (soldByProduct.get(String(l.productId)) ?? 0) + l.qty);
    const lines = [];
    for (const l of rawLines) {
      const p = await ctx.db.get("products", l.productId);
      lines.push({ _id: l._id, productId: l.productId, productName: p?.name ?? "Bidhaa", itemCode: p?.itemCode ?? "", qty: l.qty, unitPrice: l.unitPrice, discount: l.discount ?? 0, lineTotal: l.lineTotal, returnedQty: l.returnedQty ?? 0, ...(seesCost ? { costAtSale: l.costAtSale } : {}) });
    }
    const payments = (await ctx.db.query("customerPayments").withIndex("by_invoice", (q) => q.eq("invoiceId", a.invoiceId) ).collect()).filter((p) => !p.voided).map((p) => ({ amount: p.amount, method: p.paymentMethod, date: p.paymentDate }));
    const company = await getCompanySettings(ctx, { ...user, branchId: invoice.branchId });
    const base = invoice.subtotal - invoice.discount;
    return {
      invoice, clientName: client?.name ?? "—", department: dept?.name ?? "", lines, payments,
      taxRate: base > 0 ? Math.round((invoice.taxAmount / base) * 10000) / 100 : 0,
      hasReturns: lines.some((l) => l.returnedQty > 0), inCustomerBill: !!invoice.customerBillId,
      company: { name: company?.companyName ?? "", address: company?.address ?? "", phone: company?.phone ?? "", taxId: company?.taxId ?? "", logoUrl: company?.logoUrl ?? "", currencySymbol: company?.currencySymbol ?? "" },
      ...rights,
    };
  },
});

/**
 * CORRECT a posted invoice (permission "sales.edit"): change the items / quantities / prices and issue the corrected bill under the SAME invoice number
 * (its revision goes up by one). Everything that depends on the invoice is brought in line in ONE transaction, so a failure changes nothing:
 *  - stock: the difference per product goes back to / out of the shelf (movements "invoice_edit"); stock is checked first;
 *  - money: payments already received stay. If the new total is higher the customer owes the difference; if it is LOWER than what he paid,
 *    the excess is paid back (negative payment row, from the refund method chosen);
 *  - ledger: one adjusting journal (revenue, tax, receivable, cost of goods / inventory, refund), refused when the period is closed;
 *  - dashboard totals and customer balance follow, and the change is written to the audit trail with the old and new totals.
 * An invoice that already had returns, or that sits in a customer bill, is refused (cancel it or fix the bill first).
 */
/**
 * Batch / serial records follow an edited invoice: when a product's quantity goes down (or the product is removed) the batches and serials taken by
 * this invoice go back on the shelf, newest allocation first. Called by editInvoice only for products whose quantity really changed.
 */
async function releaseInvoiceTracking(ctx: MutationCtx, invoiceId: Id<"invoices">, productId: Id<"products">, qty: number) {
  let left = qty;
  const allocations = (await ctx.db.query("stockLotAllocations").withIndex("by_invoice", (q) => q.eq("invoiceId", invoiceId)).collect())
    .filter((x) => x.productId === productId).sort((a, b) => b._creationTime - a._creationTime);
  for (const allocation of allocations) {
    if (left <= 1e-8) break;
    const open = allocation.quantity - allocation.returnedQuantity;
    if (open <= 1e-8) continue;
    const back = Math.min(open, left);
    const lot = await ctx.db.get("stockLots", allocation.lotId);
    if (lot) await ctx.db.patch("stockLots", lot._id, { quantityRemaining: lot.quantityRemaining + back });
    await ctx.db.patch("stockLotAllocations", allocation._id, { returnedQuantity: allocation.returnedQuantity + back });
    left -= back;
  }
  const sold = (await ctx.db.query("stockSerials").withIndex("by_product", (q) => q.eq("productId", productId)).collect())
    .filter((x) => x.reference === String(invoiceId) && x.status === "sold").sort((a, b) => b._creationTime - a._creationTime);
  for (const serial of sold.slice(0, Math.floor(qty))) await ctx.db.patch("stockSerials", serial._id, { status: "in_stock", soldDate: undefined, reference: serial.receivedReference });
}

/** The other direction: a bigger quantity on an edited invoice takes more batch stock (FEFO) and serials, exactly like a new sale. */
async function takeInvoiceTracking(ctx: MutationCtx, scope: { tenantId?: Id<"tenants">; branchId?: Id<"branches"> }, invoiceId: Id<"invoices">, product: Doc<"products">, qty: number, soldDate: string) {
  const allocatedLotIds = new Set<string>();
  if (product.trackExpiry || product.trackBatchNumbers) {
    const lots = (await ctx.db.query("stockLots").withIndex("by_product", (q) => q.eq("productId", product._id)).collect())
      .filter((x) => x.tenantId === scope.tenantId && x.branchId === scope.branchId && x.quantityRemaining > 0)
      .sort((a, b) => (a.expiryDate ?? "9999-12-31").localeCompare(b.expiryDate ?? "9999-12-31") || a.receivedDate.localeCompare(b.receivedDate));
    const trackedQty = lots.reduce((n, x) => n + x.quantityRemaining, 0);
    if (trackedQty + 1e-8 < qty) throw new ConvexError(`Batch stock haitoshi kwa ${product.name}. Batch zilizorekodiwa: ${trackedQty}, unayouza: ${qty}.`);
    let remaining = qty;
    for (const lot of lots) {
      if (remaining <= 1e-8) break;
      const used = Math.min(remaining, lot.quantityRemaining);
      await ctx.db.patch("stockLots", lot._id, { quantityRemaining: Math.max(0, lot.quantityRemaining - used) });
      allocatedLotIds.add(String(lot._id));
      await ctx.db.insert("stockLotAllocations", { ...scope, invoiceId, productId: product._id, lotId: lot._id, quantity: used, returnedQuantity: 0 });
      remaining -= used;
    }
  }
  if (product.trackSerialNumbers) {
    if (!Number.isInteger(qty)) throw new ConvexError(`Bidhaa ${product.name} inafuatilia serial number; idadi ya mauzo lazima iwe namba kamili.`);
    const serialRows = (await ctx.db.query("stockSerials").withIndex("by_product", (q) => q.eq("productId", product._id)).collect())
      .filter((x) => x.tenantId === scope.tenantId && x.branchId === scope.branchId && x.status === "in_stock" && (!(product.trackExpiry || product.trackBatchNumbers) || !allocatedLotIds.size || (!!x.lotId && allocatedLotIds.has(String(x.lotId)))))
      .sort((a, b) => a.receivedDate.localeCompare(b.receivedDate) || a._creationTime - b._creationTime);
    if (serialRows.length < qty) throw new ConvexError(`Serial stock haitoshi kwa ${product.name}. Serial zilizopo: ${serialRows.length}, unayouza: ${qty}.`);
    for (const serial of serialRows.slice(0, qty)) await ctx.db.patch("stockSerials", serial._id, { status: "sold", soldDate, reference: String(invoiceId) });
  }
}

export const editInvoice = mutation({
  args: {
    invoiceId: v.id("invoices"),
    invoiceDate: v.optional(v.string()), // corrects the sale day (e.g. a sale made after midnight that belongs to the previous business day)
    lines: v.array(lineValidator),
    discount: v.optional(v.number()),
    taxRate: v.optional(v.number()),
    notes: v.optional(v.string()),
    reason: v.string(),
    refundMethod: v.optional(v.string()),
    refundMethodId: v.optional(v.id("paymentMethods")),
  },
  handler: async (ctx, a) => {
    try {
      const user = await requirePermission(ctx, "sales.edit", "sales");
      const invoice = await ctx.db.get("invoices", a.invoiceId);
      if (!canSeeInvoice(user, invoice)) throw new ConvexError(invoiceHiddenReason(user, invoice));
      if (invoice.status !== "posted") throw new ConvexError("Invoice hii imebatilishwa; haiwezi kuhaririwa.");
      if (invoice.customerBillId) throw new ConvexError("Invoice hii ipo kwenye Customer Bill. Iondoe kwenye bill kwanza kabla ya kuihariri.");
      const reason = a.reason.trim();
      if (!reason) throw new ConvexError("Andika sababu ya kuhariri invoice.");
      if (!a.lines.length) throw new ConvexError("Invoice lazima iwe na angalau bidhaa moja. Kama unataka kuiondoa kabisa, ifute (Cancel).");
      assertFinite(a.discount, "Discount ya invoice"); assertFinite(a.taxRate, "Tax rate");
      const scope = { tenantId: invoice.tenantId, branchId: invoice.branchId };
      const oldLines = await ctx.db.query("invoiceLines").withIndex("by_invoice", (q) => q.eq("invoiceId", a.invoiceId)).collect();
      if (oldLines.some((l) => (l.returnedQty ?? 0) > 0)) throw new ConvexError("Invoice hii ina marejesho ya bidhaa. Haiwezi kuhaririwa; tumia marejesho au ibatilishe.");
      // Sale day: may be corrected, but never into the future and never into / out of a closed accounting period.
      const newDate = a.invoiceDate !== undefined && a.invoiceDate !== invoice.invoiceDate ? assertDate(a.invoiceDate, "Tarehe ya invoice") : invoice.invoiceDate;
      const dateChanged = newDate !== invoice.invoiceDate;
      if (dateChanged) {
        if (newDate > new Date(Date.now() + 36 * 3600 * 1000).toISOString().slice(0, 10)) throw new ConvexError("Tarehe ya invoice haiwezi kuwa ya baadaye.");
        await assertPeriodOpen(ctx, scope, newDate);
        await assertPeriodOpen(ctx, scope, invoice.invoiceDate);
      }
      const company = await getCompanySettings(ctx, { ...user, branchId: invoice.branchId });
      const allowNegativeStock = !!company?.allowNegativeStock;

      // Stock available per product = what is on the shelf + what this invoice already took out.
      const oldQty = new Map<string, number>(); const oldCost = new Map<string, number>();
      for (const l of oldLines) { oldQty.set(String(l.productId), (oldQty.get(String(l.productId)) ?? 0) + l.qty); if (!oldCost.has(String(l.productId))) oldCost.set(String(l.productId), l.costAtSale); }
      const newQty = new Map<string, number>();
      for (const l of a.lines) newQty.set(String(l.productId), (newQty.get(String(l.productId)) ?? 0) + (Number.isFinite(l.qty) ? l.qty : 0));

      const prepared: Array<{ productId: Id<"products">; qty: number; unitPrice: number; discount: number; lineTotal: number; cost: number }> = [];
      let subtotal = 0;
      for (const line of a.lines) {
        if (!Number.isFinite(line.qty) || line.qty <= 0 || !Number.isFinite(line.unitPrice) || line.unitPrice < 0) throw new ConvexError("Kiasi au bei si sahihi.");
        const product = await ctx.db.get("products", line.productId);
        // Same rule as selling: a product of this business, from THIS invoice's department or shared by all departments.
        const wasOnInvoice = oldQty.has(String(line.productId)); // already sold on this invoice: keep it editable even if the product was switched off or moved since
        const allowed = !!product && (product.isActive || wasOnInvoice) && product.tenantId === invoice.tenantId && (product.branchId === undefined || product.branchId === invoice.branchId || wasOnInvoice);
        if (!product || !allowed) throw new ConvexError(product ? `Bidhaa "${product.name}" haipatikani kwenye idara ya invoice hii (imezimwa au ni ya idara nyingine).` : "Bidhaa haipatikani.");
        const available = product.currentQty + (oldQty.get(String(line.productId)) ?? 0);
        if (!allowNegativeStock && !isMenuItem(product) && available + 1e-8 < (newQty.get(String(line.productId)) ?? line.qty)) throw new ConvexError(`Stock haitoshi kwa ${product.name}. Iliyopo: ${available}, unayotaka: ${newQty.get(String(line.productId))}`);
        assertFinite(line.discount, "Discount"); const lineDiscount = money(line.discount ?? 0); const gross = money(line.qty * line.unitPrice);
        if (lineDiscount < 0 || lineDiscount > gross) throw new ConvexError("Discount si sahihi.");
        const lineTotal = money(gross - lineDiscount); subtotal += lineTotal;
        prepared.push({ productId: line.productId, qty: line.qty, unitPrice: line.unitPrice, discount: lineDiscount, lineTotal, cost: oldCost.get(String(line.productId)) ?? product.weightedAvgCost ?? product.lastPurchaseCost ?? 0 });
      }
      subtotal = money(subtotal);
      const discount = money(a.discount ?? invoice.discount); if (discount < 0 || discount > subtotal) throw new ConvexError("Discount ya invoice si sahihi.");
      const taxable = money(subtotal - discount);
      const oldBase = invoice.subtotal - invoice.discount;
      const taxRate = a.taxRate ?? (oldBase > 0 ? (invoice.taxAmount / oldBase) * 100 : 0);
      if (taxRate < 0 || taxRate > 100) throw new ConvexError("Tax rate lazima iwe kati ya 0 na 100.");
      const taxAmount = money(taxable * taxRate / 100); const total = money(taxable + taxAmount);

      // Money: what was already paid stays; a lower total than the payments means the excess goes back to the customer.
      const paid = invoice.amountPaid;
      const refund = money(Math.max(0, paid - total));
      const newPaid = money(paid - refund);
      const newOutstanding = money(total - newPaid);
      const payout = refund > 0 ? (await normaliseSplits(ctx, user, [{ method: a.refundMethod ?? "cash", methodId: a.refundMethodId, amount: refund }])).splits[0] : null;
      // Credit limit (Sales > Clients): a correction that makes the customer owe MORE must stay inside his limit, like a new invoice.
      if (newOutstanding > invoice.outstanding + 1e-8) {
        const client = await ctx.db.get("clients", invoice.clientId);
        if (client && client.creditPolicy !== "allow") {
          const limit = client.creditLimit ?? (client.creditPolicy === "block" ? 0 : null);
          if (limit !== null) {
            const openOthers = (await ctx.db.query("invoices").withIndex("by_client", (q) => q.eq("clientId", invoice.clientId)).collect()).filter((i) => i._id !== invoice._id && i.status === "posted" && i.outstanding > 0).reduce((n, i) => n + i.outstanding, 0);
            const exposure = money((client.openingBalance ?? 0) + openOthers + newOutstanding);
            if (exposure > limit + 1e-8) {
              const info = `Deni la mteja lingekuwa ${exposure}, kikomo cha mkopo ni ${limit}.`;
              if (client.creditPolicy === "block") throw new ConvexError(`Mteja amefikia kikomo cha mkopo. ${info} Lipa sehemu ya deni kwanza.`);
              if (client.creditPolicy === "require_approval" && !(await isManagerRole(ctx, user))) throw new ConvexError(`Marekebisho haya yanahitaji idhini ya meneja. ${info}`);
            }
          }
        }
      }
      const today = new Date().toISOString().slice(0, 10);
      const revision = (invoice.revision ?? 0) + 1;

      // Stock: only the difference per product moves, with a movement for the history.
      // A menu item has no stock of its own: what the edit adds is taken from its recipe ingredients (refused when they are short).
      const menuExtra = new Map<string, number>();
      for (const pid of new Set<string>([...oldQty.keys(), ...newQty.keys()])) {
        const more = (newQty.get(pid) ?? 0) - (oldQty.get(pid) ?? 0);
        if (more > 1e-8 && isMenuItem(await ctx.db.get("products", pid as Id<"products">))) menuExtra.set(pid, more);
      }
      if (menuExtra.size) await autoProduceForSale(ctx, user, scope, menuExtra, false, { id: String(a.invoiceId), label: "invoice" });
      const productIds = new Set<string>([...oldQty.keys(), ...newQty.keys()]);
      for (const pid of productIds) {
        const diff = (newQty.get(pid) ?? 0) - (oldQty.get(pid) ?? 0);
        if (Math.abs(diff) < 1e-8) continue;
        const productId = pid as Id<"products">;
        const product = await ctx.db.get("products", productId); if (!product) continue;
        const balance = isMenuItem(product) ? 0 : product.currentQty - diff; // a menu item never keeps a quantity
        await ctx.db.patch("products", productId, { currentQty: balance });
        const unitCost = oldCost.get(pid) ?? prepared.find((x) => String(x.productId) === pid)?.cost ?? 0;
        if (diff < 0) await releaseInvoiceTracking(ctx, a.invoiceId, productId, -diff);
        else await takeInvoiceTracking(ctx, scope, a.invoiceId, product, diff, newDate);
        await ctx.db.insert("stockMovements", { ...scope, movementDate: today, productId, movementType: diff > 0 ? "sale" : "sale_return", referenceId: String(a.invoiceId), referenceType: "invoice_edit", qtyIn: diff < 0 ? -diff : 0, qtyOut: diff > 0 ? diff : 0, runningBalance: balance, unitCost, clientId: invoice.clientId, notes: `Marekebisho ${invoice.invoiceNo} #${revision}: ${reason}`, createdBy: user._id });
      }
      for (const l of oldLines) await ctx.db.delete("invoiceLines", l._id);
      for (const line of prepared) await ctx.db.insert("invoiceLines", { invoiceId: a.invoiceId, productId: line.productId, qty: line.qty, qtyStr: String(line.qty), unitPrice: line.unitPrice, unitPriceStr: String(line.unitPrice), lineTotal: line.lineTotal, lineTotalStr: String(line.lineTotal), costAtSale: line.cost, discount: line.discount });

      // Ledger: ONE adjusting entry with the differences (revenue, tax, receivable, cost of goods / inventory, refund).
      const receivable = await getSystemAccount(ctx, scope, "1100", "Accounts receivable", "asset");
      const inventory = await getSystemAccount(ctx, scope, "1200", "Inventory", "asset");
      const taxPayable = await getSystemAccount(ctx, scope, "2150", "Tax payable", "liability");
      const revenue = await getSystemAccount(ctx, scope, "4000", "Sales revenue", "revenue");
      const cogs = await getSystemAccount(ctx, scope, "5000", "Cost of goods sold", "expense");
      const costOld = roundMoney(oldLines.reduce((n, l) => n + l.qty * l.costAtSale, 0));
      const costNew = roundMoney(prepared.reduce((n, l) => n + l.qty * l.cost, 0));
      const journalLines: Array<{ accountId: Id<"accounts">; debit: number; credit: number; description: string }> = [];
      const net = (accountId: Id<"accounts">, debit: number, description: string) => journalLines.push({ accountId, debit: debit > 0 ? debit : 0, credit: debit < 0 ? -debit : 0, description });
      net(revenue, money((invoice.total - invoice.taxAmount) - (total - taxAmount)), "Sales revenue adjusted (invoice corrected)");
      net(taxPayable, money(invoice.taxAmount - taxAmount), "Tax adjusted (invoice corrected)");
      net(receivable, money(newOutstanding - invoice.outstanding), "Customer receivable adjusted");
      net(cogs, roundMoney(costNew - costOld), "Cost of goods sold adjusted");
      net(inventory, -roundMoney(costNew - costOld), "Inventory adjusted");
      if (payout) net(await methodAccount(ctx, scope, { methodId: payout.methodId, method: payout.method }), -refund, `Refund to customer - ${payout.method}`);
      if (journalLines.some((l) => l.debit !== 0 || l.credit !== 0)) {
        await postSystemJournal(ctx, { scope, userId: user._id, date: today, reference: `SALEEDIT-${invoice.invoiceNo}-${revision}`, description: `Corrected invoice ${invoice.invoiceNo} (revision ${revision}) - ${reason}`, sourceType: "sale_edit", sourceId: `${String(a.invoiceId)}:${revision}`, lines: journalLines });
      }
      if (payout) await ctx.db.insert("customerPayments", { ...scope, paymentDate: today, clientId: invoice.clientId, invoiceId: a.invoiceId, amount: -refund, paymentMethod: payout.method, paymentMethodId: payout.methodId, receiptNo: `EDIT-${revision}`, notes: `Refund - invoice ${invoice.invoiceNo} corrected`, createdBy: user._id });

      await ctx.db.patch("invoices", a.invoiceId, {
        invoiceDate: newDate,
        subtotal, discount, taxAmount, total, amountPaid: newPaid, outstanding: newOutstanding,
        paymentStatus: newOutstanding <= 0 ? "paid" : newPaid > 0 ? "partial" : "unpaid",
        notes: [a.notes !== undefined ? a.notes.trim() : invoice.notes, `Imesahihishwa #${revision} ${today}: ${reason}`].filter(Boolean).join(" | "),
        revision, lastEditedAt: new Date().toISOString(), lastEditedBy: user._id,
      });
      if (dateChanged) {
        // The sale moves to its new day: everything that was counted / dated on the old day follows (sale count, sales, stock movement, journal, first payment, serials).
        await bumpStats(ctx, scope, { receivable: money(newOutstanding - invoice.outstanding), date: invoice.invoiceDate, sales: -invoice.total, invoices: -1 });
        await bumpStats(ctx, scope, { date: newDate, sales: total, invoices: 1 });
        for (const m of await ctx.db.query("stockMovements").withIndex("by_reference", (q) => q.eq("referenceType", "invoice").eq("referenceId", String(a.invoiceId))).collect()) await ctx.db.patch("stockMovements", m._id, { movementDate: newDate });
        for (const e of await ctx.db.query("journalEntries").withIndex("by_tenant_ref", (q) => q.eq("tenantId", invoice.tenantId).eq("reference", `SALE-${invoice.invoiceNo}`)).collect()) {
          if (e.sourceId === String(a.invoiceId) && e.branchId === invoice.branchId) await ctx.db.patch("journalEntries", e._id, { entryDate: newDate });
        }
        for (const p of await ctx.db.query("customerPayments").withIndex("by_invoice", (q) => q.eq("invoiceId", a.invoiceId)).collect()) {
          if (p.voided || p.notes !== "Malipo ya awali ya invoice" || p.paymentDate !== invoice.invoiceDate) continue;
          await ctx.db.patch("customerPayments", p._id, { paymentDate: newDate });
          await bumpStats(ctx, scope, { date: invoice.invoiceDate, collected: -p.amount });
          await bumpStats(ctx, scope, { date: newDate, collected: p.amount });
        }
        for (const pid of new Set(oldLines.map((l) => String(l.productId)))) {
          const sold = (await ctx.db.query("stockSerials").withIndex("by_product", (q) => q.eq("productId", pid as Id<"products">)).collect()).filter((x) => x.reference === String(a.invoiceId) && x.status === "sold");
          for (const serial of sold) await ctx.db.patch("stockSerials", serial._id, { soldDate: newDate });
        }
      } else {
        await bumpStats(ctx, scope, { receivable: money(newOutstanding - invoice.outstanding), date: invoice.invoiceDate, sales: money(total - invoice.total) });
      }
      if (refund) await bumpStats(ctx, scope, { date: today, collected: -refund });
      await ctx.db.insert("auditLogs", { tenantId: invoice.tenantId, userId: user._id, userName: user.name ?? user.email ?? "user", action: "edit_invoice", module: "sales", referenceId: String(a.invoiceId), referenceType: "invoice", details: `Invoice ${invoice.invoiceNo} corrected (#${revision}); total ${invoice.total} -> ${total}; debt ${invoice.outstanding} -> ${newOutstanding}; refunded ${refund};${dateChanged ? ` date ${invoice.invoiceDate} -> ${newDate};` : ""} ${reason}`, timestamp: new Date().toISOString(), result: "success" });
      return { invoiceNo: invoice.invoiceNo, revision, total, amountPaid: newPaid, outstanding: newOutstanding, refunded: refund };
    } catch (e) { throw surfaceError(e); }
  },
});
