import { useRef, useState } from "react";
import ExcelJS from "exceljs";
import { useAction, useQuery } from "convex/react";
import { toast } from "sonner";
import { api } from "@/convex/_generated/api";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { errorText, getLang, tr, trMessage } from "@/lib/i18n.ts";
import { printElement, readPaper, type Paper } from "@/lib/print-area.ts";

import { safeCell } from "@/lib/safe-cell.ts";
import { daysAgo, fmt, monthStart, num, round2, today, type Row } from "./report-utils.ts";

function downloadCsv(name: string, rows: Row[]) {
  if (!rows.length) return;
  const cols = Object.keys(rows[0]);
  const esc = (v: string | number) => `"${String(v).replace(/"/g, '""')}"`;
  const csv = [cols.map((c) => esc(tr(c))).join(","), ...rows.map((r) => cols.map((c) => esc(safeCell(r[c] ?? ""))).join(","))].join("\r\n");
  const url = URL.createObjectURL(new Blob(["\uFEFF" + csv], { type: "text/csv;charset=utf-8" }));
  const a = document.createElement("a");
  a.href = url; a.download = `${name.replace(/\s+/g, "-").toLowerCase()}-${today()}.csv`; a.click();
  URL.revokeObjectURL(url);
}

type Range = { start: string; end: string };

/**
 * Same date bar for every report: one day or a period, quick buttons (today, yesterday, last 7 days, this month) and a View button.
 * `onApply` receives the range to load, so a quick button loads at once without waiting for the parent state to update.
 */
export function DateRange({ startDate, endDate, onStart, onEnd, onApply, busy = false }: { startDate: string; endDate: string; onStart: (v: string) => void; onEnd: (v: string) => void; onApply?: (range?: Range) => void; busy?: boolean }) {
  const [single, setSingle] = useState(startDate === endDate);
  const valid = !!startDate && !!endDate && startDate <= endDate;
  const pick = (start: string, end: string) => { setSingle(start === end); onStart(start); onEnd(end); onApply?.({ start, end }); };
  const t = today();
  const presets: Array<[string, string, string]> = [[tr("Leo"), t, t], [tr("Jana"), daysAgo(1), daysAgo(1)], [tr("Siku 7"), daysAgo(6), t], [tr("Mwezi huu"), monthStart(), t]];
  return (
    <div className="flex flex-wrap items-end gap-2 rounded-xl border bg-card p-3 print:hidden">
      <label className="grid gap-1 text-xs">{single ? tr("Tarehe") : tr("Kuanzia")}
        <Input type="date" value={startDate} max={t} onChange={(e) => { onStart(e.target.value); if (single) onEnd(e.target.value); }} />
      </label>
      {!single && <label className="grid gap-1 text-xs">{tr("Mpaka")}<Input type="date" value={endDate} max={t} min={startDate} onChange={(e) => onEnd(e.target.value)} /></label>}
      <label className="flex h-10 items-center gap-2 text-xs"><input type="checkbox" className="h-4 w-4 accent-primary" checked={single} onChange={(e) => { setSingle(e.target.checked); if (e.target.checked) onEnd(startDate); }} />{tr("Siku moja")}</label>
      {onApply && <Button type="button" disabled={busy || !valid} onClick={() => onApply({ start: startDate, end: endDate })}>{busy ? tr("Inatafuta…") : tr("View Report")}</Button>}
      <div className="flex flex-wrap gap-1">{presets.map(([label, a, b]) => <Button key={label} type="button" size="sm" variant="outline" onClick={() => pick(a, b)}>{label}</Button>)}</div>
    </div>
  );
}

export function Stat({ label, value }: { label: string; value: string | number }) {
  return (
    <div className="min-w-0 overflow-hidden rounded-xl border p-4">
      <div className="break-words text-sm text-muted-foreground">{label}</div>
      <div className="mt-1 break-words text-xl font-bold">{typeof value === "number" ? fmt(value) : value}</div>
    </div>
  );
}

