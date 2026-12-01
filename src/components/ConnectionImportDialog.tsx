import { useMemo, useState } from "react";
import { CircleCheck, FolderOpen, KeyRound, Lock, TriangleAlert, Upload, X } from "lucide-react";
import type { ConnectionProfile } from "../types";
import {
  parseSqlDeveloperConnections,
  sqlDevConnectionToProfile,
  uniqueProfileName,
  type PasswordState,
  type SqlDevParseResult,
} from "../lib/sqldeveloper";

interface Props {
  existingProfiles: ConnectionProfile[];
  onImport: (profiles: ConnectionProfile[]) => void;
  onClose: () => void;
}

function PasswordBadge({ state }: { state: PasswordState }) {
  if (state === "ok") {
    return (
      <span className="flex shrink-0 items-center gap-1 rounded-full bg-emerald-400/10 px-2 py-0.5 text-[10px] font-medium text-emerald-300">
        <CircleCheck size={11} /> password
      </span>
    );
  }
  if (state === "encrypted") {
    return (
      <span className="flex shrink-0 items-center gap-1 rounded-full bg-amber-400/10 px-2 py-0.5 text-[10px] font-medium text-amber-300">
        <Lock size={11} /> encrypted
      </span>
    );
  }
  if (state === "invalid") {
    return (
      <span className="flex shrink-0 items-center gap-1 rounded-full bg-red-500/10 px-2 py-0.5 text-[10px] font-medium text-red-300">
        <TriangleAlert size={11} /> wrong key
      </span>
    );
  }
  return <span className="shrink-0 rounded-full bg-white/5 px-2 py-0.5 text-[10px] text-slate-500">no password</span>;
}

