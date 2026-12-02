import { useDeferredValue, useMemo, useRef, useState } from "react";
import type { FunctionReturnType } from "convex/server";
import { useMutation, useQuery } from "convex/react";
import { useLocation, useNavigate } from "react-router-dom";
import { toast } from "sonner";
import { api } from "@/convex/_generated/api";
import type { Doc, Id } from "@/convex/_generated/dataModel";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import SearchSelect from "@/components/SearchSelect.tsx";
import { DateRange, ReportTable, Stat } from "@/pages/shared/report.tsx";
import { fmt, monthStart, num, round2, today, type Row } from "@/pages/shared/report-utils.ts";
import { tr, errorText, trValue } from "@/lib/i18n.ts";
import { printElement } from "@/lib/print-area.ts";
import { useStockRights } from "@/hooks/use-stock-rights.ts";
import { StockTakeScreen, StockValueScreen } from "@/pages/stock/StockTakeValue.tsx";

const selectClass = "h-10 rounded-md border bg-background px-3";
const loading = <div className="p-6 text-sm text-muted-foreground">{tr("Inapakia taarifa za stock…")}</div>;

async function save(fn: () => Promise<unknown>, okMessage = tr("Taarifa zimehifadhiwa.")) {
  try { await fn(); toast.success(okMessage); return true; }
  catch (e) { toast.error(errorText(e, "Hitilafu imetokea.")); return false; }
}

/* ───────────────────────── Add / Modify Stock (product catalog + prices) ───────────────────────── */

const emptyProduct = { itemCode: "", partNumber: "", name: "", description: "", barcode: "", groupId: "", unitId: "", sellingPrice: "0", openingQty: "0", openingCost: "0", lastCost: "", reorderLevel: "", minStockLevel: "", trackSerialNumbers: "false", showInSales: "true", isStockItem: "true", trackBatchNumbers: "false", trackExpiry: "false", isActive: "true" };

type Catalog = FunctionReturnType<typeof api.inventory.stockCatalog>;
type CatalogRow = Catalog["products"][number];
const PAGE = 50; // rows drawn at a time: with thousands of items, drawing them all freezes the screen (same rule as the Selling Point)

/** Search words: every word must appear in the item's text (any order, any case). */
const searchWords = (q: string) => q.trim().toLowerCase().split(/\s+/).filter(Boolean);

/**
 * Add / Modify Stock. Like the Selling Point it loads a SLIM catalog (stockCatalog: no invoices, no movements), draws one page of rows
 * at a time, and fetches the full record of a single item only when it is opened for editing.
 */
function ProductsScreen() {
  const data = useQuery(api.inventory.stockCatalog, {});
  const { canAdjust } = useStockRights();
  const [mode, setMode] = useState<"list" | "edit">("list");
  const [editingId, setEditingId] = useState("");
  const [search, setSearch] = useState("");
  const [groupFilter, setGroupFilter] = useState("");
  const [showInactive, setShowInactive] = useState(false);
  const deferredSearch = useDeferredValue(search); // typing stays instant; the long list catches up a moment later
  const full = useQuery(api.products.getById, mode === "edit" && editingId ? { id: editingId as Id<"products"> } : "skip");

  const nextCode = useMemo(() => {
    const used = (data?.products ?? []).map((p) => /^ITM-(\d+)$/.exec(p.itemCode)?.[1]).filter(Boolean).map(Number);
    return `ITM-${String((used.length ? Math.max(...used) : 0) + 1).padStart(4, "0")}`;
  }, [data]);
  const index = useMemo(() => (data?.products ?? []).map((p) => ({ p, hay: `${p.name} ${p.itemCode} ${p.barcode} ${p.partNumber} ${p.groupName}`.toLowerCase() })), [data]);
  const matched = useMemo(() => {
    const words = searchWords(deferredSearch);
    return index.filter(({ p, hay }) => (showInactive || p.isActive) && (!groupFilter || p.groupId === groupFilter) && words.every((w) => hay.includes(w))).map((x) => x.p);
  }, [index, deferredSearch, groupFilter, showInactive]);
  const filterKey = `${deferredSearch}|${groupFilter}|${showInactive}`;
  const [pageState, setPageState] = useState({ key: filterKey, limit: PAGE });
  const limit = pageState.key === filterKey ? pageState.limit : PAGE; // a new search / group starts from the first page again
  const shown = useMemo(() => matched.slice(0, limit), [matched, limit]);

  if (!data) return loading;

  const startEdit = (p?: CatalogRow) => { setEditingId(p?._id ?? ""); setMode("edit"); };

  if (mode === "edit") {
    const row = data.products.find((p) => p._id === editingId);
    const back = <Button variant="outline" onClick={() => setMode("list")}>{tr("← Rudi kwenye orodha ya bidhaa")}</Button>;
    if (editingId && full === null) return <div className="space-y-4">{back}<p className="text-sm text-muted-foreground">{tr("Bidhaa haipo")}</p></div>;
    if (editingId && (full === undefined || !row)) return loading;
    return <ProductForm key={editingId || "new"} catalog={data} row={row} product={full ?? undefined} nextCode={nextCode} onBack={() => setMode("list")} />;
  }

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div><h1 className="text-2xl font-bold">{tr("Add / Modify Stock")}</h1><p className="text-sm text-muted-foreground">{tr("Sajili bidhaa mpya, badilisha jina, group, unit na bei ya kuuzia.")}</p></div>
        <Button onClick={() => startEdit()}>{tr("＋ Add New Item")}</Button>
      </div>
      <div className="flex flex-wrap items-center gap-3">
        <Input className="max-w-sm" placeholder={tr("Tafuta jina, code au barcode…")} value={search} onChange={(e) => setSearch(e.target.value)} />
        <select className={selectClass} value={groupFilter} aria-label={tr("Group")} onChange={(e) => setGroupFilter(e.target.value)}>
          <option value="">{tr("Zote")}</option>{data.groups.map((g) => <option key={g._id} value={g._id}>{g.name}</option>)}
        </select>
        <label className="flex items-center gap-2 text-sm"><input type="checkbox" checked={showInactive} onChange={(e) => setShowInactive(e.target.checked)} />{tr("Onyesha zilizozimwa")}</label>
      </div>
      <section className="overflow-hidden rounded-xl border">
        <div className="overflow-x-auto">
          <table className="w-full text-left text-sm">
            <thead><tr>{[tr("Code"), tr("Jina"), tr("Group"), tr("Unit"), tr("Bei ya kuuzia"), tr("Cost"), tr("Stock"), tr("Hali"), tr("Menyu ya mauzo"), ""].map((h) => <th key={h} className="whitespace-nowrap bg-muted/50 p-3">{h}</th>)}</tr></thead>
            <tbody>
              {shown.map((p) => (
                <tr key={p._id} className="border-t">
                  <td className="whitespace-nowrap p-3">{p.itemCode}</td><td className="p-3 font-medium">{p.name}</td><td className="p-3">{p.groupName}</td><td className="p-3">{p.unitName}</td>
                  <td className="p-3 text-right tabular-nums">{fmt(p.sellingPrice)}</td><td className="p-3 text-right tabular-nums">{fmt(p.cost)}</td>
                  <td className={`p-3 text-right tabular-nums ${!p.isMenuItem && p.currentQty <= 0 ? "text-destructive" : ""}`}>{p.isMenuItem ? <span className="text-xs text-muted-foreground">{tr("Menu")}</span> : fmt(p.currentQty, 4)}</td>
                  <td className="p-3">{p.isActive ? tr("Active") : tr("Imezimwa")}</td>
                  <td className="p-3">{p.onMenu ? <span className="text-emerald-600">{tr("Inaonekana")}</span> : <span className="text-muted-foreground">{tr("Imefichwa")}</span>}</td>
                  <td className="p-3">{canAdjust ? <Button size="sm" variant="outline" onClick={() => startEdit(p)}>{tr("Modify")}</Button> : <span className="text-xs text-muted-foreground" title={tr("Huna ruhusa ya kubadili / kufuta stock")}>—</span>}</td>
                </tr>
              ))}
            </tbody>
          </table>
          {!matched.length && <p className="p-5 text-sm text-muted-foreground">{tr("Hakuna bidhaa. Bonyeza “＋ Add New Item” kusajili bidhaa ya kwanza.")}</p>}
        </div>
      </section>
      {matched.length > shown.length && (
        <div className="flex flex-wrap items-center gap-2 text-sm">
          <span className="text-muted-foreground">{tr("Zinaonyeshwa {0} kati ya {1}. Tumia kutafuta / group kupunguza.", [shown.length, matched.length])}</span>
          <Button type="button" variant="outline" size="sm" onClick={() => setPageState({ key: filterKey, limit: limit + PAGE })}>{tr("Onyesha zaidi")}</Button>
        </div>
      )}
    </div>
  );
}

