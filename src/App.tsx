import { useEffect, useMemo, useRef, useState } from "react";
import { Braces, Info, Network, Table2, Terminal, Users, X } from "lucide-react";
import Header from "./components/Header";
import Sidebar from "./components/Sidebar";
import TableDataView from "./components/TableDataView";
import StructureView from "./components/StructureView";
import QueryView from "./components/QueryView";
import InfoView from "./components/InfoView";
import ErDiagramView from "./components/ErDiagramView";
import RolesView from "./components/RolesView";
import ConnectionDialog from "./components/ConnectionDialog";
import StatusBar from "./components/StatusBar";
import ResizeHandle from "./components/ResizeHandle";
import { useResizable } from "./lib/useResizable";
import { connect, disconnect, getConnectionId, listDatabases, listSchemas, listTables, testConnection } from "./lib/api";
import { loadProfiles, saveProfiles, newProfile } from "./lib/profiles";
import type { ConnectionProfile, DatabaseEntry, DbEngine, SchemaEntry, TableEntry } from "./types";

type TableView = "data" | "structure";
type ToolKind = "query" | "er" | "info" | "roles";

type WorkspaceTab =
  | { id: string; kind: "table"; schema: string; table: string; view: TableView }
  | { id: ToolKind; kind: ToolKind };

const TOOL_TABS: { kind: ToolKind; label: string; icon: typeof Table2 }[] = [
  { kind: "query", label: "Query", icon: Terminal },
  { kind: "er", label: "ER Model", icon: Network },
  { kind: "info", label: "Server", icon: Info },
  { kind: "roles", label: "Roles", icon: Users },
];

function tableTabId(schema: string, table: string): string {
  return `table:${schema}.${table}`;
}

