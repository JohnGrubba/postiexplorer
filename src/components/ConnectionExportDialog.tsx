import { useMemo, useState } from "react";
import { CircleCheck, Database, Download, KeyRound, ShieldOff, X } from "lucide-react";
import type { ConnectionProfile } from "../types";
import { downloadTextFile } from "../lib/download";
import { buildSqlDeveloperExport } from "../lib/sqldeveloper";

interface Props {
  profiles: ConnectionProfile[];
  onClose: () => void;
}

export default function ConnectionExportDialog({ profiles, onClose }: Props) {
  const oracleProfiles = useMemo(() => profiles.filter((p) => p.engine === "oracle"), [profiles]);
  const [selected, setSelected] = useState<Set<string>>(() => new Set(oracleProfiles.map((p) => p.id)));
  const [mode, setMode] = useState<"encrypt" | "strip">("encrypt");
  const [key, setKey] = useState("");
  const [confirm, setConfirm] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<string | null>(null);

  const chosen = useMemo(() => oracleProfiles.filter((p) => selected.has(p.id)), [oracleProfiles, selected]);

  function toggle(id: string) {
    setSelected((current) => {
      const next = new Set(current);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }

  async function doExport() {
    if (chosen.length === 0) {
      setError("Select at least one Oracle connection.");
      return;
    }
    if (mode === "encrypt") {
      if (key === "") {
        setError("Enter an encryption key (it is required to import the passwords later).");
        return;
      }
      if (key !== confirm) {
        setError("Encryption key and confirmation do not match.");
        return;
      }
    }

    setBusy(true);
    setError(null);
    setResult(null);
    try {
      const json = await buildSqlDeveloperExport(chosen, mode === "encrypt" ? key : null);
      await downloadTextFile("connections.json", json, "application/json;charset=utf-8");
      setResult(
        `Exported ${chosen.length} connection${chosen.length === 1 ? "" : "s"} → connections.json` +
          (mode === "encrypt" ? " (passwords encrypted)" : " (passwords removed)"),
      );
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }

  const input =
    "h-9 w-full rounded-lg border border-edge bg-void px-2.5 font-mono text-sm text-slate-100 outline-none placeholder:text-slate-600 focus:border-neon/60";

  return (
    <div className="fixed inset-0 z-50 grid place-items-center bg-black/60 p-4 backdrop-blur-sm" onClick={() => !busy && onClose()}>
      <div
        className="flex max-h-[88vh] w-full max-w-[600px] flex-col overflow-hidden rounded-2xl border border-edge bg-panel shadow-card"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center gap-2 border-b border-edge px-4 py-3">
          <Download size={16} className="text-neon" />
          <div>
            <div className="text-sm font-bold text-white">Export Oracle connections</div>
            <div className="text-[11px] text-slate-500">SQL Developer JSON format (19.2+ / SQLcl compatible)</div>
          </div>
          <div className="flex-1" />
          <button onClick={() => !busy && onClose()} className="text-slate-500 hover:text-white">
            <X size={16} />
          </button>
        </div>

        <div className="min-h-0 flex-1 space-y-3 overflow-y-auto p-4">
          {oracleProfiles.length === 0 ? (
            <div className="rounded-xl border border-dashed border-edge p-6 text-center text-xs text-slate-500">
              No Oracle connection profiles yet. Create one in the Connections tab first.
            </div>
          ) : (
            <>
              <div className="flex flex-wrap items-center gap-2 text-[11px] text-slate-400">
                <span>{chosen.length} of {oracleProfiles.length} Oracle connections selected</span>
                <div className="flex-1" />
                <button
                  onClick={() => setSelected(new Set(oracleProfiles.map((p) => p.id)))}
                  disabled={busy}
                  className="rounded-lg px-2 py-1 text-slate-400 hover:bg-white/5 hover:text-slate-200 disabled:opacity-40"
                >
                  Select all
                </button>
                <button
                  onClick={() => setSelected(new Set())}
                  disabled={busy}
                  className="rounded-lg px-2 py-1 text-slate-400 hover:bg-white/5 hover:text-slate-200 disabled:opacity-40"
                >
                  Select none
                </button>
              </div>

              <div className="overflow-hidden rounded-xl border border-edge">
                {oracleProfiles.map((profile) => (
                  <label
                    key={profile.id}
                    className="flex cursor-pointer items-center gap-2 border-b border-white/[0.04] px-2.5 py-2 text-xs text-slate-300 last:border-b-0 hover:bg-white/[0.03]"
                  >
                    <input type="checkbox" checked={selected.has(profile.id)} onChange={() => toggle(profile.id)} className="h-3.5 w-3.5 shrink-0 accent-cyan-400" />
                    <Database size={13} className="shrink-0 text-neon" />
                    <div className="min-w-0 flex-1">
                      <div className="truncate font-semibold text-slate-200">{profile.name}</div>
                      <div className="truncate font-mono text-[10.5px] text-slate-500">
                        {profile.user}@{profile.host}:{profile.port}/{profile.database || "—"}
                      </div>
                    </div>
                    {selected.has(profile.id) && profile.password !== "" && (
                      <span className="shrink-0 rounded-full bg-white/5 px-2 py-0.5 text-[10px] text-slate-400">password</span>
                    )}
                  </label>
                ))}
              </div>

              <div className="grid gap-2 sm:grid-cols-2">
                <button
                  type="button"
                  onClick={() => setMode("encrypt")}
                  disabled={busy}
                  className={`rounded-xl border px-3 py-2.5 text-left transition ${
                    mode === "encrypt" ? "border-neon/50 bg-neon/10" : "border-edge bg-white/[0.02] hover:bg-white/[0.05]"
                  }`}
                >
                  <div className="flex items-center gap-1.5 text-xs font-semibold text-slate-200">
                    <KeyRound size={13} className="text-neon" /> Encrypt passwords
                  </div>
                  <div className="mt-1 text-[11px] leading-snug text-slate-500">AES-encrypted with a key you choose. The key is not stored in the file.</div>
                </button>
                <button
                  type="button"
                  onClick={() => setMode("strip")}
                  disabled={busy}
                  className={`rounded-xl border px-3 py-2.5 text-left transition ${
                    mode === "strip" ? "border-neon/50 bg-neon/10" : "border-edge bg-white/[0.02] hover:bg-white/[0.05]"
                  }`}
                >
                  <div className="flex items-center gap-1.5 text-xs font-semibold text-slate-200">
                    <ShieldOff size={13} className="text-slate-400" /> Remove passwords
                  </div>
                  <div className="mt-1 text-[11px] leading-snug text-slate-500">Export metadata only. Every imported connection asks for its password.</div>
                </button>
              </div>

              {mode === "encrypt" && (
                <div className="space-y-2 rounded-xl border border-edge bg-white/[0.02] p-2.5">
                  <label className="block text-[11px] font-semibold uppercase tracking-wider text-slate-500">
                    Encryption key
                  </label>
                  <input type="password" value={key} onChange={(e) => setKey(e.target.value)} placeholder="Key used to encrypt the passwords" className={input} />
                  <label className="block text-[11px] font-semibold uppercase tracking-wider text-slate-500">
                    Verify key
                  </label>
                  <input type="password" value={confirm} onChange={(e) => setConfirm(e.target.value)} placeholder="Repeat the key" className={input} />
                  <div className="rounded-lg bg-amber-400/10 px-2.5 py-2 text-[11px] leading-snug text-amber-200">
                    You will need this exact key when importing the file (in SQL Developer or PostiExplorer). It cannot be recovered from the export.
                  </div>
                </div>
              )}

              {result && (
                <div className="flex items-center gap-1.5 rounded-xl border border-neon/30 bg-neon/10 px-3 py-2 text-xs text-neon">
                  <CircleCheck size={13} /> {result}
                </div>
              )}
              {error && <div className="rounded-xl border border-red-500/30 bg-red-500/10 px-3 py-2 font-mono text-xs text-red-300">{error}</div>}
            </>
          )}
        </div>

        <div className="flex gap-2 border-t border-edge p-3">
          <button
            onClick={() => !busy && onClose()}
            disabled={busy}
            className="h-9 flex-1 rounded-lg border border-edge bg-white/5 text-sm text-slate-200 hover:bg-white/10 disabled:opacity-50"
          >
            Close
          </button>
          <button
            onClick={() => void doExport()}
            disabled={busy || chosen.length === 0 || (mode === "encrypt" && (key === "" || key !== confirm))}
            className="flex h-9 flex-1 items-center justify-center gap-1.5 rounded-lg bg-gradient-to-r from-neon to-violet2 text-sm font-bold text-void disabled:opacity-50"
          >
            <Download size={14} />
            {busy ? "Exporting…" : `Export ${chosen.length} connection${chosen.length === 1 ? "" : "s"}`}
          </button>
        </div>
      </div>
    </div>
  );
}