/** The add / modify form of ONE item. `product` is its full record (loaded on demand); `row` is its line of the slim catalog. */
function ProductForm({ catalog, row, product, nextCode, onBack }: { catalog: Catalog; row?: CatalogRow; product?: Doc<"products">; nextCode: string; onBack: () => void }) {
  const upsert = useMutation(api.products.upsert);
  const editingId = product?._id ?? "";
  const [busy, setBusy] = useState(false);
  const [f, setF] = useState<Record<string, string>>(() => product && row ? {
    itemCode: product.itemCode, partNumber: product.partNumber ?? "", name: product.name, description: product.description ?? "", barcode: product.barcode ?? "",
    groupId: product.groupId ?? "", unitId: product.unitId ?? "", sellingPrice: String(product.sellingPrice), openingQty: String(product.openingQty), openingCost: "0", lastCost: product.lastPurchaseCost ? String(product.lastPurchaseCost) : "",
    reorderLevel: product.reorderLevel == null ? "" : String(product.reorderLevel), minStockLevel: product.minStockLevel == null ? "" : String(product.minStockLevel),
    trackSerialNumbers: String(!!product.trackSerialNumbers), trackBatchNumbers: String(!!product.trackBatchNumbers), trackExpiry: String(!!product.trackExpiry), isActive: String(product.isActive), showInSales: String(row.onMenu), isStockItem: String(!row.isMenuItem),
  } : { ...emptyProduct, itemCode: nextCode });
  const set = (k: string, v: string) => setF((p) => ({ ...p, [k]: v }));

  const submit = async () => {
    if (!f.itemCode.trim() || !f.name.trim()) { toast.error(tr("Item code na jina la bidhaa vinahitajika.")); return; }
    if (!(num(f.sellingPrice) >= 0) || f.sellingPrice === "") { toast.error(tr("Weka bei ya kuuzia sahihi.")); return; }
    setBusy(true);
    const ok = await save(() => upsert({
      id: editingId ? (editingId as Id<"products">) : undefined,
      itemCode: f.itemCode.trim(), partNumber: f.partNumber.trim() || undefined, name: f.name.trim(), description: f.description.trim() || undefined,
      barcode: f.barcode.trim() || undefined, groupId: f.groupId ? (f.groupId as Id<"productGroups">) : undefined, unitId: f.unitId ? (f.unitId as Id<"unitsOfMeasure">) : undefined,
      sellingPrice: num(f.sellingPrice),
      openingQty: editingId ? undefined : num(f.openingQty), openingCost: editingId ? undefined : num(f.openingCost),
      lastCost: editingId && f.lastCost.trim() !== "" ? num(f.lastCost) : undefined,
      reorderLevel: f.reorderLevel === "" ? undefined : num(f.reorderLevel), minStockLevel: f.minStockLevel === "" ? undefined : num(f.minStockLevel),
      trackSerialNumbers: f.trackSerialNumbers === "true", trackBatchNumbers: f.trackBatchNumbers === "true", trackExpiry: f.trackExpiry === "true", isActive: f.isActive === "true", showInSales: f.showInSales === "true", isStockItem: f.isStockItem === "true",
    }), editingId ? tr("Bidhaa imebadilishwa.") : tr("Bidhaa mpya imesajiliwa."));
    setBusy(false);
    if (ok) onBack();
  };

  const field = (label: string, key: string, type = "text", hint?: string) => (
    <label className="grid gap-1 text-sm">{label}
      <Input type={type} step={type === "number" ? "any" : undefined} min={type === "number" ? 0 : undefined} value={f[key] ?? ""} onChange={(e) => set(key, e.target.value)} />
      {hint && <span className="text-xs text-muted-foreground">{hint}</span>}
    </label>
  );
  const check = (label: string, key: string) => (
    <label className="flex items-center gap-2 text-sm"><input type="checkbox" checked={f[key] === "true"} onChange={(e) => set(key, String(e.target.checked))} />{label}</label>
  );

  return (
    <div className="space-y-5">
      <Button variant="outline" onClick={onBack}>{tr("← Rudi kwenye orodha ya bidhaa")}</Button>
      <h1 className="text-2xl font-bold">{editingId ? tr("Modify Stock — {0}", [row?.name ?? ""]) : tr("Add Stock — sajili bidhaa mpya")}</h1>
      <section className="grid gap-4 rounded-xl border p-5 md:grid-cols-2">
        {field(tr("Item Code"), "itemCode")}
        {field(tr("Jina la bidhaa"), "name")}
        {field(tr("Part Number (hiari)"), "partNumber")}
        {field(tr("Barcode (hiari)"), "barcode")}
        <label className="grid gap-1 text-sm">{tr("Group")}
          <select className={selectClass} value={f.groupId} onChange={(e) => set("groupId", e.target.value)}>
            <option value="">{tr("-- Bila group --")}</option>
            {catalog.groups.filter((g) => g.isActive || g._id === f.groupId).map((g) => <option key={g._id} value={g._id}>{g.name}</option>)}
          </select>
        </label>
        <label className="grid gap-1 text-sm">{tr("Unit")}
          <select className={selectClass} value={f.unitId} onChange={(e) => set("unitId", e.target.value)}>
            <option value="">{tr("-- Bila unit --")}</option>
            {catalog.units.filter((u) => u.isActive || u._id === f.unitId).map((u) => <option key={u._id} value={u._id}>{u.name}</option>)}
          </select>
        </label>
        {field(tr("Bei ya kuuzia (Selling Price)"), "sellingPrice", "number", editingId ? tr("Bei mpya itatumika kwenye mauzo yajayo; invoices zilizopita hazibadiliki.") : undefined)}
        {field(tr("Maelezo (hiari)"), "description")}
        {f.isStockItem === "true" && field(tr("Reorder Level"), "reorderLevel", "number", tr("Ripoti ya Reorder itaonyesha bidhaa zilizo chini au sawa na kiwango hiki."))}
        {f.isStockItem === "true" && field(tr("Minimum Stock Level"), "minStockLevel", "number")}
        {f.isStockItem !== "true" ? (
          <div className="rounded-md border border-sky-500/40 bg-sky-500/10 p-3 text-sm md:col-span-2">{tr("Bidhaa ya menu (si stock item): haina idadi wala thamani ya stock yake yenyewe. Inapouzwa inachukua malighafi zake kwenye recipe (Stock > Production). Bila recipe haiwezi kuuzwa, na malighafi zikiisha mfumo unakataa kuuza.")}</div>
        ) : editingId ? (
          <>
          <div className="rounded-md border bg-muted/30 p-3 text-sm md:col-span-2">
            {tr("Stock iliyopo sasa:")} <b>{fmt(row?.currentQty ?? 0, 4)} {row?.unitName}</b>  {tr("· Cost wastani:")} <b>{fmt(row?.cost ?? 0)}</b>.
            <div className="mt-1 text-xs text-muted-foreground">{tr("Idadi haibadilishwi hapa. Ongeza stock kupitia Purchase, na rekebisha idadi kupitia Quantity Adjustment ili kila badiliko lirekodiwe kwenye ripoti.")}</div>
          </div>
          {field(tr("Last Cost (gharama ya mwisho kwa kipande)"), "lastCost", "number", tr("Ukiiweka, inahifadhiwa kama gharama ya mwisho ya ununuzi. Kama bidhaa haina cost bado, pia inatumika kuhesabu thamani ya stock na faida ya mauzo yajayo; mauzo yaliyopita hayabadiliki."))}
          </>
        ) : (
          <>
            {field(tr("Opening Quantity (stock ya kuanzia)"), "openingQty", "number", tr("Itarekodiwa kama movement ya 'opening'."))}
            {field(tr("Opening Cost kwa kipande"), "openingCost", "number", tr("Inatumika kuhesabu thamani ya stock na faida."))}
          </>
        )}
        <div className="flex flex-wrap gap-5 md:col-span-2">
          {check(tr("Bidhaa ipo active (inaonekana kwenye mauzo na manunuzi)"), "isActive")}
          {check(tr("Onyesha kwenye menyu ya mauzo (ikiwa haijatiki inabaki back office tu)"), "showInSales")}
          {check(tr("Ni stock item (inafuatilia idadi). Ondoa tiki kwa bidhaa ya menu inayochukua kwenye recipe"), "isStockItem")}
          {f.isStockItem === "true" && check(tr("Track expiry"), "trackExpiry")}
          {f.isStockItem === "true" && check(tr("Track serial numbers"), "trackSerialNumbers")}
          {f.isStockItem === "true" && check(tr("Track batch numbers"), "trackBatchNumbers")}
        </div>
        <div className="md:col-span-2"><Button disabled={busy} onClick={() => void submit()}>{busy ? tr("Inahifadhi…") : tr("Hifadhi")}</Button></div>
      </section>
    </div>
  );
}

