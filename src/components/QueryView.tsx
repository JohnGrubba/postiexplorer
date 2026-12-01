import { useEffect, useRef, useState } from "react";
import { Download, FolderOpen, History, Play, Trash2 } from "lucide-react";
import { executeSqlBatch } from "../lib/api";
import { buildCsv, downloadTextFile } from "../lib/download";
import { useResizable } from "../lib/useResizable";
import type { BatchQueryResult, DbEngine, QueryResult } from "../types";
import DataGrid from "./DataGrid";
import ResizeHandle from "./ResizeHandle";

const SAMPLE = `SELECT u.display_name, u.email, count(o.id) AS orders
FROM public.users u
LEFT JOIN public.orders o ON o.user_id = u.id
GROUP BY 1, 2
ORDER BY orders DESC
LIMIT 50;`;

const ORACLE_SAMPLE = `SELECT USER AS current_user, SYSDATE AS server_time FROM dual;`;

const HISTORY_LIMIT = 20;
const STORAGE_PREFIX = "postiexplorer.query.v1.";
const SAVE_DEBOUNCE_MS = 400;
/** Cap persisted result rows so one huge result can't blow the localStorage quota. */
const MAX_STORED_ROWS = 200;
const MAX_STORED_RESULTS = 10;
/** Space kept for the result pane (toolbar) and the separator when the editor grows. */
const RESULT_PANE_RESERVE = 88;

function quoteIdent(id: string): string {
  return `"${id.replace(/"/g, '""')}"`;
}

/** Working starter query for the current selection — quoted so any table name runs. */
function selectAllFor(schema: string | null, table: string | null, engine: DbEngine): string {
  if (!schema || !table) return engine === "oracle" ? ORACLE_SAMPLE : SAMPLE;
  if (engine === "oracle") {
    return `SELECT *\nFROM ${quoteIdent(schema)}.${quoteIdent(table)}\nFETCH FIRST 100 ROWS ONLY;`;
  }
  return `SELECT *\nFROM ${quoteIdent(schema)}.${quoteIdent(table)}\nLIMIT 100;`;
}

interface SavedQueryState {
  sql: string;
  history: string[];
  batch: BatchQueryResult | null;
  activeIdx: number;
  touched?: boolean;
}

function capBatchForStorage(batch: BatchQueryResult | null): BatchQueryResult | null {
  if (!batch) return null;
  const results = batch.results.slice(0, MAX_STORED_RESULTS).map((r) => ({
    ...r,
    rows: r.rows.slice(0, MAX_STORED_ROWS),
    row_count: r.rows.length > MAX_STORED_ROWS ? MAX_STORED_ROWS : r.row_count,
  }));
  return { results, execution_ms: batch.execution_ms };
}

function loadSavedState(key: string): SavedQueryState | null {
  try {
    const raw = localStorage.getItem(STORAGE_PREFIX + key);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<SavedQueryState> & { result?: QueryResult | null };
    const sql = typeof parsed.sql === "string" && parsed.sql.length > 0 ? parsed.sql : SAMPLE;
    const history = Array.isArray(parsed.history)
      ? parsed.history.filter((h): h is string => typeof h === "string").slice(0, HISTORY_LIMIT)
      : [];
    let batch: BatchQueryResult | null = null;
    if (parsed.batch && typeof parsed.batch === "object" && Array.isArray(parsed.batch.results)) {
      batch = parsed.batch as BatchQueryResult;
    } else if (parsed.result && typeof parsed.result === "object" && Array.isArray(parsed.result.columns)) {
      // Migrate pre-batch states (single QueryResult).
      batch = { results: [parsed.result as QueryResult], execution_ms: (parsed.result as QueryResult).execution_ms ?? 0 };
    }
    const activeIdx =
      typeof parsed.activeIdx === "number" && batch && parsed.activeIdx >= 0 && parsed.activeIdx < batch.results.length
        ? parsed.activeIdx
        : 0;
    return { sql, history, batch, activeIdx };
  } catch {
    return null;
  }
}

