import { useEffect, useMemo, useState } from "react";
import { Braces, Info, Network, Table2, Users } from "lucide-react";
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
import { connect, disconnect, getConnectionId, listDatabases, listSchemas, listTables, testConnection } from "./lib/api";
import { loadProfiles, saveProfiles, newProfile } from "./lib/profiles";
import type { ConnectionProfile, DatabaseEntry, DbEngine, MainTab, SchemaEntry, TableEntry } from "./types";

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

  const [schema, setSchema] = useState<string | null>(null);
  const [table, setTable] = useState<string | null>(null);
  const [tab, setTab] = useState<MainTab>("data");

  const [dialog, setDialog] = useState<ConnectionProfile | null>(null);

  const active = useMemo(() => profiles.find((p) => p.id === activeId) ?? null, [profiles, activeId]);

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

  async function refreshTree() {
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
      if (!schema) {
        const all = Object.values(map).flat();
        const firstSelectable = all.find((t) => t.can_select);
        if (firstSelectable) {
          setSchema(firstSelectable.schema);
          setTable(firstSelectable.name);
        } else if (all[0]) {
          setSchema(all[0].schema);
          setTable(all[0].name);
        }
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setLoadingTree(false);
    }
  }

  async function handleConnect() {
    if (!active) return;
    setBusy(true);
    setError(null);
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
      setSchema(null);
      setTable(null);
      await refreshTree();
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
    try {
      const oldId = getConnectionId();
      await connect({ ...active, database: db });
      if (oldId) await disconnect(oldId).catch(() => {});
      setCurrentDb(db);
      setSchema(null);
      setTable(null);
      setSchemas([]);
      setTablesBySchema({});
      await refreshTree();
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
    setSchema(null);
    setTable(null);
  }

  // While connected, the UI must reflect the live connection's engine — not a
  // profile the user merely highlighted in the dropdown.
  const uiEngine: DbEngine = connected ? (connectedEngine ?? "postgres") : (active?.engine ?? "postgres");
  const isOracle = uiEngine === "oracle";
  useEffect(() => {
    if (isOracle && tab === "roles") setTab("data");
  }, [isOracle, tab]);
  const tabs: { id: MainTab; label: string; icon: typeof Table2 }[] = [
    { id: "data", label: "Data", icon: Table2 },
    { id: "structure", label: "Structure", icon: Braces },
    { id: "er", label: "ER Model", icon: Network },
    { id: "query", label: "Query", icon: Braces },
    { id: "info", label: "Server", icon: Info },
    ...(isOracle ? [] : [{ id: "roles" as MainTab, label: "Roles", icon: Users }]),
  ];

  // Query state (text, history, last result) is kept per profile + database.
  const queryPersistKey = `${activeId ?? "none"}::${currentDb ?? active?.database ?? "none"}`;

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
              profiles={profiles}
              active={active}
              connected={connected}
              engine={uiEngine}
              databases={databases}
              currentDb={currentDb}
              switchingDb={switchingDb}
              schemas={schemas}
              tablesBySchema={tablesBySchema}
              selectedSchema={schema}
              selectedTable={table}
              loadingTree={loadingTree}
              onNew={() => setDialog(newProfile(uiEngine))}
              onDelete={(id) => {
                setProfiles((p) => p.filter((x) => x.id !== id));
                if (activeId === id) setActiveId(null);
              }}
              onEdit={(p) => setActiveId(p.id)}
              onOpenSettings={(p) => setDialog(p)}
              onSelectTable={(s, t) => {
                setSchema(s);
                setTable(t);
                setTab("data");
              }}
              onSwitchDatabase={handleSwitchDatabase}
              onRefresh={refreshTree}
            />
          </div>

          <main className="flex min-w-0 flex-1 flex-col overflow-hidden bg-void/60">
            <div className="flex shrink-0 gap-1 border-b border-edge bg-panel px-2 py-1.5">
              {tabs.map((t) => (
                <button
                  key={t.id}
                  onClick={() => setTab(t.id)}
                  className={`flex h-8 items-center gap-1.5 rounded-lg px-3 text-[13px] font-medium transition ${
                    tab === t.id ? "bg-gradient-to-r from-neon/20 to-violet2/20 text-white" : "text-slate-400 hover:bg-white/5 hover:text-slate-200"
                  }`}
                >
                  <t.icon size={14} />
                  {t.label}
                </button>
              ))}
              <div className="flex-1" />
              {schema && table && (tab === "data" || tab === "structure") && (
                <div className="hidden items-center truncate px-2 font-mono text-xs text-slate-500 lg:flex">
                  {schema}.{table}
                </div>
              )}
            </div>

            <div className="flex min-h-0 flex-1 overflow-hidden">
              {tab === "data" && <TableDataView schema={schema} table={table} engine={uiEngine} />}
              {tab === "structure" && (
                <StructureView
                  schema={schema}
                  table={table}
                  engine={uiEngine}
                  tableKind={schema && table ? tablesBySchema[schema]?.find((t) => t.name === table)?.kind : undefined}
                  onRefreshTables={refreshTree}
                  onTableDropped={() => {
                    setSchema(null);
                    setTable(null);
                    setTab("data");
                  }}
                />
              )}
              {tab === "er" && <ErDiagramView key={currentDb ?? "none"} connected={connected} />}
              {/* Keep the query editor mounted while hidden so selecting another
                  table (which hops to the Data tab) never wipes its state. */}
              <div className={tab === "query" ? "flex min-h-0 flex-1 overflow-hidden" : "hidden"}>
                <QueryView persistKey={queryPersistKey} schema={schema} table={table} engine={uiEngine} />
              </div>
              {tab === "info" && (
                <InfoView key={currentDb ?? "none"} connected={connected} engine={uiEngine} />
              )}
              {tab === "roles" && !isOracle && <RolesView key={currentDb ?? "none"} connected={connected} />}
            </div>
          </main>
        </div>

        <StatusBar
          connected={connected}
          database={currentDb}
          schema={schema}
          table={table}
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