/* ───────────────────────── Quantity Adjustment ───────────────────────── */

function AdjustmentScreen() {
  const data = useQuery(api.inventory.stockTakeSheet, { startDate: monthStart(), endDate: today() }); // active countable products + this month's adjustments only (no invoices / movements)
  const adjust = useMutation(api.inventory.adjust);
  const rights = useStockRights();
  const [productId, setProductId] = useState("");
  const [counted, setCounted] = useState("");
  const [date, setDate] = useState(today());
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);
  const options = useMemo(() => (data?.products ?? []).map((p) => ({ value: String(p._id), label: `${p.name} (${p.itemCode})`, hint: p.itemCode })), [data]);
  if (!data || !rights.ready) return loading;
  if (!rights.canAdjust) return <div className="space-y-3"><h1 className="text-2xl font-bold">{tr("Quantity Adjustment")}</h1><p className="rounded-xl border border-amber-500/40 bg-amber-500/10 p-4 text-sm">{tr("Huna ruhusa ya kubadili / kufuta stock. Muombe Super Admin akupe ruhusa hii.")}</p></div>;
  const product = data.products.find((p) => p._id === productId);
  const diff = product && counted !== "" ? round2(num(counted) - product.currentQty) : 0;
  return (
    <div className="space-y-5">
      <h1 className="text-2xl font-bold">{tr("Quantity Adjustment")}</h1>
      <p className="rounded-lg border bg-muted/30 p-3 text-sm">{tr("Hapa unaweza kupunguza au kuongeza stock bila kufuta bidhaa wala kuanza upya: chagua bidhaa, weka kiasi sahihi kipya (mfano 2000 → 20), andika sababu, kisha hifadhi. Kila badiliko linarekodiwa kwenye Item History.")}</p>
      <section className="grid gap-4 rounded-xl border p-5 md:grid-cols-2">
        <label className="grid gap-1 text-sm">{tr("Bidhaa")}
          <SearchSelect value={productId} onChange={(v) => { setProductId(v); setCounted(""); }} placeholder={tr("Andika jina au code kutafuta bidhaa…")}
            options={options} />
        </label>
        <div className="rounded-md border bg-muted/30 p-3 text-sm">{product ? <>{tr("Stock ya mfumo:")} <b>{fmt(product.currentQty, 4)} {product.unitName}</b>  {tr("· Cost:")} {fmt(product.cost)}</> : tr("Chagua bidhaa kuona stock ya mfumo.")}</div>
        <label className="grid gap-1 text-sm">{tr("Kiasi kilichohesabiwa (kipya)")}<Input type="number" step="any" min="0" value={counted} onChange={(e) => setCounted(e.target.value)} /></label>
        <label className="grid gap-1 text-sm">{tr("Tarehe")}<Input type="date" value={date} onChange={(e) => setDate(e.target.value)} /></label>
        <label className="grid gap-1 text-sm md:col-span-2">{tr("Sababu (inahitajika)")}<Input value={reason} onChange={(e) => setReason(e.target.value)} placeholder={tr("Mfano: stock count, bidhaa imeharibika, imepotea…")} /></label>
        {product && counted !== "" && <div className="text-sm md:col-span-2">{tr("Tofauti:")} <b className={diff < 0 ? "text-destructive" : ""}>{diff > 0 ? "+" : ""}{fmt(diff, 4)}</b>  {tr("· Thamani:")} <b>{fmt(Math.abs(diff) * product.cost)}</b></div>}
        <div className="md:col-span-2">
          <Button disabled={busy} onClick={() => void (async () => {
            if (!productId) { toast.error(tr("Chagua bidhaa.")); return; }
            if (counted === "" || num(counted) < 0) { toast.error(tr("Weka kiasi kipya sahihi.")); return; }
            if (!reason.trim()) { toast.error(tr("Weka sababu ya marekebisho.")); return; }
            setBusy(true);
            const ok = await save(() => adjust({ productId: productId as Id<"products">, newQty: num(counted), reason: reason.trim(), adjustmentDate: date }), tr("Stock imerekebishwa."));
            setBusy(false);
            if (ok) { setCounted(""); setReason(""); }
          })()}>{busy ? tr("Inahifadhi…") : tr("Hifadhi Adjustment")}</Button>
        </div>
      </section>
      <ReportTable title={tr("Adjustments za mwezi huu")} rows={data.adjustments.map((x) => ({ Tarehe: x.date, Code: x.itemCode, Bidhaa: x.productName, "Kabla": x.qtyBefore, "Baada": x.counted, Tofauti: x.difference, Sababu: x.reason }))} />
    </div>
  );
}