function saveState(key: string, state: SavedQueryState) {
  try {
    localStorage.setItem(
      STORAGE_PREFIX + key,
      JSON.stringify({
        sql: state.sql,
        history: state.history.slice(0, HISTORY_LIMIT),
        batch: capBatchForStorage(state.batch),
        activeIdx: state.activeIdx,
        touched: state.touched ?? false,
      }),
    );
  } catch {
    // Quota exceeded or storage unavailable — retry without the (potentially large) result.
    try {
      localStorage.setItem(
        STORAGE_PREFIX + key,
        JSON.stringify({ sql: state.sql, history: state.history.slice(0, HISTORY_LIMIT), batch: null, activeIdx: 0 }),
      );
    } catch {
      /* ignore */
    }
  }
}

export default function QueryView({
  persistKey,
  schema,
  table,
  engine,
}: {
  persistKey: string;
  schema: string | null;
  table: string | null;
  engine: DbEngine;
}) {
  const [sql, setSql] = useState(() => (engine === "oracle" ? ORACLE_SAMPLE : SAMPLE));
  const [batch, setBatch] = useState<BatchQueryResult | null>(null);
  const [activeIdx, setActiveIdx] = useState(0);
  const [running, setRunning] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [history, setHistory] = useState<string[]>([]);

  // Editor height and history width are draggable and persisted. The editor can
  // grow until barely any result pane is left, so results can be made as small
  // as the user likes (the drag is clamped to the visible pane, not the window).
  const rootRef = useRef<HTMLDivElement>(null);
  const editorResize = useResizable({
    storageKey: "px.queryEditorHeight",
    defaultSize: 150,
    min: 72,
    max: 4000,
    axis: "y",
    reserve: RESULT_PANE_RESERVE,
    containerRef: rootRef,
  });
  const historyResize = useResizable({
    storageKey: "px.queryHistoryWidth",
    defaultSize: 220,
    min: 150,
    max: 420,
    axis: "x",
    invert: true,
  });

  // A saved height from a taller window must not bury the result pane here.
  useEffect(() => {
    const clampToPane = () => {
      const pane = rootRef.current?.clientHeight ?? 0;
      if (pane <= 0) return;
      const limit = Math.max(72, pane - RESULT_PANE_RESERVE);
      if (editorResize.size > limit) editorResize.setSize(limit);
    };
    clampToPane();
    window.addEventListener("resize", clampToPane);
    return () => window.removeEventListener("resize", clampToPane);
  }, [editorResize.size, editorResize.setSize]);

  // ── per-connection persistence ──
  const keyRef = useRef(persistKey);
  /** True once the user typed, ran, or restored a previous session — gates selection-following. */
  const touchedRef = useRef(false);
  const stateRef = useRef<SavedQueryState>({ sql, history, batch, activeIdx, touched: false });
  stateRef.current = { sql, history, batch, activeIdx, touched: touchedRef.current };
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  // Restore persisted state on mount.
  useEffect(() => {
    const saved = loadSavedState(keyRef.current);
    if (saved) {
      setSql(saved.sql);
      setHistory(saved.history);
      setBatch(saved.batch);
      setActiveIdx(saved.activeIdx);
      // A stored state implies a previous session even if it predates the touched flag.
      touchedRef.current = saved.touched ?? true;
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // First open: show a working query for the selected table, and keep
  // following the selection until the user edits, runs, or restores a session.
  useEffect(() => {
    if (touchedRef.current) return;
    setSql(selectAllFor(schema, table, engine));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [schema, table, engine]);

  // Flush pending writes on unmount.
  useEffect(() => {
    return () => {
      if (timerRef.current !== null) {
        clearTimeout(timerRef.current);
        timerRef.current = null;
      }
      saveState(keyRef.current, stateRef.current);
    };
  }, []);

  // Connection switch: save the old connection's state, load the new one.
  // Otherwise debounce-save so every keystroke doesn't stringify a big result.
  useEffect(() => {
    if (keyRef.current !== persistKey) {
      if (timerRef.current !== null) {
        clearTimeout(timerRef.current);
        timerRef.current = null;
      }
      saveState(keyRef.current, stateRef.current);
      keyRef.current = persistKey;
      const saved = loadSavedState(persistKey);
      touchedRef.current = saved ? (saved.touched ?? true) : false;
      setSql(saved?.sql ?? selectAllFor(schema, table, engine));
      setHistory(saved?.history ?? []);
      setBatch(saved?.batch ?? null);
      setActiveIdx(saved?.activeIdx ?? 0);
      setError(null);
      return;
    }
    if (timerRef.current !== null) clearTimeout(timerRef.current);
    timerRef.current = setTimeout(() => {
      timerRef.current = null;
      saveState(persistKey, stateRef.current);
    }, SAVE_DEBOUNCE_MS);
    return () => {
      if (timerRef.current !== null) {
        clearTimeout(timerRef.current);
        timerRef.current = null;
      }
    };
  }, [persistKey, sql, history, batch, activeIdx, schema, table, engine]);

  async function run(query?: string) {
    const q = (query ?? sql).trim();
    if (!q || running) return;
    touchedRef.current = true;
    setRunning(true);
    setError(null);
    try {
      const res = await executeSqlBatch(q);
      setBatch(res);
      setActiveIdx(0);
      // Deduplicate: re-running (e.g. from history) moves the entry to the front.
      setHistory((h) => [q, ...h.filter((x) => x !== q)].slice(0, HISTORY_LIMIT));
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setRunning(false);
    }
  }

  const active: QueryResult | null = batch && batch.results.length > 0 ? (batch.results[Math.min(activeIdx, batch.results.length - 1)] ?? null) : null;

  async function exportCsv() {
    if (!active || active.columns.length === 0) return;
    const csv = buildCsv(active.columns, active.rows);
    await downloadTextFile("query-result.csv", csv, "text/csv;charset=utf-8");
  }

  async function openFile(f: File | undefined) {
    if (!f) return;
    try {
      const text = await f.text();
      touchedRef.current = true;
      setSql(text);
      setError(null);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  }

  return (
    <div ref={rootRef} className="flex min-h-0 flex-1 flex-col overflow-hidden">
      <div className="flex shrink-0 items-center gap-2 border-b border-edge px-3 py-2">
        <div className="text-[13px] font-semibold text-white">SQL Editor</div>
        <span className="hidden text-[11px] text-slate-500 lg:inline" title="Separate statements with ; — all run in order">
          multi-statement supported
        </span>
        <div className="flex-1" />
        <label
          title="Open .sql file into the editor"
          className="flex h-8 cursor-pointer items-center gap-1.5 rounded-lg border border-edge bg-white/5 px-2.5 text-xs text-slate-200 hover:bg-white/10"
        >
          <FolderOpen size={13} /> Open
          <input type="file" accept=".sql,.txt,text/sql" className="hidden" onChange={(e) => void openFile(e.target.files?.[0])} />
        </label>
        <button
          onClick={exportCsv}
          disabled={!active || active.columns.length === 0}
          className="flex h-8 items-center gap-1.5 rounded-lg border border-edge bg-white/5 px-2.5 text-xs text-slate-200 hover:bg-white/10 disabled:opacity-40"
        >
          <Download size={13} /> CSV
        </button>
        <button
          onClick={() => run()}
          disabled={running || !sql.trim()}
          className="flex h-8 items-center gap-1.5 rounded-lg bg-gradient-to-r from-neon to-violet2 px-3 text-xs font-bold text-void shadow-glow disabled:opacity-50"
        >
          <Play size={13} /> {running ? "Running…" : "Run (Ctrl+Enter)"}
        </button>
      </div>

      <textarea
        value={sql}
        onChange={(e) => {
          touchedRef.current = true;
          setSql(e.target.value);
        }}
        onKeyDown={(e) => {
          if ((e.ctrlKey || e.metaKey) && e.key === "Enter") run();
        }}
        spellCheck={false}
        style={{ height: editorResize.size }}
        className="w-full shrink-0 resize-none bg-void p-3 font-mono text-[13px] leading-relaxed text-slate-100 outline-none placeholder:text-slate-600 focus:bg-void"
        placeholder={engine === "oracle" ? "SELECT * FROM \"SCOTT\".\"EMP\" FETCH FIRST 50 ROWS ONLY;" : "SELECT * FROM public.users LIMIT 50;"}
      />
      <ResizeHandle axis="y" onPointerDown={editorResize.startDrag} onDoubleClick={editorResize.reset} title="Drag to resize the editor · double-click to reset" />

      {error && <div className="shrink-0 border-b border-red-500/30 bg-red-500/10 px-3 py-2 font-mono text-xs text-red-300">{error}</div>}

      <div className="flex min-h-0 flex-1 overflow-hidden">
        <div className="flex min-w-0 flex-1 flex-col overflow-hidden">
          <div className="flex shrink-0 flex-wrap items-center gap-2 px-3 py-1.5 text-xs text-slate-500">
            <span>Result</span>
            {batch && batch.results.length > 0 && (
              <span className="rounded-full bg-white/5 px-2 py-0.5 font-mono">
                {batch.results.length} statement{batch.results.length === 1 ? "" : "s"} · {batch.execution_ms} ms
              </span>
            )}
            {active && (
              <span className="rounded-full bg-white/5 px-2 py-0.5 font-mono">
                {active.row_count} rows · {active.execution_ms} ms · {active.command}
              </span>
            )}
            {active?.notice && <span className="truncate text-amber-300/80">{active.notice}</span>}
          </div>
          {batch && batch.results.length > 1 && (
            <div className="flex shrink-0 gap-1 overflow-x-auto border-b border-edge px-2 py-1.5">
              {batch.results.map((r, i) => (
                <button
                  key={i}
                  onClick={() => setActiveIdx(i)}
                  className={`shrink-0 rounded-lg px-2.5 py-1 font-mono text-[11px] ${
                    i === activeIdx ? "bg-neon/20 text-white" : "bg-white/5 text-slate-400 hover:bg-white/10 hover:text-slate-200"
                  }`}
                  title={`Statement ${i + 1}: ${r.command}`}
                >
                  #{i + 1} {r.command} · {r.row_count}
                </button>
              ))}
            </div>
          )}
          <DataGrid
            columns={active?.columns ?? []}
            rows={active?.rows ?? []}
            emptyHint={batch ? "Query returned no rows" : "Run a query to see results"}
            widthStorageKey="px.queryResultColWidths"
          />
        </div>
        <div className="hidden shrink-0 md:flex">
          <ResizeHandle
            axis="x"
            onPointerDown={historyResize.startDrag}
            onDoubleClick={historyResize.reset}
            title="Drag to resize the history panel · double-click to reset"
          />
          <div className="flex flex-col overflow-hidden bg-panel" style={{ width: historyResize.size }}>
            <div className="flex shrink-0 items-center gap-1.5 border-b border-edge px-3 py-2 text-xs font-semibold text-slate-300">
              <History size={13} /> History
              <div className="flex-1" />
              <button onClick={() => setHistory([])} className="text-slate-500 hover:text-white" title="Clear">
                <Trash2 size={13} />
              </button>
            </div>
            <div className="min-h-0 flex-1 overflow-y-auto p-1.5">
              {history.map((h, i) => (
                <button
                  key={i}
                  onClick={() => {
                    setSql(h);
                    run(h);
                  }}
                  className="mb-1 w-full truncate rounded-lg bg-white/[0.03] px-2 py-1.5 text-left font-mono text-[11px] text-slate-400 hover:bg-white/[0.07] hover:text-slate-200"
                  title={h}
                >
                  {h.slice(0, 80)}
                </button>
              ))}
              {history.length === 0 && <div className="p-3 text-center text-[11px] text-slate-600">No queries yet</div>}
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
