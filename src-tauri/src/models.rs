use serde::{Deserialize, Serialize};

fn default_engine() -> String {
    "postgres".to_string()
}

/// Connection profile from the frontend. `id`/`name` are for UI bookkeeping,
/// `engine` selects the driver (`postgres` | `oracle`), and `sslmode` is
/// validated and reserved for the PostgreSQL TLS upgrade (see db.rs).
#[allow(dead_code)]
#[derive(Debug, Clone, Deserialize)]
pub struct ConnectionProfile {
    pub id: String,
    pub name: String,
    pub host: String,
    pub port: u16,
    pub user: String,
    pub password: String,
    /// PostgreSQL database or Oracle service name (empty = picker for PG).
    pub database: String,
    pub sslmode: String,
    #[serde(default = "default_engine")]
    pub engine: String,
}

#[derive(Debug, Serialize)]
pub struct TestConnectionResult {
    pub ok: bool,
    pub latency_ms: u64,
    pub version: Option<String>,
    pub error: Option<String>,
}

#[derive(Debug, Serialize)]
pub struct DatabaseEntry {
    pub name: String,
    pub size_pretty: String,
    pub owner: String,
    pub can_connect: bool,
}

#[derive(Debug, Serialize)]
pub struct SchemaEntry {
    pub name: String,
    pub table_count: i64,
    pub can_usage: bool,
    pub can_create: bool,
}

#[derive(Debug, Serialize)]
pub struct TableEntry {
    pub schema: String,
    pub name: String,
    pub kind: String,
    pub rows_estimate: i64,
    pub size_pretty: String,
    pub can_select: bool,
}

#[derive(Debug, Serialize, Clone)]
pub struct ColumnEntry {
    pub name: String,
    pub data_type: String,
    pub is_nullable: bool,
    pub default_value: Option<String>,
    pub is_primary: bool,
}

/// One data-grid filter-row entry.
///
/// `value` accepts SQL Developer style expressions:
/// `= 5`, `> 10`, `like %foo%`, `ilike %foo%`, `in (1, 2, 3)`, `null`,
/// `not null`, or a bare value (equality). A bare value containing `%` or
/// `_` is treated as a `LIKE` pattern.
#[derive(Debug, Clone, Deserialize)]
pub struct ColumnFilter {
    pub column: String,
    pub value: String,
}

#[derive(Debug, Serialize)]
pub struct TableDataResult {
    pub columns: Vec<String>,
    pub column_types: Vec<String>,
    pub rows: Vec<Vec<serde_json::Value>>,
    pub total: i64,
    pub limit: i64,
    pub offset: i64,
    pub execution_ms: u64,
    pub ctids: Vec<String>,
    pub editable: bool,
    pub primary_keys: Vec<String>,
    pub can_select: bool,
    pub can_insert: bool,
    pub can_update: bool,
    pub can_delete: bool,
}

#[derive(Debug, Serialize, Clone)]
pub struct QueryResult {
    pub columns: Vec<String>,
    pub rows: Vec<Vec<serde_json::Value>>,
    pub row_count: usize,
    pub execution_ms: u64,
    pub command: String,
    pub notice: Option<String>,
}

#[derive(Debug, Serialize)]
pub struct BatchQueryResult {
    pub results: Vec<QueryResult>,
    pub execution_ms: u64,
}

#[derive(Debug, Serialize)]
pub struct ServerInfo {
    pub version: String,
    pub uptime: String,
    pub database: String,
    pub size_pretty: String,
    pub table_count: i64,
    pub connection_count: i64,
    pub max_connections: i64,
}

#[derive(Debug, Serialize, Clone)]
pub struct ErTable {
    pub schema: String,
    pub name: String,
    pub kind: String,
    pub rows_estimate: i64,
    pub size_pretty: String,
    pub columns: Vec<ColumnEntry>,
}

#[derive(Debug, Serialize, Clone)]
pub struct ErRelation {
    pub constraint_name: String,
    pub source_schema: String,
    pub source_table: String,
    pub source_column: String,
    pub target_schema: String,
    pub target_table: String,
    pub target_column: String,
}

#[derive(Debug, Serialize)]
pub struct ErModel {
    pub tables: Vec<ErTable>,
    pub relations: Vec<ErRelation>,
}

#[derive(Debug, Serialize)]
pub struct TablePrivileges {
    pub current_user: String,
    pub is_superuser: bool,
    pub is_owner: bool,
    pub select: bool,
    pub insert: bool,
    pub update: bool,
    pub delete: bool,
    pub truncate: bool,
    pub references: bool,
    pub trigger: bool,
    pub can_alter: bool,
    pub can_drop: bool,
}

#[derive(Debug, Serialize)]
pub struct SchemaPrivileges {
    pub current_user: String,
    pub is_superuser: bool,
    pub is_owner: bool,
    pub usage: bool,
    pub create: bool,
}

#[derive(Debug, Clone, Deserialize)]
pub struct NewColumnDef {
    pub name: String,
    pub data_type: String,
    pub is_nullable: bool,
    pub default_value: Option<String>,
    pub is_primary: bool,
}

#[derive(Debug, Serialize)]
pub struct TableDdl {
    pub schema: String,
    pub table: String,
    /// `table` | `view` | `materialized_view` | `foreign_table` (mirrors TableEntry).
    pub kind: String,
    /// One or more `;`-terminated statements: CREATE + ALTERs + INDEXes,
    /// or `CREATE OR REPLACE VIEW …` for views.
    pub ddl: String,
}

#[derive(Debug, Serialize, Clone)]
pub struct RoleEntry {
    pub name: String,
    pub superuser: bool,
    pub inherit: bool,
    pub create_role: bool,
    pub create_db: bool,
    pub can_login: bool,
    pub replication: bool,
    pub conn_limit: i32,
    pub valid_until: Option<String>,
    pub member_count: i64,
}

#[derive(Debug, Serialize)]
pub struct RoleListResult {
    pub roles: Vec<RoleEntry>,
    pub current_user: String,
    pub is_superuser: bool,
}

#[derive(Debug, Serialize)]
pub struct RoleMemberships {
    pub role: String,
    /// Roles directly granted TO this role (it is a member of these).
    pub member_of: Vec<String>,
    /// Roles that are members OF this role (granted this role).
    pub members: Vec<String>,
}

/// Attribute set for CREATE / ALTER ROLE. `password`: `None` = leave
/// unchanged (ALTER) / no password (CREATE); `Some("")` on ALTER also
/// leaves it unchanged. `valid_until`: `None` = leave unchanged (ALTER)
/// / no expiry (CREATE); `Some("")` on ALTER clears the expiry.
#[derive(Debug, Clone, Deserialize)]
pub struct RoleOptions {
    pub password: Option<String>,
    pub can_login: bool,
    pub superuser: bool,
    pub create_db: bool,
    pub create_role: bool,
    pub inherit: bool,
    pub replication: bool,
    pub conn_limit: i32,
    pub valid_until: Option<String>,
}