/* ───────────────────────── Group & Unit maintenance ───────────────────────── */

function GroupsScreen() {
  const data = useQuery(api.inventory.stockCatalog, { withProducts: false }); // groups and units only: no products
  const upsertGroup = useMutation(api.products.upsertGroup);
  const upsertUnit = useMutation(api.products.upsertUnit);
  const [kind, setKind] = useState<"group" | "unit">("group");
  const [id, setId] = useState("");
  const [f, setF] = useState({ code: "", name: "", description: "", isActive: true });
  if (!data) return loading;
  const rows = kind === "group" ? data.groups : data.units;
  const reset = () => { setId(""); setF({ code: "", name: "", description: "", isActive: true }); };
  return (
    <div className="space-y-5">
      <h1 className="text-2xl font-bold">{tr("Group Maintenance")}</h1>
      <div className="flex gap-2">
        <Button variant={kind === "group" ? "default" : "outline"} onClick={() => { setKind("group"); reset(); }}>{tr("Product Groups")}</Button>
        <Button variant={kind === "unit" ? "default" : "outline"} onClick={() => { setKind("unit"); reset(); }}>{tr("Units of Measure")}</Button>
      </div>
      <section className="grid gap-4 rounded-xl border p-5 md:grid-cols-2">
        <label className="grid gap-1 text-sm">{tr("Code")}<Input value={f.code} onChange={(e) => setF({ ...f, code: e.target.value })} /></label>
        <label className="grid gap-1 text-sm">{tr("Jina")}<Input value={f.name} onChange={(e) => setF({ ...f, name: e.target.value })} /></label>
        {kind === "group" && <label className="grid gap-1 text-sm md:col-span-2">{tr("Maelezo")}<Input value={f.description} onChange={(e) => setF({ ...f, description: e.target.value })} /></label>}
        <label className="flex items-center gap-2 text-sm"><input type="checkbox" checked={f.isActive} onChange={(e) => setF({ ...f, isActive: e.target.checked })} />{tr("Active")}</label>
        <div className="flex gap-2 md:col-span-2">
          <Button onClick={() => void (async () => {
            if (!f.code.trim() || !f.name.trim()) { toast.error(tr("Code na jina vinahitajika.")); return; }
            const ok = await save(() => kind === "group"
              ? upsertGroup({ id: id ? (id as Id<"productGroups">) : undefined, code: f.code.trim(), name: f.name.trim(), description: f.description.trim() || undefined, isActive: f.isActive })
              : upsertUnit({ id: id ? (id as Id<"unitsOfMeasure">) : undefined, code: f.code.trim(), name: f.name.trim(), isActive: f.isActive }));
            if (ok) reset();
          })()}>{id ? tr("Save Changes") : tr("Add")}</Button>
          {id && <Button variant="outline" onClick={reset}>{tr("Cancel")}</Button>}
        </div>
      </section>
      <section className="overflow-hidden rounded-xl border">
        <table className="w-full text-left text-sm">
          <thead><tr>{[tr("Code"), tr("Jina"), tr("Hali"), ""].map((h) => <th key={h} className="bg-muted/50 p-3">{h}</th>)}</tr></thead>
          <tbody>
            {rows.map((r) => (
              <tr key={r._id} className="border-t">
                <td className="p-3">{r.code}</td><td className="p-3">{r.name}</td><td className="p-3">{r.isActive ? tr("Active") : tr("Imezimwa")}</td>
                <td className="p-3"><Button size="sm" variant="outline" onClick={() => { setId(r._id); setF({ code: r.code, name: r.name, description: (r as { description?: string }).description ?? "", isActive: r.isActive }); }}>{tr("Modify")}</Button></td>
              </tr>
            ))}
          </tbody>
        </table>
        {!rows.length && <p className="p-5 text-sm text-muted-foreground">{tr("Hakuna rekodi bado.")}</p>}
      </section>
    </div>
  );
}

