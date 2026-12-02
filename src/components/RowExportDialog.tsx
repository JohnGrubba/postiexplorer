import { useEffect, useMemo, useRef, useState } from "react";
import { Check, ClipboardCopy, Download } from "lucide-react";
import { copyText } from "../lib/clipboard";
import { downloadTextFile } from "../lib/download";
import { buildRowInserts } from "../lib/dump";
import type { DbEngine } from "../types";

interface Props {
  schema: string;
  table: string;
  engine: DbEngine;
  columns: string[];
  columnTypes?: string[];
  /** Selected rows, already in grid order (unsaved cell edits applied). */
  rows: unknown[][];
  /** Selected cells that differ from the stored row (shown as a hint only). */
  dirtyEdits?: number;
  onClose: () => void;
}

export default function RowExportDialog({ schema, table, engine, columns, columnTypes, rows, dirtyEdits = 0, onClose }: Props) {
  const [copied, setCopied] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const sql = useMemo(
    () => buildRowInserts({ schema, table, columns, rows, engine, columnTypes }),
    [schema, table, columns, rows, engine, columnTypes],
  );

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !saving) onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose, saving]);

  useEffect(() => {
    return () => {
      if (timerRef.current !== null) clearTimeout(timerRef.current);
    };
  }, []);

  async function handleCopy() {
    setError(null);
    const ok = await copyText(sql);
    if (!ok) {
      setError("Clipboard unavailable — select the SQL below and copy it manually.");
      return;
    }
    setCopied(true);
    if (timerRef.current !== null) clearTimeout(timerRef.current);
    timerRef.current = setTimeout(() => {
      timerRef.current = null;
      setCopied(false);
    }, 1600);
  }

  async function handleSave() {
    setError(null);
    setSaving(true);
    try {
      await downloadTextFile(`${schema}_${table}_rows.sql`, sql + "\n", "text/sql;charset=utf-8");
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setSaving(false);
    }
  }

  const n = rows.length;
  return (
    <div className="fixed inset-0 z-50 grid place-items-center bg-black/60 p-4 backdrop-blur-sm" onClick={() => !saving && onClose()}>
      <div
        className="flex max-h-[85vh] w-full max-w-[760px] flex-col overflow-hidden rounded-2xl border border-edge bg-panel shadow-card"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="border-b border-edge px-4 py-3">
          <div className="text-sm font-bold text-white">
            Export {n} row{n === 1 ? "" : "s"} as SQL
          </div>
          <div className="mt-0.5 font-mono text-xs text-slate-500">
            {schema}.{table} · {engine === "oracle" ? "Oracle" : "PostgreSQL"} INSERT statements
          </div>
        </div>

        <div className="min-h-0 flex-1 space-y-3 overflow-y-auto px-4 py-3">
          {dirtyEdits > 0 && (
            <div className="rounded-xl border border-amber-400/30 bg-amber-400/10 px-3 py-2 text-xs text-amber-200">
              Includes {dirtyEdits} unsaved cell edit{dirtyEdits === 1 ? "" : "s"} — save the changes first if you need the exported SQL to match the stored data.
            </div>
          )}
          <pre className="max-h-[48vh] overflow-auto whitespace-pre-wrap break-words rounded-xl border border-edge bg-void p-3 font-mono text-[11.5px] leading-relaxed text-slate-200">
            {sql || "-- no rows selected"}
          </pre>
          {error && (
            <div className="rounded-xl border border-red-500/30 bg-red-500/10 px-3 py-2 font-mono text-xs text-red-300">{error}</div>
          )}
        </div>

        <div className="flex flex-wrap gap-2 border-t border-edge p-3">
          <button
            onClick={onClose}
            disabled={saving}
            className="h-9 flex-1 rounded-lg border border-edge bg-white/5 px-4 text-sm text-slate-200 hover:bg-white/10 disabled:opacity-50"
          >
            Close
          </button>
          <button
            onClick={() => void handleSave()}
            disabled={saving || n === 0}
            title="Save the INSERT statements as a .sql file"
            className="flex h-9 items-center justify-center gap-1.5 rounded-lg border border-edge bg-white/5 px-4 text-sm text-slate-200 hover:bg-white/10 disabled:opacity-50"
          >
            <Download size={14} /> {saving ? "Saving…" : "Save .sql"}
          </button>
          <button
            onClick={() => void handleCopy()}
            disabled={n === 0}
            title="Copy the INSERT statements to the clipboard"
            className="flex h-9 items-center justify-center gap-1.5 rounded-lg bg-gradient-to-r from-neon to-violet2 px-4 text-sm font-bold text-void shadow-glow disabled:opacity-50"
          >
            {copied ? <Check size={14} /> : <ClipboardCopy size={14} />} {copied ? "Copied" : "Copy SQL"}
          </button>
        </div>
      </div>
    </div>
  );
}
