import { useState } from "react";
import { useConvex, useMutation, useQuery } from "convex/react";
import { toast } from "sonner";
import { api } from "@/convex/_generated/api";
import type { Id } from "@/convex/_generated/dataModel.d.ts";
import { Button } from "@/components/ui/button";
import { Card, Loading } from "./_shared";
import { tr, trMessage } from "@/lib/i18n.ts";
import { formatNumber } from "@/lib/format.ts";
import { buildBackup, type BackupManifest } from "@/lib/business-export.ts";

/** Backup of ONE business at a time: every table, every row, every cent (Super Admin only; the server checks it too). */
export function BusinessBackupCard() {
  const convex = useConvex();
  const businesses = useQuery(api.tenants.list, {});
  const record = useMutation(api.businessBackup.record);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [progress, setProgress] = useState("");
  const [done, setDone] = useState<{ name: string; file: string; manifest: BackupManifest } | null>(null);

  async function download(id: Id<"tenants">, name: string) {
    setBusyId(String(id));
    setDone(null);
    try {
      const plan = await convex.query(api.businessBackup.plan, { tenantId: id });
      const result = await buildBackup({
        business: { id: String(id), name: plan.tenantName, code: plan.tenantCode },
        steps: plan.steps,
        fetchPage: (table, pos) => convex.query(api.businessBackup.page, { tenantId: id, table, cursor: pos.cursor, skip: pos.skip, childAfter: pos.childAfter }),
        onProgress: (p) => setProgress(tr("Inapakua {0} ({1}/{2}) — mistari {3}", [p.table, p.step, p.steps, p.rows])),
      });
      const link = document.createElement("a");
      link.href = URL.createObjectURL(result.blob);
      link.download = result.fileName;
      link.click();
      setTimeout(() => URL.revokeObjectURL(link.href), 60_000);
      await record({ tenantId: id, tables: plan.steps.length, rows: result.manifest.totalRows });
      setDone({ name, file: result.fileName, manifest: result.manifest });
      setProgress("");
      toast.success(tr("Backup ya {0} imepakuliwa: tables {1}, mistari {2}.", [name, plan.steps.length, result.manifest.totalRows]));
    } catch (error) {
      setProgress("");
      toast.error(tr("Backup imeshindikana: {0}", [trMessage(error instanceof Error ? error.message : String(error))]));
    } finally {
      setBusyId(null);
    }
  }

  const sum = (m: BackupManifest, table: string, field: string) => formatNumber(m.controlTotals[table]?.[field]?.amount ?? 0, 2);

  return (
    <Card title={tr("Backup ya kila biashara")}>
      <p className="text-sm">{tr("Pakua data zote za biashara moja kwenye faili moja: mauzo, manunuzi, malipo, wateja, bidhaa, stock, watumiaji, hesabu, mishahara na kila kitu kingine, hadi senti ya mwisho. Password, sessions na PIN za watumiaji hazimo kwenye faili.")}</p>
      <p className="text-xs text-muted-foreground">{tr("Kwa matokeo sahihi, pakua wakati biashara haiuzi (au baada ya kufunga siku). Mauzo yanayoingia wakati wa kupakua hayawezi kuingia kwenye faili hili.")}</p>
      {businesses === undefined && <Loading />}
      {businesses?.length === 0 && <p className="text-sm text-muted-foreground">{tr("Hakuna biashara bado.")}</p>}
      <ul className="divide-y rounded-lg border">
        {businesses?.map((b) => (
          <li key={b._id} className="flex items-center justify-between gap-3 p-3 text-sm">
            <span><span className="font-medium">{b.name}</span> <span className="text-muted-foreground">({b.code})</span></span>
            <Button size="sm" variant="outline" disabled={busyId !== null} onClick={() => void download(b._id, b.name)}>
              {busyId === String(b._id) ? tr("Inapakua…") : tr("Pakua backup")}
            </Button>
          </li>
        ))}
      </ul>
      {progress && <p className="text-sm text-muted-foreground" role="status">{progress}</p>}
      {done && (
        <div className="space-y-1 rounded-lg border bg-muted/40 p-3 text-sm" role="status">
          <p>{tr("Backup ya {0} imepakuliwa: tables {1}, mistari {2}.", [done.name, Object.keys(done.manifest.counts).length, done.manifest.totalRows])}</p>
          <p className="text-xs text-muted-foreground">{tr("Faili: {0}. Ukaguzi: invoices {1}, malipo ya wateja {2}, matumizi {3}.", [done.file, done.manifest.counts.invoices ?? 0, done.manifest.counts.customerPayments ?? 0, done.manifest.counts.expenses ?? 0])}</p>
          <p className="text-xs">{tr("Jumla ya invoices: {0} TZS", [sum(done.manifest, "invoices", "total")])}</p>
          <p className="text-xs">{tr("Jumla ya malipo ya wateja: {0} TZS", [sum(done.manifest, "customerPayments", "amount")])}</p>
          <p className="text-xs">{tr("Jumla ya matumizi: {0} TZS", [sum(done.manifest, "expenses", "amount")])}</p>
        </div>
      )}
    </Card>
  );
}