/* ───────────────────────── Quantity-based views and reports ───────────────────────── */

function QuantityScreen({ kind }: { kind: "item-quantity" | "quantity" | "prices" | "reorder" | "out-of-stock" }) {
  // Only the quantity screens compare stock with the whole movement history; the others stay light.
  const data = useQuery(api.inventory.stockRegisters, { light: !(kind === "item-quantity" || kind === "quantity"), noEarnings: true });
  const reconcile = useMutation(api.inventory.reconcileMovements);
  const { canAdjust: canReconcile } = useStockRights();
  const [group, setGroup] = useState("");
  if (!data) return loading;
  const titles = { "item-quantity": tr("Item Quantity"), quantity: tr("Quantity Report"), prices: tr("Selling Price Report"), reorder: tr("Stock Reorder Report"), "out-of-stock": tr("Out of Stock Report") };
  let list = data.products.filter((p) => p.isActive && (!group || p.groupId === group) && (kind === "prices" || !p.isMenuItem)); // menu items carry no stock: only the price report lists them
  if (kind === "reorder") list = list.filter((p) => p.reorderLevel !== null && p.currentQty <= p.reorderLevel);
  if (kind === "out-of-stock") list = list.filter((p) => p.currentQty <= 0);
  let rows: Row[];
  let sumCols: string[] = [];
  if (kind === "prices") {
    rows = list.map((p) => ({ Code: p.itemCode, Bidhaa: p.name, Group: p.groupName, Unit: p.unitName, "Bei ya kuuzia": p.sellingPrice, Cost: p.cost, "Faida/kipande": round2(p.sellingPrice - p.cost), "Margin %": p.sellingPrice > 0 ? round2(((p.sellingPrice - p.cost) / p.sellingPrice) * 100) : 0 }));
  } else if (kind === "reorder") {
    rows = list.map((p) => ({ Code: p.itemCode, Bidhaa: p.name, Group: p.groupName, Unit: p.unitName, "Stock iliyopo": p.currentQty, "Reorder Level": p.reorderLevel ?? 0, "Upungufu": round2((p.reorderLevel ?? 0) - p.currentQty), "Last Cost": p.lastPurchaseCost }));
  } else if (kind === "out-of-stock") {
    rows = list.map((p) => ({ Code: p.itemCode, Bidhaa: p.name, Group: p.groupName, Unit: p.unitName, "Stock iliyopo": p.currentQty, "Last Cost": p.lastPurchaseCost, "Last Purchase": p.lastPurchaseDate || "—" }));
  } else {
    rows = list.map((p) => ({ Code: p.itemCode, Bidhaa: p.name, Group: p.groupName, Unit: p.unitName, Stock: p.currentQty, Cost: p.cost, "Thamani (cost)": p.stockValue, "Bei ya kuuzia": p.sellingPrice, "Thamani (bei)": p.retailValue }));
    sumCols = [tr("Thamani (cost)"), tr("Thamani (bei)")];
  }
  const bad = data.products.filter((p) => Math.abs(p.difference) > 1e-6);
  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <h1 className="text-2xl font-bold">{titles[kind]}</h1>
        <label className="grid gap-1 text-xs print:hidden">{tr("Group")}
          <select className={selectClass} value={group} onChange={(e) => setGroup(e.target.value)}><option value="">{tr("Zote")}</option>{data.groups.map((g) => <option key={g._id} value={g._id}>{g.name}</option>)}</select>
        </label>
      </div>
      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
        <Stat label={tr("Bidhaa active")} value={data.totals.items} /><Stat label={tr("Thamani ya stock (cost)")} value={data.totals.stockValue} />
        <Stat label={tr("Chini ya reorder")} value={data.totals.belowReorder} /><Stat label={tr("Zimeisha stock")} value={data.totals.outOfStock} />
      </div>
      {bad.length > 0 && (
        <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-amber-500/50 bg-amber-500/10 p-4 text-sm">
          <span>{tr("Bidhaa")} {bad.length}  {tr("zina historia ya movement isiyolingana na stock iliyopo (mfano: stock ya kuanzia iliyosajiliwa kabla movements hazijaanza kurekodiwa). Idadi zilizoonyeshwa ni za mfumo; sawazisha historia ili ripoti za movement zilingane.")}</span>
          {canReconcile && <Button size="sm" onClick={() => void save(async () => { const r = await reconcile({}); if (!r.fixed) throw new Error(tr("Hakuna cha kusawazisha.")); }, tr("Historia ya movements imesawazishwa."))}>{tr("Sawazisha historia")}</Button>}
        </div>
      )}
      <ReportTable title={titles[kind]} rows={rows} sumCols={sumCols} pageSize={200} />
    </div>
  );
}