async function downloadExcel(name: string, rows: Row[], sumCols: string[]) {
  if (!rows.length) return;
  const workbook = new ExcelJS.Workbook();
  workbook.creator = "SmartHubPOS";
  const sheet = workbook.addWorksheet(tr(name).replace(/[:\\/?*[\]]/g, " ").trim().slice(0, 31) || "Report");
  const cols = Object.keys(rows[0]);
  sheet.addRow(cols.map((c) => tr(c)));
  for (const row of rows) sheet.addRow(cols.map((c) => safeCell(row[c] ?? "")));
  if (sumCols.length) {
    const total = sheet.addRow(cols.map((c, i) => sumCols.includes(c) || sumCols.includes(tr(c))
      ? rows.reduce((n, r) => n + num(r[c]), 0) : i === 0 ? tr("JUMLA") : ""));
    total.font = { bold: true };
  }
  sheet.views = [{ state: "frozen", ySplit: 1 }];
  sheet.autoFilter = { from: { row: 1, column: 1 }, to: { row: Math.max(1, rows.length + 1), column: cols.length } };
  sheet.getRow(1).font = { bold: true, color: { argb: "FFFFFFFF" } };
  sheet.getRow(1).fill = { type: "pattern", pattern: "solid", fgColor: { argb: "FF1E3A5F" } };
  cols.forEach((key, index) => {
    const lengths = [tr(key).length, ...rows.map((row) => String(row[key] ?? "").length)];
    sheet.getColumn(index + 1).width = Math.min(32, Math.max(12, ...lengths.map((n) => n + 2)));
  });
  const buffer = await workbook.xlsx.writeBuffer();
  const bytes = new Uint8Array(buffer);
  const blob = new Blob([bytes.buffer as ArrayBuffer], { type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a"); a.href = url; a.download = `${name.replace(/\s+/g, "-").toLowerCase()}-${today()}.xlsx`; a.click();
  URL.revokeObjectURL(url);
}

/** Report table with automatic number formatting, optional totals row, CSV export and print. */
export function ReportTable({ title: rawTitle, rows: rawRows, sumCols = [], note: rawNote, subtitle: rawSubtitle, onPrintRow, pageSize }: { title: string; rows: Row[]; sumCols?: string[]; note?: string; subtitle?: string; onPrintRow?: (row: Row, copies: number, paper: Paper) => void; pageSize?: number }) {
  // Everything shown, printed, exported or e-mailed is in the system language: titles, notes and text cells (statuses, payment methods, descriptions saved by the server).
  const title = tr(rawTitle), note = rawNote ? tr(rawNote) : rawNote, subtitle = rawSubtitle ? tr(rawSubtitle) : rawSubtitle;
  const rows: Row[] = rawRows.map((r) => Object.fromEntries(Object.entries(r).map(([k, v]) => [k, typeof v === "string" ? trMessage(v) : v])) as Row);
  const cols = Object.keys(rows[0] ?? {});
  const sendReport = useAction(api.reportEmails.sendReport);
  const [sending, setSending] = useState(false);
  const sectionRef = useRef<HTMLElement>(null);
  const [picked, setPicked] = useState<number | null>(null);
  const [copies, setCopies] = useState(1);
  const reportSettings = useQuery(api.maintenance.getSettings, {});
  const businessPaper = readPaper((reportSettings?.app?.hardware as { paperWidth?: string } | undefined)?.paperWidth);
  const [paperPick, setPaper] = useState<Paper | null>(null); // a choice made on this screen only; otherwise the business setting
  const paper: Paper = paperPick ?? businessPaper;
  const [limit, setLimit] = useState(pageSize ?? Infinity); // pageSize: draw this many rows at a time (thousands of rows freeze the page); totals, exports and printing still use every row
  const [viewOpen, setViewOpen] = useState(true); // the report is shown as soon as it is loaded; "Hide Report" only folds it away
  const emailReport = async () => {
    setSending(true);
    try {
      const result = await sendReport({ title, lang: getLang(), rows: rows.slice(0, 500).map((r) => Object.fromEntries(Object.entries(r).map(([k, v]) => [tr(k), v])) as Row) });
      toast.success(tr("Ripoti imetumwa kwa wapokeaji {0}.", [result.recipients]));
    } catch (error) {
      toast.error(errorText(error, "Imeshindikana kutuma ripoti kwa email."));
    } finally { setSending(false); }
  };
  // Row keys are written in Kiswahili but callers pass translated names, so match either form (otherwise totals vanish in English).
  const isSum = (c: string) => sumCols.includes(c) || sumCols.includes(tr(c));
  const totals: Row | null = rows.length && sumCols.length ? Object.fromEntries(cols.map((c, i) => [c, isSum(c) ? round2(rows.reduce((n, r) => n + num(r[c]), 0)) : i === 0 ? tr("JUMLA") : ""])) : null;
  const show = (v: string | number | undefined) => (typeof v === "number" ? fmt(v, 4) : String(v ?? ""));
  return (
    <section ref={sectionRef} className="overflow-hidden rounded-xl border">
      <div className="hidden border-b p-3 text-xs text-slate-600 print:block">{tr("Imechapishwa")}: {new Date().toLocaleString()}</div>
      <div className="flex flex-wrap items-center justify-between gap-2 border-b p-3">
        <div><div className="font-semibold">{title} <span className="text-sm font-normal text-muted-foreground">({rows.length})</span></div>{subtitle && <div className="text-xs text-muted-foreground">{subtitle}</div>}</div>
        <div className="flex flex-wrap items-center gap-2 print:hidden">
          {onPrintRow && (
            <>
              <select className="h-9 rounded-md border bg-background px-2 text-sm" value={paper} aria-label={tr("Aina ya printer")} onChange={(e) => { const v = e.target.value as Paper; setPaper(v); }}>
                <option value="80mm">80mm</option><option value="58mm">58mm</option><option value="A4">A4</option>
              </select>
              <label className="flex items-center gap-1 text-xs">{tr("Nakala")}
                <Input type="number" min={1} max={10} className="h-9 w-16" value={copies} onChange={(e) => setCopies(Math.min(10, Math.max(1, Math.floor(Number(e.target.value) || 1))))} />
              </label>
              <Button size="sm" disabled={picked === null || !rows[picked]} onClick={() => { if (picked !== null && rows[picked]) onPrintRow(rawRows[picked], copies, paper); }}>{tr("Chapisha item iliyochaguliwa")}</Button>
            </>
          )}
          <Button size="sm" variant="outline" onClick={() => setViewOpen((v) => !v)}>{viewOpen ? tr("Hide Report") : tr("Show Report")}</Button>
          {viewOpen && <>
            <Button size="sm" variant="outline" disabled={!rows.length} onClick={() => downloadCsv(title, rows)}>{tr("Export CSV")}</Button>
            <Button size="sm" variant="outline" disabled={!rows.length} onClick={() => void downloadExcel(title, rows, sumCols)}>{tr("Export Excel")}</Button>
            <Button size="sm" variant="outline" disabled={!rows.length || sending} onClick={() => void emailReport()}>{sending ? tr("Inatuma…") : tr("Tuma kwa Email")}</Button>
            <Button size="sm" variant="outline" disabled={!rows.length} onClick={() => { const go = () => printElement(sectionRef.current, "A4", { landscape: cols.length > 6 }); if (limit >= rows.length) go(); else { setLimit(Infinity); window.setTimeout(() => { go(); setLimit(pageSize ?? Infinity); }, 250); } }}>{tr("Print / PDF")}</Button>
          </>}
        </div>
      </div>
      {viewOpen && <>
      {note && <p className="border-b bg-muted/30 p-3 text-xs text-muted-foreground">{note}</p>}
      <div className="max-w-full overflow-x-auto">
        <table className="w-full min-w-full table-auto text-left text-sm">
          <thead><tr>{onPrintRow && <th className="w-10 bg-muted/50 p-3 print:hidden" aria-label={tr("Chagua")} />}{cols.map((c) => <th key={c} className={`bg-muted/50 p-3 align-bottom font-semibold ${rows.some((r) => typeof r[c] === "number") ? "text-right" : "text-left"} break-words`}>{tr(c)}</th>)}</tr></thead>
          <tbody>
            {rows.slice(0, limit).map((r, i) => (
              <tr key={i} onClick={onPrintRow ? () => setPicked(i) : undefined} className={`border-t ${onPrintRow ? "cursor-pointer" : ""} ${picked === i ? "bg-primary/10" : ""}`}>{onPrintRow && <td className="p-3 align-top print:hidden"><input type="radio" name="report-row" checked={picked === i} onChange={() => setPicked(i)} aria-label={tr("Chagua")} /></td>}{cols.map((c) => <td key={c} className={`max-w-xs p-3 align-top break-words ${typeof r[c] === "number" ? "text-right tabular-nums whitespace-nowrap" : "text-left"}`}>{show(r[c])}</td>)}</tr>
            ))}
            {totals && <tr className="border-t-2 bg-muted/40 font-semibold">{onPrintRow && <td className="print:hidden" />}{cols.map((c) => <td key={c} className={`p-3 align-top ${isSum(c) ? "text-right tabular-nums whitespace-nowrap" : "text-left"}`}>{show(totals[c])}</td>)}</tr>}
          </tbody>
        </table>
        {!rows.length && <p className="p-5 text-sm text-muted-foreground">{tr("Hakuna taarifa kwa kipindi/chaguo hili.")}</p>}
      </div>
      {rows.length > limit && (
        <div className="flex flex-wrap items-center gap-2 border-t p-3 text-sm print:hidden">
          <span className="text-muted-foreground">{tr("Zinaonyeshwa {0} kati ya {1}. Tumia kutafuta / group kupunguza.", [limit, rows.length])}</span>
          <Button type="button" variant="outline" size="sm" onClick={() => setLimit((n) => n + (pageSize ?? 200))}>{tr("Onyesha zaidi")}</Button>
        </div>
      )}
      </>}
    </section>
  );
}
