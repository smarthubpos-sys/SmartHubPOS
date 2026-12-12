import { useState } from "react";
import { useMutation, useQuery } from "convex/react";
import { ArrowDownCircle, ShoppingCart, Wallet } from "lucide-react";
import { api } from "@/convex/_generated/api.js";
import { useSubmit } from "@/components/use-submit.ts";
import { Button } from "@/components/ui/button.tsx";
import { Input } from "@/components/ui/input.tsx";
import { Empty, FormField, Panel, Pill, Stat, Table } from "@/components/page-kit.tsx";
import { useMoney } from "@/hooks/use-money.ts";
import { formatDate, localDate } from "@/lib/format.ts";
import { tr } from "@/lib/i18n.ts";

type Kind = "received" | "spent";

function EntryForm({ kind }: { kind: Kind }) {
  const add = useMutation(api.directorFunds.add);
  const { busy, run } = useSubmit();
  const blank = { date: localDate(), amount: "", description: "", person: "" };
  const [f, setF] = useState(blank);
  const received = kind === "received";
  return (
    <Panel title={received ? tr("Kiasi kilichopokelewa") : tr("Manunuzi yaliyofanyika")}>
      <div className="grid gap-3 sm:grid-cols-2">
        <FormField label={tr("Tarehe")}><Input type="date" value={f.date} onChange={(e) => setF({ ...f, date: e.target.value })} /></FormField>
        <FormField label={tr("Kiasi")}><Input type="number" min="0" value={f.amount} onChange={(e) => setF({ ...f, amount: e.target.value })} /></FormField>
        <FormField label={received ? tr("Aliyetoa (hiari)") : tr("Aliyelipwa / duka (hiari)")}><Input value={f.person} onChange={(e) => setF({ ...f, person: e.target.value })} /></FormField>
        <FormField label={received ? tr("Maelezo (hiari)") : tr("Maelezo ya manunuzi")}><Input value={f.description} onChange={(e) => setF({ ...f, description: e.target.value })} /></FormField>
      </div>
      <Button className="mt-3" disabled={busy || !f.date || !(Number(f.amount) > 0) || (!received && !f.description.trim())}
        onClick={async () => { const ok = await run(() => add({ kind, date: f.date, amount: Number(f.amount), description: f.description, person: f.person || undefined }), tr("Imehifadhiwa.")); if (ok) setF({ ...blank, date: f.date }); }}>
        {received ? tr("Hifadhi kiasi") : tr("Hifadhi manunuzi")}
      </Button>
    </Panel>
  );
}

export default function DirectorFunds() {
  const data = useQuery(api.directorFunds.list);
  const voidEntry = useMutation(api.directorFunds.voidEntry);
  const { busy, run } = useSubmit();
  const { money } = useMoney();
  return (
    <div className="space-y-4">
      <p className="rounded-lg border bg-muted/40 p-3 text-sm text-muted-foreground">{tr("Pesa hii inarekodiwa tu: haiingii kwenye mauzo, haitolewi kwenye mauzo wala kwenye faida, na haigusi Cash, Benki au Pesa za simu.")}</p>
      <div className="grid gap-2.5 sm:grid-cols-3">
        <Stat label={tr("Jumla iliyopokelewa")} value={money(data?.received ?? 0)} icon={ArrowDownCircle} tone="green" />
        <Stat label={tr("Jumla iliyotumika")} value={money(data?.spent ?? 0)} icon={ShoppingCart} tone="amber" />
        <Stat label={tr("Salio lililobaki")} value={money(data?.balance ?? 0)} icon={Wallet} tone={(data?.balance ?? 0) < 0 ? "rose" : "violet"} />
      </div>
      <div className="grid gap-4 lg:grid-cols-2"><EntryForm kind="received" /><EntryForm kind="spent" /></div>
      <Panel>
        {!data || data.rows.length === 0 ? <Empty>{tr("Hakuna rekodi bado.")}</Empty> : (
          <Table head={[tr("Tarehe"), tr("Aina"), tr("Maelezo"), tr("Jina"), tr("Kiasi"), ""]}>
            {data.rows.map((r) => (
              <tr key={r._id}>
                <td className="whitespace-nowrap">{formatDate(r.date)}</td>
                <td>{r.kind === "received" ? <Pill tone="green">{tr("Imepokelewa")}</Pill> : <Pill tone="amber">{tr("Imetumika")}</Pill>}</td>
                <td>{r.description}</td><td>{r.person}</td>
                <td className="whitespace-nowrap font-medium">{money(r.amount)}</td>
                <td className="text-right"><Button size="sm" variant="ghost" className="text-destructive" disabled={busy} onClick={() => { if (window.confirm(tr("Batilisha rekodi hii?"))) void run(() => voidEntry({ id: r._id }), tr("Rekodi imebatilishwa.")); }}>{tr("Batilisha")}</Button></td>
              </tr>
            ))}
          </Table>
        )}
      </Panel>
    </div>
  );
}