/* ───────────────────────── Movements, history, earnings, stock take ───────────────────────── */

function ClosingStockScreen() {
  const [date, setDate] = useState(today());
  const [applied, setApplied] = useState(today());
  const [group, setGroup] = useState("");
  const groups = useQuery(api.inventory.stockCatalog, { withProducts: false }); // only the group list is needed here
  const data = useQuery(api.stockDaily.closingStock, { date: applied, groupId: group ? (group as Id<"productGroups">) : undefined });
  const yesterday = new Date(Date.parse(`${today()}T00:00:00Z`) - 86400000).toISOString().slice(0, 10);
  const show = (d: string) => { setDate(d); setApplied(d); };
  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <h1 className="text-2xl font-bold">{tr("Closing Stock (kwa tarehe)")}</h1>
        <div className="flex flex-wrap items-end gap-2 print:hidden">
          <label className="grid gap-1 text-xs">{tr("Tarehe")}<Input type="date" className="h-10 w-44" value={date} max={today()} onChange={(e) => setDate(e.target.value)} /></label>
          <label className="grid gap-1 text-xs">{tr("Group")}
            <select className={selectClass} value={group} onChange={(e) => setGroup(e.target.value)}><option value="">{tr("Zote")}</option>{(groups?.groups ?? []).map((g) => <option key={g._id} value={g._id}>{g.name}</option>)}</select>
          </label>
          <Button type="button" disabled={!/^\d{4}-\d{2}-\d{2}$/.test(date)} onClick={() => setApplied(date)}>{tr("View Report")}</Button>
          <Button type="button" variant="outline" onClick={() => show(today())}>{tr("Leo")}</Button>
          <Button type="button" variant="outline" onClick={() => show(yesterday)}>{tr("Jana")}</Button>
        </div>
      </div>
      {!data ? loading : (
        <>
          <div className="grid gap-3 sm:grid-cols-3">
            <Stat label={tr("Bidhaa zenye stock/movement")} value={data.totals.items} />
            <Stat label={tr("Thamani ya closing stock (cost)")} value={data.totals.value} />
            <Stat label={tr("Kiasi kilichouzwa siku hiyo")} value={data.totals.soldQty} />
          </div>
          <ReportTable
            title={`${tr("Closing Stock")} ${data.date}`}
            pageSize={200}
            sumCols={[tr("Thamani (cost)")]}
            note={tr("Mwanzo = stock aliyoanza nayo siku hiyo. Manunuzi, Marejesho (bili zilizorudishwa/kufutwa), Adjustment na Production/Transfer ni vilivyoongezeka au kubadilika. Mauzo ni vilivyotoka. Mwisho = Mwanzo + vilivyoongezeka - Mauzo. Thamani inatumia cost ya sasa ya bidhaa.")}
            rows={data.rows.map((r) => ({
              Code: r.code, Bidhaa: r.name, Group: r.groupName, Mwanzo: r.opening, Manunuzi: r.purchases, Marejesho: r.returns, Adjustment: r.adjust,
              "Production/Transfer": round2(r.production + r.transfer + r.other), Mauzo: r.sold, Mwisho: r.closing, Cost: r.cost, "Thamani (cost)": r.value,
            }))}
          />
        </>
      )}
    </div>
  );
}

function TransactionsScreen() {
  const [start, setStart] = useState(monthStart()); const [end, setEnd] = useState(today());
  const [appliedStart, setAppliedStart] = useState(monthStart()); const [appliedEnd, setAppliedEnd] = useState(today());
  const data = useQuery(api.inventory.stockRegisters, { startDate: appliedStart, endDate: appliedEnd, light: true });
  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-end justify-between gap-3"><h1 className="text-2xl font-bold">{tr("Transaction Quantity")}</h1><DateRange startDate={start} endDate={end} onStart={setStart} onEnd={setEnd} onApply={() => { setAppliedStart(start); setAppliedEnd(end); }} /></div>
      {!data ? loading : (
        <>
          <ReportTable title={tr("Muhtasari kwa bidhaa")} sumCols={[]} pageSize={200} rows={data.products.filter((p) => p.qtyIn || p.qtyOut || p.qtyBefore).map((p) => ({ Code: p.itemCode, Bidhaa: p.name, "Mwanzo": p.qtyBefore, "Ingizo": p.qtyIn, "Matumizi": p.qtyOut, "Mwisho": p.qtyEnd }))} />
          <ReportTable title={tr("Stock movements")} pageSize={200} rows={data.movements.map((m) => ({ Tarehe: m.date, Code: m.itemCode, Bidhaa: m.productName, Aina: trValue(m.type), Reference: m.reference, Ingizo: m.qtyIn, Matumizi: m.qtyOut, Balance: m.balance }))} />
        </>
      )}
    </div>
  );
}

