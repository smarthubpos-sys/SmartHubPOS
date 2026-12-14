import { memo, useCallback, useDeferredValue, useEffect, useMemo, useRef, useState } from "react";
import type { FunctionReturnType } from "convex/server";
import { useMutation, useQuery } from "convex/react";
import { toast } from "sonner";
import { Printer } from "lucide-react";
import { api } from "@/convex/_generated/api";
import type { Id } from "@/convex/_generated/dataModel";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { DateRange, ReportTable, Stat } from "@/pages/shared/report.tsx";
import { fmt, monthStart, num, round2, today } from "@/pages/shared/report-utils.ts";
import { errorText, tr } from "@/lib/i18n.ts";
import { printElement } from "@/lib/print-area.ts";
import { useStockRights } from "@/hooks/use-stock-rights.ts";

const selectClass = "h-10 rounded-md border bg-background px-3";
const PAGE = 100;
const loading = <div className="p-6 text-sm text-muted-foreground">{tr("Inapakia taarifa za stock…")}</div>;

type TakeProduct = FunctionReturnType<typeof api.inventory.stockTakeSheet>["products"][number];
type DayFigures = { later: number; inflow: number; sold: number };
/** "Mfumo" = the stock the system had on the chosen date (today's quantity minus what moved after that date). */
const sysQtyOf = (p: { currentQty: number }, day: DayFigures | undefined) => Math.round((p.currentQty - (day?.later ?? 0)) * 1e8) / 1e8;
const words = (q: string) => q.trim().toLowerCase().split(/\s+/).filter(Boolean);

/** One row of the counting sheet. memo: typing a count re-draws only that row, not the whole page. */
const TakeRow = memo(function TakeRow({ p, day, extra, raw, onCount }: { p: TakeProduct; day: DayFigures | undefined; extra: number; raw: string; onCount: (id: string, value: string) => void }) {
  const sys = Math.round((sysQtyOf(p, day) + extra) * 1e8) / 1e8; // extra: when a saved take is edited, what that take changed is put back first
  const net = day ? day.inflow - day.sold : 0;
  const has = raw !== "";
  const diff = has ? round2(num(raw) - sys) : 0;
  const value = round2(Math.abs(diff) * p.cost);
  return (
    <tr className="border-t">
      <td className="p-2 text-muted-foreground">{p.itemCode}</td>
      <td className="p-2 font-medium">{p.name}</td>
      <td className="p-2 text-muted-foreground">{p.groupName}</td>
      <td className="p-2 text-right tabular-nums">{fmt(sys - net, 4)}</td>
      <td className="p-2 text-right tabular-nums">{fmt(day?.inflow ?? 0, 4)}</td>
      <td className="p-2 text-right tabular-nums">{fmt(day?.sold ?? 0, 4)}</td>
      <td className="p-2 text-right tabular-nums">{fmt(sys, 4)} {p.unitName}</td>
      <td className="p-2 text-right"><Input className="ml-auto h-8 w-28 text-right print:border-b print:border-black" type="number" step="any" min="0" inputMode="decimal" value={raw} onChange={(e) => onCount(String(p._id), e.target.value)} aria-label={`${tr("Iliyohesabiwa")} ${p.name}`} /></td>
      <td className={`p-2 text-right tabular-nums ${has && diff < 0 ? "text-destructive" : has && diff > 0 ? "text-emerald-700" : ""}`}>{has ? `${diff > 0 ? "+" : ""}${fmt(diff, 4)}` : ""}</td>
      <td className={`p-2 text-right tabular-nums ${has && diff < 0 ? "text-destructive" : ""}`}>{has && diff !== 0 ? fmt(diff < 0 ? -value : value) : ""}</td>
    </tr>
  );
});

/* ───────────────────────── Stock Taking (active): count, compare, correct ───────────────────────── */

/**
 * Count the shelves, type what was counted next to the system quantity, see the difference and its value straight away,
 * then save: every product whose count differs is corrected (a normal Quantity Adjustment with its ledger entry), all under one stock-take number.
 * People without the stock permission only see the history below.
 */
