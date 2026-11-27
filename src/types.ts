export type SslMode = "disable" | "prefer" | "require";
export type DbEngine = "postgres" | "oracle";

export interface ConnectionProfile {
  id: string;
  name: string;
  engine: DbEngine;
  host: string;
  port: number;
  user: string;
  password: string;
  /** PostgreSQL database name or Oracle service name. */
  database: string;
  sslmode: SslMode;
}

export interface TestConnectionResult {
  ok: boolean;
  latency_ms: number;
  version?: string;
  error?: string;
}

export interface DatabaseEntry {
  name: string;
  size_pretty: string;
  owner: string;
  can_connect: boolean;
}

export interface SchemaEntry {
  name: string;
  table_count: number;
  can_usage: boolean;
  can_create: boolean;
}

export interface TableEntry {
  schema: string;
  name: string;
  kind: "table" | "view" | "materialized_view" | "foreign_table";
  rows_estimate: number;
  size_pretty: string;
  can_select: boolean;
}

export interface ColumnEntry {
  name: string;
  data_type: string;
  is_nullable: boolean;
  default_value: string | null;
  is_primary: boolean;
}

/** One data-grid filter-row entry (`value` accepts SQL Developer syntax). */
export interface ColumnFilter {
  column: string;
  value: string;
}

export interface TableDataResult {
  columns: string[];
  column_types: string[];
  rows: unknown[][];
  total: number;
  limit: number;
  offset: number;
  execution_ms: number;
  ctids: string[];
  editable: boolean;
  primary_keys: string[];
  can_select: boolean;
  can_insert: boolean;
  can_update: boolean;
  can_delete: boolean;
}

export interface QueryResult {
  columns: string[];
  rows: unknown[][];
  row_count: number;
  execution_ms: number;
  command: string;
  notice?: string;
}

export interface BatchQueryResult {
  results: QueryResult[];
  execution_ms: number;
}

export interface TableDdl {
  schema: string;
  table: string;
  kind: string;
  ddl: string;
}

export interface RoleEntry {
  name: string;
  superuser: boolean;
  inherit: boolean;
  create_role: boolean;
  create_db: boolean;
  can_login: boolean;
  replication: boolean;
  conn_limit: number;
  valid_until: string | null;
  member_count: number;
}

export interface RoleListResult {
  roles: RoleEntry[];
  current_user: string;
  is_superuser: boolean;
}

export interface RoleMemberships {
  role: string;
  member_of: string[];
  members: string[];
}

/** Attribute set for CREATE / ALTER ROLE (mirrors Rust RoleOptions). */
export interface RoleOptions {
  password: string | null;
  can_login: boolean;
  superuser: boolean;
  create_db: boolean;
  create_role: boolean;
  inherit: boolean;
  replication: boolean;
  conn_limit: number;
  valid_until: string | null;
}

export const DEFAULT_ROLE_OPTIONS: RoleOptions = {
  password: null,
  can_login: true,
  superuser: false,
  create_db: false,
  create_role: false,
  inherit: true,
  replication: false,
  conn_limit: -1,
  valid_until: null,
};

export interface ServerInfo {
  version: string;
  uptime: string;
  database: string;
  size_pretty: string;
  table_count: number;
  connection_count: number;
  max_connections: number;
}

export interface ErRelation {
  constraint_name: string;
  source_schema: string;
  source_table: string;
  source_column: string;
  target_schema: string;
  target_table: string;
  target_column: string;
}

export interface ErTable {
  schema: string;
  name: string;
  kind: string;
  rows_estimate: number;
  size_pretty: string;
  columns: ColumnEntry[];
}

export interface ErModel {
  tables: ErTable[];
  relations: ErRelation[];
}

export interface ErDetailOptions {
  showTypes: boolean;
  showNullable: boolean;
  showDefaults: boolean;
  showRowCounts: boolean;
  showViews: boolean;
  showIsolated: boolean;
  showRelationLabels: boolean;
  colorBySchema: boolean;
  /** Compact mode: show only PK / FK / linked columns, hide the rest. */
  relationsOnly: boolean;
}

export interface TablePrivileges {
  current_user: string;
  is_superuser: boolean;
  is_owner: boolean;
  select: boolean;
  insert: boolean;
  update: boolean;
  delete: boolean;
  truncate: boolean;
  references: boolean;
  trigger: boolean;
  can_alter: boolean;
  can_drop: boolean;
}

export interface SchemaPrivileges {
  current_user: string;
  is_superuser: boolean;
  is_owner: boolean;
  usage: boolean;
  create: boolean;
}

export interface NewColumnDef {
  name: string;
  data_type: string;
  is_nullable: boolean;
  default_value: string | null;
  is_primary: boolean;
}

// ── Extension points for future features (keep stable API) ──
// Future modules should implement these interfaces:
// - FunctionsExplorer, TriggersExplorer, ExtensionsManager,
//   RolesManager, ExplainAnalyzer, ImportExport, ERDiagram
export interface FutureModule {
  id: string;
  label: string;
  enabled: boolean;
}

/** Max rows per `importRows` batch (mirrors the backend 1000-row cap). */
export const IMPORT_BATCH_SIZE = 500;
/** Max rows a table CSV export will pull (paged, 1000 at a time). */
export const EXPORT_MAX_ROWS = 50000;