function HistoryScreen() {
  const [start, setStart] = useState("2000-01-01"); const [end, setEnd] = useState(today()); const [productId, setProductId] = useState("");
  const [appliedStart, setAppliedStart] = useState("2000-01-01"); const [appliedEnd, setAppliedEnd] = useState(today());
  const catalog = useQuery(api.inventory.stockCatalog, {}); // slim list for the picker only
  const p = useQuery(api.inventory.itemHistory, productId ? { productId: productId as Id<"products">, startDate: appliedStart, endDate: appliedEnd } : "skip"); // only this item's own movements
  const options = useMemo(() => (catalog?.products ?? []).filter((x) => !x.isMenuItem).map((x) => ({ value: String(x._id), label: `${x.name} (${x.itemCode})`, hint: x.itemCode })), [catalog]);
  const rows: Row[] = p ? [{ Tarehe: "—", Aina: tr("Salio la kuanzia"), Reference: "", Ingizo: 0, Matumizi: 0, Balance: p.qtyBefore }, ...p.rows.map((m) => ({ Tarehe: m.date, Aina: trValue(m.type), Reference: m.reference, Ingizo: m.qtyIn, Matumizi: m.qtyOut, Balance: m.balance }))] : [];
  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-end justify-between gap-3"><h1 className="text-2xl font-bold">{tr("Item History")}</h1><DateRange startDate={start} endDate={end} onStart={setStart} onEnd={setEnd} onApply={() => { setAppliedStart(start); setAppliedEnd(end); }} /></div>
      {!catalog ? loading : (
        <>
          <label className="grid max-w-md gap-1 text-sm">{tr("Bidhaa")}
            <SearchSelect value={productId} onChange={setProductId} placeholder={tr("Andika jina au code kutafuta bidhaa…")} options={options} />
          </label>
          {!productId && <p className="text-sm text-muted-foreground">{tr("Chagua bidhaa kuona historia yake kamili.")}</p>}
          {productId && p === undefined && loading}
          {p && <div className="grid gap-3 sm:grid-cols-3"><Stat label={tr("Stock iliyopo")} value={`${fmt(p.currentQty, 4)} ${p.unitName}`} /><Stat label={tr("Bei ya kuuzia")} value={p.sellingPrice} /><Stat label={tr("Cost")} value={p.cost} /></div>}
          {p && <ReportTable title={tr("Historia — {0}", [p.name])} rows={rows} pageSize={200} />}
        </>
      )}
    </div>
  );
}

function EarningsScreen() {
  const [start, setStart] = useState(monthStart()); const [end, setEnd] = useState(today());
  const [appliedStart, setAppliedStart] = useState(monthStart()); const [appliedEnd, setAppliedEnd] = useState(today());
  const data = useQuery(api.inventory.stockRegisters, { startDate: appliedStart, endDate: appliedEnd, light: true });
  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-end justify-between gap-3"><h1 className="text-2xl font-bold">{tr("Stock Earning Report")}</h1><DateRange startDate={start} endDate={end} onStart={setStart} onEnd={setEnd} onApply={() => { setAppliedStart(start); setAppliedEnd(end); }} /></div>
      {!data ? loading : <ReportTable title={tr("Faida kwa bidhaa")} sumCols={["Invoices", "Mauzo (bila tax)", "Cost ya mauzo", "Faida"]} note={tr("Mauzo huchukuliwa kutoka invoices zilizopostiwa (discount ya invoice imegawanywa kwenye mistari, tax haihesabiwi). Cost ni gharama iliyorekodiwa wakati wa kuuza.")}
        rows={data.earnings.map((e) => ({ Code: e.itemCode, Bidhaa: e.productName, "Qty iliyouzwa": e.qtySold, Invoices: e.invoices, "Mauzo (bila tax)": e.sales, "Cost ya mauzo": e.cost, Faida: e.profit, "Margin %": e.marginPct }))} />}
    </div>
  );
}

function TrackingScreen({ kind }: { kind: "expiry" | "serials" }) {
  const data = useQuery(api.inventory.stockRegisters, { light: true });
  if (!data) return loading;
  const list = data.products.filter((p) => p.isActive && (kind === "expiry" ? p.trackExpiry : p.trackSerialNumbers));
  return (
    <div className="space-y-5">
      <h1 className="text-2xl font-bold">{kind === "expiry" ? tr("Expired Date Report") : tr("Serial Number Report")}</h1>
      <ReportTable title={kind === "expiry" ? tr("Bidhaa zinazofuatiliwa expiry") : tr("Bidhaa zinazofuatiliwa serial number")}
        note={kind === "expiry" ? tr("Mfumo bado haurekodi tarehe za expiry kwa kila batch wakati wa kupokea au kuuza; ripoti hii inaorodhesha bidhaa zilizowekwa 'Track expiry' pamoja na stock iliyopo. Ripoti kamili ya expiry itahitaji kurekodi batch/expiry kwenye Purchase/GRN.") : tr("Mfumo bado haurekodi serial number kwa kila kipande; ripoti hii inaorodhesha bidhaa zilizowekwa 'Track serial numbers' pamoja na stock iliyopo.")}
        rows={list.map((p) => ({ Code: p.itemCode, Bidhaa: p.name, Group: p.groupName, Stock: p.currentQty, "Last Purchase": p.lastPurchaseDate || "—" }))} />
    </div>
  );
}