export default function App() {
  const [profiles, setProfiles] = useState<ConnectionProfile[]>(() => loadProfiles());
  const [activeId, setActiveId] = useState<string | null>(() => loadProfiles()[0]?.id ?? null);
  const [connected, setConnected] = useState(false);
  const [connectedEngine, setConnectedEngine] = useState<DbEngine | null>(null);
  const [busy, setBusy] = useState(false);
  const [switchingDb, setSwitchingDb] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [latency, setLatency] = useState<number | null>(null);

  const [databases, setDatabases] = useState<DatabaseEntry[]>([]);
  const [currentDb, setCurrentDb] = useState<string | null>(null);

  const [schemas, setSchemas] = useState<SchemaEntry[]>([]);
  const [tablesBySchema, setTablesBySchema] = useState<Record<string, TableEntry[]>>({});
  const [loadingTree, setLoadingTree] = useState(false);

  // ── Workspace tabs: one per opened table, plus singleton tool views. ──
  const [tabs, setTabs] = useState<WorkspaceTab[]>([]);
  const [activeTabId, setActiveTabId] = useState<string | null>(null);
  const [lastSelection, setLastSelection] = useState<{ schema: string; table: string } | null>(null);
  const tabsRef = useRef<WorkspaceTab[]>(tabs);
  useEffect(() => {
    tabsRef.current = tabs;
  }, [tabs]);

  const [dialog, setDialog] = useState<ConnectionProfile | null>(null);

  const sidebarResize = useResizable({
    storageKey: "px.sidebarWidth",
    defaultSize: 280,
    min: 200,
    max: 520,
  });

  const active = useMemo(() => profiles.find((p) => p.id === activeId) ?? null, [profiles, activeId]);
  const activeTab = useMemo(() => tabs.find((t) => t.id === activeTabId) ?? null, [tabs, activeTabId]);
  const activeTableTab = activeTab?.kind === "table" ? activeTab : null;
  // Context for the status bar / query starter: the active table tab, or the
  // most recently opened table while a tool tab (Query, Server, …) is active.
  const contextSchema = activeTableTab?.schema ?? lastSelection?.schema ?? null;
  const contextTable = activeTableTab?.table ?? lastSelection?.table ?? null;

  useEffect(() => {
    saveProfiles(profiles);
  }, [profiles]);

  // seed a demo profile on first run so the UI is never empty
  useEffect(() => {
    if (profiles.length === 0) {
      const demo: ConnectionProfile = {
        id: "demo-local",
        name: "Localhost",
        engine: "postgres",
        host: "localhost",
        port: 5432,
        user: "postgres",
        password: "",
        database: "postgres",
        sslmode: "prefer",
      };
      setProfiles([demo]);
      setActiveId(demo.id);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  async function refreshTree(openFirst = false) {
    setLoadingTree(true);
    try {
      const s = await listSchemas();
      setSchemas(s);
      const map: Record<string, TableEntry[]> = {};
      for (const entry of s) {
        // No USAGE on the schema → listing its tables would raise
        // "permission denied" afterwards. Show an empty group instead.
        if (!entry.can_usage) {
          map[entry.name] = [];
          continue;
        }
        try {
          map[entry.name] = await listTables(entry.name);
        } catch (e) {
          // Per-schema failure (e.g. revoked mid-session) must not wipe
          // the whole tree — keep other schemas browsable.
          console.warn(`listTables(${entry.name}) failed`, e);
          map[entry.name] = [];
        }
      }
      setTablesBySchema(map);
      if (openFirst && tabsRef.current.length === 0) {
        const all = Object.values(map).flat();
        const first = all.find((t) => t.can_select) ?? all[0];
        if (first) {
          openTableTab(first.schema, first.name);
        }
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setLoadingTree(false);
    }
  }

  function openTableTab(schema: string, table: string) {
    const id = tableTabId(schema, table);
    setLastSelection({ schema, table });
    setTabs((prev) =>
      prev.some((t) => t.id === id)
        ? prev
        : [...prev, { id, kind: "table", schema, table, view: "data" }],
    );
    setActiveTabId(id);
  }

  function openToolTab(kind: ToolKind) {
    if (kind === "roles" && uiEngine === "oracle") return;
    setTabs((prev) => (prev.some((t) => t.id === kind) ? prev : [...prev, { id: kind, kind }]));
    setActiveTabId(kind);
  }

  function closeTab(id: string) {
    const index = tabs.findIndex((t) => t.id === id);
    const next = tabs.filter((t) => t.id !== id);
    setTabs(next);
    if (activeTabId === id) {
      const fallback = next[Math.min(index, next.length - 1)] ?? null;
      setActiveTabId(fallback?.id ?? null);
    }
  }

  function setTableView(id: string, view: TableView) {
    setTabs((prev) => prev.map((t) => (t.id === id && t.kind === "table" ? { ...t, view } : t)));
  }

  function closeAllTabs() {
    tabsRef.current = [];
    setTabs([]);
    setActiveTabId(null);
    setLastSelection(null);
  }

  async function handleConnect() {
    if (!active) return;
    setBusy(true);
    setError(null);
    closeAllTabs();
    try {
      const t0 = performance.now();
      await connect(active);
      setLatency(Math.round(performance.now() - t0));
      setConnectedEngine(active.engine);
      setConnected(true);
      const dbs = await listDatabases().catch(() => []);
      setDatabases(dbs);
      if (active.engine === "oracle") {
        setCurrentDb(dbs[0]?.name ?? active.database);
      } else {
        setCurrentDb(active.database.trim() !== "" ? active.database : "postgres");
      }
      await refreshTree(true);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      setConnected(false);
      setConnectedEngine(null);
    } finally {
      setBusy(false);
    }
  }

  async function handleSwitchDatabase(db: string) {
    if (!active || db === currentDb) return;
    // Oracle connections are bound to one service; there is no cross-database switch.
    if (active.engine === "oracle") return;
    const target = databases.find((d) => d.name === db);
    if (target && !target.can_connect) {
      setError(`Missing CONNECT privilege on database "${db}" — switching is disabled for the current user.`);
      return;
    }
    setSwitchingDb(true);
    setError(null);
    closeAllTabs();
    try {
      const oldId = getConnectionId();
      await connect({ ...active, database: db });
      if (oldId) await disconnect(oldId).catch(() => {});
      setCurrentDb(db);
      setSchemas([]);
      setTablesBySchema({});
      await refreshTree(true);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setSwitchingDb(false);
    }
  }

  async function handleDisconnect() {
    await disconnect();
    setConnected(false);
    setConnectedEngine(null);
    setDatabases([]);
    setCurrentDb(null);
    setSchemas([]);
    setTablesBySchema({});
    closeAllTabs();
  }

  // While connected, the UI must reflect the live connection's engine — not a
  // profile the user merely highlighted in the dropdown.
  const uiEngine: DbEngine = connected ? (connectedEngine ?? "postgres") : (active?.engine ?? "postgres");
  const isOracle = uiEngine === "oracle";
  useEffect(() => {
    if (isOracle) setTabs((prev) => prev.filter((t) => t.kind !== "roles"));
  }, [isOracle]);

  // Release a tab closed from outside the tab bar (Oracle hides Roles, table drop, …).
  useEffect(() => {
    if (activeTabId && !tabs.some((t) => t.id === activeTabId)) {
      setActiveTabId(tabs[0]?.id ?? null);
    }
  }, [tabs, activeTabId]);

  // Query state (text, history, last result) is kept per profile + database.
  const queryPersistKey = `${activeId ?? "none"}::${currentDb ?? active?.database ?? "none"}`;
  const toolTabs = TOOL_TABS.filter((t) => !(isOracle && t.kind === "roles"));

  return (
    <div className="flex h-screen w-screen flex-col overflow-hidden bg-void text-slate-100">
      {/* ambient glow */}
      <div className="pointer-events-none fixed inset-0">
        <div className="absolute -top-32 left-1/4 h-64 w-[500px] rounded-full bg-violet2/15 blur-[100px]" />
        <div className="absolute -top-20 right-1/4 h-48 w-[380px] rounded-full bg-neon/10 blur-[100px]" />
      </div>

      <div className="relative z-10 flex min-h-0 flex-1 flex-col overflow-hidden">
        <Header
          profiles={profiles}
          activeId={activeId}
          connected={connected}
          currentDb={currentDb}
          busy={busy}
          engine={uiEngine}
          onSelect={setActiveId}
          onConnect={handleConnect}
          onDisconnect={handleDisconnect}
        />

        {error && (
          <div className="shrink-0 border-b border-red-500/30 bg-red-500/10 px-4 py-1.5 text-xs text-red-300">{error}</div>
        )}

        <div className="flex min-h-0 flex-1 overflow-hidden">
          <div className="hidden sm:flex">
            <Sidebar
              width={sidebarResize.size}
              profiles={profiles}
              active={active}
              connected={connected}
              engine={uiEngine}
              databases={databases}
              currentDb={currentDb}
              switchingDb={switchingDb}
              schemas={schemas}
              tablesBySchema={tablesBySchema}
              selectedSchema={activeTableTab?.schema ?? null}
              selectedTable={activeTableTab?.table ?? null}
              loadingTree={loadingTree}
              onNew={() => setDialog(newProfile(uiEngine))}
              onDelete={(id) => {
                setProfiles((p) => p.filter((x) => x.id !== id));
                if (activeId === id) setActiveId(null);
              }}
              onEdit={(p) => setActiveId(p.id)}
              onOpenSettings={(p) => setDialog(p)}
              onSelectTable={openTableTab}
              onSwitchDatabase={handleSwitchDatabase}
              onRefresh={() => void refreshTree()}
            />
            <ResizeHandle axis="x" onPointerDown={sidebarResize.startDrag} onDoubleClick={sidebarResize.reset} title="Drag to resize the explorer · double-click to reset" />
          </div>

          <main className="flex min-w-0 flex-1 flex-col overflow-hidden bg-void/60">
            {/* Document tabs */}
            <div className="flex shrink-0 items-center gap-1 border-b border-edge bg-panel px-2 py-1.5">
              <div className="flex min-w-0 flex-1 items-center gap-1 overflow-x-auto">
                {tabs.length === 0 && <span className="px-2 text-xs text-slate-600">No open tabs</span>}
                {tabs.map((t) => {
                  const isActive = t.id === activeTabId;
                  const meta =
                    t.kind === "table"
                      ? { label: t.table, icon: Table2, title: `${t.schema}.${t.table}` }
                      : (() => {
                          const tool = TOOL_TABS.find((x) => x.kind === t.kind) ?? TOOL_TABS[0];
                          return { label: tool.label, icon: tool.icon, title: tool.label };
                        })();
                  const Icon = meta.icon;
                  return (
                    <div
                      key={t.id}
                      className={`flex h-8 shrink-0 items-center gap-1 rounded-lg border pl-2.5 pr-1 text-[13px] transition ${
                        isActive
                          ? "border-neon/40 bg-gradient-to-r from-neon/20 to-violet2/20 text-white"
                          : "border-transparent text-slate-400 hover:bg-white/5 hover:text-slate-200"
                      }`}
                    >
                      <button
                        onClick={() => setActiveTabId(t.id)}
                        title={meta.title}
                        className="flex min-w-0 items-center gap-1.5"
                      >
                        <Icon size={14} className="shrink-0" />
                        <span className="max-w-[180px] truncate">
                          {t.kind === "table" ? (
                            <>
                              <span className="font-normal text-slate-500">{t.schema}.</span>
                              {t.table}
                            </>
                          ) : (
                            meta.label
                          )}
                        </span>
                      </button>
                      <button
                        onClick={() => closeTab(t.id)}
                        title="Close tab"
                        className="grid h-5 w-5 shrink-0 place-items-center rounded text-slate-500 hover:bg-white/10 hover:text-white"
                      >
                        <X size={12} />
                      </button>
                    </div>
                  );
                })}
              </div>
              <div className="flex shrink-0 items-center gap-1 border-l border-edge pl-2">
                {toolTabs.map((tool) => (
                  <button
                    key={tool.kind}
                    onClick={() => openToolTab(tool.kind)}
                    title={`Open ${tool.label}`}
                    className={`grid h-8 w-8 place-items-center rounded-lg border transition ${
                      activeTabId === tool.kind
                        ? "border-neon/40 bg-neon/10 text-neon"
                        : "border-transparent text-slate-500 hover:bg-white/5 hover:text-slate-200"
                    }`}
                  >
                    <tool.icon size={15} />
                  </button>
                ))}
              </div>
            </div>

            {/* Table sub-views (Data / Structure) for the active table tab */}
            {activeTableTab && (
              <div className="flex shrink-0 items-center gap-1 border-b border-edge bg-panel px-2 py-1">
                {(["data", "structure"] as const).map((view) => (
                  <button
                    key={view}
                    onClick={() => setTableView(activeTableTab.id, view)}
                    className={`flex h-7 items-center gap-1.5 rounded-md px-2.5 text-xs font-medium transition ${
                      activeTableTab.view === view
                        ? "bg-white/10 text-white"
                        : "text-slate-400 hover:bg-white/5 hover:text-slate-200"
                    }`}
                  >
                    {view === "data" ? <Table2 size={13} /> : <Braces size={13} />}
                    {view === "data" ? "Data" : "Structure"}
                  </button>
                ))}
                <div className="flex-1" />
                <div className="hidden items-center truncate px-2 font-mono text-xs text-slate-500 lg:flex">
                  {activeTableTab.schema}.{activeTableTab.table}
                </div>
              </div>
            )}

            <div className="flex min-h-0 flex-1 overflow-hidden">
              {tabs.length === 0 && (
                <div className="grid flex-1 place-items-center p-8">
                  <div className="max-w-sm text-center">
                    <div className="text-sm font-semibold text-slate-200">Nothing open</div>
                    <div className="mt-1 text-[13px] text-slate-500">
                      Pick a table from the explorer to open it in a new tab — every table keeps its own tab, filters and scroll position.
                    </div>
                  </div>
                </div>
              )}
              {tabs.map((t) => {
                const visible = t.id === activeTabId;
                const cls = visible ? "flex min-h-0 flex-1 overflow-hidden" : "hidden";
                if (t.kind === "table") {
                  return (
                    <div key={t.id} className={cls}>
                      {/* Both sub-views stay mounted so filter/sort/scroll state
                          and loaded structure survive Data ↔ Structure switches. */}
                      <div className={t.view === "data" ? "flex min-h-0 flex-1 overflow-hidden" : "hidden"}>
                        <TableDataView schema={t.schema} table={t.table} engine={uiEngine} />
                      </div>
                      <div className={t.view === "structure" ? "flex min-h-0 flex-1 overflow-hidden" : "hidden"}>
                        <StructureView
                          schema={t.schema}
                          table={t.table}
                          engine={uiEngine}
                          tableKind={tablesBySchema[t.schema]?.find((x) => x.name === t.table)?.kind}
                          onRefreshTables={() => void refreshTree()}
                          onTableDropped={() => closeTab(t.id)}
                        />
                      </div>
                    </div>
                  );
                }
                if (t.kind === "query") {
                  return (
                    <div key={t.id} className={cls}>
                      <QueryView
                        persistKey={queryPersistKey}
                        schema={contextSchema}
                        table={contextTable}
                        engine={uiEngine}
                      />
                    </div>
                  );
                }
                if (t.kind === "er") {
                  return (
                    <div key={t.id} className={cls}>
                      <ErDiagramView key={currentDb ?? "none"} connected={connected} />
                    </div>
                  );
                }
                if (t.kind === "info") {
                  return (
                    <div key={t.id} className={cls}>
                      <InfoView key={currentDb ?? "none"} connected={connected} engine={uiEngine} />
                    </div>
                  );
                }
                return (
                  <div key={t.id} className={cls}>
                    {!isOracle && <RolesView key={currentDb ?? "none"} connected={connected} />}
                  </div>
                );
              })}
            </div>
          </main>
        </div>

        <StatusBar
          connected={connected}
          database={currentDb}
          schema={activeTableTab?.schema ?? null}
          table={activeTableTab?.table ?? null}
          latency={latency}
          engine={uiEngine}
        />
      </div>

      {dialog && (
        <ConnectionDialog
          initial={dialog}
          onClose={() => setDialog(null)}
          onSave={(p) => {
            setProfiles((prev) => (prev.some((x) => x.id === p.id) ? prev.map((x) => (x.id === p.id ? p : x)) : [...prev, p]));
            setActiveId(p.id);
            setDialog(null);
          }}
          onTest={async (p) => {
            const r = await testConnection(p);
            const fallback = p.engine === "oracle" ? "Oracle" : "PostgreSQL";
            return r.ok ? `OK · ${r.version ?? fallback} · ${r.latency_ms} ms` : `FAILED · ${r.error}`;
          }}
        />
      )}
    </div>
  );
}