export function StockTakeScreen() {
  const [start, setStart] = useState(monthStart());
  const [end, setEnd] = useState(today());
  const [appliedStart, setAppliedStart] = useState(monthStart());
  const [appliedEnd, setAppliedEnd] = useState(today());
  const data = useQuery(api.inventory.stockTakeSheet, { startDate: appliedStart, endDate: appliedEnd }); // light: products + groups + adjustments only (no invoices / movements / earnings)
  const rights = useStockRights();
  const stockTake = useMutation(api.inventory.stockTake);
  const [sell, setSell] = useState(false);
  const [sellTo, setSellTo] = useState<string[]>([]); // one or more people who share the shortage
  const staff = useQuery(api.inventory.sellableStaff, sell ? {} : "skip"); // the staff list is only needed once "Uza upungufu" is ticked
  const [counted, setCounted] = useState<Record<string, string>>({});
  const [group, setGroup] = useState("");
  const [search, setSearch] = useState("");
  const [onlyDiff, setOnlyDiff] = useState(false);
  const [date, setDate] = useState(today());
  const [title, setTitle] = useState(tr("Stock take"));
  const [busy, setBusy] = useState(false);
  const [limit, setLimit] = useState(PAGE); // thousands of rows with an input each make the page crawl: draw a page at a time
  const sheetRef = useRef<HTMLDivElement>(null);
  const day = useQuery(api.stockDaily.stockTakeDay, { date }); // light: only the movements from the chosen day onwards
  const dayRows = useMemo(() => new Map((day ?? []).map((r) => [r.productId, r])), [day]);
  // Editing a saved stock take: it is opened into the same counting sheet (same number, same date).
  const [editRef, setEditRef] = useState<string | null>(null);
  const [weights, setWeights] = useState<Record<string, string>>({}); // each chosen person's part of the shortage (1 = equal)
  const [staffFilter, setStaffFilter] = useState("");
  const [offset, setOffset] = useState(true); // take the value of the extra items off what is charged for the shortage
  const [byAmount, setByAmount] = useState(false); // type the money for each person instead of parts
  const [amounts, setAmounts] = useState<Record<string, string>>({});
  const takes = useQuery(api.inventory.stockTakeList, { startDate: appliedStart, endDate: appliedEnd });
  const detail = useQuery(api.inventory.stockTakeDetail, editRef ? { reference: editRef } : "skip");
  const editTake = useMutation(api.inventory.editStockTake);
  const loadedFor = useRef<string | null>(null);
  const restoreMap = useMemo(() => new Map((detail?.restore ?? []).map((r) => [String(r.productId), r.add])), [detail]);
  const extraOf = useCallback((id: string) => (editRef ? restoreMap.get(id) ?? 0 : 0), [editRef, restoreMap]);
  useEffect(() => {
    if (!editRef || !detail || detail.reference !== editRef || loadedFor.current === editRef) return;
    loadedFor.current = editRef;
    setDate(detail.date); setTitle(detail.reason);
    setCounted(Object.fromEntries(detail.lines.map((l) => [String(l.productId), String(l.counted)])));
    setSell(detail.shares.length > 0);
    setSellTo(detail.shares.map((x) => String(x.userId)));
    const lowest = Math.min(...detail.shares.map((x) => x.total).filter((t) => t > 0));
    setWeights(Object.fromEntries(detail.shares.map((x) => [String(x.userId), String(Number.isFinite(lowest) && x.total > 0 ? round2(x.total / lowest) : 1)])));
    setOffset(detail.offsetOverage || !detail.hasOverage);
    setByAmount(detail.shares.length > 1); // keeps exactly what each person was charged
    setAmounts(Object.fromEntries(detail.shares.map((x) => [String(x.userId), String(x.total)])));
  }, [editRef, detail]);

  const products = data?.products;
  const byId = useMemo(() => new Map((products ?? []).map((p) => [String(p._id), p])), [products]);
  const index = useMemo(() => (products ?? []).map((p) => ({ p, hay: `${p.name} ${p.itemCode} ${p.barcode}`.toLowerCase() })), [products]);
  const deferredSearch = useDeferredValue(search); // typing stays instant; the long list catches up a moment later
  const onCount = useCallback((id: string, value: string) => setCounted((o) => ({ ...o, [id]: value })), []);
  // Only what was actually counted is calculated: the sheet may hold thousands of products, a count only a few.
  const entered = useMemo(() => {
    const out: Array<{ p: TakeProduct; diff: number; value: number }> = [];
    for (const [id, raw] of Object.entries(counted)) {
      if (raw === "") continue;
      const p = byId.get(id);
      if (!p) continue;
      const diff = round2(num(raw) - Math.round((sysQtyOf(p, dayRows.get(id)) + extraOf(id)) * 1e8) / 1e8);
      out.push({ p, diff, value: round2(Math.abs(diff) * p.cost) });
    }
    return out;
  }, [counted, byId, dayRows, extraOf]);
  const different = entered.filter((l) => Math.abs(l.diff) > 1e-9);
  const matched = useMemo(() => { const w = words(deferredSearch); return index.filter(({ p, hay }) => (!group || p.groupId === group) && w.every((x) => hay.includes(x))).map((x) => x.p); }, [index, group, deferredSearch]);
  const diffIds = onlyDiff ? new Set(different.map((l) => String(l.p._id))) : null;
  const shown = diffIds ? matched.filter((p) => diffIds.has(String(p._id))) : matched;

  if (!data || !rights.ready || !day) return loading;

  const visible = shown.slice(0, limit);
  const shortage = round2(different.filter((l) => l.diff < 0).reduce((n, l) => n + l.value, 0));
  const overage = round2(different.filter((l) => l.diff > 0).reduce((n, l) => n + l.value, 0));
  const sellValue = round2(different.filter((l) => l.diff < 0).reduce((n, l) => n + Math.abs(l.diff) * l.p.sellingPrice, 0));
  const hasShortage = different.some((l) => l.diff < 0);
  const sellOver = round2(different.filter((l) => l.diff > 0).reduce((n, l) => n + l.diff * Math.max(0, l.p.sellingPrice), 0));
  const offsetValue = offset ? Math.min(sellValue, sellOver) : 0;
  const charge = round2(sellValue - offsetValue); // the money actually charged
  const covered = hasShortage && offsetValue > 0 && charge <= 0; // the extra items cover the whole shortage
  const useAmounts = byAmount && sellTo.length > 1;
  const typedTotal = round2(sellTo.reduce((n, id) => n + (num(amounts[id] ?? "") || 0), 0));
  const fillEqual = () => { const each = Math.floor(charge / sellTo.length); setAmounts(Object.fromEntries(sellTo.map((id, i) => [id, String(i === sellTo.length - 1 ? round2(charge - each * i) : each)]))); };
  const invalid = entered.some((l) => !(num(counted[l.p._id]) >= 0));
  const totalWeight = sellTo.reduce((n, id) => n + (num(weights[id] ?? "1") || 0), 0);
  const startEdit = (reference: string) => { loadedFor.current = null; setCounted({}); setEditRef(reference); window.scrollTo({ top: 0, behavior: "smooth" }); };
  const cancelEdit = () => { loadedFor.current = null; setEditRef(null); setCounted({}); setSell(false); setSellTo([]); setWeights({}); setAmounts({}); setByAmount(false); setOffset(true); setTitle(tr("Stock take")); setDate(today()); };

  const submit = async () => {
    if (!entered.length) { toast.error(tr("Weka angalau bidhaa moja uliyohesabu.")); return; }
    if (invalid) { toast.error(tr("Kuna kiasi kisicho sahihi; kiasi lazima kiwe sifuri au zaidi.")); return; }
    if (!title.trim()) { toast.error(tr("Weka jina au sababu ya stock take.")); return; }
    if (!different.length) { toast.info(tr("Hakuna tofauti: stock yote iliyohesabiwa inalingana na mfumo.")); return; }
    const picked = sellTo.map((id) => ({ id, name: staff?.find((u) => u._id === id)?.name ?? "", weight: num(weights[id] ?? "1"), amount: num(amounts[id] ?? "") }));
    const sellName = picked.map((x) => x.name).filter(Boolean).join(", ");
    if (sell && !covered && picked.length === 0) { toast.error(tr("Chagua mtumiaji atakayeuziwa upungufu.")); return; }
    if (sell && !covered && !useAmounts && picked.some((x) => !(x.weight > 0))) { toast.error(tr("Sehemu ya kila mtu lazima iwe zaidi ya sifuri.")); return; }
    if (sell && !hasShortage) { toast.error(tr("Hakuna upungufu wa kuuza: hakuna bidhaa iliyohesabiwa chini ya kiasi cha mfumo.")); return; }
    if (sell && !covered && useAmounts && (picked.some((x) => !(x.amount > 0)) || Math.abs(typedTotal - charge) >= 1)) { toast.error(tr("Weka kiasi cha kila mtu; jumla iwe sawa na {0}.", [fmt(charge)])); return; }
    const selling = sell && !covered;
    const baseConfirm = selling
      ? (picked.length > 1
        ? tr("Bidhaa {0} zitarekebishwa (upungufu {1}, ziada {2}). Upungufu wa {3} utagawiwa kwa watu {4} ({5}) kwa bei ya kuuzia; kila mmoja ataingiziwa deni lake. Hatua hii haiwezi kutenguliwa. Endelea?", [different.length, fmt(shortage), fmt(overage), fmt(charge), picked.length, sellName])
        : tr("Bidhaa {0} zitarekebishwa (upungufu {1}, ziada {2}). Upungufu wa {3} utauzwa kwa {4} kwa bei ya kuuzia; deni litaingia kwenye akaunti yake. Hatua hii haiwezi kutenguliwa. Endelea?", [different.length, fmt(shortage), fmt(overage), fmt(charge), sellName]))
      : tr("Bidhaa {0} zitarekebishwa (upungufu {1}, ziada {2}). Hatua hii haiwezi kutenguliwa. Endelea?", [different.length, fmt(shortage), fmt(overage)]);
    const confirmText = editRef ? `${tr("Unahariri stock take {0}. Hesabu ya zamani itabatilishwa na hii mpya kuwekwa; oda za upungufu zilizopita zitarudishwa na kutengenezwa upya.", [editRef])} ${baseConfirm}` : baseConfirm;
    if (!window.confirm(confirmText)) return;
    setBusy(true);
    try {
      const payload = { adjustmentDate: date, reason: title.trim(), lines: entered.map((l) => ({ productId: l.p._id as Id<"products">, counted: num(counted[l.p._id]) })), ...(sell && picked.length ? { offsetOverage: offset, sellShortageSplit: picked.map((x) => ({ userId: x.id as Id<"users">, ...(useAmounts ? { amount: x.amount } : { weight: x.weight }) })) } : {}) };
      const r = editRef ? await editTake({ reference: editRef, ...payload }) : await stockTake(payload);
      toast.success(tr("Stock take {0} imehifadhiwa: bidhaa {1} zimerekebishwa.", [r.reference, r.adjusted]));
      if (r.sales.length > 1) toast.success(tr("Upungufu umegawiwa kwa watu {0}: {1}. Jumla {2}.", [r.sales.length, r.sales.map((x) => `${x.name} ${fmt(x.total)}`).join(", "), fmt(r.soldTotal)]));
      else if (r.soldInvoiceNo) toast.success(tr("Upungufu umeuzwa: {0}, jumla {1}, kwa {2}.", [r.soldInvoiceNo, fmt(r.soldTotal), sellName]));
      setCounted({}); setSell(false); setSellTo([]); setWeights({}); setAmounts({}); setByAmount(false); setOffset(true);
      if (editRef) { loadedFor.current = null; setEditRef(null); setTitle(tr("Stock take")); setDate(today()); }
    } catch (e) { toast.error(errorText(e, "Imeshindikana kuhifadhi stock take.")); }
    finally { setBusy(false); }
  };

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <h1 className="text-2xl font-bold">{tr("Stock Taking Report")}</h1>
      </div>

      {rights.canAdjust ? (
        <section className="space-y-4 rounded-xl border p-4">
          <div>
            <h2 className="font-semibold">{editRef ? tr("Unahariri stock take {0}", [editRef]) : tr("Anza hesabu mpya ya stock (Stock Take)")}</h2>
            {editRef && <p className="text-xs text-amber-700">{tr("Tarehe haibadilishwi wakati wa kuhariri. Kama tarehe ni potofu, anza stock take mpya.")}</p>}
            <p className="text-xs text-muted-foreground">{tr("Andika kiasi ulichohesabu kwa kila bidhaa. Bidhaa usiyoandika kiasi haibadilishwi. Mfumo unaonyesha tofauti na thamani yake papo hapo.")}</p>
          </div>
          <div className="flex flex-wrap items-end gap-3 print:hidden">
            <label className="grid gap-1 text-xs">{tr("Jina / sababu ya stock take")}<Input className="w-64" value={title} onChange={(e) => setTitle(e.target.value)} /></label>
            <label className="grid gap-1 text-xs">{tr("Tarehe")}<Input type="date" value={date} max={today()} disabled={!!editRef} onChange={(e) => e.target.value && setDate(e.target.value)} /></label>
            <Button type="button" variant="outline" size="sm" disabled={!!editRef} onClick={() => setDate(new Date(Date.parse(`${today()}T00:00:00Z`) - 86400000).toISOString().slice(0, 10))}>{tr("Jana")}</Button>
            <Button type="button" variant="outline" size="sm" disabled={!!editRef} onClick={() => setDate(today())}>{tr("Leo")}</Button>
            <label className="grid gap-1 text-xs">{tr("Group")}
              <select className={selectClass} value={group} onChange={(e) => { setGroup(e.target.value); setLimit(PAGE); }}><option value="">{tr("Zote")}</option>{data.groups.map((g) => <option key={g._id} value={g._id}>{g.name}</option>)}</select>
            </label>
            <label className="grid gap-1 text-xs">{tr("Tafuta bidhaa")}<Input className="w-48" value={search} onChange={(e) => { setSearch(e.target.value); setLimit(PAGE); }} placeholder={tr("jina / code / barcode")} /></label>
            <label className="flex items-center gap-2 pb-2 text-sm"><input type="checkbox" checked={onlyDiff} onChange={(e) => setOnlyDiff(e.target.checked)} />{tr("Zenye tofauti tu")}</label>
          </div>
          <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
            <Stat label={tr("Bidhaa zilizohesabiwa")} value={`${entered.length} / ${data.products.length}`} />
            <Stat label={tr("Zenye tofauti")} value={different.length} />
            <Stat label={tr("Thamani ya upungufu")} value={shortage} />
            <Stat label={tr("Thamani ya ziada")} value={overage} />
            {overage > 0 && shortage > 0 && <Stat label={tr("Upungufu baada ya kutoa ziada")} value={round2(Math.max(0, shortage - overage))} />}
          </div>
          <div className="flex flex-wrap gap-2 print:hidden">
            <Button variant="outline" size="sm" onClick={() => setCounted((o) => ({ ...o, ...Object.fromEntries(shown.filter((p) => (o[p._id] ?? "") === "").map((p) => [p._id, String(Math.round((sysQtyOf(p, dayRows.get(String(p._id))) + extraOf(String(p._id))) * 1e8) / 1e8)])) }))}>{tr("Jaza kiasi cha mfumo kwa zilizobaki")}</Button>
            <Button variant="outline" size="sm" onClick={() => setCounted({})}>{tr("Futa hesabu zote")}</Button>
            <Button variant="outline" size="sm" onClick={() => { setLimit(Infinity); window.setTimeout(() => { printElement(sheetRef.current, "A4"); setLimit(PAGE); }, 150); }}><Printer className="mr-1 h-4 w-4" />{tr("Chapisha karatasi ya kuhesabia")}</Button>
            <Button size="sm" disabled={busy || !entered.length} onClick={() => void submit()}>{busy ? tr("Inahifadhi…") : editRef ? tr("Hifadhi mabadiliko") : tr("Hifadhi Stock Take")}</Button>
            {editRef && <Button size="sm" variant="ghost" disabled={busy} onClick={cancelEdit}>{tr("Acha kuhariri")}</Button>}
          </div>
          <div ref={sheetRef} className="max-h-[32rem] overflow-auto rounded-md border">
            <div className="hidden border-b p-2 text-sm font-semibold print:block">{title} — {date}</div>
            <table className="w-full text-left text-sm">
              <thead className="sticky top-0 bg-muted/60"><tr>{[tr("Code"), tr("Bidhaa"), tr("Group"), tr("Mwanzo"), tr("Imeingia"), tr("Mauzo"), tr("Mfumo"), tr("Iliyohesabiwa"), tr("Tofauti"), tr("Thamani ya tofauti")].map((h, i) => <th key={h} className={`p-2 font-semibold ${i >= 3 ? "text-right" : ""}`}>{h}</th>)}</tr></thead>
              <tbody>
                {shown.length === 0 && <tr><td colSpan={10} className="p-3 text-muted-foreground">{tr("Hakuna bidhaa inayolingana.")}</td></tr>}
                {visible.map((p) => <TakeRow key={p._id} p={p} day={dayRows.get(String(p._id))} extra={extraOf(String(p._id))} raw={counted[p._id] ?? ""} onCount={onCount} />)}
              </tbody>
            </table>
          </div>
          {shown.length > visible.length && (
            <div className="flex flex-wrap items-center gap-2 text-sm print:hidden">
              <span className="text-muted-foreground">{tr("Zinaonyeshwa {0} kati ya {1}. Tumia kutafuta / group kupunguza.", [visible.length, shown.length])}</span>
              <Button type="button" variant="outline" size="sm" onClick={() => setLimit((n) => n + PAGE)}>{tr("Onyesha zaidi")}</Button>
              <Button type="button" variant="outline" size="sm" onClick={() => setLimit(Infinity)}>{tr("Onyesha zote")}</Button>
            </div>
          )}
          <div className="space-y-3 rounded-lg border bg-muted/30 p-3 print:hidden">
            <label className="flex items-center gap-2 text-sm font-medium"><input type="checkbox" checked={sell} onChange={(e) => setSell(e.target.checked)} />{tr("Uza upungufu (bei ya kuuzia)")}</label>
            <p className="text-xs text-muted-foreground">{tr("Bidhaa zenye upungufu zinauzwa kwa mtumiaji utakayemchagua, kwa bei ya kuuzia. Deni linaingia kwenye akaunti yake; cashier analipokea kupitia \"Pokea fedha za wahudumu\". Ziada haiuzwi: inaongezwa kwenye stock.")}</p>
            {sell && (
              <div className="space-y-3">
                <label className="flex items-center gap-2 text-sm"><input type="checkbox" checked={offset} onChange={(e) => setOffset(e.target.checked)} />{tr("Punguza upungufu kwa thamani ya vilivyozidi")}</label>
                <p className="text-sm tabular-nums">{tr("Upungufu")}: {fmt(sellValue)} − {tr("Vilivyozidi")}: {fmt(offsetValue)} = <b>{tr("Deni")}: {fmt(charge)}</b></p>
                {covered && <p className="text-sm text-emerald-700">{tr("Vilivyozidi vinafidia upungufu wote: hakuna mtu atakayedaiwa.")}</p>}
                {sellTo.length > 1 && !covered && (
                  <div className="flex flex-wrap gap-2">
                    <Button type="button" size="sm" variant={byAmount ? "outline" : "default"} onClick={() => setByAmount(false)}>{tr("Gawanya kwa sehemu")}</Button>
                    <Button type="button" size="sm" variant={byAmount ? "default" : "outline"} onClick={() => setByAmount(true)}>{tr("Andika kiasi cha kila mtu")}</Button>
                  </div>
                )}
                <p className="text-xs text-muted-foreground">{tr("Chagua mtu mmoja au zaidi. Ukichagua zaidi ya mmoja, upungufu unagawiwa kwa sehemu zao (1 kila mmoja = sawa kwa sawa); bidhaa zenye idadi kamili zinagawiwa kwa vipande kamili.")}</p>
                {(staff ?? []).length > 8 && <Input className="w-64" value={staffFilter} onChange={(e) => setStaffFilter(e.target.value)} placeholder={tr("Tafuta mtumiaji")} />}
                <div className="grid max-h-56 gap-1 overflow-auto rounded-md border bg-background p-2 sm:grid-cols-2">
                  {(staff ?? []).filter((u) => sellTo.includes(u._id) || `${u.name} ${u.role}`.toLowerCase().includes(staffFilter.trim().toLowerCase())).map((u) => {
                    const on = sellTo.includes(u._id);
                    const w = num(weights[u._id] ?? "1");
                    return (
                      <div key={u._id} className="flex items-center justify-between gap-2 rounded px-2 py-1 hover:bg-muted/50">
                        <label className="flex min-w-0 items-center gap-2 text-sm"><input type="checkbox" checked={on} onChange={(e) => setSellTo((o) => (e.target.checked ? [...o, u._id] : o.filter((x) => x !== u._id)))} /><span className="truncate">{u.name}{u.role ? ` (${u.role})` : ""}</span></label>
                        {on && useAmounts && <Input className="h-7 w-28 shrink-0 text-right" type="number" min="0" step="any" inputMode="decimal" placeholder={tr("Kiasi")} value={amounts[u._id] ?? ""} onChange={(e) => setAmounts((o) => ({ ...o, [u._id]: e.target.value }))} aria-label={`${tr("Kiasi")} ${u.name}`} />}
                        {on && !useAmounts && sellTo.length > 1 && (
                          <span className="flex shrink-0 items-center gap-1 text-xs">
                            <Input className="h-7 w-16 text-right" type="number" min="0" step="any" inputMode="decimal" value={weights[u._id] ?? "1"} onChange={(e) => setWeights((o) => ({ ...o, [u._id]: e.target.value }))} aria-label={`${tr("Sehemu")} ${u.name}`} />
                            <span className="w-24 text-right tabular-nums text-muted-foreground">{totalWeight > 0 && w > 0 ? fmt(round2((charge * w) / totalWeight)) : ""}</span>
                          </span>
                        )}
                      </div>
                    );
                  })}
                </div>
                <div className="flex flex-wrap items-center gap-3 text-sm">
                  <span>{tr("Thamani ya upungufu kwa bei ya kuuzia")}: <span className="font-semibold tabular-nums">{fmt(sellValue)}</span></span>
                  {sellTo.length > 1 && <span className="text-muted-foreground">{tr("Watu waliochaguliwa")}: {sellTo.length}</span>}
                  {sellTo.length > 1 && <Button type="button" variant="outline" size="sm" onClick={() => (useAmounts ? fillEqual() : setWeights({}))}>{tr("Gawanya sawa kwa sawa")}</Button>}
                  {useAmounts && !covered && <span className={`tabular-nums ${Math.abs(typedTotal - charge) >= 1 ? "text-destructive" : "text-emerald-700"}`}>{tr("Imegawiwa")}: {fmt(typedTotal)} · {tr("Imebaki")}: {fmt(round2(charge - typedTotal))}</span>}
                </div>
              </div>
            )}
          </div>
        </section>
      ) : (
        <p className="rounded-xl border border-amber-500/40 bg-amber-500/10 p-4 text-sm">{tr("Huna ruhusa ya kubadili stock, kwa hiyo unaona historia ya stock take tu. Muombe Super Admin akupe ruhusa hii ili uweze kuhesabu.")}</p>
      )}

      <div className="flex flex-wrap items-end justify-between gap-3"><h2 className="text-lg font-semibold">{tr("Historia ya stock take")}</h2><DateRange startDate={start} endDate={end} onStart={setStart} onEnd={setEnd} onApply={() => { setAppliedStart(start); setAppliedEnd(end); }} /></div>
      {(takes ?? []).length > 0 && (
        <div className="overflow-auto rounded-xl border">
          <div className="border-b bg-muted/40 p-2 text-sm font-semibold">{tr("Stock take zilizohifadhiwa")}</div>
          <table className="w-full text-left text-sm">
            <thead className="bg-muted/60"><tr>{[tr("Tarehe"), tr("Stock take"), tr("Jina / sababu ya stock take"), tr("Bidhaa zilizorekebishwa"), tr("Upungufu umeuzwa kwa"), ""].map((h, i) => <th key={i} className="p-2">{h}</th>)}</tr></thead>
            <tbody>
              {(takes ?? []).map((t) => (
                <tr key={t.reference} className="border-t">
                  <td className="p-2">{t.date}</td>
                  <td className="p-2 font-mono text-xs">{t.reference}</td>
                  <td className="p-2">{t.reason}</td>
                  <td className="p-2 tabular-nums">{t.adjusted}</td>
                  <td className="p-2">{t.soldTo.length ? t.soldTo.map((x) => `${x.name} (${fmt(x.total)})`).join(", ") : "—"}</td>
                  <td className="p-2 text-right print:hidden">
                    {rights.canAdjust && <Button size="sm" variant="outline" disabled={t.locked || editRef === t.reference} title={t.locked ? tr("Cashier ameshapokea pesa za upungufu huu: rudisha malipo kwanza ili uhariri.") : undefined} onClick={() => startEdit(t.reference)}>{tr("Hariri")}</Button>}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      <ReportTable title={tr("Hesabu (count) dhidi ya mfumo")} sumCols={[tr("Tofauti"), tr("Thamani ya tofauti")]} note={tr("Kila stock take na kila Quantity Adjustment inaonekana hapa: 'Mfumo' ni idadi kabla ya kurekebisha na 'Iliyohesabiwa' ni idadi mpya. Stock take moja ina namba moja (ST-…).")}
        rows={data.adjustments.map((x) => ({ Tarehe: x.date, "Stock take": x.reference || "—", Code: x.itemCode, Bidhaa: x.productName, Mfumo: x.qtyBefore, Iliyohesabiwa: x.counted, Tofauti: x.difference, "Thamani ya tofauti": round2(x.difference * x.cost), Sababu: x.reason }))} />
    </div>
  );
}

/* ───────────────────────── Stock Value Report ───────────────────────── */

export function StockValueScreen() {
  const data = useQuery(api.inventory.stockRegisters, { light: true });
  const [group, setGroup] = useState("");
  const [withStock, setWithStock] = useState(true);
  if (!data) return loading;
  const list = data.products.filter((p) => p.isActive && !p.isMenuItem && (!group || p.groupId === group) && (!withStock || p.currentQty > 0)).sort((a, b) => b.stockValue - a.stockValue);
  const cost = round2(list.reduce((n, p) => n + p.stockValue, 0));
  const retail = round2(list.reduce((n, p) => n + p.retailValue, 0));
  const byGroup = new Map<string, { name: string; items: number; cost: number; retail: number }>();
  for (const p of list) { const g = byGroup.get(p.groupName) ?? { name: p.groupName, items: 0, cost: 0, retail: 0 }; g.items += 1; g.cost = round2(g.cost + p.stockValue); g.retail = round2(g.retail + p.retailValue); byGroup.set(p.groupName, g); }
  const share = (n: number) => (cost > 0 ? round2((n / cost) * 100) : 0);
  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <h1 className="text-2xl font-bold">{tr("Stock Value Report")}</h1>
        <div className="flex flex-wrap items-end gap-3 print:hidden">
          <label className="grid gap-1 text-xs">{tr("Group")}
            <select className={selectClass} value={group} onChange={(e) => setGroup(e.target.value)}><option value="">{tr("Zote")}</option>{data.groups.map((g) => <option key={g._id} value={g._id}>{g.name}</option>)}</select>
          </label>
          <label className="flex items-center gap-2 pb-2 text-sm"><input type="checkbox" checked={withStock} onChange={(e) => setWithStock(e.target.checked)} />{tr("Zenye stock tu")}</label>
        </div>
      </div>
      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
        <Stat label={tr("Thamani ya stock (cost)")} value={cost} />
        <Stat label={tr("Thamani ya kuuza (bei)")} value={retail} />
        <Stat label={tr("Faida inayotarajiwa")} value={round2(retail - cost)} />
        <Stat label={tr("Bidhaa zenye stock")} value={list.length} />
      </div>
      <ReportTable title={tr("Thamani kwa group")} sumCols={[tr("Bidhaa"), tr("Thamani (cost)"), tr("Thamani (bei)")]}
        rows={[...byGroup.values()].sort((a, b) => b.cost - a.cost).map((g) => ({ Group: g.name, Bidhaa: g.items, "Thamani (cost)": g.cost, "Thamani (bei)": g.retail, "% ya jumla": share(g.cost) }))} />
      <ReportTable title={tr("Thamani ya stock kwa bidhaa")} pageSize={200} sumCols={[tr("Thamani (cost)"), tr("Thamani (bei)"), tr("Faida inayotarajiwa")]}
        note={tr("Thamani ya cost inatumia gharama ya mwisho (Last Cost) ya kila bidhaa; thamani ya bei inatumia bei ya kuuzia. Bidhaa zimepangwa kuanzia yenye thamani kubwa.")}
        rows={list.map((p) => ({ Code: p.itemCode, Bidhaa: p.name, Group: p.groupName, Unit: p.unitName, Stock: p.currentQty, Cost: p.cost, "Thamani (cost)": p.stockValue, "Bei ya kuuzia": p.sellingPrice, "Thamani (bei)": p.retailValue, "Faida inayotarajiwa": round2(p.retailValue - p.stockValue), "% ya jumla": share(p.stockValue) }))} />
    </div>
  );
}