export default function ConnectionImportDialog({ existingProfiles, onImport, onClose }: Props) {
  const [fileName, setFileName] = useState<string | null>(null);
  const [text, setText] = useState("");
  const [parsed, setParsed] = useState<SqlDevParseResult | null>(null);
  const [selected, setSelected] = useState<Set<number>>(new Set());
  const [key, setKey] = useState("");
  const [appliedKey, setAppliedKey] = useState<string | null>(null);
  const [withoutPasswords, setWithoutPasswords] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const hasSelection = selected.size > 0;
  const needsKey = parsed?.needsKey ?? false;

  const selectedConnections = useMemo(() => {
    if (!parsed) return [];
    return Array.from(selected)
      .sort((a, b) => a - b)
      .map((i) => parsed.connections[i])
      .filter(Boolean);
  }, [parsed, selected]);

  function resetSelection(result: SqlDevParseResult) {
    setSelected(new Set(result.connections.map((_, i) => i)));
  }

  async function loadFile(file: File | undefined) {
    if (!file) return;
    setFileName(file.name);
    setParsed(null);
    setSelected(new Set());
    setKey("");
    setAppliedKey(null);
    setWithoutPasswords(false);
    setError(null);
    try {
      const contents = await file.text();
      setText(contents);
      const result = await parseSqlDeveloperConnections(contents);
      setParsed(result);
      resetSelection(result);
      if (result.connections.length === 0) {
        setError(
          result.skipped > 0
            ? "No Oracle connections found in this file (only non-Oracle entries were present)."
            : "No connections found in this file.",
        );
      }
    } catch (e) {
      setText("");
      setError(e instanceof Error ? e.message : String(e));
    }
  }

  function toggle(index: number) {
    setSelected((current) => {
      const next = new Set(current);
      if (next.has(index)) next.delete(index);
      else next.add(index);
      return next;
    });
  }

  function selectAll() {
    if (parsed) setSelected(new Set(parsed.connections.map((_, i) => i)));
  }

  function selectNone() {
    setSelected(new Set());
  }

  async function unlock() {
    if (!text) return;
    if (key === "") {
      setError("Enter the SQL Developer export key first.");
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const result = await parseSqlDeveloperConnections(text, key);
      setParsed(result);
      setAppliedKey(key);
      // Keep the current selection if the list is unchanged; otherwise select all.
      setSelected((current) => {
        if (current.size === 0 || result.connections.length !== parsed?.connections.length) {
          return new Set(result.connections.map((_, i) => i));
        }
        return current;
      });
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }

  async function doImport() {
    if (!parsed || !text) return;
    if (!hasSelection) {
      setError("Select at least one connection to import.");
      return;
    }
    setBusy(true);
    setError(null);
    try {
      let current = parsed;
      // Apply a freshly typed key even if the user skipped the Unlock button.
      if (!withoutPasswords && key !== "" && key !== appliedKey && current.needsKey) {
        current = await parseSqlDeveloperConnections(text, key);
        setParsed(current);
        setAppliedKey(key);
      }
      const selectedNeedsKey = Array.from(selected).some(
        (i) => current.connections[i]?.passwordState === "encrypted",
      );
      if (selectedNeedsKey && !withoutPasswords) {
        if (key === "") {
          setError("Enter the SQL Developer export key, or tick “Import without passwords”.");
          return;
        }
        current = await parseSqlDeveloperConnections(text, key);
        setParsed(current);
        setAppliedKey(key);
      }

      const selectedHasInvalidPassword = Array.from(selected).some((i) => {
        const state = current.connections[i]?.passwordState;
        return state === "encrypted" || state === "invalid";
      });
      if (selectedHasInvalidPassword && !withoutPasswords) {
        setError(`${current.keyError ?? "Some selected passwords could not be decrypted."} Fix the key, or tick “Import without passwords”.`);
        return;
      }

      const chosen = Array.from(selected)
        .sort((a, b) => a - b)
        .map((i) => current.connections[i])
        .filter(Boolean);
      if (chosen.length === 0) {
        setError("Select at least one connection to import.");
        return;
      }

      const usedNames = new Set(existingProfiles.map((p) => p.name));
      const imported = chosen.map((conn) => {
        const profile = sqlDevConnectionToProfile(conn);
        profile.name = uniqueProfileName(profile.name, usedNames);
        if (withoutPasswords) profile.password = "";
        return profile;
      });
      onImport(imported);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }

  const keyStatus = (() => {
    if (!parsed || !needsKey || withoutPasswords) return null;
    if (appliedKey === null || appliedKey !== key) {
      return (
        <div className="rounded-lg bg-amber-400/10 px-2.5 py-2 text-[11px] leading-snug text-amber-200">
          Passwords in this file are encrypted. Enter the key that was used when the connections were exported, then click <b>Unlock</b>.
        </div>
      );
    }
    if (parsed.keyValid === false || parsed.connections.some((c) => c.passwordState === "invalid")) {
      return (
        <div className="rounded-lg bg-red-500/10 px-2.5 py-2 text-[11px] text-red-300">
          {parsed.keyError ?? "Some passwords could not be decrypted (wrong export key?)."}
        </div>
      );
    }
    return (
      <div className="flex items-center gap-1.5 rounded-lg bg-emerald-400/10 px-2.5 py-2 text-[11px] text-emerald-300">
        <CircleCheck size={12} /> {parsed.keyValid ? "Key verified by the SQL Developer checksum." : "Passwords decrypted."}
      </div>
    );
  })();

  return (
    <div className="fixed inset-0 z-50 grid place-items-center bg-black/60 p-4 backdrop-blur-sm" onClick={() => !busy && onClose()}>
      <div
        className="flex max-h-[88vh] w-full max-w-[640px] flex-col overflow-hidden rounded-2xl border border-edge bg-panel shadow-card"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center gap-2 border-b border-edge px-4 py-3">
          <Upload size={16} className="text-neon" />
          <div>
            <div className="text-sm font-bold text-white">Import connections</div>
            <div className="text-[11px] text-slate-500">Oracle SQL Developer JSON or XML export</div>
          </div>
          <div className="flex-1" />
          <button onClick={() => !busy && onClose()} className="text-slate-500 hover:text-white">
            <X size={16} />
          </button>
        </div>

        <div className="min-h-0 flex-1 space-y-3 overflow-y-auto p-4">
          <label className="flex cursor-pointer items-center gap-2 rounded-xl border border-dashed border-edge bg-white/[0.03] px-3 py-3 text-[13px] text-slate-300 hover:bg-white/[0.06]">
            <FolderOpen size={15} className="shrink-0 text-neon" />
            <span className="truncate">{fileName ?? "Choose a SQL Developer .json or .xml export…"}</span>
            <input type="file" accept=".json,.xml,application/json,text/xml,application/xml" className="hidden" onChange={(e) => void loadFile(e.target.files?.[0])} />
          </label>

          {parsed && parsed.connections.length > 0 && (
            <>
              <div className="flex flex-wrap items-center gap-2 text-[11px] text-slate-400">
                <span className="rounded-full bg-white/5 px-2 py-0.5 font-mono uppercase">{parsed.format}</span>
                <span>{parsed.connections.length} Oracle connection{parsed.connections.length === 1 ? "" : "s"}</span>
                {parsed.skipped > 0 && <span className="text-slate-500">· {parsed.skipped} non-Oracle skipped</span>}
                <div className="flex-1" />
                <button onClick={selectAll} disabled={busy} className="rounded-lg px-2 py-1 text-slate-400 hover:bg-white/5 hover:text-slate-200 disabled:opacity-40">
                  Select all
                </button>
                <button onClick={selectNone} disabled={busy} className="rounded-lg px-2 py-1 text-slate-400 hover:bg-white/5 hover:text-slate-200 disabled:opacity-40">
                  Select none
                </button>
              </div>

              {needsKey && !withoutPasswords && (
                <div className="space-y-2 rounded-xl border border-edge bg-white/[0.02] p-2.5">
                  <label className="block text-[11px] font-semibold uppercase tracking-wider text-slate-500">Export key</label>
                  <div className="flex gap-2">
                    <input
                      type="password"
                      value={key}
                      onChange={(e) => {
                        setKey(e.target.value);
                        if (e.target.value !== appliedKey) setAppliedKey(null);
                      }}
                      onKeyDown={(e) => {
                        if (e.key === "Enter") {
                          e.preventDefault();
                          void unlock();
                        }
                      }}
                      placeholder="Key used in SQL Developer → Export Connections"
                      className="h-9 min-w-0 flex-1 rounded-lg border border-edge bg-void px-2.5 font-mono text-sm text-slate-100 outline-none placeholder:text-slate-600 focus:border-neon/60"
                    />
                    <button
                      onClick={() => void unlock()}
                      disabled={busy || key === ""}
                      className="flex h-9 shrink-0 items-center gap-1.5 rounded-lg border border-edge bg-white/5 px-3 text-xs text-slate-200 hover:bg-white/10 disabled:opacity-40"
                    >
                      <KeyRound size={13} /> Unlock
                    </button>
                  </div>
                  {keyStatus}
                  <label className="flex items-center gap-2 text-[11px] text-slate-400">
                    <input type="checkbox" checked={withoutPasswords} onChange={(e) => setWithoutPasswords(e.target.checked)} className="h-3.5 w-3.5 accent-cyan-400" />
                    Import without passwords (leave every password empty)
                  </label>
                </div>
              )}

              <div className="overflow-hidden rounded-xl border border-edge">
                {parsed.connections.map((conn, index) => (
                  <label
                    key={`${conn.name}-${index}`}
                    className="flex cursor-pointer items-center gap-2 border-b border-white/[0.04] px-2.5 py-2 text-xs text-slate-300 last:border-b-0 hover:bg-white/[0.03]"
                    title={conn.warnings.join("\n") || `${conn.user}@${conn.host}:${conn.port}/${conn.database}`}
                  >
                    <input type="checkbox" checked={selected.has(index)} onChange={() => toggle(index)} className="h-3.5 w-3.5 shrink-0 accent-cyan-400" />
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-1.5">
                        <span className="truncate font-semibold text-slate-200">{conn.name}</span>
                        {conn.warnings.length > 0 && <TriangleAlert size={11} className="shrink-0 text-amber-300" />}
                      </div>
                      <div className="truncate font-mono text-[10.5px] text-slate-500">
                        {conn.user || "?"}@{conn.host || "?"}:{conn.port}/{conn.database || "—"}
                      </div>
                    </div>
                    <PasswordBadge state={conn.passwordState} />
                  </label>
                ))}
              </div>

              {withoutPasswords && needsKey && (
                <div className="rounded-lg bg-amber-400/10 px-2.5 py-2 text-[11px] text-amber-200">
                  Passwords will not be imported. Encrypted values cannot be recovered without the export key.
                </div>
              )}

              {parsed.connections.some((c) => c.warnings.length > 0) && (
                <div className="rounded-lg bg-white/[0.03] px-2.5 py-2 text-[11px] leading-snug text-slate-500">
                  Hover a connection to see import notes (TNS aliases and missing service names are imported as-is; edit them before connecting).
                </div>
              )}
            </>
          )}

          {error && <div className="rounded-xl border border-red-500/30 bg-red-500/10 px-3 py-2 font-mono text-xs text-red-300">{error}</div>}

          <div className="rounded-xl border border-edge bg-white/[0.02] px-3 py-2 text-[11px] leading-snug text-slate-500">
            Export files can contain internal hostnames, service names and user names. Treat them as sensitive even when passwords are removed.
          </div>
        </div>

        <div className="flex gap-2 border-t border-edge p-3">
          <button
            onClick={() => !busy && onClose()}
            disabled={busy}
            className="h-9 flex-1 rounded-lg border border-edge bg-white/5 text-sm text-slate-200 hover:bg-white/10 disabled:opacity-50"
          >
            Cancel
          </button>
          <button
            onClick={() => void doImport()}
            disabled={busy || !parsed || !hasSelection}
            className="flex h-9 flex-1 items-center justify-center gap-1.5 rounded-lg bg-gradient-to-r from-neon to-violet2 text-sm font-bold text-void disabled:opacity-50"
          >
            <Upload size={14} />
            {busy ? "Importing…" : `Import ${selectedConnections.length} connection${selectedConnections.length === 1 ? "" : "s"}`}
          </button>
        </div>
      </div>
    </div>
  );
}
