export type TableView = "data" | "structure";

export const TOOL_KINDS = ["query", "er", "info", "roles"] as const;
export type ToolKind = (typeof TOOL_KINDS)[number];

export type WorkspaceTab =
  | { id: string; kind: "table"; schema: string; table: string; view: TableView }
  | { id: ToolKind; kind: ToolKind };

type PersistedTab =
  | { kind: "table"; schema: string; table: string; view: TableView }
  | { kind: ToolKind };

interface StoredWorkspace {
  tabs: PersistedTab[];
  activeTabId: string | null;
}

const STORAGE_KEY = "postiexplorer.workspaces.v1";
const TOOL_KIND_SET = new Set<string>(TOOL_KINDS);
const VIEW_SET = new Set<string>(["data", "structure"]);

export function tableTabId(schema: string, table: string): string {
  return `table:${schema}.${table}`;
}

/** Tabs are kept per connection profile **and** database (Oracle: service). */
export function workspaceKey(profileId: string, database: string | null): string {
  return `${profileId}::${database ?? ""}`;
}

function isStoredTab(value: unknown): value is PersistedTab {
  if (!value || typeof value !== "object") return false;
  const tab = value as Record<string, unknown>;
  if (tab.kind === "table") {
    return (
      typeof tab.schema === "string" &&
      typeof tab.table === "string" &&
      typeof tab.view === "string" &&
      VIEW_SET.has(tab.view)
    );
  }
  return typeof tab.kind === "string" && TOOL_KIND_SET.has(tab.kind);
}

function hydrate(tab: PersistedTab): WorkspaceTab {
  if (tab.kind === "table") {
    return {
      id: tableTabId(tab.schema, tab.table),
      kind: "table",
      schema: tab.schema,
      table: tab.table,
      view: tab.view,
    };
  }
  return { id: tab.kind, kind: tab.kind };
}

function readAll(): Record<string, StoredWorkspace> {
  if (typeof localStorage === "undefined") return {};
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as unknown;
    return parsed && typeof parsed === "object" ? (parsed as Record<string, StoredWorkspace>) : {};
  } catch {
    return {};
  }
}

export function loadWorkspace(key: string): { tabs: WorkspaceTab[]; activeTabId: string | null } {
  const entry = readAll()[key];
  if (!entry || !Array.isArray(entry.tabs)) return { tabs: [], activeTabId: null };
  const tabs: WorkspaceTab[] = [];
  const seen = new Set<string>();
  for (const raw of entry.tabs) {
    if (!isStoredTab(raw)) continue;
    const tab = hydrate(raw);
    if (seen.has(tab.id)) continue;
    seen.add(tab.id);
    tabs.push(tab);
  }
  const active =
    typeof entry.activeTabId === "string" && seen.has(entry.activeTabId)
      ? entry.activeTabId
      : (tabs[0]?.id ?? null);
  return { tabs, activeTabId: active };
}

export function saveWorkspace(key: string, tabs: WorkspaceTab[], activeTabId: string | null): void {
  if (typeof localStorage === "undefined") return;
  try {
    const all = readAll();
    const persisted: PersistedTab[] = tabs.map((tab) =>
      tab.kind === "table"
        ? { kind: "table", schema: tab.schema, table: tab.table, view: tab.view }
        : { kind: tab.kind },
    );
    all[key] = { tabs: persisted, activeTabId };
    localStorage.setItem(STORAGE_KEY, JSON.stringify(all));
  } catch {
    /* storage unavailable / quota exceeded — tabs just stay session-local */
  }
}
