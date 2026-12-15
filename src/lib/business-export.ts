import { CONTROL_FIELDS } from "../../convex/businessBackupPlan.ts";

/** Position inside one table; every page hands back where the next one starts. */
export interface BackupPosition { cursor: string | null; skip: number; childAfter: number | null }
export interface BackupPage extends BackupPosition { rows: unknown[]; isDone: boolean }
export interface BackupStep { table: string; kind: string }

export interface BackupManifest {
  /** Rows written per table. A table with no rows is listed with 0, so an empty table is never mistaken for a forgotten one. */
  counts: Record<string, number>;
  totalRows: number;
  /** Rows the server sent twice (data changed while downloading); written once. */
  duplicatesSkipped: Record<string, number>;
  /** Sum of every money field, in whole cents, so the file can be checked against the screens to the last cent. */
  controlTotals: Record<string, Record<string, { cents: number; amount: number }>>;
}

export interface BackupResult { blob: Blob; manifest: BackupManifest; fileName: string }

const START: BackupPosition = { cursor: null, skip: 0, childAfter: null };
const RETRIES = 3;

async function withRetry<T>(run: () => Promise<T>): Promise<T> {
  let last: unknown;
  for (let i = 0; i < RETRIES; i++) {
    try { return await run(); } catch (e) { last = e; await new Promise((r) => setTimeout(r, 400 * (i + 1))); }
  }
  throw last;
}

/** Money is added as whole cents (rounded once per row) so 0.1 + 0.2 style drift cannot creep into the check totals. */
function addCents(total: number, value: unknown) {
  return typeof value === "number" && Number.isFinite(value) ? total + Math.round(value * 100) : total;
}

export function backupFileName(code: string, now = new Date()) {
  const safe = code.replace(/[^A-Za-z0-9_-]+/g, "") || "business";
  return `smarthubpos-backup-${safe}-${now.toISOString().slice(0, 16).replace(/[:T]/g, "-")}.json`;
}

/**
 * Reads every table of one business page by page and builds the backup file. It stops with an error (never a
 * half-finished file) when any page cannot be read.
 */
export async function buildBackup(opts: {
  business: { id: string; name: string; code: string };
  steps: BackupStep[];
  fetchPage: (table: string, pos: BackupPosition) => Promise<BackupPage>;
  onProgress?: (info: { table: string; rows: number; step: number; steps: number }) => void;
  now?: Date;
}): Promise<BackupResult> {
  const now = opts.now ?? new Date();
  const parts: string[] = [];
  const counts: Record<string, number> = {};
  const duplicatesSkipped: Record<string, number> = {};
  const controlTotals: BackupManifest["controlTotals"] = {};
  let totalRows = 0;

  parts.push(`{"format":"smarthubpos-business-backup","version":1,"exportedAt":${JSON.stringify(now.toISOString())},"business":${JSON.stringify(opts.business)},"tables":{\n`);

  for (let s = 0; s < opts.steps.length; s++) {
    const { table } = opts.steps[s];
    const seen = new Set<string>();
    const cents: Record<string, number> = {};
    const fields = CONTROL_FIELDS[table] ?? [];
    let pos: BackupPosition = START;
    let written = 0;
    parts.push(`${s === 0 ? "" : ",\n"}${JSON.stringify(table)}:[`);
    for (;;) {
      const page = await withRetry(() => opts.fetchPage(table, pos));
      const lines: string[] = [];
      for (const row of page.rows) {
        const id = (row as { _id?: string })._id;
        if (typeof id === "string") {
          if (seen.has(id)) { duplicatesSkipped[table] = (duplicatesSkipped[table] ?? 0) + 1; continue; }
          seen.add(id);
        }
        for (const f of fields) cents[f] = addCents(cents[f] ?? 0, (row as Record<string, unknown>)[f]);
        lines.push(JSON.stringify(row));
      }
      if (lines.length > 0) { parts.push(`${written > 0 ? ",\n" : "\n"}${lines.join(",\n")}`); written += lines.length; }
      opts.onProgress?.({ table, rows: written, step: s + 1, steps: opts.steps.length });
      if (page.isDone) break;
      const next: BackupPosition = { cursor: page.cursor, skip: page.skip, childAfter: page.childAfter };
      if (page.rows.length === 0 && next.cursor === pos.cursor && next.skip === pos.skip && next.childAfter === pos.childAfter) {
        throw new Error(`Backup imekwama kwenye ${table}: ukurasa haukusogea.`);
      }
      pos = next;
    }
    parts.push("]");
    counts[table] = written;
    totalRows += written;
    if (fields.length > 0) {
      controlTotals[table] = Object.fromEntries(fields.map((f) => [f, { cents: cents[f] ?? 0, amount: (cents[f] ?? 0) / 100 }]));
    }
  }

  const manifest: BackupManifest = { counts, totalRows, duplicatesSkipped, controlTotals };
  parts.push(`\n},"manifest":${JSON.stringify(manifest)}}\n`);
  return { blob: new Blob(parts, { type: "application/json" }), manifest, fileName: backupFileName(opts.business.code, now) };
}