function BarcodesScreen() {
  const data = useQuery(api.inventory.stockCatalog, {});
  const [picked, setPicked] = useState<Record<string, boolean>>({});
  const [copies, setCopies] = useState("1");
  const [search, setSearch] = useState("");
  const [limit, setLimit] = useState(PAGE * 2);
  const deferredSearch = useDeferredValue(search);
  const labelsRef = useRef<HTMLDivElement>(null);
  const active = useMemo(() => (data?.products ?? []).filter((p) => p.isActive).map((p) => ({ p, hay: `${p.name} ${p.itemCode} ${p.barcode}`.toLowerCase() })), [data]);
  const matched = useMemo(() => { const words = searchWords(deferredSearch); return active.filter(({ hay }) => words.every((w) => hay.includes(w))).map((x) => x.p); }, [active, deferredSearch]);
  if (!data) return loading;
  const chosen = active.filter(({ p }) => picked[p._id]).map((x) => x.p);
  const labels = chosen.flatMap((p) => Array.from({ length: Math.max(1, Math.floor(num(copies))) }, (_, i) => ({ p, i })));
  const visible = matched.slice(0, limit);
  return (
    <div className="space-y-5">
      <h1 className="text-2xl font-bold print:hidden">{tr("Print Stock Barcodes")}</h1>
      <section className="space-y-3 rounded-xl border p-4 print:hidden">
        <div className="flex flex-wrap items-end gap-3">
          <label className="grid gap-1 text-xs">{tr("Nakala kwa kila bidhaa")}<Input className="w-28" type="number" min="1" value={copies} onChange={(e) => setCopies(e.target.value)} /></label>
          <Input className="w-64" placeholder={tr("Tafuta jina, code au barcode…")} value={search} onChange={(e) => { setSearch(e.target.value); setLimit(PAGE * 2); }} />
          <Button variant="outline" onClick={() => setPicked(Object.fromEntries(matched.map((p) => [p._id, true])))}>{tr("Chagua zote")}</Button>
          <Button variant="outline" onClick={() => setPicked({})}>{tr("Ondoa zote")}</Button>
          <Button disabled={!chosen.length} onClick={() => printElement(labelsRef.current, "A4")}>{tr("Print labels (")}{labels.length})</Button>
        </div>
        <div className="grid max-h-72 gap-1 overflow-y-auto sm:grid-cols-2 lg:grid-cols-3">
          {visible.map((p) => (
            <label key={p._id} className="flex items-center gap-2 text-sm"><input type="checkbox" checked={!!picked[p._id]} onChange={(e) => setPicked((o) => ({ ...o, [p._id]: e.target.checked }))} />{p.name} <span className="text-muted-foreground">({p.barcode || p.itemCode})</span></label>
          ))}
        </div>
        {matched.length > visible.length && (
          <div className="flex flex-wrap items-center gap-2 text-sm">
            <span className="text-muted-foreground">{tr("Zinaonyeshwa {0} kati ya {1}. Tumia kutafuta / group kupunguza.", [visible.length, matched.length])}</span>
            <Button type="button" variant="outline" size="sm" onClick={() => setLimit((n) => n + PAGE * 2)}>{tr("Onyesha zaidi")}</Button>
          </div>
        )}
        <p className="text-xs text-muted-foreground">{tr("Label inaonyesha jina, bei na namba ya barcode (au item code kama barcode haijawekwa). Kuchapa mistari ya barcode (bars) kunahitaji barcode font au maktaba ya barcode kwenye printer yako.")}</p>
      </section>
      <div ref={labelsRef} className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-4 print:grid-cols-3">
        {labels.map(({ p, i }) => (
          <div key={`${p._id}-${i}`} className="break-inside-avoid rounded-md border p-3 text-center">
            <div className="text-sm font-semibold leading-tight">{p.name}</div>
            <div className="mt-1 font-mono text-lg tracking-widest">{p.barcode || p.itemCode}</div>
            <div className="text-sm">{fmt(p.sellingPrice)}</div>
          </div>
        ))}
      </div>
    </div>
  );
}

/* ───────────────────────── Router ───────────────────────── */

export default function StockWorkspace() {
  const navigate = useNavigate();
  const path = useLocation().pathname.split("/").filter(Boolean).slice(1).join("/");
  let screen;
  switch (path) {
    case "products": screen = <ProductsScreen />; break;
    case "adjustment": screen = <AdjustmentScreen />; break;
    case "groups": screen = <GroupsScreen />; break;
    case "item-quantity": screen = <QuantityScreen kind="item-quantity" />; break;
    case "transactions": screen = <TransactionsScreen />; break;
    case "reports/closing-stock": screen = <ClosingStockScreen />; break;
    case "item-history": screen = <HistoryScreen />; break;
    case "reports/quantity": screen = <QuantityScreen kind="quantity" />; break;
    case "reports/prices": screen = <QuantityScreen kind="prices" />; break;
    case "reports/earnings": screen = <EarningsScreen />; break;
    case "reports/stock-take": screen = <StockTakeScreen />; break;
    case "reports/stock-value": screen = <StockValueScreen />; break;
    case "reports/expiry": screen = <TrackingScreen kind="expiry" />; break;
    case "reports/serials": screen = <TrackingScreen kind="serials" />; break;
    case "barcodes": screen = <BarcodesScreen />; break;
    case "reports/reorder": screen = <QuantityScreen kind="reorder" />; break;
    case "reports/out-of-stock": screen = <QuantityScreen kind="out-of-stock" />; break;
    default: screen = <ProductsScreen />;
  }
  return (
    <div className="mx-auto max-w-7xl space-y-5 p-5">
      <Button variant="outline" className="print:hidden" onClick={() => navigate("/stock")}>{tr("← Stock")}</Button>
      {screen}
    </div>
  );
}