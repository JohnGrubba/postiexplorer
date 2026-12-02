//! Database layer — all PostgreSQL and Oracle access lives here.
//!
//! Design: `DbState` holds live connections keyed by connection id. Each slot
//! is a `DbConnection` (PostgreSQL `tokio_postgres::Client` or Oracle
//! `oracledb::Connection`). Every Tauri command in `main.rs` is a thin wrapper
//! around these helpers; each `op_*` function dispatches on the connection
//! type and has a PostgreSQL and an Oracle implementation.
//!
//! NOTE on PostgreSQL TLS: v0.1 connects with `NoTls` for maximum portability
//! of the single-binary build (no OpenSSL bundling). `sslmode` is accepted and
//! validated; wiring `postgres-native-tls` / `postgres-openssl` later is a
//! ~15-line change inside `connect_client()` (search for TLS TODO).
//!
//! NOTE on Oracle: `oracledb` is a pure-Rust driver, so PostgreSQL and Oracle
//! both work in the portable single binary without Oracle Instant Client.
//! Oracle's API is blocking, so Oracle calls run on `spawn_blocking` threads.

use std::{
    collections::HashMap,
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};

use chrono::{DateTime, NaiveDate, NaiveDateTime, NaiveTime, Utc};
use oracledb::{
    Connection as OraConnection, OracleIntervalDS, OracleIntervalYM, OracleNumber, OracleTimestamp,
    ToDbValue,
};
use tokio_postgres::{Client, NoTls, Row};
use uuid::Uuid;

use crate::models::*;

pub enum DbConnection {
    Postgres(Arc<tokio::sync::Mutex<Client>>),
    Oracle(Arc<Mutex<OraConnection>>),
}

impl Clone for DbConnection {
    fn clone(&self) -> Self {
        match self {
            DbConnection::Postgres(c) => DbConnection::Postgres(Arc::clone(c)),
            DbConnection::Oracle(c) => DbConnection::Oracle(Arc::clone(c)),
        }
    }
}

pub struct DbState {
    pub connections: Mutex<HashMap<String, DbConnection>>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Engine {
    Postgres,
    Oracle,
}

fn profile_engine(p: &ConnectionProfile) -> Engine {
    if p.engine.trim().eq_ignore_ascii_case("oracle") {
        Engine::Oracle
    } else {
        Engine::Postgres
    }
}

impl Default for DbState {
    fn default() -> Self {
        Self {
            connections: Mutex::new(HashMap::new()),
        }
    }
}

fn conn_string(p: &ConnectionProfile) -> String {
    // Empty database = "choose after connecting" → land on the `postgres`
    // maintenance DB; the frontend then offers the database picker.
    let db = if p.database.trim().is_empty() {
        "postgres"
    } else {
        &p.database
    };
    // TCP keepalives + `tcp_user_timeout` make the OS notice a silently dead
    // peer (Wi-Fi off, VPN drop, cable pulled). Without them an in-flight query
    // can hang forever because nothing ever times out at the socket level.
    format!(
        "host={} port={} user={} password={} dbname={} connect_timeout=8 \
         keepalives=1 keepalives_idle=30 keepalives_interval=10 keepalives_retries=3 \
         tcp_user_timeout=20000",
        p.host,
        p.port,
        escape(&p.user),
        escape(&p.password),
        escape(db),
    )
}

fn escape(s: &str) -> String {
    format!("'{}'", s.replace('\'', "''"))
}

/// Render a tokio-postgres error with its server-side fields.
/// `Error::to_string()` alone often yields just "db error" — the actionable
/// detail (severity, SQLSTATE code, message, hint) lives in `as_db_error()`.
fn pg_err(e: tokio_postgres::Error) -> String {
    if let Some(db) = e.as_db_error() {
        let mut s = format!("{} {}: {}", db.severity(), db.code().code(), db.message());
        if let Some(d) = db.detail() {
            if !d.is_empty() {
                s.push_str(&format!(" ({d})"));
            }
        }
        if let Some(h) = db.hint() {
            if !h.is_empty() {
                s.push_str(&format!(" [hint: {h}]"));
            }
        }
        return s;
    }
    format!("{e} ({e:?})")
}

fn connect_context(p: &ConnectionProfile) -> String {
    format!("{}:{}/{} as {}", p.host, p.port, p.database, p.user)
}

/// Only allow safe SQL identifiers (schema / table / column names).
/// Identifiers are always double-quoted with `"` escaped, so any non-empty
/// name without a NUL byte is safe — this must stay permissive so tables
/// with mixed-case, spaces or other legal characters remain editable.
fn ident_ok(s: &str) -> bool {
    !s.is_empty() && !s.contains('\0')
}

fn quote_ident(s: &str) -> Result<String, String> {
    if !ident_ok(s) {
        return Err(format!("unsafe identifier: {s}"));
    }
    Ok(format!("\"{}\"", s.replace('"', "\"\"")))
}

/// Quote a string as a SQL literal (`'` escaped by doubling).
fn quote_literal(s: &str) -> String {
    format!("'{}'", s.replace('\'', "''"))
}

/// Render a frontend JSON value as a SQL literal for INSERT/UPDATE.
/// Strings are quoted (PostgreSQL casts `'123'` to int, `'true'` to bool,
/// `'...'` to date/json/bytea automatically); NULL stays NULL.
fn json_to_literal(v: &serde_json::Value) -> String {
    use serde_json::Value;
    match v {
        Value::Null => "NULL".to_string(),
        Value::Bool(b) => (if *b { "TRUE" } else { "FALSE" }).to_string(),
        Value::Number(n) => n.to_string(),
        Value::String(s) => quote_literal(s),
        Value::Array(_) | Value::Object(_) => quote_literal(&v.to_string()),
    }
}

/// ctid text looks like `(0,1)` — validate strictly before interpolating.
fn validate_ctid(s: &str) -> Result<(), String> {
    let inner = s.strip_prefix('(').and_then(|r| r.strip_suffix(')'));
    match inner {
        Some(pair) => {
            let mut parts = pair.split(',');
            let ok = match (parts.next(), parts.next(), parts.next()) {
                (Some(a), Some(b), None) => {
                    !a.is_empty()
                        && !b.is_empty()
                        && a.bytes().all(|c| c.is_ascii_digit())
                        && b.bytes().all(|c| c.is_ascii_digit())
                }
                _ => false,
            };
            if ok {
                Ok(())
            } else {
                Err(format!("invalid row id: {s}"))
            }
        }
        None => Err(format!("invalid row id: {s}")),
    }
}

async fn connect_client(p: &ConnectionProfile) -> Result<Client, String> {
    // TODO(TLS): match on p.sslmode ("disable" | "prefer" | "require") and use
    //   postgres-native-tls / postgres-openssl connector for encrypted builds.
    let (client, connection) = tokio_postgres::connect(&conn_string(p), NoTls)
        .await
        .map_err(|e| format!("connect to {} failed: {}", connect_context(p), pg_err(e)))?;
    tokio::spawn(async move {
        if let Err(e) = connection.await {
            eprintln!("postgres connection error: {e}");
        }
    });
    Ok(client)
}

// ── cell conversion ──────────────────────────────────────────────

fn cell_to_json(row: &Row, idx: usize) -> serde_json::Value {
    use serde_json::{json, Value};
    let col = &row.columns()[idx];
    let t = col.type_().name();
    macro_rules! opt {
        ($ty:ty) => {
            match row.try_get::<_, Option<$ty>>(idx) {
                Ok(Some(v)) => {
                    let s = serde_json::to_value(&v).unwrap_or(Value::Null);
                    return s;
                }
                Ok(None) => return Value::Null,
                Err(_) => {}
            }
        };
    }
    match t {
        "bool" => opt!(bool),
        "int2" => opt!(i16),
        "int4" => opt!(i32),
        "int8" => opt!(i64),
        "float4" => opt!(f32),
        "float8" => opt!(f64),
        "numeric" => {
            if let Ok(v) = row.try_get::<_, Option<String>>(idx) {
                return v.map(Value::String).unwrap_or(Value::Null);
            }
        }
        "text" | "varchar" | "bpchar" | "name" | "citext" => opt!(String),
        "uuid" => opt!(Uuid),
        "json" | "jsonb" => opt!(serde_json::Value),
        "bytea" => {
            if let Ok(v) = row.try_get::<_, Option<Vec<u8>>>(idx) {
                return v
                    .map(|b| json!(format!("\\x{}", hex(&b))))
                    .unwrap_or(Value::Null);
            }
        }
        "date" => opt!(NaiveDate),
        "time" | "timetz" => opt!(NaiveTime),
        "timestamp" => opt!(NaiveDateTime),
        "timestamptz" => opt!(DateTime<Utc>),
        _ => {}
    }
    if let Ok(v) = row.try_get::<_, Option<String>>(idx) {
        return v.map(Value::String).unwrap_or(Value::Null);
    }
    if let Ok(v) = row.try_get::<_, Option<i64>>(idx) {
        return v.map(|x| json!(x)).unwrap_or(Value::Null);
    }
    if let Ok(v) = row.try_get::<_, Option<f64>>(idx) {
        return v.map(|x| json!(x)).unwrap_or(Value::Null);
    }
    Value::Null
}

fn hex(b: &[u8]) -> String {
    b.iter().map(|x| format!("{x:02x}")).collect()
}

fn rows_to_json(rows: &[Row]) -> (Vec<String>, Vec<String>, Vec<Vec<serde_json::Value>>) {
    if rows.is_empty() {
        return (vec![], vec![], vec![]);
    }
    let columns: Vec<String> = rows[0]
        .columns()
        .iter()
        .map(|c| c.name().to_string())
        .collect();
    let types: Vec<String> = rows[0]
        .columns()
        .iter()
        .map(|c| c.type_().name().to_string())
        .collect();
    let data = rows
        .iter()
        .map(|r| (0..r.len()).map(|i| cell_to_json(r, i)).collect())
        .collect();
    (columns, types, data)
}

// ── public operations ────────────────────────────────────────────

pub async fn test_connection(profile: ConnectionProfile) -> TestConnectionResult {
    if profile_engine(&profile) == Engine::Oracle {
        return test_connection_oracle(profile).await;
    }
    let t0 = Instant::now();
    match connect_client(&profile).await {
        Ok(client) => match client.query_one("SELECT version()", &[]).await {
            Ok(row) => {
                let version: String = row.get(0);
                TestConnectionResult {
                    ok: true,
                    latency_ms: t0.elapsed().as_millis() as u64,
                    version: Some(version),
                    error: None,
                }
            }
            Err(e) => TestConnectionResult {
                ok: false,
                latency_ms: t0.elapsed().as_millis() as u64,
                version: None,
                error: Some(pg_err(e)),
            },
        },
        Err(e) => TestConnectionResult {
            ok: false,
            latency_ms: t0.elapsed().as_millis() as u64,
            version: None,
            error: Some(e),
        },
    }
}

pub async fn open_connection(
    state: &DbState,
    profile: ConnectionProfile,
) -> Result<String, String> {
    let id = Uuid::new_v4().to_string();
    match profile_engine(&profile) {
        Engine::Postgres => {
            let client = connect_client(&profile).await?;
            client.query_one("SELECT 1", &[]).await.map_err(pg_err)?;
            state.connections.lock().unwrap().insert(
                id.clone(),
                DbConnection::Postgres(Arc::new(tokio::sync::Mutex::new(client))),
            );
        }
        Engine::Oracle => {
            let p = profile.clone();
            let conn = tokio::task::spawn_blocking(move || ora_connect(&p))
                .await
                .map_err(|e| format!("Oracle connection worker failed: {e}"))??;
            state
                .connections
                .lock()
                .unwrap()
                .insert(id.clone(), DbConnection::Oracle(Arc::new(Mutex::new(conn))));
        }
    }
    Ok(id)
}

pub fn close_connection(state: &DbState, connection_id: &str) {
    state.connections.lock().unwrap().remove(connection_id);
}

fn conn_for(state: &DbState, connection_id: &str) -> Result<DbConnection, String> {
    state
        .connections
        .lock()
        .unwrap()
        .get(connection_id)
        .cloned()
        .ok_or_else(|| "not connected (stale connection id)".to_string())
}

/// How long a health check may take before the connection counts as dead.
const PING_TIMEOUT: Duration = Duration::from_secs(5);

/// Liveness probe used by the frontend heartbeat (and by reconnect logic).
///
/// A session that is busy running a user query is treated as alive: the
/// heartbeat must not queue behind a long query, and it must never mistake
/// "another statement holds the connection" for "the database is gone".
/// Only an idle connection that is closed, errors or cannot answer within
/// `PING_TIMEOUT` is reported as lost.
pub async fn op_ping(state: &DbState, connection_id: &str) -> Result<(), String> {
    match conn_for(state, connection_id)? {
        DbConnection::Postgres(handle) => {
            let client = match handle.try_lock() {
                Ok(client) => client,
                Err(_) => return Ok(()),
            };
            if client.is_closed() {
                return Err("connection closed by the server".to_string());
            }
            match tokio::time::timeout(PING_TIMEOUT, client.query_one("SELECT 1", &[])).await {
                Ok(Ok(_)) => Ok(()),
                Ok(Err(e)) => Err(pg_err(e)),
                Err(_) => Err(format!(
                    "no response from server within {}s",
                    PING_TIMEOUT.as_secs()
                )),
            }
        }
        DbConnection::Oracle(conn) => {
            // Oracle's driver is blocking. Ping on the blocking pool so a dead
            // network cannot stall the async runtime; `try_lock` inside keeps
            // an already-running statement from being counted as a failure.
            let probe = tokio::task::spawn_blocking(move || {
                let guard = match conn.try_lock() {
                    Ok(guard) => guard,
                    Err(_) => return Ok(()),
                };
                guard.ping().map_err(ora_err)
            });
            match tokio::time::timeout(PING_TIMEOUT, probe).await {
                Ok(Ok(result)) => result,
                Ok(Err(e)) => Err(format!("Oracle ping worker failed: {e}")),
                Err(_) => Err(format!(
                    "no response from server within {}s",
                    PING_TIMEOUT.as_secs()
                )),
            }
        }
    }
}

fn client_for(
    state: &DbState,
    connection_id: &str,
) -> Result<Arc<tokio::sync::Mutex<Client>>, String> {
    match conn_for(state, connection_id)? {
        DbConnection::Postgres(c) => Ok(c),
        DbConnection::Oracle(_) => {
            Err("internal error: PostgreSQL operation on an Oracle connection".to_string())
        }
    }
}

pub async fn op_list_databases(
    state: &DbState,
    connection_id: &str,
) -> Result<Vec<DatabaseEntry>, String> {
    if let DbConnection::Oracle(conn) = conn_for(state, connection_id)? {
        return ora_list_databases(conn).await;
    }
    let handle = client_for(state, connection_id)?;
    let client = handle.lock().await;
    let rows = client
        .query(
            "SELECT d.datname, pg_size_pretty(pg_database_size(d.datname)), pg_get_userbyid(d.datdba),
                    has_database_privilege(d.datname, 'CONNECT')
             FROM pg_database d WHERE NOT d.datistemplate ORDER BY d.datname",
            &[],
        )
        .await
        .map_err(pg_err)?;
    Ok(rows
        .into_iter()
        .map(|r| DatabaseEntry {
            name: r.get(0),
            size_pretty: r
                .get::<_, Option<String>>(1)
                .unwrap_or_else(|| "—".to_string()),
            owner: r.get::<_, Option<String>>(2).unwrap_or_default(),
            can_connect: r.get::<_, Option<bool>>(3).unwrap_or(false),
        })
        .collect())
}

pub async fn op_list_schemas(
    state: &DbState,
    connection_id: &str,
) -> Result<Vec<SchemaEntry>, String> {
    if let DbConnection::Oracle(conn) = conn_for(state, connection_id)? {
        return ora_list_schemas(conn).await;
    }
    let handle = client_for(state, connection_id)?;
    let client = handle.lock().await;
    let rows = client
        .query(
            "SELECT n.nspname, COUNT(c.oid),
                    has_schema_privilege(n.nspname, 'USAGE'),
                    has_schema_privilege(n.nspname, 'CREATE')
             FROM pg_namespace n LEFT JOIN pg_class c ON c.relnamespace = n.oid AND c.relkind IN ('r','v','m','f','p')
             WHERE n.nspname NOT IN ('pg_toast','pg_catalog','information_schema')
             GROUP BY n.nspname ORDER BY n.nspname",
            &[],
        )
        .await
        .map_err(pg_err)?;
    Ok(rows
        .into_iter()
        .map(|r| SchemaEntry {
            name: r.get(0),
            table_count: r.get::<_, i64>(1),
            can_usage: r.get::<_, Option<bool>>(2).unwrap_or(false),
            can_create: r.get::<_, Option<bool>>(3).unwrap_or(false),
        })
        .collect())
}

pub async fn op_list_tables(
    state: &DbState,
    connection_id: &str,
    schema: &str,
) -> Result<Vec<TableEntry>, String> {
    if let DbConnection::Oracle(conn) = conn_for(state, connection_id)? {
        let schema = schema.to_string();
        return ora_list_tables(conn, schema).await;
    }
    let handle = client_for(state, connection_id)?;
    let client = handle.lock().await;
    let rows = client
        .query(
            "SELECT c.relname,
                    CASE c.relkind WHEN 'r' THEN 'table' WHEN 'p' THEN 'table' WHEN 'v' THEN 'view'
                         WHEN 'm' THEN 'materialized_view' WHEN 'f' THEN 'foreign_table' ELSE 'table' END,
                    COALESCE(c.reltuples::bigint, 0),
                    pg_size_pretty(pg_total_relation_size(c.oid)),
                    has_table_privilege(c.oid, 'SELECT')
             FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
             WHERE n.nspname = $1 AND c.relkind IN ('r','v','m','f','p')
             ORDER BY c.relname",
            &[&schema],
        )
        .await
        .map_err(pg_err)?;
    Ok(rows
        .into_iter()
        .map(|r| TableEntry {
            schema: schema.to_string(),
            name: r.get(0),
            kind: r.get(1),
            rows_estimate: r.get(2),
            // pg_total_relation_size can return NULL for a relation dropped
            // concurrently (parallel tests / other sessions) — never let a
            // missing size crash the whole tree.
            size_pretty: r
                .get::<_, Option<String>>(3)
                .unwrap_or_else(|| "—".to_string()),
            can_select: r.get::<_, Option<bool>>(4).unwrap_or(false),
        })
        .collect())
}

pub async fn op_get_columns(
    state: &DbState,
    connection_id: &str,
    schema: &str,
    table: &str,
) -> Result<Vec<ColumnEntry>, String> {
    if let DbConnection::Oracle(conn) = conn_for(state, connection_id)? {
        let schema = schema.to_string();
        let table = table.to_string();
        return ora_get_columns(conn, schema, table).await;
    }
    let handle = client_for(state, connection_id)?;
    let client = handle.lock().await;
    let rows = client
        .query(
            "SELECT col.column_name, col.data_type, (col.is_nullable = 'YES'),
                    col.column_default,
                    EXISTS (SELECT 1 FROM pg_constraint con
                            JOIN pg_class rel ON rel.oid = con.conrelid
                            JOIN pg_namespace ns ON ns.oid = rel.relnamespace
                            JOIN unnest(con.conkey) AS k(attnum) ON true
                            JOIN pg_attribute attr ON attr.attrelid = rel.oid AND attr.attnum = k.attnum
                            WHERE con.contype = 'p' AND ns.nspname = $1 AND rel.relname = $2
                              AND attr.attname = col.column_name)
             FROM information_schema.columns col
             WHERE col.table_schema = $1 AND col.table_name = $2
             ORDER BY col.ordinal_position",
            &[&schema, &table],
        )
        .await
        .map_err(pg_err)?;
    Ok(rows
        .into_iter()
        .map(|r| ColumnEntry {
            name: r.get(0),
            data_type: r.get(1),
            is_nullable: r.get(2),
            default_value: r.get(3),
            is_primary: r.get(4),
        })
        .collect())
}

async fn fetch_relkind(client: &Client, schema: &str, table: &str) -> Result<String, String> {
    let row = client
        .query_opt(
            "SELECT c.relkind::text FROM pg_class c
             JOIN pg_namespace n ON n.oid = c.relnamespace
             WHERE n.nspname = $1 AND c.relname = $2",
            &[&schema, &table],
        )
        .await
        .map_err(pg_err)?;
    row.map(|r| r.get(0))
        .ok_or_else(|| format!("table \"{schema}\".\"{table}\" not found"))
}

async fn fetch_primary_keys(
    client: &Client,
    schema: &str,
    table: &str,
) -> Result<Vec<String>, String> {
    let rows = client
        .query(
            "SELECT a.attname FROM pg_index i
             JOIN pg_class t ON t.oid = i.indrelid
             JOIN pg_namespace n ON n.oid = t.relnamespace
             JOIN pg_attribute a ON a.attrelid = t.oid AND a.attnum = ANY(i.indkey)
             WHERE n.nspname = $1 AND t.relname = $2 AND i.indisprimary
             ORDER BY a.attnum",
            &[&schema, &table],
        )
        .await
        .map_err(pg_err)?;
    Ok(rows.into_iter().map(|r| r.get(0)).collect())
}

async fn fetch_column_defs(
    client: &Client,
    schema: &str,
    table: &str,
) -> Result<(Vec<String>, Vec<String>), String> {
    let rows = client
        .query(
            "SELECT column_name, data_type FROM information_schema.columns
             WHERE table_schema = $1 AND table_name = $2 ORDER BY ordinal_position",
            &[&schema, &table],
        )
        .await
        .map_err(pg_err)?;
    Ok((
        rows.iter().map(|r| r.get(0)).collect(),
        rows.iter().map(|r| r.get(1)).collect(),
    ))
}

// ── Data-grid filter row ─────────────────────────────────────────
// The filter row accepts the same compact expressions as Oracle SQL
// Developer: `=x`, `!=x`, `<>x`, `>x`, `>=x`, `<x`, `<=x`, `like %x%`,
// `ilike %x%`, `not like`, `in (a, b)`, `null`, `not null`, or a bare
// value for equality. Wildcards in a bare value switch it to `LIKE`.

enum FilterExpr {
    /// `true` = IS NOT NULL.
    IsNull(bool),
    Compare(&'static str, String),
    Like {
        pattern: String,
        case_insensitive: bool,
        negate: bool,
    },
    In {
        values: Vec<String>,
        negate: bool,
    },
}

fn unquote_filter_value(raw: &str) -> String {
    let t = raw.trim();
    if t.len() >= 2 && t.starts_with('\'') && t.ends_with('\'') {
        t[1..t.len() - 1].replace("''", "'")
    } else {
        t.to_string()
    }
}

/// Split an `IN (...)` list on commas, keeping quoted commas intact.
fn split_filter_list(inner: &str) -> Vec<String> {
    let mut out = Vec::new();
    let mut current = String::new();
    let mut in_quote = false;
    let mut chars = inner.chars().peekable();
    while let Some(ch) = chars.next() {
        if ch == '\'' {
            if in_quote && chars.peek() == Some(&'\'') {
                current.push('\'');
                chars.next();
                continue;
            }
            in_quote = !in_quote;
            current.push(ch);
        } else if ch == ',' && !in_quote {
            out.push(unquote_filter_value(&current));
            current.clear();
        } else {
            current.push(ch);
        }
    }
    if !current.trim().is_empty() || out.is_empty() {
        out.push(unquote_filter_value(&current));
    }
    out.retain(|v| !v.trim().is_empty());
    if out.is_empty() {
        out.push(String::new());
    }
    out
}

fn parse_filter(raw: &str) -> Option<FilterExpr> {
    let s = raw.trim();
    if s.is_empty() {
        return None;
    }
    let lower = s.to_ascii_lowercase();
    match lower.as_str() {
        "null" | "is null" => return Some(FilterExpr::IsNull(false)),
        "not null" | "is not null" => return Some(FilterExpr::IsNull(true)),
        _ => {}
    }

    for (prefix, negate) in [("not in", true), ("in", false)] {
        if lower.starts_with(prefix) {
            let rest = s[prefix.len()..].trim_start();
            if rest.starts_with('(') && rest.ends_with(')') {
                return Some(FilterExpr::In {
                    values: split_filter_list(&rest[1..rest.len() - 1]),
                    negate,
                });
            }
        }
    }

    for (prefix, case_insensitive, negate) in [
        ("not ilike", true, true),
        ("not like", false, true),
        ("ilike", true, false),
        ("like", false, false),
    ] {
        if lower.starts_with(prefix) && s[prefix.len()..].starts_with(char::is_whitespace) {
            return Some(FilterExpr::Like {
                pattern: unquote_filter_value(&s[prefix.len()..]),
                case_insensitive,
                negate,
            });
        }
    }

    for (token, op) in [
        (">=", ">="),
        ("<=", "<="),
        ("<>", "<>"),
        ("!=", "<>"),
        ("=", "="),
        (">", ">"),
        ("<", "<"),
    ] {
        if let Some(rest) = s.strip_prefix(token) {
            // Bare "=" followed by nothing means "no filter".
            let value = unquote_filter_value(rest);
            if value.is_empty() {
                return None;
            }
            return Some(FilterExpr::Compare(op, value));
        }
    }

    // Bare text: wildcards imply LIKE, everything else compares for equality
    // (the SQL Developer default).
    let value = unquote_filter_value(s);
    if value.contains('%') || value.contains('_') {
        Some(FilterExpr::Like {
            pattern: value,
            case_insensitive: false,
            negate: false,
        })
    } else {
        Some(FilterExpr::Compare("=", value))
    }
}

/// Safe SQL type for `CAST($n AS …)` based on information_schema data_type.
/// Unknown/array/user-defined types fall back to a `::text` comparison.
fn pg_filter_cast(data_type: &str) -> Option<&'static str> {
    match data_type.to_ascii_lowercase().as_str() {
        "smallint" => Some("smallint"),
        "integer" => Some("integer"),
        "bigint" => Some("bigint"),
        "numeric" | "decimal" => Some("numeric"),
        "real" => Some("real"),
        "double precision" => Some("double precision"),
        "boolean" => Some("boolean"),
        "date" => Some("date"),
        "time without time zone" => Some("time"),
        "time with time zone" => Some("timetz"),
        "timestamp without time zone" => Some("timestamp"),
        "timestamp with time zone" => Some("timestamptz"),
        "text" | "character varying" | "character" | "name" => Some("text"),
        "uuid" => Some("uuid"),
        "json" => Some("json"),
        "jsonb" => Some("jsonb"),
        "xml" => Some("xml"),
        "inet" => Some("inet"),
        "cidr" => Some("cidr"),
        "macaddr" => Some("macaddr"),
        "macaddr8" => Some("macaddr8"),
        "interval" => Some("interval"),
        "money" => Some("money"),
        _ => None,
    }
}

fn pg_filter_where(
    filters: &[ColumnFilter],
    types: &HashMap<String, String>,
) -> Result<(String, Vec<String>), String> {
    let mut clauses = Vec::new();
    let mut params: Vec<String> = Vec::new();
    for f in filters {
        let Some(expr) = parse_filter(&f.value) else {
            continue;
        };
        let Some(data_type) = types.get(&f.column) else {
            return Err(format!("unknown column \"{}\" in filter row", f.column));
        };
        let qc = quote_ident(&f.column)?;
        let cast = pg_filter_cast(data_type);
        let mut bind = |v: String| {
            params.push(v);
            format!("${}", params.len())
        };
        match expr {
            FilterExpr::IsNull(negate) => {
                clauses.push(format!("{qc} IS {}NULL", if negate { "NOT " } else { "" }))
            }
            FilterExpr::Compare(op, value) => {
                let placeholder = bind(value);
                clauses.push(match cast {
                    Some(t) => format!("{qc} {op} CAST({placeholder}::text AS {t})"),
                    None => format!("{qc}::text {op} {placeholder}"),
                });
            }
            FilterExpr::Like {
                pattern,
                case_insensitive,
                negate,
            } => {
                let placeholder = bind(pattern);
                let op = match (case_insensitive, negate) {
                    (true, false) => "ILIKE",
                    (true, true) => "NOT ILIKE",
                    (false, false) => "LIKE",
                    (false, true) => "NOT LIKE",
                };
                clauses.push(format!("{qc}::text {op} {placeholder}"));
            }
            FilterExpr::In { values, negate } => {
                let placeholders: Vec<String> = values
                    .into_iter()
                    .map(|v| {
                        let p = bind(v);
                        match cast {
                            Some(t) => format!("CAST({p}::text AS {t})"),
                            None => p,
                        }
                    })
                    .collect();
                let lhs = if cast.is_some() {
                    qc
                } else {
                    format!("{qc}::text")
                };
                clauses.push(format!(
                    "{lhs} {} ({})",
                    if negate { "NOT IN" } else { "IN" },
                    placeholders.join(", ")
                ));
            }
        }
    }
    let where_sql = if clauses.is_empty() {
        String::new()
    } else {
        format!(" WHERE {}", clauses.join(" AND "))
    };
    Ok((where_sql, params))
}

fn is_iso_date(v: &str) -> bool {
    NaiveDate::parse_from_str(v, "%Y-%m-%d").is_ok()
}

fn is_iso_timestamp(v: &str) -> bool {
    NaiveDateTime::parse_from_str(v, "%Y-%m-%d %H:%M:%S").is_ok()
        || NaiveDateTime::parse_from_str(v, "%Y-%m-%dT%H:%M:%S").is_ok()
}

/// Oracle literal for a filter value. ISOs are wrapped in TO_DATE/TO_TIMESTAMP
/// so the session NLS_DATE_FORMAT cannot break common `YYYY-MM-DD` input.
fn ora_filter_literal(value: &str, data_type: &str) -> String {
    let lit = quote_literal(value);
    let dt = data_type.to_ascii_uppercase();
    if dt == "DATE" {
        if is_iso_date(value) {
            return format!("TO_DATE({lit}, 'YYYY-MM-DD')");
        }
        if is_iso_timestamp(value) {
            return format!("TO_DATE({lit}, 'YYYY-MM-DD HH24:MI:SS')");
        }
    } else if dt.starts_with("TIMESTAMP") {
        if is_iso_timestamp(value) {
            return format!("TO_TIMESTAMP({lit}, 'YYYY-MM-DD HH24:MI:SS')");
        }
        if is_iso_date(value) {
            return format!("TO_TIMESTAMP({lit}, 'YYYY-MM-DD')");
        }
    }
    lit
}

fn ora_filter_where(
    filters: &[ColumnFilter],
    types: &HashMap<String, String>,
) -> Result<String, String> {
    let mut clauses = Vec::new();
    for f in filters {
        let Some(expr) = parse_filter(&f.value) else {
            continue;
        };
        let Some(data_type) = types.get(&f.column) else {
            return Err(format!("unknown column \"{}\" in filter row", f.column));
        };
        let qc = ora_quote_ident(&f.column)?;
        match expr {
            FilterExpr::IsNull(negate) => {
                clauses.push(format!("{qc} IS {}NULL", if negate { "NOT " } else { "" }))
            }
            FilterExpr::Compare(op, value) => clauses.push(format!(
                "{qc} {op} {}",
                ora_filter_literal(&value, data_type)
            )),
            FilterExpr::Like {
                pattern,
                case_insensitive,
                negate,
            } => {
                let op = match (case_insensitive, negate) {
                    (true, false) => "LIKE",
                    (true, true) => "NOT LIKE",
                    (false, false) => "LIKE",
                    (false, true) => "NOT LIKE",
                };
                let pattern = if case_insensitive {
                    format!("UPPER({})", quote_literal(&pattern))
                } else {
                    quote_literal(&pattern)
                };
                let lhs = if case_insensitive {
                    format!("UPPER(TO_CHAR({qc}))")
                } else {
                    format!("TO_CHAR({qc})")
                };
                clauses.push(format!("{lhs} {op} {pattern}"));
            }
            FilterExpr::In { values, negate } => {
                let rendered: Vec<String> = values
                    .iter()
                    .map(|v| ora_filter_literal(v, data_type))
                    .collect();
                clauses.push(format!(
                    "{qc} {} ({})",
                    if negate { "NOT IN" } else { "IN" },
                    rendered.join(", ")
                ));
            }
        }
    }
    let where_sql = if clauses.is_empty() {
        String::new()
    } else {
        format!(" WHERE {}", clauses.join(" AND "))
    };
    Ok(where_sql)
}

pub async fn op_get_table_data(
    state: &DbState,
    connection_id: &str,
    schema: &str,
    table: &str,
    limit: i64,
    offset: i64,
    order_by: Option<String>,
    order_dir: Option<String>,
) -> Result<TableDataResult, String> {
    op_get_table_data_filtered(
        state,
        connection_id,
        schema,
        table,
        limit,
        offset,
        order_by,
        order_dir,
        &[],
    )
    .await
}

#[allow(clippy::too_many_arguments)]
pub async fn op_get_table_data_filtered(
    state: &DbState,
    connection_id: &str,
    schema: &str,
    table: &str,
    limit: i64,
    offset: i64,
    order_by: Option<String>,
    order_dir: Option<String>,
    filters: &[ColumnFilter],
) -> Result<TableDataResult, String> {
    if let DbConnection::Oracle(conn) = conn_for(state, connection_id)? {
        let schema = schema.to_string();
        let table = table.to_string();
        return ora_get_table_data(
            conn,
            schema,
            table,
            limit,
            offset,
            order_by,
            order_dir,
            filters.to_vec(),
        )
        .await;
    }
    let qs = quote_ident(schema)?;
    let qt = quote_ident(table)?;
    let limit = limit.clamp(1, 1000);
    let offset = offset.max(0);
    let handle = client_for(state, connection_id)?;
    let client = handle.lock().await;

    let relkind = fetch_relkind(&client, schema, table).await?;
    // Only heap relations carry a stable ctid we can target for UPDATE/DELETE.
    let mut editable = matches!(relkind.as_str(), "r" | "p" | "f");
    let primary_keys = fetch_primary_keys(&client, schema, table)
        .await
        .unwrap_or_default();

    // Per-privilege gating so the frontend can disable buttons up-front
    // instead of surfacing "permission denied" after the fact.
    let priv_row = client
        .query_one(
            "SELECT has_table_privilege(format('%I.%I', $1::text, $2::text), 'SELECT'),
                    has_table_privilege(format('%I.%I', $1::text, $2::text), 'INSERT'),
                    has_table_privilege(format('%I.%I', $1::text, $2::text), 'UPDATE'),
                    has_table_privilege(format('%I.%I', $1::text, $2::text), 'DELETE')",
            &[&schema, &table],
        )
        .await
        .map_err(pg_err)?;
    let can_select: bool = priv_row.get(0);
    let can_insert: bool = priv_row.get(1);
    let can_update: bool = priv_row.get(2);
    let can_delete: bool = priv_row.get(3);

    let has_filters = filters.iter().any(|f| parse_filter(&f.value).is_some());
    let (where_sql, filter_params) = if has_filters {
        let (names, data_types) = fetch_column_defs(&client, schema, table).await?;
        let types: HashMap<String, String> = names.into_iter().zip(data_types).collect();
        pg_filter_where(filters, &types)?
    } else {
        (String::new(), Vec::new())
    };
    let filter_refs: Vec<&(dyn tokio_postgres::types::ToSql + Sync)> =
        filter_params.iter().map(|p| p as _).collect();

    let total: i64 = client
        .query_one(
            &format!("SELECT COUNT(*) FROM {qs}.{qt}{where_sql}"),
            &filter_refs,
        )
        .await
        .map_err(pg_err)?
        .get(0);

    let mut order_sql = String::new();
    if let Some(col) = order_by.filter(|c| !c.is_empty()) {
        let qc = quote_ident(&col)?;
        let dir = if order_dir.as_deref() == Some("DESC") {
            "DESC"
        } else {
            "ASC"
        };
        order_sql.push_str(&format!(" ORDER BY {qc} {dir}"));
    }

    let base =
        format!("SELECT * FROM {qs}.{qt}{where_sql}{order_sql} LIMIT {limit} OFFSET {offset}");

    // Fetch ctid alongside the page so every row can be addressed for
    // UPDATE/DELETE even when the table has no primary key.
    if editable {
        let sql_ctid = format!(
            "SELECT *, ctid::text AS \"__postiexplorer_ctid\" FROM {qs}.{qt}{where_sql}{order_sql} \
             LIMIT {limit} OFFSET {offset}"
        );
        let t0 = Instant::now();
        match client.query(&sql_ctid, &filter_refs).await {
            Ok(rows) => {
                let ms = t0.elapsed().as_millis() as u64;
                if rows.is_empty() {
                    let (columns, column_types) = fetch_column_defs(&client, schema, table).await?;
                    return Ok(TableDataResult {
                        columns,
                        column_types,
                        rows: vec![],
                        total,
                        limit,
                        offset,
                        execution_ms: ms,
                        ctids: vec![],
                        editable,
                        primary_keys: primary_keys.clone(),
                        can_select,
                        can_insert,
                        can_update,
                        can_delete,
                    });
                }
                let ncols = rows[0].len();
                let ctid_idx = ncols - 1;
                let columns: Vec<String> = rows[0]
                    .columns()
                    .iter()
                    .take(ctid_idx)
                    .map(|c| c.name().to_string())
                    .collect();
                let column_types: Vec<String> = rows[0]
                    .columns()
                    .iter()
                    .take(ctid_idx)
                    .map(|c| c.type_().name().to_string())
                    .collect();
                let mut data = Vec::with_capacity(rows.len());
                let mut ctids = Vec::with_capacity(rows.len());
                for r in &rows {
                    data.push((0..ctid_idx).map(|i| cell_to_json(r, i)).collect());
                    let ctid: String = r.try_get(ctid_idx).map_err(pg_err)?;
                    ctids.push(ctid);
                }
                // Re-time cheaply: measure a no-op? Use actual query time instead.
                return Ok(TableDataResult {
                    columns,
                    column_types,
                    rows: data,
                    total,
                    limit,
                    offset,
                    execution_ms: ms,
                    ctids,
                    editable,
                    primary_keys: primary_keys.clone(),
                    can_select,
                    can_insert,
                    can_update,
                    can_delete,
                });
            }
            Err(_) => {
                // No addressable ctid (e.g. partitioned parent, foreign
                // table without ctid): fall through to a plain read-only page.
                editable = false;
            }
        }
    }

    let t0 = Instant::now();
    let rows = client.query(&base, &filter_refs).await.map_err(pg_err)?;
    let ms = t0.elapsed().as_millis() as u64;
    if rows.is_empty() {
        let (columns, column_types) = fetch_column_defs(&client, schema, table).await?;
        return Ok(TableDataResult {
            columns,
            column_types,
            rows: vec![],
            total,
            limit,
            offset,
            execution_ms: ms,
            ctids: vec![],
            editable,
            primary_keys: primary_keys.clone(),
            can_select,
            can_insert,
            can_update,
            can_delete,
        });
    }
    let (columns, column_types, data) = rows_to_json(&rows);
    let n = data.len();
    Ok(TableDataResult {
        columns,
        column_types,
        rows: data,
        total,
        limit,
        offset,
        execution_ms: ms,
        ctids: vec![String::new(); n],
        editable,
        primary_keys,
        can_select,
        can_insert,
        can_update,
        can_delete,
    })
}

pub async fn op_insert_row(
    state: &DbState,
    connection_id: &str,
    schema: &str,
    table: &str,
    values: std::collections::HashMap<String, serde_json::Value>,
) -> Result<u64, String> {
    if let DbConnection::Oracle(conn) = conn_for(state, connection_id)? {
        let schema = schema.to_string();
        let table = table.to_string();
        return ora_insert_row(conn, schema, table, values).await;
    }
    let qs = quote_ident(schema)?;
    let qt = quote_ident(table)?;
    if values.is_empty() {
        // Every column left on Default → let PostgreSQL fill the whole row.
        let sql = format!("INSERT INTO {qs}.{qt} DEFAULT VALUES");
        let handle = client_for(state, connection_id)?;
        let client = handle.lock().await;
        return client
            .execute(sql.as_str(), &[])
            .await
            .map_err(pg_err)
            .map(|n| n as u64);
    }
    let mut cols = Vec::with_capacity(values.len());
    let mut lits = Vec::with_capacity(values.len());
    // Sort for deterministic SQL (helps tests / logs).
    let mut keys: Vec<_> = values.keys().collect();
    keys.sort();
    for k in keys {
        cols.push(quote_ident(k)?);
        lits.push(json_to_literal(&values[k]));
    }
    let sql = format!(
        "INSERT INTO {qs}.{qt} ({}) VALUES ({})",
        cols.join(", "),
        lits.join(", ")
    );
    let handle = client_for(state, connection_id)?;
    let client = handle.lock().await;
    client
        .execute(sql.as_str(), &[])
        .await
        .map_err(pg_err)
        .map(|n| n as u64)
}

pub async fn op_update_row(
    state: &DbState,
    connection_id: &str,
    schema: &str,
    table: &str,
    ctid: String,
    patch: std::collections::HashMap<String, serde_json::Value>,
    defaults: Vec<String>,
) -> Result<u64, String> {
    if let DbConnection::Oracle(conn) = conn_for(state, connection_id)? {
        let schema = schema.to_string();
        let table = table.to_string();
        return ora_update_row(conn, schema, table, ctid, patch, defaults).await;
    }
    if patch.is_empty() && defaults.is_empty() {
        return Err("no changes provided".to_string());
    }
    validate_ctid(&ctid)?;
    let qs = quote_ident(schema)?;
    let qt = quote_ident(table)?;
    let mut sets = Vec::with_capacity(patch.len() + defaults.len());
    let mut keys: Vec<_> = patch.keys().collect();
    keys.sort();
    for k in keys {
        let qc = quote_ident(k)?;
        sets.push(format!("{qc} = {}", json_to_literal(&patch[k])));
    }
    let mut defaults = defaults;
    defaults.sort();
    for k in &defaults {
        let qc = quote_ident(k)?;
        sets.push(format!("{qc} = DEFAULT"));
    }
    let sql = format!(
        "UPDATE {qs}.{qt} SET {} WHERE ctid = {}",
        sets.join(", "),
        quote_literal(&ctid)
    );
    let handle = client_for(state, connection_id)?;
    let client = handle.lock().await;
    let n = client.execute(sql.as_str(), &[]).await.map_err(pg_err)? as u64;
    if n == 0 {
        return Err(
            "row no longer exists (it may have been updated or deleted) — please refresh"
                .to_string(),
        );
    }
    Ok(n)
}

pub async fn op_delete_rows(
    state: &DbState,
    connection_id: &str,
    schema: &str,
    table: &str,
    ctids: Vec<String>,
) -> Result<u64, String> {
    if let DbConnection::Oracle(conn) = conn_for(state, connection_id)? {
        let schema = schema.to_string();
        let table = table.to_string();
        return ora_delete_rows(conn, schema, table, ctids).await;
    }
    if ctids.is_empty() {
        return Err("no rows selected".to_string());
    }
    if ctids.len() > 1000 {
        return Err("too many rows selected (max 1000)".to_string());
    }
    for c in &ctids {
        validate_ctid(c)?;
    }
    let qs = quote_ident(schema)?;
    let qt = quote_ident(table)?;
    let list = ctids
        .iter()
        .map(|c| quote_literal(c))
        .collect::<Vec<_>>()
        .join(", ");
    let sql = format!("DELETE FROM {qs}.{qt} WHERE ctid IN ({list})");
    let handle = client_for(state, connection_id)?;
    let client = handle.lock().await;
    client
        .execute(sql.as_str(), &[])
        .await
        .map_err(pg_err)
        .map(|n| n as u64)
}

pub async fn op_execute_sql(
    state: &DbState,
    connection_id: &str,
    sql: &str,
) -> Result<QueryResult, String> {
    if let DbConnection::Oracle(conn) = conn_for(state, connection_id)? {
        let sql = sql.to_string();
        return ora_execute_sql(conn, sql).await;
    }
    let sql = sql.trim();
    if sql.is_empty() {
        return Err("empty query".to_string());
    }
    let handle = client_for(state, connection_id)?;
    let client = handle.lock().await;
    execute_single(&client, sql).await
}

async fn execute_single(client: &Client, sql: &str) -> Result<QueryResult, String> {
    let sql = sql.trim();
    if sql.is_empty() {
        return Err("empty query".to_string());
    }
    let t0 = Instant::now();
    let stmt = client.prepare(sql).await.map_err(pg_err)?;
    let command = sql.split_whitespace().next().unwrap_or("").to_uppercase();
    let ms_of = |t: Instant| t.elapsed().as_millis() as u64;

    if stmt.columns().is_empty() {
        let n = client.execute(sql, &[]).await.map_err(pg_err)?;
        return Ok(QueryResult {
            columns: vec![],
            rows: vec![],
            row_count: n as usize,
            execution_ms: ms_of(t0),
            command: if command.is_empty() {
                "OK".into()
            } else {
                command
            },
            notice: Some(format!("{n} rows affected")),
        });
    }
    let rows = client.query(sql, &[]).await.map_err(pg_err)?;
    let ms = ms_of(t0);
    let (columns, _t, data) = rows_to_json(&rows);
    Ok(QueryResult {
        row_count: data.len(),
        columns,
        rows: data,
        execution_ms: ms,
        command: if command.is_empty() {
            "SELECT".into()
        } else {
            command
        },
        notice: None,
    })
}

// ── multi-statement batches ────────────────────────────────────
// The SQL editor sends the whole buffer; PostgreSQL's extended protocol
// (`prepare`) only accepts a single statement, so split here and run each
// part sequentially in autocommit (same semantics as psql without an
// explicit transaction). The splitter is quote/comment aware so `;`
// inside string literals, quoted identifiers, dollar-quoted function
// bodies and comments never split.

/// Split SQL text on top-level `;`, ignoring semicolons inside
/// single-quoted strings (incl. `E'...'` escapes), double-quoted
/// identifiers, line/block comments and `$tag$...$tag$` dollar quotes.
/// Returns trimmed non-empty statements.
fn split_statements(sql: &str) -> Vec<String> {
    let chars: Vec<char> = sql.chars().collect();
    let mut out: Vec<String> = Vec::new();
    let mut cur = String::new();
    let mut i = 0;
    let n = chars.len();
    while i < n {
        let c = chars[i];
        // Line comment `-- ...` (only outside literals — we are at top level here).
        if c == '-' && i + 1 < n && chars[i + 1] == '-' {
            cur.push('-');
            cur.push('-');
            let mut j = i + 2;
            while j < n && chars[j] != '\n' {
                cur.push(chars[j]);
                j += 1;
            }
            i = j;
            continue;
        }
        // Block comment `/* ... */` with nesting (PostgreSQL nests them).
        if c == '/' && i + 1 < n && chars[i + 1] == '*' {
            let mut depth = 1usize;
            cur.push(c);
            cur.push(chars[i + 1]);
            i += 2;
            while i < n && depth > 0 {
                if chars[i] == '/' && i + 1 < n && chars[i + 1] == '*' {
                    depth += 1;
                    cur.push('/');
                    cur.push('*');
                    i += 2;
                } else if chars[i] == '*' && i + 1 < n && chars[i + 1] == '/' {
                    depth -= 1;
                    cur.push('*');
                    cur.push('/');
                    i += 2;
                } else {
                    cur.push(chars[i]);
                    i += 1;
                }
            }
            continue;
        }
        // Single-quoted string. Detect `E'...'` prefix for backslash escapes:
        // the last non-space char before the quote is E/e preceded by a
        // non-identifier char (or start).
        if c == '\'' {
            let trimmed = cur.trim_end();
            let esc = trimmed
                .strip_suffix(|ch: char| ch == 'E' || ch == 'e')
                .map(|rest| {
                    rest.chars()
                        .last()
                        .map(|p| !p.is_alphanumeric() && p != '_')
                        .unwrap_or(true)
                })
                .unwrap_or(false);
            cur.push(c);
            i += 1;
            while i < n {
                let d = chars[i];
                cur.push(d);
                if esc && d == '\\' && i + 1 < n {
                    cur.push(chars[i + 1]);
                    i += 2;
                    continue;
                }
                if d == '\'' {
                    if i + 1 < n && chars[i + 1] == '\'' {
                        cur.push('\'');
                        i += 2;
                        continue;
                    }
                    i += 1;
                    break;
                }
                i += 1;
            }
            continue;
        }
        // Double-quoted identifier with `""` escape.
        if c == '"' {
            cur.push(c);
            i += 1;
            while i < n {
                cur.push(chars[i]);
                if chars[i] == '"' {
                    if i + 1 < n && chars[i + 1] == '"' {
                        cur.push('"');
                        i += 2;
                        continue;
                    }
                    i += 1;
                    break;
                }
                i += 1;
            }
            continue;
        }
        // Dollar-quoted string `$tag$...$tag$` (tag empty or identifier-like).
        if c == '$' {
            if let Some((tag, delim_len)) = parse_dollar_open(&chars, i) {
                let close: String = format!("${tag}$");
                cur.push_str(&close);
                i += delim_len;
                while i < n {
                    if matches_close(&chars, i, &close) {
                        for ch in close.chars() {
                            cur.push(ch);
                        }
                        i += close.chars().count();
                        break;
                    }
                    cur.push(chars[i]);
                    i += 1;
                }
                continue;
            }
            cur.push(c);
            i += 1;
            continue;
        }
        if c == ';' {
            let stmt = cur.trim().to_string();
            if !stmt.is_empty() {
                out.push(stmt);
            }
            cur.clear();
            i += 1;
            continue;
        }
        cur.push(c);
        i += 1;
    }
    let tail = cur.trim().to_string();
    if !tail.is_empty() {
        out.push(tail);
    }
    out
}

/// Parse a `$tag$` opening delimiter at `chars[i]`.
/// Returns the tag and its char length (`$$` → ("", 2)).
fn parse_dollar_open(chars: &[char], i: usize) -> Option<(String, usize)> {
    if chars[i] != '$' {
        return None;
    }
    let mut j = i + 1;
    let mut tag = String::new();
    while j < chars.len() && chars[j] != '$' {
        let ch = chars[j];
        if ch.is_alphanumeric() || ch == '_' {
            // Tags must not start with a digit (`$1` is a parameter, not a quote).
            if tag.is_empty() && ch.is_ascii_digit() {
                return None;
            }
            if tag.len() >= 32 {
                return None;
            }
            tag.push(ch);
            j += 1;
        } else {
            return None;
        }
    }
    if j >= chars.len() || chars[j] != '$' {
        return None;
    }
    // `$1` / `$12` (bare parameter) has no second `$` — handled above by
    // the digit check; `$tag` without closing `$` is not a quote.
    let delim_len = j - i + 1;
    Some((tag, delim_len))
}

fn matches_close(chars: &[char], i: usize, close: &str) -> bool {
    let need: Vec<char> = close.chars().collect();
    if i + need.len() > chars.len() {
        return false;
    }
    chars[i..i + need.len()].iter().collect::<String>() == close
}

/// True when a statement holds nothing but whitespace and comments.
fn statement_is_empty(s: &str) -> bool {
    let chars: Vec<char> = s.chars().collect();
    let mut i = 0;
    let n = chars.len();
    while i < n {
        let c = chars[i];
        if c.is_whitespace() || c == ';' {
            i += 1;
            continue;
        }
        if c == '-' && i + 1 < n && chars[i + 1] == '-' {
            while i < n && chars[i] != '\n' {
                i += 1;
            }
            continue;
        }
        if c == '/' && i + 1 < n && chars[i + 1] == '*' {
            let mut depth = 1usize;
            i += 2;
            while i < n && depth > 0 {
                if chars[i] == '/' && i + 1 < n && chars[i + 1] == '*' {
                    depth += 1;
                    i += 2;
                } else if chars[i] == '*' && i + 1 < n && chars[i + 1] == '/' {
                    depth -= 1;
                    i += 2;
                } else {
                    i += 1;
                }
            }
            continue;
        }
        return false;
    }
    true
}

pub async fn op_execute_sql_batch(
    state: &DbState,
    connection_id: &str,
    sql: &str,
) -> Result<BatchQueryResult, String> {
    if let DbConnection::Oracle(conn) = conn_for(state, connection_id)? {
        let sql = sql.to_string();
        return ora_execute_sql_batch(conn, sql).await;
    }
    if sql.trim().is_empty() {
        return Err("empty query".to_string());
    }
    let stmts: Vec<String> = split_statements(sql)
        .into_iter()
        .filter(|s| !statement_is_empty(s))
        .collect();
    if stmts.is_empty() {
        return Err("empty query".to_string());
    }
    if stmts.len() > 100 {
        return Err("too many statements (max 100 per batch)".to_string());
    }
    let handle = client_for(state, connection_id)?;
    let client = handle.lock().await;
    let t0 = Instant::now();
    let mut results = Vec::with_capacity(stmts.len());
    for (idx, stmt) in stmts.iter().enumerate() {
        match execute_single(&client, stmt).await {
            Ok(r) => results.push(r),
            Err(e) => return Err(format!("statement {} failed: {}", idx + 1, e)),
        }
    }
    Ok(BatchQueryResult {
        results,
        execution_ms: t0.elapsed().as_millis() as u64,
    })
}

// ── CSV import: multi-row INSERT from parsed frontend rows ─────
// The frontend parses CSV (quotes, BOM, newlines) and sends strings;
// PostgreSQL casts quoted literals (`'123'` → int, `'true'` → bool)
// automatically, so no per-type conversion is needed here. Identifiers
// are quoted, values rendered as literals — an injection attempt in a
// cell lands as a string literal, never as SQL.

pub async fn op_import_rows(
    state: &DbState,
    connection_id: &str,
    schema: &str,
    table: &str,
    columns: Vec<String>,
    rows: Vec<Vec<serde_json::Value>>,
) -> Result<u64, String> {
    if let DbConnection::Oracle(conn) = conn_for(state, connection_id)? {
        let schema = schema.to_string();
        let table = table.to_string();
        return ora_import_rows(conn, schema, table, columns, rows).await;
    }
    if columns.is_empty() {
        return Err("no columns provided".to_string());
    }
    if columns.len() > 100 {
        return Err("too many columns (max 100)".to_string());
    }
    if rows.is_empty() {
        return Err("no rows provided".to_string());
    }
    if rows.len() > 1000 {
        return Err("too many rows per batch (max 1000 — split the import)".to_string());
    }
    let qs = quote_ident(schema)?;
    let qt = quote_ident(table)?;
    let mut seen = std::collections::HashSet::new();
    let mut qcols = Vec::with_capacity(columns.len());
    for c in &columns {
        let t = c.trim();
        if t.is_empty() {
            return Err("column name is required".to_string());
        }
        if !seen.insert(t.to_lowercase()) {
            return Err(format!("duplicate column: {t}"));
        }
        qcols.push(quote_ident(t)?);
    }
    for (ri, r) in rows.iter().enumerate() {
        if r.len() != columns.len() {
            return Err(format!(
                "row {} has {} values, expected {}",
                ri + 1,
                r.len(),
                columns.len()
            ));
        }
    }
    let mut tuples = Vec::with_capacity(rows.len());
    for r in &rows {
        let lits: Vec<String> = r.iter().map(json_to_literal).collect();
        tuples.push(format!("({})", lits.join(", ")));
    }
    let sql = format!(
        "INSERT INTO {qs}.{qt} ({}) VALUES {}",
        qcols.join(", "),
        tuples.join(", ")
    );
    // Guard against absurdly large statements (10 MB cap).
    if sql.len() > 10_000_000 {
        return Err("import batch too large (max ~10 MB per batch — split the import)".to_string());
    }
    let handle = client_for(state, connection_id)?;
    let client = handle.lock().await;
    client
        .execute(sql.as_str(), &[])
        .await
        .map_err(pg_err)
        .map(|n| n as u64)
}

pub async fn op_server_info(state: &DbState, connection_id: &str) -> Result<ServerInfo, String> {
    if let DbConnection::Oracle(conn) = conn_for(state, connection_id)? {
        return ora_server_info(conn).await;
    }
    let handle = client_for(state, connection_id)?;
    let client = handle.lock().await;
    let version: String = client
        .query_one("SELECT version()", &[])
        .await
        .map_err(pg_err)?
        .get(0);
    let db: String = client
        .query_one("SELECT current_database()", &[])
        .await
        .map_err(pg_err)?
        .get(0);
    let size: String = client
        .query_one(
            "SELECT pg_size_pretty(pg_database_size(current_database()))",
            &[],
        )
        .await
        .map_err(pg_err)?
        .get(0);
    let tables: i64 = client
        .query_one("SELECT COUNT(*) FROM pg_tables WHERE schemaname NOT IN ('pg_catalog','information_schema')", &[])
        .await
        .map_err(pg_err)?
        .get(0);
    let conns: i64 = client
        .query_one("SELECT COUNT(*) FROM pg_stat_activity", &[])
        .await
        .map_err(pg_err)?
        .get(0);
    let maxc: String = client
        .query_one("SHOW max_connections", &[])
        .await
        .map_err(pg_err)?
        .get(0);
    let up: String = client
        .query_one("SELECT COALESCE(EXTRACT(EPOCH FROM (now() - pg_postmaster_start_time()))::bigint::text, '0')", &[])
        .await
        .map_err(pg_err)?
        .get(0);
    let secs: i64 = up.parse().unwrap_or(0);
    Ok(ServerInfo {
        version,
        uptime: format!(
            "{}d {:02}:{:02}",
            secs / 86400,
            (secs % 86400) / 3600,
            (secs % 3600) / 60
        ),
        database: db,
        size_pretty: size,
        table_count: tables,
        connection_count: conns,
        max_connections: maxc.parse().unwrap_or(100),
    })
}

// ── ER model ───────────────────────────────────────────────────
// Returns every user table/view (+ its columns) and every foreign-key
// edge in one round-trip batch, so the frontend can render an ER diagram
// without N+1 queries.

pub async fn op_get_er_model(state: &DbState, connection_id: &str) -> Result<ErModel, String> {
    if let DbConnection::Oracle(conn) = conn_for(state, connection_id)? {
        return ora_get_er_model(conn).await;
    }
    let handle = client_for(state, connection_id)?;
    let client = handle.lock().await;

    // 1) tables across all user schemas
    let table_rows = client
        .query(
            "SELECT n.nspname,
                    c.relname,
                    CASE c.relkind WHEN 'r' THEN 'table' WHEN 'p' THEN 'table' WHEN 'v' THEN 'view'
                         WHEN 'm' THEN 'materialized_view' WHEN 'f' THEN 'foreign_table' ELSE 'table' END,
                    COALESCE(c.reltuples::bigint, 0),
                    pg_size_pretty(pg_total_relation_size(c.oid))
             FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
             WHERE n.nspname NOT IN ('pg_toast','pg_catalog','information_schema')
               AND c.relkind IN ('r','v','m','f','p')
             ORDER BY n.nspname, c.relname",
            &[],
        )
        .await
        .map_err(pg_err)?;

    // 2) columns for all those tables in one query (PK flag via pg_constraint)
    let col_rows = client
        .query(
            "SELECT col.table_schema, col.table_name, col.column_name, col.data_type,
                    (col.is_nullable = 'YES'), col.column_default,
                    EXISTS (SELECT 1 FROM pg_constraint con
                            JOIN pg_class rel ON rel.oid = con.conrelid
                            JOIN pg_namespace ns ON ns.oid = rel.relnamespace
                            JOIN unnest(con.conkey) AS k(attnum) ON true
                            JOIN pg_attribute attr ON attr.attrelid = rel.oid AND attr.attnum = k.attnum
                            WHERE con.contype = 'p'
                              AND ns.nspname = col.table_schema
                              AND rel.relname = col.table_name
                              AND attr.attname = col.column_name)
             FROM information_schema.columns col
             WHERE col.table_schema NOT IN ('pg_toast','pg_catalog','information_schema')
             ORDER BY col.table_schema, col.table_name, col.ordinal_position",
            &[],
        )
        .await
        .map_err(pg_err)?;

    use std::collections::HashMap;
    let mut cols_by_table: HashMap<(String, String), Vec<ColumnEntry>> = HashMap::new();
    for r in col_rows {
        let schema: String = r.get(0);
        let table: String = r.get(1);
        let entry = ColumnEntry {
            name: r.get(2),
            data_type: r.get(3),
            is_nullable: r.get(4),
            default_value: r.get(5),
            is_primary: r.get(6),
        };
        cols_by_table
            .entry((schema, table))
            .or_default()
            .push(entry);
    }

    let mut tables = Vec::with_capacity(table_rows.len());
    for r in table_rows {
        let schema: String = r.get(0);
        let name: String = r.get(1);
        let kind: String = r.get(2);
        let rows_estimate: i64 = r.get(3);
        let size_pretty: String = r
            .get::<_, Option<String>>(4)
            .unwrap_or_else(|| "—".to_string());
        let columns = cols_by_table
            .remove(&(schema.clone(), name.clone()))
            .unwrap_or_default();
        tables.push(ErTable {
            schema,
            name,
            kind,
            rows_estimate,
            size_pretty,
            columns,
        });
    }

    // 3) foreign-key edges (one row per column pair, supports composite FKs)
    let fk_rows = client
        .query(
            "SELECT con.conname,
                    ns.nspname, cl.relname, a.attname,
                    tns.nspname, tcl.relname, ta.attname
             FROM pg_constraint con
             JOIN pg_class cl ON cl.oid = con.conrelid
             JOIN pg_namespace ns ON ns.oid = cl.relnamespace
             JOIN pg_class tcl ON tcl.oid = con.confrelid
             JOIN pg_namespace tns ON tns.oid = tcl.relnamespace
             JOIN LATERAL unnest(con.conkey) WITH ORDINALITY AS k(attnum, ord) ON true
             JOIN pg_attribute a ON a.attrelid = cl.oid AND a.attnum = k.attnum
             JOIN LATERAL unnest(con.confkey) WITH ORDINALITY AS fk(attnum, ord) ON fk.ord = k.ord
             JOIN pg_attribute ta ON ta.attrelid = tcl.oid AND ta.attnum = fk.attnum
             WHERE con.contype = 'f'
               AND ns.nspname NOT IN ('pg_toast','pg_catalog','information_schema')
               AND tns.nspname NOT IN ('pg_toast','pg_catalog','information_schema')
             ORDER BY ns.nspname, cl.relname, k.ord",
            &[],
        )
        .await
        .map_err(pg_err)?;

    let relations = fk_rows
        .into_iter()
        .map(|r| ErRelation {
            constraint_name: r.get(0),
            source_schema: r.get(1),
            source_table: r.get(2),
            source_column: r.get(3),
            target_schema: r.get(4),
            target_table: r.get(5),
            target_column: r.get(6),
        })
        .collect();

    Ok(ErModel { tables, relations })
}

// ── privileges: up-front gating so the UI disables what the user may not do ──

async fn fetch_whoami(client: &Client) -> Result<(String, bool), String> {
    let row = client
        .query_one(
            "SELECT current_user, COALESCE((SELECT rolsuper FROM pg_roles WHERE rolname = current_user), false)",
            &[],
        )
        .await
        .map_err(pg_err)?;
    Ok((row.get(0), row.get(1)))
}

pub async fn op_get_table_privileges(
    state: &DbState,
    connection_id: &str,
    schema: &str,
    table: &str,
) -> Result<TablePrivileges, String> {
    if let DbConnection::Oracle(conn) = conn_for(state, connection_id)? {
        let schema = schema.to_string();
        let table = table.to_string();
        return ora_get_table_privileges(conn, schema, table).await;
    }
    if schema.is_empty() || table.is_empty() {
        return Err("schema and table are required".to_string());
    }
    let handle = client_for(state, connection_id)?;
    let client = handle.lock().await;
    // Existence check first so has_table_privilege never errors on a missing rel.
    fetch_relkind(&client, schema, table).await?;
    let (current_user, is_superuser) = fetch_whoami(&client).await?;

    let priv_row = client
        .query_one(
            "SELECT has_table_privilege(format('%I.%I', $1::text, $2::text), 'SELECT'),
                    has_table_privilege(format('%I.%I', $1::text, $2::text), 'INSERT'),
                    has_table_privilege(format('%I.%I', $1::text, $2::text), 'UPDATE'),
                    has_table_privilege(format('%I.%I', $1::text, $2::text), 'DELETE'),
                    has_table_privilege(format('%I.%I', $1::text, $2::text), 'TRUNCATE'),
                    has_table_privilege(format('%I.%I', $1::text, $2::text), 'REFERENCES'),
                    has_table_privilege(format('%I.%I', $1::text, $2::text), 'TRIGGER')",
            &[&schema, &table],
        )
        .await
        .map_err(pg_err)?;
    let (select, insert, update, delete, truncate, references, trigger): (
        bool,
        bool,
        bool,
        bool,
        bool,
        bool,
        bool,
    ) = (
        priv_row.get(0),
        priv_row.get(1),
        priv_row.get(2),
        priv_row.get(3),
        priv_row.get(4),
        priv_row.get(5),
        priv_row.get(6),
    );

    // Ownership via role membership (covers direct owner + member of owning role).
    let owner_row = client
        .query_one(
            "SELECT c.relowner::regrole::text, pg_has_role(current_user, c.relowner, 'MEMBER')
             FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
             WHERE n.nspname = $1 AND c.relname = $2",
            &[&schema, &table],
        )
        .await
        .map_err(pg_err)?;
    let owner_name: String = owner_row.get(0);
    let is_member: bool = owner_row.get(1);
    let is_owner = is_member || owner_name == current_user;
    let can_alter = is_owner || is_superuser;
    Ok(TablePrivileges {
        current_user,
        is_superuser,
        is_owner,
        select,
        insert,
        update,
        delete,
        truncate,
        references,
        trigger,
        can_alter,
        can_drop: can_alter,
    })
}

pub async fn op_get_schema_privileges(
    state: &DbState,
    connection_id: &str,
    schema: &str,
) -> Result<SchemaPrivileges, String> {
    if let DbConnection::Oracle(conn) = conn_for(state, connection_id)? {
        let schema = schema.to_string();
        return ora_get_schema_privileges(conn, schema).await;
    }
    if schema.is_empty() {
        return Err("schema is required".to_string());
    }
    let handle = client_for(state, connection_id)?;
    let client = handle.lock().await;
    let (current_user, is_superuser) = fetch_whoami(&client).await?;
    let priv_row = client
        .query_one(
            "SELECT has_schema_privilege($1, 'USAGE'), has_schema_privilege($1, 'CREATE')",
            &[&schema],
        )
        .await
        .map_err(pg_err)?;
    let usage: bool = priv_row.get(0);
    let create: bool = priv_row.get(1);
    let owner_row = client
        .query_opt(
            "SELECT nspowner::regrole::text, pg_has_role(current_user, nspowner, 'MEMBER')
             FROM pg_namespace WHERE nspname = $1",
            &[&schema],
        )
        .await
        .map_err(pg_err)?;
    let (is_owner, owner_name) = match owner_row {
        Some(r) => {
            let owner: String = r.get(0);
            let member: bool = r.get(1);
            (member || owner == current_user, owner)
        }
        None => (false, String::new()),
    };
    let _ = owner_name;
    Ok(SchemaPrivileges {
        current_user,
        is_superuser,
        is_owner,
        usage,
        create,
    })
}

// ── DDL: structure editing + table creation ──────────────────────
// Identifiers are always quoted via quote_ident. Type names and DEFAULT
// expressions are raw SQL fragments: they are validated to block statement
// chaining (`;`, NUL) — the Query tab already lets a privileged user run
// arbitrary SQL, so this is a guardrail against accidents, not a privilege
// boundary.

fn validate_column_type(t: &str) -> Result<String, String> {
    let trimmed = t.trim();
    if trimmed.is_empty() {
        return Err("column type is required".to_string());
    }
    if trimmed.len() > 100 {
        return Err("column type too long".to_string());
    }
    if trimmed.contains('\0') || trimmed.contains(';') {
        return Err(format!("unsafe column type: {t}"));
    }
    if trimmed.contains("--") || trimmed.contains("/*") {
        return Err(format!("unsafe column type: {t}"));
    }
    if trimmed.contains('\'') {
        return Err(format!("unsafe column type: {t}"));
    }
    if !trimmed
        .chars()
        .all(|c| c.is_alphanumeric() || " _(),.[]\"".contains(c))
    {
        return Err(format!("unsafe column type: {t}"));
    }
    Ok(trimmed.to_string())
}

fn validate_default_expr(d: &str) -> Result<String, String> {
    let trimmed = d.trim();
    if trimmed.is_empty() {
        return Err("default expression is empty".to_string());
    }
    if trimmed.len() > 1000 {
        return Err("default expression too long".to_string());
    }
    if trimmed.contains('\0') || trimmed.contains(';') {
        return Err("unsafe default expression (statement chaining is not allowed)".to_string());
    }
    Ok(trimmed.to_string())
}

fn validate_table_name(t: &str) -> Result<(), String> {
    if t.trim().is_empty() {
        return Err("table name is required".to_string());
    }
    if t.len() > 63 {
        return Err("table name too long (max 63 chars)".to_string());
    }
    // Reuse identifier quoting as validation (rejects NUL / empty).
    quote_ident(t.trim()).map(|_| ())
}

fn column_sql(col: &NewColumnDef, inline_pk: bool) -> Result<String, String> {
    let qc = quote_ident(col.name.trim())?;
    if col.name.trim().is_empty() {
        return Err("column name is required".to_string());
    }
    let ty = validate_column_type(&col.data_type)?;
    let mut s = format!("{qc} {ty}");
    if !col.is_nullable {
        s.push_str(" NOT NULL");
    }
    if let Some(d) = col.default_value.as_deref() {
        let t = d.trim();
        if !t.is_empty() {
            s.push_str(&format!(" DEFAULT {}", validate_default_expr(t)?));
        }
    }
    if inline_pk && col.is_primary {
        s.push_str(" PRIMARY KEY");
    }
    Ok(s)
}

pub async fn op_create_table(
    state: &DbState,
    connection_id: &str,
    schema: &str,
    table: &str,
    columns: Vec<NewColumnDef>,
) -> Result<u64, String> {
    if let DbConnection::Oracle(conn) = conn_for(state, connection_id)? {
        let schema = schema.to_string();
        let table = table.to_string();
        return ora_create_table(conn, schema, table, columns).await;
    }
    validate_table_name(table)?;
    let qs = quote_ident(schema)?;
    let qt = quote_ident(table.trim())?;
    if columns.is_empty() {
        return Err("at least one column is required".to_string());
    }
    if columns.len() > 100 {
        return Err("too many columns (max 100)".to_string());
    }
    let mut seen = std::collections::HashSet::new();
    for c in &columns {
        let n = c.name.trim();
        if n.is_empty() {
            return Err("column name is required".to_string());
        }
        if !seen.insert(n.to_lowercase()) {
            return Err(format!("duplicate column name: {n}"));
        }
    }
    let pk_cols: Vec<String> = columns
        .iter()
        .filter(|c| c.is_primary)
        .map(|c| quote_ident(c.name.trim()))
        .collect::<Result<Vec<_>, _>>()?;
    // Inline single-column PK, table constraint otherwise (avoids duplicate syntax).
    let inline_pk = pk_cols.len() == 1;
    let mut defs = Vec::with_capacity(columns.len() + 1);
    for c in &columns {
        defs.push(column_sql(c, inline_pk)?);
    }
    if pk_cols.len() > 1 {
        defs.push(format!("PRIMARY KEY ({})", pk_cols.join(", ")));
    }
    let sql = format!("CREATE TABLE {qs}.{qt} ({})", defs.join(", "));
    let handle = client_for(state, connection_id)?;
    let client = handle.lock().await;
    client
        .execute(sql.as_str(), &[])
        .await
        .map_err(pg_err)
        .map(|n| n as u64)
}

pub async fn op_drop_table(
    state: &DbState,
    connection_id: &str,
    schema: &str,
    table: &str,
) -> Result<u64, String> {
    if let DbConnection::Oracle(conn) = conn_for(state, connection_id)? {
        let schema = schema.to_string();
        let table = table.to_string();
        return ora_drop_table(conn, schema, table).await;
    }
    let qs = quote_ident(schema)?;
    let qt = quote_ident(table)?;
    let sql = format!("DROP TABLE {qs}.{qt}");
    let handle = client_for(state, connection_id)?;
    let client = handle.lock().await;
    client
        .execute(sql.as_str(), &[])
        .await
        .map_err(pg_err)
        .map(|n| n as u64)
}

pub async fn op_add_column(
    state: &DbState,
    connection_id: &str,
    schema: &str,
    table: &str,
    column: NewColumnDef,
) -> Result<u64, String> {
    if let DbConnection::Oracle(conn) = conn_for(state, connection_id)? {
        let schema = schema.to_string();
        let table = table.to_string();
        return ora_add_column(conn, schema, table, column).await;
    }
    let qs = quote_ident(schema)?;
    let qt = quote_ident(table)?;
    let def = column_sql(&column, column.is_primary)?;
    let sql = format!("ALTER TABLE {qs}.{qt} ADD COLUMN {def}");
    let handle = client_for(state, connection_id)?;
    let client = handle.lock().await;
    client
        .execute(sql.as_str(), &[])
        .await
        .map_err(pg_err)
        .map(|n| n as u64)
}

pub async fn op_drop_column(
    state: &DbState,
    connection_id: &str,
    schema: &str,
    table: &str,
    column: &str,
) -> Result<u64, String> {
    if let DbConnection::Oracle(conn) = conn_for(state, connection_id)? {
        let schema = schema.to_string();
        let table = table.to_string();
        let column = column.to_string();
        return ora_drop_column(conn, schema, table, column).await;
    }
    let qs = quote_ident(schema)?;
    let qt = quote_ident(table)?;
    let qc = quote_ident(column)?;
    let sql = format!("ALTER TABLE {qs}.{qt} DROP COLUMN {qc}");
    let handle = client_for(state, connection_id)?;
    let client = handle.lock().await;
    client
        .execute(sql.as_str(), &[])
        .await
        .map_err(pg_err)
        .map(|n| n as u64)
}

pub async fn op_rename_column(
    state: &DbState,
    connection_id: &str,
    schema: &str,
    table: &str,
    old_name: &str,
    new_name: &str,
) -> Result<u64, String> {
    if let DbConnection::Oracle(conn) = conn_for(state, connection_id)? {
        let schema = schema.to_string();
        let table = table.to_string();
        let old_name = old_name.to_string();
        let new_name = new_name.to_string();
        return ora_rename_column(conn, schema, table, old_name, new_name).await;
    }
    if new_name.trim().is_empty() {
        return Err("new column name is required".to_string());
    }
    let qs = quote_ident(schema)?;
    let qt = quote_ident(table)?;
    let qo = quote_ident(old_name)?;
    let qn = quote_ident(new_name.trim())?;
    let sql = format!("ALTER TABLE {qs}.{qt} RENAME COLUMN {qo} TO {qn}");
    let handle = client_for(state, connection_id)?;
    let client = handle.lock().await;
    client
        .execute(sql.as_str(), &[])
        .await
        .map_err(pg_err)
        .map(|n| n as u64)
}

pub async fn op_alter_column_type(
    state: &DbState,
    connection_id: &str,
    schema: &str,
    table: &str,
    column: &str,
    new_type: &str,
) -> Result<u64, String> {
    if let DbConnection::Oracle(conn) = conn_for(state, connection_id)? {
        let schema = schema.to_string();
        let table = table.to_string();
        let column = column.to_string();
        let new_type = new_type.to_string();
        return ora_alter_column_type(conn, schema, table, column, new_type).await;
    }
    let qs = quote_ident(schema)?;
    let qt = quote_ident(table)?;
    let qc = quote_ident(column)?;
    let ty = validate_column_type(new_type)?;
    let sql = format!("ALTER TABLE {qs}.{qt} ALTER COLUMN {qc} TYPE {ty} USING {qc}::{ty}");
    let handle = client_for(state, connection_id)?;
    let client = handle.lock().await;
    client
        .execute(sql.as_str(), &[])
        .await
        .map_err(pg_err)
        .map(|n| n as u64)
}

pub async fn op_set_column_nullable(
    state: &DbState,
    connection_id: &str,
    schema: &str,
    table: &str,
    column: &str,
    nullable: bool,
) -> Result<u64, String> {
    if let DbConnection::Oracle(conn) = conn_for(state, connection_id)? {
        let schema = schema.to_string();
        let table = table.to_string();
        let column = column.to_string();
        return ora_set_column_nullable(conn, schema, table, column, nullable).await;
    }
    let qs = quote_ident(schema)?;
    let qt = quote_ident(table)?;
    let qc = quote_ident(column)?;
    let action = if nullable {
        "DROP NOT NULL"
    } else {
        "SET NOT NULL"
    };
    let sql = format!("ALTER TABLE {qs}.{qt} ALTER COLUMN {qc} {action}");
    let handle = client_for(state, connection_id)?;
    let client = handle.lock().await;
    client
        .execute(sql.as_str(), &[])
        .await
        .map_err(pg_err)
        .map(|n| n as u64)
}

pub async fn op_set_column_default(
    state: &DbState,
    connection_id: &str,
    schema: &str,
    table: &str,
    column: &str,
    default_value: Option<String>,
) -> Result<u64, String> {
    if let DbConnection::Oracle(conn) = conn_for(state, connection_id)? {
        let schema = schema.to_string();
        let table = table.to_string();
        let column = column.to_string();
        return ora_set_column_default(conn, schema, table, column, default_value).await;
    }
    let qs = quote_ident(schema)?;
    let qt = quote_ident(table)?;
    let qc = quote_ident(column)?;
    let sql = match default_value
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        Some(expr) => {
            let valid = validate_default_expr(expr)?;
            format!("ALTER TABLE {qs}.{qt} ALTER COLUMN {qc} SET DEFAULT {valid}")
        }
        None => format!("ALTER TABLE {qs}.{qt} ALTER COLUMN {qc} DROP DEFAULT"),
    };
    let handle = client_for(state, connection_id)?;
    let client = handle.lock().await;
    client
        .execute(sql.as_str(), &[])
        .await
        .map_err(pg_err)
        .map(|n| n as u64)
}

// ── SQL dump: per-table DDL for backup files ───────────────
// Returns `CREATE TABLE` (+ `ALTER … ADD CONSTRAINT` + `CREATE INDEX`)
// for heap relations, or `CREATE OR REPLACE VIEW` / materialized view
// definitions for views. Data itself is paged through the existing
// `op_get_table_data` so no new large-payload path is needed; the
// frontend assembles DDL + multi-row INSERTs into a `.sql` file that
// `op_execute_sql_batch` can restore.

pub async fn op_get_table_ddl(
    state: &DbState,
    connection_id: &str,
    schema: &str,
    table: &str,
) -> Result<TableDdl, String> {
    if let DbConnection::Oracle(conn) = conn_for(state, connection_id)? {
        let schema = schema.to_string();
        let table = table.to_string();
        return ora_get_table_ddl(conn, schema, table).await;
    }
    let qs = quote_ident(schema)?;
    let qt = quote_ident(table)?;
    let handle = client_for(state, connection_id)?;
    let client = handle.lock().await;

    let relkind = fetch_relkind(&client, schema, table).await?;
    let kind = match relkind.as_str() {
        "r" | "p" => "table",
        "v" => "view",
        "m" => "materialized_view",
        "f" => "foreign_table",
        _ => "table",
    }
    .to_string();

    // Views: single CREATE OR REPLACE from the catalog definition.
    if relkind == "v" {
        let row = client
            .query_opt(
                "SELECT definition FROM pg_views WHERE schemaname = $1 AND viewname = $2",
                &[&schema, &table],
            )
            .await
            .map_err(pg_err)?;
        let def: Option<String> = row.map(|r| r.get(0));
        match def {
            Some(d) => {
                let d = d.trim().trim_end_matches(';');
                return Ok(TableDdl {
                    schema: schema.to_string(),
                    table: table.to_string(),
                    kind,
                    ddl: format!("CREATE OR REPLACE VIEW {qs}.{qt} AS {d};"),
                });
            }
            None => return Err(format!("table \"{schema}\".\"{table}\" not found")),
        }
    }
    if relkind == "m" {
        let row = client
            .query_opt(
                "SELECT definition FROM pg_matviews WHERE schemaname = $1 AND matviewname = $2",
                &[&schema, &table],
            )
            .await
            .map_err(pg_err)?;
        let def: Option<String> = row.map(|r| r.get(0));
        match def {
            Some(d) => {
                let d = d.trim().trim_end_matches(';');
                return Ok(TableDdl {
                    schema: schema.to_string(),
                    table: table.to_string(),
                    kind,
                    ddl: format!("CREATE MATERIALIZED VIEW {qs}.{qt} AS {d} WITH NO DATA;"),
                });
            }
            None => return Err(format!("table \"{schema}\".\"{table}\" not found")),
        }
    }
    if relkind == "f" {
        return Ok(TableDdl {
            schema: schema.to_string(),
            table: table.to_string(),
            kind,
            ddl: format!(
                "-- Foreign table {qs}.{qt} skipped (server/options are server-specific and not dumped)."
            ),
        });
    }

    // Columns with server-formatted types, nullability and defaults.
    let col_rows = client
        .query(
            "SELECT a.attname, format_type(a.atttypid, a.atttypmod), a.attnotnull,
                    pg_get_expr(d.adbin, d.adrelid)
             FROM pg_attribute a
             JOIN pg_class c ON c.oid = a.attrelid
             JOIN pg_namespace n ON n.oid = c.relnamespace
             LEFT JOIN pg_attrdef d ON d.adrelid = c.oid AND d.adnum = a.attnum
             WHERE n.nspname = $1 AND c.relname = $2
               AND a.attnum > 0 AND NOT a.attisdropped
             ORDER BY a.attnum",
            &[&schema, &table],
        )
        .await
        .map_err(pg_err)?;
    if col_rows.is_empty() {
        return Err(format!("table \"{schema}\".\"{table}\" not found"));
    }
    let mut col_defs = Vec::with_capacity(col_rows.len());
    for r in &col_rows {
        let name: String = r.get(0);
        let ty: String = r.get(1);
        let notnull: bool = r.get(2);
        let default: Option<String> = r.get(3);
        let mut def = format!("{} {}", quote_ident(&name)?, ty);
        if notnull {
            def.push_str(" NOT NULL");
        }
        if let Some(d) = default {
            def.push_str(&format!(" DEFAULT {d}"));
        }
        col_defs.push(def);
    }

    // All constraints as ALTERs (uniform for PK / FK / UNIQUE / CHECK).
    let con_rows = client
        .query(
            "SELECT con.conname, pg_get_constraintdef(con.oid)
             FROM pg_constraint con
             JOIN pg_class c ON c.oid = con.conrelid
             JOIN pg_namespace n ON n.oid = c.relnamespace
             WHERE n.nspname = $1 AND c.relname = $2
             ORDER BY con.oid",
            &[&schema, &table],
        )
        .await
        .map_err(pg_err)?;

    // Plain indexes (constraint-backed ones are covered above).
    let idx_rows = client
        .query(
            "SELECT pg_get_indexdef(i.indexrelid)
             FROM pg_index i
             JOIN pg_class t ON t.oid = i.indrelid
             JOIN pg_namespace n ON n.oid = t.relnamespace
             LEFT JOIN pg_constraint c ON c.conindid = i.indexrelid
             WHERE n.nspname = $1 AND t.relname = $2
               AND c.oid IS NULL AND NOT i.indisprimary",
            &[&schema, &table],
        )
        .await
        .map_err(pg_err)?;

    let mut ddl = format!("CREATE TABLE {qs}.{qt} (\n  {}\n);", col_defs.join(",\n  "));
    for r in &con_rows {
        let conname: String = r.get(0);
        let condef: String = r.get(1);
        ddl.push_str(&format!(
            "\nALTER TABLE {qs}.{qt} ADD CONSTRAINT {} {condef};",
            quote_ident(&conname)?
        ));
    }
    for r in &idx_rows {
        let idxdef: String = r.get(0);
        ddl.push_str(&format!("\n{idxdef};"));
    }
    Ok(TableDdl {
        schema: schema.to_string(),
        table: table.to_string(),
        kind,
        ddl,
    })
}

// ── roles / users: server-level role manager ───────────────
// PostgreSQL has no separate users — every login is a role with
// `rolcanlogin`. All writes require superuser / CREATEROLE server-side;
// errors surface with SQLSTATE detail via `pg_err`.

fn reject_oracle_roles(state: &DbState, connection_id: &str) -> Result<(), String> {
    if matches!(conn_for(state, connection_id)?, DbConnection::Oracle(_)) {
        return Err(
            "role management is PostgreSQL-only for now (Oracle users/roles are not exposed yet)"
                .to_string(),
        );
    }
    Ok(())
}

fn validate_role_name(name: &str) -> Result<String, String> {
    let trimmed = name.trim();
    if trimmed.is_empty() {
        return Err("role name is required".to_string());
    }
    if trimmed.len() > 63 {
        return Err("role name too long (max 63 chars)".to_string());
    }
    // Reuse identifier quoting as validation (rejects NUL / empty).
    quote_ident(trimmed)?;
    Ok(trimmed.to_string())
}

fn reject_nul(s: &str, what: &str) -> Result<(), String> {
    if s.contains('\0') {
        return Err(format!("{what} contains an invalid (NUL) character"));
    }
    Ok(())
}

/// Render the `WITH …` attribute fragment shared by CREATE / ALTER ROLE.
/// Passwords and expiry are quoted literals (safe for any content except
/// NUL); attribute keywords are fixed strings, never interpolated input.
fn role_options_sql(opts: &RoleOptions, is_alter: bool) -> Result<String, String> {
    if opts.conn_limit < -1 {
        return Err("connection limit must be -1 (unlimited) or higher".to_string());
    }
    let mut parts = vec![
        (if opts.can_login { "LOGIN" } else { "NOLOGIN" }).to_string(),
        (if opts.superuser {
            "SUPERUSER"
        } else {
            "NOSUPERUSER"
        })
        .to_string(),
        (if opts.create_db {
            "CREATEDB"
        } else {
            "NOCREATEDB"
        })
        .to_string(),
        (if opts.create_role {
            "CREATEROLE"
        } else {
            "NOCREATEROLE"
        })
        .to_string(),
        (if opts.inherit { "INHERIT" } else { "NOINHERIT" }).to_string(),
        (if opts.replication {
            "REPLICATION"
        } else {
            "NOREPLICATION"
        })
        .to_string(),
        format!("CONNECTION LIMIT {}", opts.conn_limit),
    ];
    if let Some(pw) = opts.password.as_deref() {
        // Empty on ALTER = leave unchanged; on CREATE = no password clause.
        if !pw.is_empty() {
            reject_nul(pw, "password")?;
            parts.push(format!("PASSWORD {}", quote_literal(pw)));
        }
    }
    if let Some(v) = opts.valid_until.as_deref() {
        let t = v.trim();
        if t.is_empty() {
            // No syntax to drop an expiry — `infinity` is the idiom.
            if is_alter {
                parts.push("VALID UNTIL 'infinity'".to_string());
            }
        } else {
            reject_nul(t, "valid until")?;
            parts.push(format!("VALID UNTIL {}", quote_literal(t)));
        }
    }
    Ok(parts.join(" "))
}

pub async fn op_list_roles(state: &DbState, connection_id: &str) -> Result<RoleListResult, String> {
    reject_oracle_roles(state, connection_id)?;
    let handle = client_for(state, connection_id)?;
    let client = handle.lock().await;
    let (current_user, is_superuser) = fetch_whoami(&client).await?;
    let rows = client
        .query(
            "SELECT r.rolname, r.rolsuper, r.rolinherit, r.rolcreaterole, r.rolcreatedb,
                    r.rolcanlogin, r.rolreplication, r.rolconnlimit,
                    CASE WHEN r.rolvaliduntil IS NULL OR r.rolvaliduntil = 'infinity'::timestamptz
                         THEN NULL ELSE r.rolvaliduntil::text END,
                    (SELECT COUNT(*) FROM pg_auth_members m WHERE m.roleid = r.oid)
             FROM pg_roles r ORDER BY r.rolname",
            &[],
        )
        .await
        .map_err(pg_err)?;
    Ok(RoleListResult {
        roles: rows
            .into_iter()
            .map(|r| RoleEntry {
                name: r.get(0),
                superuser: r.get(1),
                inherit: r.get(2),
                create_role: r.get(3),
                create_db: r.get(4),
                can_login: r.get(5),
                replication: r.get(6),
                conn_limit: r.get(7),
                valid_until: r.get(8),
                member_count: r.get(9),
            })
            .collect(),
        current_user,
        is_superuser,
    })
}

pub async fn op_create_role(
    state: &DbState,
    connection_id: &str,
    name: &str,
    options: RoleOptions,
) -> Result<u64, String> {
    reject_oracle_roles(state, connection_id)?;
    let clean = validate_role_name(name)?;
    let qn = quote_ident(&clean)?;
    let attrs = role_options_sql(&options, false)?;
    let sql = format!("CREATE ROLE {qn} WITH {attrs}");
    let handle = client_for(state, connection_id)?;
    let client = handle.lock().await;
    client
        .execute(sql.as_str(), &[])
        .await
        .map_err(pg_err)
        .map(|n| n as u64)
}

pub async fn op_alter_role(
    state: &DbState,
    connection_id: &str,
    name: &str,
    options: RoleOptions,
) -> Result<u64, String> {
    reject_oracle_roles(state, connection_id)?;
    let clean = validate_role_name(name)?;
    let qn = quote_ident(&clean)?;
    let attrs = role_options_sql(&options, true)?;
    let sql = format!("ALTER ROLE {qn} WITH {attrs}");
    let handle = client_for(state, connection_id)?;
    let client = handle.lock().await;
    client
        .execute(sql.as_str(), &[])
        .await
        .map_err(pg_err)
        .map(|n| n as u64)
}

pub async fn op_drop_role(state: &DbState, connection_id: &str, name: &str) -> Result<u64, String> {
    reject_oracle_roles(state, connection_id)?;
    let clean = validate_role_name(name)?;
    let handle = client_for(state, connection_id)?;
    let client = handle.lock().await;
    let (current_user, _) = fetch_whoami(&client).await?;
    if clean == current_user {
        return Err(format!(
            "cannot drop role \"{clean}\" while connected as it"
        ));
    }
    let qn = quote_ident(&clean)?;
    let sql = format!("DROP ROLE {qn}");
    client
        .execute(sql.as_str(), &[])
        .await
        .map_err(pg_err)
        .map(|n| n as u64)
}

pub async fn op_get_role_memberships(
    state: &DbState,
    connection_id: &str,
    name: &str,
) -> Result<RoleMemberships, String> {
    reject_oracle_roles(state, connection_id)?;
    let clean = validate_role_name(name)?;
    let handle = client_for(state, connection_id)?;
    let client = handle.lock().await;
    // Existence check first for an actionable error instead of empty lists.
    let exists: i64 = client
        .query_one(
            "SELECT COUNT(*) FROM pg_roles WHERE rolname = $1",
            &[&clean],
        )
        .await
        .map_err(pg_err)?
        .get(0);
    if exists == 0 {
        return Err(format!("role \"{clean}\" not found"));
    }
    let member_of_rows = client
        .query(
            "SELECT r.rolname FROM pg_roles r
             JOIN pg_auth_members m ON m.roleid = r.oid
             JOIN pg_roles t ON t.oid = m.member
             WHERE t.rolname = $1 ORDER BY r.rolname",
            &[&clean],
        )
        .await
        .map_err(pg_err)?;
    let member_rows = client
        .query(
            "SELECT t.rolname FROM pg_roles t
             JOIN pg_auth_members m ON m.member = t.oid
             JOIN pg_roles r ON r.oid = m.roleid
             WHERE r.rolname = $1 ORDER BY t.rolname",
            &[&clean],
        )
        .await
        .map_err(pg_err)?;
    Ok(RoleMemberships {
        role: clean,
        member_of: member_of_rows.into_iter().map(|r| r.get(0)).collect(),
        members: member_rows.into_iter().map(|r| r.get(0)).collect(),
    })
}

pub async fn op_grant_role(
    state: &DbState,
    connection_id: &str,
    member: &str,
    target: &str,
) -> Result<u64, String> {
    reject_oracle_roles(state, connection_id)?;
    let clean_member = validate_role_name(member)?;
    let clean_target = validate_role_name(target)?;
    let sql = format!(
        "GRANT {} TO {}",
        quote_ident(&clean_member)?,
        quote_ident(&clean_target)?
    );
    let handle = client_for(state, connection_id)?;
    let client = handle.lock().await;
    client
        .execute(sql.as_str(), &[])
        .await
        .map_err(pg_err)
        .map(|n| n as u64)
}

pub async fn op_revoke_role(
    state: &DbState,
    connection_id: &str,
    member: &str,
    target: &str,
) -> Result<u64, String> {
    reject_oracle_roles(state, connection_id)?;
    let clean_member = validate_role_name(member)?;
    let clean_target = validate_role_name(target)?;
    let sql = format!(
        "REVOKE {} FROM {}",
        quote_ident(&clean_member)?,
        quote_ident(&clean_target)?
    );
    let handle = client_for(state, connection_id)?;
    let client = handle.lock().await;
    client
        .execute(sql.as_str(), &[])
        .await
        .map_err(pg_err)
        .map(|n| n as u64)
}

// ══════════════════════════════════════════════════════════════════
// Oracle backend (pure-Rust `oracledb` driver)
// ══════════════════════════════════════════════════════════════════
//
// Oracle's catalog is entirely different from PostgreSQL's. The helpers
// below use ALL_* / USER_* / SESSION_* dictionary views and bind every
// user-supplied value. Oracle row edits are addressed by ROWID (the local
// equivalent of PostgreSQL's ctid). The frontend keeps the `ctid` field
// name on the wire; for Oracle it holds a ROWID string.
//
// `oracledb` is a blocking API, so every operation runs on a blocking
// worker thread via `spawn_blocking`, sharing one connection behind a
// `std::sync::Mutex`.

fn ora_err(e: oracledb::Error) -> String {
    let message = format!("{e}");
    if let Some(code) = e.db_error_code() {
        let prefix = format!("ORA-{code:05}");
        // Some driver errors already include the ORA code in Display.
        if message.starts_with(&prefix) {
            message
        } else {
            format!("{prefix}: {message}")
        }
    } else {
        message
    }
}

fn ora_context(p: &ConnectionProfile) -> String {
    format!("{}:{}/{} as {}", p.host, p.port, p.database, p.user)
}

fn ora_connect_string(p: &ConnectionProfile) -> Result<String, String> {
    let service = p.database.trim();
    if service.is_empty() {
        return Err(
            "Oracle service name is required — set Database to the service name (for example ORCLPDB1), or paste a full connect descriptor"
                .to_string(),
        );
    }
    // Full descriptors / easy-connect strings are passed through unchanged.
    if service.starts_with('(') || service.starts_with("//") {
        Ok(service.to_string())
    } else {
        Ok(format!("{}:{}/{}", p.host.trim(), p.port, service))
    }
}

fn ora_connect(p: &ConnectionProfile) -> Result<OraConnection, String> {
    let connect_string = ora_connect_string(p)?;
    let config = oracledb::Config::default()
        .set_credentials(&p.user, &p.password)
        .set_connect_string(&connect_string)
        .map_err(ora_err)?
        .set_transport_connect_timeout(Some(Duration::from_secs(8)));
    let conn = oracledb::connect(config)
        .map_err(|e| format!("connect to {} failed: {}", ora_context(p), ora_err(e)))?;
    // String binds for DATE/TIMESTAMP columns rely on these session formats.
    // Best-effort: a restricted user may not be allowed to alter them.
    for sql in [
        "ALTER SESSION SET NLS_DATE_FORMAT = 'YYYY-MM-DD HH24:MI:SS'",
        "ALTER SESSION SET NLS_TIMESTAMP_FORMAT = 'YYYY-MM-DD HH24:MI:SS.FF6'",
        "ALTER SESSION SET NLS_TIMESTAMP_TZ_FORMAT = 'YYYY-MM-DD HH24:MI:SS.FF6 TZH:TZM'",
    ] {
        let _ = conn.execute(sql, &[]);
    }
    Ok(conn)
}

async fn test_connection_oracle(profile: ConnectionProfile) -> TestConnectionResult {
    let t0 = Instant::now();
    let result = tokio::task::spawn_blocking(move || -> Result<String, String> {
        let conn = ora_connect(&profile)?;
        Ok(ora_server_version(&conn).unwrap_or_else(|| "Oracle Database".to_string()))
    })
    .await;
    let latency_ms = t0.elapsed().as_millis() as u64;
    match result {
        Ok(Ok(version)) => TestConnectionResult {
            ok: true,
            latency_ms,
            version: Some(version),
            error: None,
        },
        Ok(Err(e)) => TestConnectionResult {
            ok: false,
            latency_ms,
            version: None,
            error: Some(e),
        },
        Err(e) => TestConnectionResult {
            ok: false,
            latency_ms,
            version: None,
            error: Some(format!("Oracle connection worker failed: {e}")),
        },
    }
}

async fn ora_with<T, F>(conn: Arc<Mutex<OraConnection>>, f: F) -> Result<T, String>
where
    T: Send + 'static,
    F: FnOnce(&OraConnection) -> Result<T, String> + Send + 'static,
{
    tokio::task::spawn_blocking(move || {
        let guard = conn
            .lock()
            .map_err(|_| "Oracle connection lock poisoned".to_string())?;
        f(&guard)
    })
    .await
    .map_err(|e| format!("Oracle worker failed: {e}"))?
}

fn ora_quote_ident(s: &str) -> Result<String, String> {
    if s.is_empty() {
        return Err("identifier is required".to_string());
    }
    if s.contains('\0') {
        return Err("identifier contains an invalid (NUL) character".to_string());
    }
    if s.contains('"') {
        return Err(format!("unsafe Oracle identifier: {s}"));
    }
    Ok(format!("\"{s}\""))
}

fn ora_validate_table_name(t: &str) -> Result<(), String> {
    let trimmed = t.trim();
    if trimmed.is_empty() {
        return Err("table name is required".to_string());
    }
    if trimmed.len() > 128 {
        return Err("table name too long (max 128 chars for Oracle)".to_string());
    }
    ora_quote_ident(trimmed).map(|_| ())
}

fn ora_first_keyword(sql: &str) -> String {
    sql.trim_start_matches(|c: char| c.is_whitespace() || c == ';')
        .split_whitespace()
        .next()
        .unwrap_or("")
        .to_ascii_uppercase()
}

fn pretty_bytes(n: i64) -> String {
    if n <= 0 {
        return "0 B".to_string();
    }
    const UNITS: [&str; 5] = ["B", "kB", "MB", "GB", "TB"];
    let mut value = n as f64;
    let mut unit = 0usize;
    while value >= 1024.0 && unit + 1 < UNITS.len() {
        value /= 1024.0;
        unit += 1;
    }
    if unit == 0 {
        format!("{n} B")
    } else {
        format!("{value:.1} {}", UNITS[unit])
    }
}

struct OraRows {
    columns: Vec<String>,
    types: Vec<String>,
    rows: Vec<Vec<serde_json::Value>>,
}

fn ora_collect_cursor(mut cursor: oracledb::Cursor) -> Result<OraRows, String> {
    let columns: Vec<String> = cursor
        .columns()
        .iter()
        .map(|c| c.name().to_string())
        .collect();
    let types: Vec<String> = cursor.columns().iter().map(|c| c.data_type()).collect();
    let mut rows = Vec::new();
    while let Some(item) = cursor.next() {
        let row = item.map_err(ora_err)?;
        let n = row.columns().len();
        rows.push((0..n).map(|i| ora_cell_to_json(&row, i)).collect());
    }
    Ok(OraRows {
        columns,
        types,
        rows,
    })
}

fn ora_query_rows(
    conn: &OraConnection,
    sql: &str,
    binds: &[&dyn ToDbValue],
) -> Result<OraRows, String> {
    let stmt = conn
        .statement(sql)
        .map_err(ora_err)?
        .build()
        .map_err(ora_err)?;
    if !stmt.is_query() {
        return Err("expected a query statement".to_string());
    }
    let cursor = stmt.query(binds).map_err(ora_err)?;
    ora_collect_cursor(cursor)
}

/// Same as `ora_query_rows`, but bypasses the statement cache. Used for
/// `DBMS_METADATA.GET_DDL`, whose CLOB cursor is not safe to reuse across DDL
/// on the same session (Oracle raises ORA-01002 otherwise).
fn ora_query_rows_excluded(
    conn: &OraConnection,
    sql: &str,
    binds: &[&dyn ToDbValue],
) -> Result<OraRows, String> {
    let stmt = conn
        .statement(sql)
        .map_err(ora_err)?
        .exclude_from_cache()
        .build()
        .map_err(ora_err)?;
    if !stmt.is_query() {
        return Err("expected a query statement".to_string());
    }
    let cursor = stmt.query(binds).map_err(ora_err)?;
    ora_collect_cursor(cursor)
}

fn ora_cell_to_json(row: &oracledb::Row, idx: usize) -> serde_json::Value {
    use serde_json::{json, Value};
    // Try numbers first: the driver converts NUMBER -> String too, and the
    // catalog/privilege queries rely on numeric JSON values (`as_i64`).
    if let Ok(v) = row.get::<Option<i64>>(idx) {
        return v.map(|x| json!(x)).unwrap_or(Value::Null);
    }
    if let Ok(v) = row.get::<Option<f64>>(idx) {
        return v.map(|x| json!(x)).unwrap_or(Value::Null);
    }
    if let Ok(v) = row.get::<Option<bool>>(idx) {
        return v.map(Value::Bool).unwrap_or(Value::Null);
    }
    if let Ok(v) = row.get::<Option<OracleTimestamp>>(idx) {
        return v
            .map(|x| Value::String(x.to_string()))
            .unwrap_or(Value::Null);
    }
    if let Ok(v) = row.get::<Option<OracleIntervalDS>>(idx) {
        return v
            .map(|x| Value::String(x.to_string()))
            .unwrap_or(Value::Null);
    }
    if let Ok(v) = row.get::<Option<OracleIntervalYM>>(idx) {
        return v
            .map(|x| Value::String(x.to_string()))
            .unwrap_or(Value::Null);
    }
    if let Ok(v) = row.get::<Option<oracledb::JsonValue>>(idx) {
        return v.map(ora_json_to_value).unwrap_or(Value::Null);
    }
    if let Ok(v) = row.get::<Option<Vec<u8>>>(idx) {
        return v
            .map(|b| json!(format!("\\x{}", hex(&b))))
            .unwrap_or(Value::Null);
    }
    if let Ok(v) = row.get::<Option<String>>(idx) {
        return v.map(Value::String).unwrap_or(Value::Null);
    }
    Value::Null
}

fn ora_json_to_value(v: oracledb::JsonValue) -> serde_json::Value {
    use oracledb::JsonValue as J;
    use serde_json::Value;
    match v {
        J::Null => Value::Null,
        J::Boolean(b) => Value::Bool(b),
        J::String(s) => Value::String(s),
        J::Number(n) => {
            serde_json::from_str(&n.to_string()).unwrap_or_else(|_| Value::String(n.to_string()))
        }
        J::BinaryDouble(f) => Value::from(f),
        J::BinaryFloat(f) => Value::from(f),
        J::Timestamp(t) => Value::String(t.to_string()),
        J::IntervalDS(x) => Value::String(x.to_string()),
        J::IntervalYM(x) => Value::String(x.to_string()),
        J::JsonArray(a) => Value::Array(a.into_iter().map(ora_json_to_value).collect()),
        J::JsonObject(m) => Value::Object(
            m.into_iter()
                .map(|(k, v)| (k, ora_json_to_value(v)))
                .collect(),
        ),
        J::Raw(b) => Value::String(format!("\\x{}", hex(&b))),
        _ => Value::Null,
    }
}

fn ora_bind_value(v: &serde_json::Value) -> Box<dyn ToDbValue> {
    use serde_json::Value;
    match v {
        Value::Null => Box::new(Option::<String>::None),
        Value::Bool(b) => Box::new(if *b { 1i64 } else { 0i64 }),
        Value::Number(n) => {
            let text = n.to_string();
            match text.parse::<OracleNumber>() {
                Ok(num) => Box::new(num),
                Err(_) => Box::new(text),
            }
        }
        Value::String(s) => Box::new(s.clone()),
        Value::Array(_) | Value::Object(_) => Box::new(v.to_string()),
    }
}

fn ora_scalar_string(conn: &OraConnection, sql: &str) -> Option<String> {
    conn.query_row(sql, &[])
        .ok()
        .and_then(|r| r.get::<Option<String>>(0).ok().flatten())
}

fn ora_scalar_i64(conn: &OraConnection, sql: &str) -> Option<i64> {
    conn.query_row(sql, &[])
        .ok()
        .and_then(|r| r.get::<Option<i64>>(0).ok().flatten())
}

fn ora_server_version(conn: &OraConnection) -> Option<String> {
    ora_scalar_string(
        conn,
        "SELECT version FROM product_component_version \
         WHERE product LIKE 'Oracle Database%' AND ROWNUM = 1",
    )
    .map(|v| format!("Oracle Database {v}"))
    .or_else(|| ora_scalar_string(conn, "SELECT banner FROM v$version WHERE ROWNUM = 1"))
}

fn ora_whoami(conn: &OraConnection) -> Result<(String, String, bool), String> {
    let result = ora_query_rows(
        conn,
        "SELECT SYS_CONTEXT('USERENV','SESSION_USER'), \
                SYS_CONTEXT('USERENV','CURRENT_SCHEMA'), \
                SYS_CONTEXT('USERENV','ISDBA') FROM dual",
        &[],
    )?;
    let row = result
        .rows
        .first()
        .ok_or_else(|| "could not read Oracle session context".to_string())?;
    let user = row
        .get(0)
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();
    let schema = row
        .get(1)
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();
    let isdba = row
        .get(2)
        .and_then(|v| v.as_str())
        .map(|s| s.eq_ignore_ascii_case("TRUE"))
        .unwrap_or(false);
    Ok((user, schema, isdba))
}

fn ora_has_system_priv(conn: &OraConnection, priv_name: &str) -> bool {
    ora_query_rows(
        conn,
        "SELECT COUNT(*) FROM session_privs WHERE privilege = :1",
        &[&priv_name],
    )
    .ok()
    .and_then(|r| r.rows.first().and_then(|row| row.first()).cloned())
    .and_then(|v| v.as_i64())
    .unwrap_or(0)
        > 0
}

fn ora_object_priv_expr(priv_name: &str) -> String {
    format!(
        "EXISTS (SELECT 1 FROM all_tab_privs p \
         WHERE p.table_schema = ctx.owner AND p.table_name = ctx.name \
           AND p.privilege = '{priv_name}' \
           AND (p.grantee = SYS_CONTEXT('USERENV','SESSION_USER') \
                OR p.grantee = 'PUBLIC' \
                OR p.grantee IN (SELECT role FROM session_roles)))"
    )
}

fn ora_object_kind(conn: &OraConnection, owner: &str, table: &str) -> Result<String, String> {
    // Materialized views appear as both TABLE and MATERIALIZED VIEW in
    // ALL_OBJECTS. MIN() picks MATERIALIZED VIEW (M < T < V) so an mview is
    // never mistaken for an editable heap table.
    let result = ora_query_rows(
        conn,
        "SELECT MIN(object_type) FROM all_objects \
         WHERE owner = :1 AND object_name = :2 \
           AND object_type IN ('TABLE','VIEW','MATERIALIZED VIEW')",
        &[&owner, &table],
    )?;
    let object_type = result
        .rows
        .first()
        .and_then(|r| r.first())
        .and_then(|v| v.as_str())
        .ok_or_else(|| format!("table \"{owner}\".\"{table}\" not found"))?;
    Ok(match object_type {
        "VIEW" => "view",
        "MATERIALIZED VIEW" => "materialized_view",
        _ => "table",
    }
    .to_string())
}

fn ora_primary_keys(conn: &OraConnection, owner: &str, table: &str) -> Vec<String> {
    ora_query_rows(
        conn,
        "SELECT acc.column_name \
         FROM all_constraints ac \
         JOIN all_cons_columns acc \
           ON acc.owner = ac.owner AND acc.constraint_name = ac.constraint_name \
         WHERE ac.constraint_type = 'P' AND ac.owner = :1 AND ac.table_name = :2 \
         ORDER BY acc.position",
        &[&owner, &table],
    )
    .map(|r| {
        r.rows
            .into_iter()
            .filter_map(|row| row.first().and_then(|v| v.as_str()).map(str::to_string))
            .collect()
    })
    .unwrap_or_default()
}

fn ora_table_privileges(
    conn: &OraConnection,
    owner: &str,
    table: &str,
) -> Result<TablePrivileges, String> {
    let (current_user, current_schema, is_superuser) = ora_whoami(conn)?;
    let is_owner = owner.eq_ignore_ascii_case(&current_schema);

    let expressions = [
        ora_object_priv_expr("SELECT"),
        ora_object_priv_expr("INSERT"),
        ora_object_priv_expr("UPDATE"),
        ora_object_priv_expr("DELETE"),
        ora_object_priv_expr("REFERENCES"),
        ora_object_priv_expr("TRIGGER"),
        ora_object_priv_expr("ALTER"),
    ];
    let sql = format!(
        "WITH ctx AS (SELECT :1 AS owner, :2 AS name FROM dual) \
         SELECT {} FROM ctx",
        expressions
            .iter()
            .map(|e| format!("CASE WHEN {e} THEN 1 ELSE 0 END"))
            .collect::<Vec<_>>()
            .join(", ")
    );
    let result = ora_query_rows(conn, &sql, &[&owner, &table])?;
    let row = result
        .rows
        .first()
        .ok_or_else(|| "could not read Oracle privileges".to_string())?;
    let bit = |i: usize| -> bool { row.get(i).and_then(|v| v.as_i64()).unwrap_or(0) != 0 };

    Ok(TablePrivileges {
        current_user,
        is_superuser,
        is_owner,
        select: is_owner || is_superuser || bit(0) || ora_has_system_priv(conn, "SELECT ANY TABLE"),
        insert: is_owner || is_superuser || bit(1) || ora_has_system_priv(conn, "INSERT ANY TABLE"),
        update: is_owner || is_superuser || bit(2) || ora_has_system_priv(conn, "UPDATE ANY TABLE"),
        delete: is_owner || is_superuser || bit(3) || ora_has_system_priv(conn, "DELETE ANY TABLE"),
        truncate: is_owner || is_superuser || ora_has_system_priv(conn, "TRUNCATE ANY TABLE"),
        references: is_owner
            || is_superuser
            || bit(4)
            || ora_has_system_priv(conn, "REFERENCES ANY TABLE"),
        trigger: is_owner
            || is_superuser
            || bit(5)
            || ora_has_system_priv(conn, "CREATE ANY TRIGGER"),
        can_alter: is_owner
            || is_superuser
            || bit(6)
            || ora_has_system_priv(conn, "ALTER ANY TABLE"),
        can_drop: is_owner || is_superuser || ora_has_system_priv(conn, "DROP ANY TABLE"),
    })
}

async fn ora_list_databases(conn: Arc<Mutex<OraConnection>>) -> Result<Vec<DatabaseEntry>, String> {
    ora_with(conn, |c| {
        let service =
            ora_scalar_string(c, "SELECT SYS_CONTEXT('USERENV','SERVICE_NAME') FROM dual")
                .or_else(|| {
                    ora_scalar_string(c, "SELECT SYS_CONTEXT('USERENV','DB_NAME') FROM dual")
                })
                .unwrap_or_else(|| "ORACLE".to_string());
        let owner = ora_scalar_string(c, "SELECT SYS_CONTEXT('USERENV','SESSION_USER') FROM dual")
            .unwrap_or_default();
        let bytes = ora_scalar_i64(c, "SELECT NVL(SUM(bytes),0) FROM user_segments").unwrap_or(0);
        Ok(vec![DatabaseEntry {
            name: service,
            size_pretty: pretty_bytes(bytes),
            owner,
            can_connect: true,
        }])
    })
    .await
}

async fn ora_list_schemas(conn: Arc<Mutex<OraConnection>>) -> Result<Vec<SchemaEntry>, String> {
    ora_with(conn, |c| {
        let result = ora_query_rows(
            c,
            "SELECT u.username, \
                    (SELECT COUNT(*) FROM all_tables t \
                      WHERE t.owner = u.username AND t.nested = 'NO' AND t.dropped = 'NO') \
                  + (SELECT COUNT(*) FROM all_views v WHERE v.owner = u.username) \
                  + (SELECT COUNT(*) FROM all_mviews m WHERE m.owner = u.username), \
                    CASE WHEN u.username = SYS_CONTEXT('USERENV','CURRENT_SCHEMA') \
                              AND EXISTS (SELECT 1 FROM session_privs sp \
                                          WHERE sp.privilege = 'CREATE TABLE') \
                         THEN 1 \
                         WHEN EXISTS (SELECT 1 FROM session_privs sp \
                                       WHERE sp.privilege = 'CREATE ANY TABLE') \
                         THEN 1 ELSE 0 END \
             FROM all_users u \
             WHERE u.oracle_maintained = 'N' \
                OR u.username = SYS_CONTEXT('USERENV','SESSION_USER') \
             ORDER BY u.username",
            &[],
        )?;
        Ok(result
            .rows
            .into_iter()
            .map(|r| SchemaEntry {
                name: r.first().and_then(|v| v.as_str()).unwrap_or("").to_string(),
                table_count: r.get(1).and_then(|v| v.as_i64()).unwrap_or(0),
                can_usage: true,
                can_create: r.get(2).and_then(|v| v.as_i64()).unwrap_or(0) != 0,
            })
            .collect())
    })
    .await
}

async fn ora_list_tables(
    conn: Arc<Mutex<OraConnection>>,
    schema: String,
) -> Result<Vec<TableEntry>, String> {
    ora_with(conn, move |c| {
        let result = ora_query_rows(
            c,
            "WITH ctx AS (SELECT :1 AS owner FROM dual), \
             objs AS ( \
                SELECT t.owner, t.table_name AS name, 'table' AS kind, \
                       NVL(t.num_rows, 0) AS rows_estimate, \
                       NVL(t.blocks, 0) * 8192 AS bytes \
                FROM all_tables t, ctx \
                WHERE t.owner = ctx.owner AND t.nested = 'NO' AND t.dropped = 'NO' \
                  AND t.table_name NOT LIKE 'BIN$%' \
                  AND NOT EXISTS (SELECT 1 FROM all_mviews mv \
                                   WHERE mv.owner = t.owner AND mv.mview_name = t.table_name) \
                UNION ALL \
                SELECT v.owner, v.view_name, 'view', 0, NULL \
                FROM all_views v, ctx WHERE v.owner = ctx.owner \
                UNION ALL \
                SELECT m.owner, m.mview_name, 'materialized_view', 0, NULL \
                FROM all_mviews m, ctx WHERE m.owner = ctx.owner) \
             SELECT o.name, o.kind, o.rows_estimate, \
                    CASE WHEN o.owner = SYS_CONTEXT('USERENV','CURRENT_SCHEMA') \
                         THEN NVL((SELECT SUM(s.bytes) FROM user_segments s \
                                    WHERE s.segment_name = o.name), o.bytes) \
                         ELSE o.bytes END, \
                    CASE WHEN o.owner = SYS_CONTEXT('USERENV','CURRENT_SCHEMA') THEN 1 \
                         WHEN EXISTS (SELECT 1 FROM session_privs sp \
                                       WHERE sp.privilege = 'SELECT ANY TABLE') THEN 1 \
                         WHEN EXISTS (SELECT 1 FROM all_tab_privs p \
                                       WHERE p.table_schema = o.owner AND p.table_name = o.name \
                                         AND p.privilege = 'SELECT' \
                                         AND (p.grantee = SYS_CONTEXT('USERENV','SESSION_USER') \
                                              OR p.grantee = 'PUBLIC' \
                                              OR p.grantee IN (SELECT role FROM session_roles))) THEN 1 \
                         ELSE 0 END \
             FROM objs o ORDER BY o.name",
            &[&schema],
        )?;
        Ok(result
            .rows
            .into_iter()
            .map(|r| TableEntry {
                schema: schema.clone(),
                name: r
                    .first()
                    .and_then(|v| v.as_str())
                    .unwrap_or("")
                    .to_string(),
                kind: r.get(1).and_then(|v| v.as_str()).unwrap_or("table").to_string(),
                rows_estimate: r.get(2).and_then(|v| v.as_i64()).unwrap_or(0),
                size_pretty: r
                    .get(3)
                    .and_then(|v| v.as_i64())
                    .filter(|n| *n > 0)
                    .map(pretty_bytes)
                    .unwrap_or_else(|| "—".to_string()),
                can_select: r.get(4).and_then(|v| v.as_i64()).unwrap_or(0) != 0,
            })
            .collect())
    })
    .await
}

async fn ora_get_columns(
    conn: Arc<Mutex<OraConnection>>,
    schema: String,
    table: String,
) -> Result<Vec<ColumnEntry>, String> {
    ora_with(conn, move |c| {
        let result = ora_query_rows(
            c,
            "SELECT c.column_name, \
                    CASE \
                      WHEN c.data_type IN ('VARCHAR2','NVARCHAR2','CHAR','NCHAR') \
                        THEN c.data_type || '(' || c.char_length || ')' \
                      WHEN c.data_type = 'NUMBER' AND c.data_precision IS NOT NULL \
                        THEN c.data_type || '(' || c.data_precision || \
                             CASE WHEN NVL(c.data_scale, 0) <> 0 \
                                  THEN ',' || c.data_scale ELSE '' END || ')' \
                      WHEN c.data_type = 'RAW' AND c.data_length IS NOT NULL \
                        THEN 'RAW(' || c.data_length || ')' \
                      ELSE c.data_type \
                    END, \
                    CASE c.nullable WHEN 'Y' THEN 1 ELSE 0 END, \
                    c.data_default, \
                    CASE WHEN EXISTS ( \
                      SELECT 1 FROM all_constraints ac \
                      JOIN all_cons_columns acc \
                        ON acc.owner = ac.owner AND acc.constraint_name = ac.constraint_name \
                      WHERE ac.constraint_type = 'P' AND ac.owner = c.owner \
                        AND ac.table_name = c.table_name AND acc.column_name = c.column_name \
                    ) THEN 1 ELSE 0 END \
             FROM all_tab_columns c \
             WHERE c.owner = :1 AND c.table_name = :2 \
             ORDER BY c.column_id",
            &[&schema, &table],
        )?;
        Ok(result
            .rows
            .into_iter()
            .map(|r| ColumnEntry {
                name: r.first().and_then(|v| v.as_str()).unwrap_or("").to_string(),
                data_type: r.get(1).and_then(|v| v.as_str()).unwrap_or("").to_string(),
                is_nullable: r.get(2).and_then(|v| v.as_i64()).unwrap_or(0) != 0,
                default_value: r
                    .get(3)
                    .and_then(|v| v.as_str())
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(str::to_string),
                is_primary: r.get(4).and_then(|v| v.as_i64()).unwrap_or(0) != 0,
            })
            .collect())
    })
    .await
}

/// Column name → Oracle data_type for the filter row.
fn ora_filter_column_types(
    conn: &OraConnection,
    schema: &str,
    table: &str,
) -> Result<HashMap<String, String>, String> {
    let rows = ora_query_rows(
        conn,
        "SELECT column_name, data_type FROM all_tab_columns \
         WHERE owner = :1 AND table_name = :2 ORDER BY column_id",
        &[&schema as &dyn ToDbValue, &table as &dyn ToDbValue],
    )?;
    Ok(rows
        .rows
        .into_iter()
        .filter_map(|r| {
            let name = r.first().and_then(|v| v.as_str())?.to_string();
            let data_type = r.get(1).and_then(|v| v.as_str()).unwrap_or("").to_string();
            Some((name, data_type))
        })
        .collect())
}

async fn ora_get_table_data(
    conn: Arc<Mutex<OraConnection>>,
    schema: String,
    table: String,
    limit: i64,
    offset: i64,
    order_by: Option<String>,
    order_dir: Option<String>,
    filters: Vec<ColumnFilter>,
) -> Result<TableDataResult, String> {
    ora_with(conn, move |c| {
        let kind = ora_object_kind(c, &schema, &table)?;
        let privileges = ora_table_privileges(c, &schema, &table)?;
        let primary_keys = ora_primary_keys(c, &schema, &table);
        let qs = ora_quote_ident(&schema)?;
        let qt = ora_quote_ident(&table)?;
        let limit = limit.clamp(1, 1000);
        let offset = offset.max(0);

        let has_filters = filters.iter().any(|f| parse_filter(&f.value).is_some());
        let where_sql = if has_filters {
            let types = ora_filter_column_types(c, &schema, &table)?;
            ora_filter_where(&filters, &types)?
        } else {
            String::new()
        };

        let total = ora_scalar_i64(
            c,
            &format!("SELECT COUNT(*) FROM {qs}.{qt}{where_sql}"),
        )
        .unwrap_or(0);

        let mut order_sql = String::new();
        if let Some(col) = order_by.filter(|c| !c.is_empty()) {
            let qc = ora_quote_ident(&col)?;
            let dir = if order_dir.as_deref() == Some("DESC") {
                "DESC"
            } else {
                "ASC"
            };
            order_sql = format!(" ORDER BY {qc} {dir}");
        }

        let mut editable = kind == "table";
        let page_sql = if editable {
            format!(
                "SELECT t.*, ROWIDTOCHAR(t.ROWID) AS \"__postiexplorer_ctid\" \
                 FROM {qs}.{qt} t{where_sql}{order_sql} OFFSET {offset} ROWS FETCH NEXT {limit} ROWS ONLY"
            )
        } else {
            format!(
                "SELECT * FROM {qs}.{qt}{where_sql}{order_sql} \
                 OFFSET {offset} ROWS FETCH NEXT {limit} ROWS ONLY"
            )
        };

        let t0 = Instant::now();
        let mut result = match ora_query_rows(c, &page_sql, &[]) {
            Ok(r) => r,
            Err(e) if editable => {
                // No addressable ROWID (rare IOT/edge case): plain read-only page.
                editable = false;
                let fallback = format!(
                    "SELECT * FROM {qs}.{qt}{where_sql}{order_sql} \
                     OFFSET {offset} ROWS FETCH NEXT {limit} ROWS ONLY"
                );
                ora_query_rows(c, &fallback, &[]).map_err(|_| e)?
            }
            Err(e) => return Err(e),
        };
        let execution_ms = t0.elapsed().as_millis() as u64;

        let mut ctids = Vec::new();
        if editable {
            result.columns.pop();
            result.types.pop();
            for row in result.rows.iter_mut() {
                ctids.push(
                    row.pop()
                        .and_then(|v| v.as_str().map(str::to_string))
                        .unwrap_or_default(),
                );
            }
        } else {
            ctids = vec![String::new(); result.rows.len()];
        }

        Ok(TableDataResult {
            columns: result.columns,
            column_types: result.types,
            rows: result.rows,
            total,
            limit,
            offset,
            execution_ms,
            ctids,
            editable,
            primary_keys,
            can_select: privileges.select,
            // Views / materialized views are not row-editable even when the
            // owner has grants on them.
            can_insert: editable && privileges.insert,
            can_update: editable && privileges.update,
            can_delete: editable && privileges.delete,
        })
    })
    .await
}

fn ora_validate_rowid(rowid: &str) -> Result<(), String> {
    let t = rowid.trim();
    if t.is_empty() || t.len() > 4000 || t.contains('\0') {
        return Err(format!("invalid row id: {rowid}"));
    }
    Ok(())
}

async fn ora_insert_row(
    conn: Arc<Mutex<OraConnection>>,
    schema: String,
    table: String,
    values: std::collections::HashMap<String, serde_json::Value>,
) -> Result<u64, String> {
    ora_with(conn, move |c| {
        let qs = ora_quote_ident(&schema)?;
        let qt = ora_quote_ident(&table)?;
        if values.is_empty() {
            let first = ora_query_rows(
                c,
                "SELECT column_name FROM all_tab_columns \
                 WHERE owner = :1 AND table_name = :2 ORDER BY column_id \
                 FETCH FIRST 1 ROWS ONLY",
                &[&schema, &table],
            )?
            .rows
            .first()
            .and_then(|r| r.first())
            .and_then(|v| v.as_str())
            .map(str::to_string)
            .ok_or_else(|| format!("table \"{schema}\".\"{table}\" has no columns"))?;
            let qc = ora_quote_ident(&first)?;
            let sql = format!("INSERT INTO {qs}.{qt} ({qc}) VALUES (DEFAULT)");
            return ora_execute_sync(c, &sql, &[]);
        }

        let mut keys: Vec<_> = values.keys().cloned().collect();
        keys.sort();
        let mut cols = Vec::with_capacity(keys.len());
        let mut placeholders = Vec::with_capacity(keys.len());
        let mut binds: Vec<Box<dyn ToDbValue>> = Vec::with_capacity(keys.len());
        for (idx, key) in keys.iter().enumerate() {
            cols.push(ora_quote_ident(key)?);
            placeholders.push(format!(":{}", idx + 1));
            binds.push(ora_bind_value(&values[key]));
        }
        let refs: Vec<&dyn ToDbValue> = binds.iter().map(|b| b.as_ref()).collect();
        let sql = format!(
            "INSERT INTO {qs}.{qt} ({}) VALUES ({})",
            cols.join(", "),
            placeholders.join(", ")
        );
        ora_execute_sync(c, &sql, &refs)
    })
    .await
}

async fn ora_update_row(
    conn: Arc<Mutex<OraConnection>>,
    schema: String,
    table: String,
    rowid: String,
    patch: std::collections::HashMap<String, serde_json::Value>,
    defaults: Vec<String>,
) -> Result<u64, String> {
    if patch.is_empty() && defaults.is_empty() {
        return Err("no changes provided".to_string());
    }
    ora_validate_rowid(&rowid)?;
    ora_with(conn, move |c| {
        let qs = ora_quote_ident(&schema)?;
        let qt = ora_quote_ident(&table)?;
        let mut sets = Vec::new();
        let mut binds: Vec<Box<dyn ToDbValue>> = Vec::new();
        let mut keys: Vec<_> = patch.keys().cloned().collect();
        keys.sort();
        for key in keys {
            let qc = ora_quote_ident(&key)?;
            binds.push(ora_bind_value(&patch[&key]));
            sets.push(format!("{qc} = :{}", binds.len()));
        }
        let mut defaults = defaults;
        defaults.sort();
        for key in &defaults {
            let qc = ora_quote_ident(key)?;
            sets.push(format!("{qc} = DEFAULT"));
        }
        binds.push(Box::new(rowid.clone()));
        let rowid_bind = binds.len();
        let refs: Vec<&dyn ToDbValue> = binds.iter().map(|b| b.as_ref()).collect();
        let sql = format!(
            "UPDATE {qs}.{qt} SET {} WHERE ROWID = CHARTOROWID(:{rowid_bind})",
            sets.join(", ")
        );
        let n = ora_execute_sync(c, &sql, &refs)?;
        if n == 0 {
            return Err(
                "row no longer exists (it may have been updated or deleted) — please refresh"
                    .to_string(),
            );
        }
        Ok(n)
    })
    .await
}

async fn ora_delete_rows(
    conn: Arc<Mutex<OraConnection>>,
    schema: String,
    table: String,
    rowids: Vec<String>,
) -> Result<u64, String> {
    if rowids.is_empty() {
        return Err("no rows selected".to_string());
    }
    if rowids.len() > 1000 {
        return Err("too many rows selected (max 1000)".to_string());
    }
    for rowid in &rowids {
        ora_validate_rowid(rowid)?;
    }
    ora_with(conn, move |c| {
        let qs = ora_quote_ident(&schema)?;
        let qt = ora_quote_ident(&table)?;
        let placeholders: Vec<String> = (1..=rowids.len())
            .map(|i| format!("CHARTOROWID(:{i})"))
            .collect();
        let binds: Vec<Box<dyn ToDbValue>> = rowids
            .iter()
            .map(|r| Box::new(r.clone()) as Box<dyn ToDbValue>)
            .collect();
        let refs: Vec<&dyn ToDbValue> = binds.iter().map(|b| b.as_ref()).collect();
        let sql = format!(
            "DELETE FROM {qs}.{qt} WHERE ROWID IN ({})",
            placeholders.join(", ")
        );
        ora_execute_sync(c, &sql, &refs)
    })
    .await
}

async fn ora_import_rows(
    conn: Arc<Mutex<OraConnection>>,
    schema: String,
    table: String,
    columns: Vec<String>,
    rows: Vec<Vec<serde_json::Value>>,
) -> Result<u64, String> {
    if columns.is_empty() {
        return Err("no columns provided".to_string());
    }
    if columns.len() > 100 {
        return Err("too many columns (max 100)".to_string());
    }
    if rows.is_empty() {
        return Err("no rows provided".to_string());
    }
    if rows.len() > 1000 {
        return Err("too many rows per batch (max 1000 — split the import)".to_string());
    }
    let mut seen = std::collections::HashSet::new();
    let mut qcols = Vec::with_capacity(columns.len());
    for column in &columns {
        let name = column.trim();
        if name.is_empty() {
            return Err("column name is required".to_string());
        }
        if !seen.insert(name.to_lowercase()) {
            return Err(format!("duplicate column: {name}"));
        }
        qcols.push(ora_quote_ident(name)?);
    }
    for (idx, row) in rows.iter().enumerate() {
        if row.len() != columns.len() {
            return Err(format!(
                "row {} has {} values, expected {}",
                idx + 1,
                row.len(),
                columns.len()
            ));
        }
    }
    ora_with(conn, move |c| {
        let qs = ora_quote_ident(&schema)?;
        let qt = ora_quote_ident(&table)?;
        let placeholders: Vec<String> = (1..=qcols.len()).map(|i| format!(":{i}")).collect();
        let sql = format!(
            "INSERT INTO {qs}.{qt} ({}) VALUES ({})",
            qcols.join(", "),
            placeholders.join(", ")
        );
        for (idx, row) in rows.iter().enumerate() {
            let binds: Vec<Box<dyn ToDbValue>> = row.iter().map(ora_bind_value).collect();
            let refs: Vec<&dyn ToDbValue> = binds.iter().map(|b| b.as_ref()).collect();
            if let Err(e) = c.execute(&sql, &refs) {
                let _ = c.rollback();
                return Err(format!("row {} failed: {}", idx + 1, ora_err(e)));
            }
        }
        c.commit().map_err(ora_err)?;
        Ok(rows.len() as u64)
    })
    .await
}

fn ora_execute_sync(
    conn: &OraConnection,
    sql: &str,
    binds: &[&dyn ToDbValue],
) -> Result<u64, String> {
    let mut stmt = conn
        .statement(sql)
        .map_err(ora_err)?
        .build()
        .map_err(ora_err)?;
    let result = stmt.execute(binds).map_err(ora_err)?;
    conn.commit().map_err(ora_err)?;
    Ok(result.rows_affected())
}

fn ora_execute_single(conn: &OraConnection, sql: &str) -> Result<QueryResult, String> {
    let stmt = conn
        .statement(sql)
        .map_err(ora_err)?
        .build()
        .map_err(ora_err)?;
    let command = ora_first_keyword(sql);
    let is_query = stmt.is_query();
    let is_dml = stmt.is_dml();
    let is_ddl = stmt.is_ddl();
    let is_plsql = stmt.is_plsql();
    let t0 = Instant::now();

    if is_query {
        let mut cursor = stmt.query(&[]).map_err(ora_err)?;
        let columns: Vec<String> = cursor
            .columns()
            .iter()
            .map(|c| c.name().to_string())
            .collect();
        let mut rows = Vec::new();
        while let Some(item) = cursor.next() {
            let row = item.map_err(ora_err)?;
            let n = row.columns().len();
            rows.push((0..n).map(|i| ora_cell_to_json(&row, i)).collect());
        }
        return Ok(QueryResult {
            row_count: rows.len(),
            columns,
            rows,
            execution_ms: t0.elapsed().as_millis() as u64,
            command: if command.is_empty() {
                "SELECT".to_string()
            } else {
                command
            },
            notice: None,
        });
    }

    let mut stmt = stmt;
    let result = stmt.execute(&[]).map_err(ora_err)?;
    conn.commit().map_err(ora_err)?;
    let affected = result.rows_affected();
    let notice = if is_dml {
        format!("{affected} rows affected")
    } else if is_plsql {
        "PL/SQL block executed".to_string()
    } else if is_ddl {
        "DDL executed".to_string()
    } else {
        format!("{affected} rows affected")
    };
    Ok(QueryResult {
        columns: vec![],
        rows: vec![],
        row_count: affected as usize,
        execution_ms: t0.elapsed().as_millis() as u64,
        command: if command.is_empty() {
            "OK".to_string()
        } else {
            command
        },
        notice: Some(notice),
    })
}

async fn ora_execute_sql(
    conn: Arc<Mutex<OraConnection>>,
    sql: String,
) -> Result<QueryResult, String> {
    let sql = sql.trim().to_string();
    if sql.is_empty() {
        return Err("empty query".to_string());
    }
    ora_with(conn, move |c| ora_execute_single(c, &sql)).await
}

async fn ora_execute_sql_batch(
    conn: Arc<Mutex<OraConnection>>,
    sql: String,
) -> Result<BatchQueryResult, String> {
    let stmts: Vec<String> = split_statements_oracle(&sql)
        .into_iter()
        .filter(|s| !statement_is_empty(s))
        .collect();
    if stmts.is_empty() {
        return Err("empty query".to_string());
    }
    if stmts.len() > 100 {
        return Err("too many statements (max 100 per batch)".to_string());
    }
    ora_with(conn, move |c| {
        let t0 = Instant::now();
        let mut results = Vec::with_capacity(stmts.len());
        for (idx, stmt) in stmts.iter().enumerate() {
            match ora_execute_single(c, stmt) {
                Ok(r) => results.push(r),
                Err(e) => return Err(format!("statement {} failed: {}", idx + 1, e)),
            }
        }
        Ok(BatchQueryResult {
            results,
            execution_ms: t0.elapsed().as_millis() as u64,
        })
    })
    .await
}

async fn ora_server_info(conn: Arc<Mutex<OraConnection>>) -> Result<ServerInfo, String> {
    ora_with(conn, |c| {
        let version = ora_server_version(c).unwrap_or_else(|| "Oracle Database".to_string());
        let database = ora_scalar_string(c, "SELECT SYS_CONTEXT('USERENV','DB_NAME') FROM dual")
            .unwrap_or_default();
        let bytes = ora_scalar_i64(c, "SELECT NVL(SUM(bytes),0) FROM user_segments").unwrap_or(0);
        let table_count = ora_scalar_i64(c, "SELECT COUNT(*) FROM user_tables").unwrap_or(0);
        let connection_count =
            ora_scalar_i64(c, "SELECT COUNT(*) FROM v$session WHERE type = 'USER'").unwrap_or(1);
        let max_connections = ora_scalar_i64(
            c,
            "SELECT TO_NUMBER(value) FROM v$parameter WHERE name = 'sessions'",
        )
        .unwrap_or(0);
        let uptime = ora_scalar_i64(
            c,
            "SELECT ROUND((SYSDATE - startup_time) * 86400) FROM v$instance",
        )
        .map(|secs| {
            format!(
                "{}d {:02}:{:02}",
                secs / 86400,
                (secs % 86400) / 3600,
                (secs % 3600) / 60
            )
        })
        .unwrap_or_else(|| "—".to_string());
        Ok(ServerInfo {
            version,
            uptime,
            database,
            size_pretty: pretty_bytes(bytes),
            table_count,
            connection_count,
            max_connections,
        })
    })
    .await
}

async fn ora_get_er_model(conn: Arc<Mutex<OraConnection>>) -> Result<ErModel, String> {
    ora_with(conn, |c| {
        let table_rows = ora_query_rows(
            c,
            "SELECT t.owner, t.table_name, 'table', NVL(t.num_rows, 0), \
                    CASE WHEN t.owner = SYS_CONTEXT('USERENV','CURRENT_SCHEMA') \
                         THEN NVL((SELECT SUM(s.bytes) FROM user_segments s \
                                    WHERE s.segment_name = t.table_name), \
                                  NVL(t.blocks, 0) * 8192) \
                         ELSE NVL(t.blocks, 0) * 8192 END \
             FROM all_tables t \
             WHERE t.nested = 'NO' AND t.dropped = 'NO' AND t.table_name NOT LIKE 'BIN$%' \
               AND NOT EXISTS (SELECT 1 FROM all_mviews mv \
                                WHERE mv.owner = t.owner AND mv.mview_name = t.table_name) \
               AND t.owner NOT IN (SELECT username FROM all_users WHERE oracle_maintained = 'Y') \
             UNION ALL \
             SELECT v.owner, v.view_name, 'view', 0, NULL FROM all_views v \
             WHERE v.owner NOT IN (SELECT username FROM all_users WHERE oracle_maintained = 'Y') \
             UNION ALL \
             SELECT m.owner, m.mview_name, 'materialized_view', 0, NULL FROM all_mviews m \
             WHERE m.owner NOT IN (SELECT username FROM all_users WHERE oracle_maintained = 'Y') \
             ORDER BY 1, 2",
            &[],
        )?;

        let column_rows = ora_query_rows(
            c,
            "SELECT c.owner, c.table_name, c.column_name, \
                    CASE \
                      WHEN c.data_type IN ('VARCHAR2','NVARCHAR2','CHAR','NCHAR') \
                        THEN c.data_type || '(' || c.char_length || ')' \
                      WHEN c.data_type = 'NUMBER' AND c.data_precision IS NOT NULL \
                        THEN c.data_type || '(' || c.data_precision || \
                             CASE WHEN NVL(c.data_scale, 0) <> 0 \
                                  THEN ',' || c.data_scale ELSE '' END || ')' \
                      WHEN c.data_type = 'RAW' AND c.data_length IS NOT NULL \
                        THEN 'RAW(' || c.data_length || ')' \
                      ELSE c.data_type \
                    END, \
                    CASE c.nullable WHEN 'Y' THEN 1 ELSE 0 END, \
                    c.data_default, \
                    CASE WHEN EXISTS ( \
                      SELECT 1 FROM all_constraints ac \
                      JOIN all_cons_columns acc \
                        ON acc.owner = ac.owner AND acc.constraint_name = ac.constraint_name \
                      WHERE ac.constraint_type = 'P' AND ac.owner = c.owner \
                        AND ac.table_name = c.table_name AND acc.column_name = c.column_name \
                    ) THEN 1 ELSE 0 END \
             FROM all_tab_columns c \
             WHERE c.owner NOT IN \
                   (SELECT username FROM all_users WHERE oracle_maintained = 'Y') \
             ORDER BY c.owner, c.table_name, c.column_id",
            &[],
        )?;

        use std::collections::HashMap as Map;
        let mut columns_by_table: Map<(String, String), Vec<ColumnEntry>> = Map::new();
        for r in column_rows.rows {
            let owner = r.first().and_then(|v| v.as_str()).unwrap_or("").to_string();
            let table = r.get(1).and_then(|v| v.as_str()).unwrap_or("").to_string();
            let entry = ColumnEntry {
                name: r.get(2).and_then(|v| v.as_str()).unwrap_or("").to_string(),
                data_type: r.get(3).and_then(|v| v.as_str()).unwrap_or("").to_string(),
                is_nullable: r.get(4).and_then(|v| v.as_i64()).unwrap_or(0) != 0,
                default_value: r
                    .get(5)
                    .and_then(|v| v.as_str())
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(str::to_string),
                is_primary: r.get(6).and_then(|v| v.as_i64()).unwrap_or(0) != 0,
            };
            columns_by_table
                .entry((owner, table))
                .or_default()
                .push(entry);
        }

        let mut tables = Vec::with_capacity(table_rows.rows.len());
        for r in table_rows.rows {
            let schema = r.first().and_then(|v| v.as_str()).unwrap_or("").to_string();
            let name = r.get(1).and_then(|v| v.as_str()).unwrap_or("").to_string();
            let kind = r
                .get(2)
                .and_then(|v| v.as_str())
                .unwrap_or("table")
                .to_string();
            let rows_estimate = r.get(3).and_then(|v| v.as_i64()).unwrap_or(0);
            let size_pretty = r
                .get(4)
                .and_then(|v| v.as_i64())
                .filter(|n| *n > 0)
                .map(pretty_bytes)
                .unwrap_or_else(|| "—".to_string());
            let columns = columns_by_table
                .remove(&(schema.clone(), name.clone()))
                .unwrap_or_default();
            tables.push(ErTable {
                schema,
                name,
                kind,
                rows_estimate,
                size_pretty,
                columns,
            });
        }

        let fk_rows = ora_query_rows(
            c,
            "SELECT c.constraint_name, c.owner, c.table_name, cc.column_name, \
                    r.owner, r.table_name, rcc.column_name \
             FROM all_constraints c \
             JOIN all_cons_columns cc \
               ON cc.owner = c.owner AND cc.constraint_name = c.constraint_name \
             JOIN all_constraints r \
               ON r.owner = c.r_owner AND r.constraint_name = c.r_constraint_name \
             JOIN all_cons_columns rcc \
               ON rcc.owner = r.owner AND rcc.constraint_name = r.constraint_name \
              AND rcc.position = cc.position \
             WHERE c.constraint_type = 'R' \
               AND c.owner NOT IN (SELECT username FROM all_users WHERE oracle_maintained = 'Y') \
               AND r.owner NOT IN (SELECT username FROM all_users WHERE oracle_maintained = 'Y') \
             ORDER BY c.owner, c.table_name, cc.position",
            &[],
        )?;

        let relations = fk_rows
            .rows
            .into_iter()
            .map(|r| ErRelation {
                constraint_name: r.first().and_then(|v| v.as_str()).unwrap_or("").to_string(),
                source_schema: r.get(1).and_then(|v| v.as_str()).unwrap_or("").to_string(),
                source_table: r.get(2).and_then(|v| v.as_str()).unwrap_or("").to_string(),
                source_column: r.get(3).and_then(|v| v.as_str()).unwrap_or("").to_string(),
                target_schema: r.get(4).and_then(|v| v.as_str()).unwrap_or("").to_string(),
                target_table: r.get(5).and_then(|v| v.as_str()).unwrap_or("").to_string(),
                target_column: r.get(6).and_then(|v| v.as_str()).unwrap_or("").to_string(),
            })
            .collect();

        Ok(ErModel { tables, relations })
    })
    .await
}

async fn ora_get_table_privileges(
    conn: Arc<Mutex<OraConnection>>,
    schema: String,
    table: String,
) -> Result<TablePrivileges, String> {
    if schema.is_empty() || table.is_empty() {
        return Err("schema and table are required".to_string());
    }
    ora_with(conn, move |c| {
        ora_object_kind(c, &schema, &table)?;
        ora_table_privileges(c, &schema, &table)
    })
    .await
}

async fn ora_get_schema_privileges(
    conn: Arc<Mutex<OraConnection>>,
    schema: String,
) -> Result<SchemaPrivileges, String> {
    if schema.is_empty() {
        return Err("schema is required".to_string());
    }
    ora_with(conn, move |c| {
        let exists = ora_query_rows(
            c,
            "SELECT COUNT(*) FROM all_users WHERE username = :1",
            &[&schema],
        )?
        .rows
        .first()
        .and_then(|r| r.first())
        .and_then(|v| v.as_i64())
        .unwrap_or(0);
        if exists == 0 {
            return Err(format!("schema \"{schema}\" not found"));
        }
        let (current_user, current_schema, is_superuser) = ora_whoami(c)?;
        let is_owner = schema.eq_ignore_ascii_case(&current_schema);
        let can_create = (is_owner && ora_has_system_priv(c, "CREATE TABLE"))
            || ora_has_system_priv(c, "CREATE ANY TABLE");
        Ok(SchemaPrivileges {
            current_user,
            is_superuser,
            is_owner,
            usage: true,
            create: can_create,
        })
    })
    .await
}

fn ora_column_sql(col: &NewColumnDef, inline_pk: bool) -> Result<String, String> {
    if col.name.trim().is_empty() {
        return Err("column name is required".to_string());
    }
    // Oracle folds unquoted names to uppercase; do the same for new columns so
    // app-created tables look like normal Oracle objects.
    let name = col.name.trim().to_uppercase();
    let qc = ora_quote_ident(&name)?;
    let data_type = validate_column_type(&col.data_type)?;
    let mut sql = format!("{qc} {data_type}");
    if let Some(default) = col.default_value.as_deref() {
        let trimmed = default.trim();
        if !trimmed.is_empty() {
            sql.push_str(&format!(" DEFAULT {}", validate_default_expr(trimmed)?));
        }
    }
    if !col.is_nullable {
        sql.push_str(" NOT NULL");
    }
    if inline_pk && col.is_primary {
        sql.push_str(" PRIMARY KEY");
    }
    Ok(sql)
}

async fn ora_create_table(
    conn: Arc<Mutex<OraConnection>>,
    schema: String,
    table: String,
    columns: Vec<NewColumnDef>,
) -> Result<u64, String> {
    let table_name = table.trim().to_uppercase();
    ora_validate_table_name(&table_name)?;
    let qs = ora_quote_ident(&schema)?;
    let qt = ora_quote_ident(&table_name)?;
    if columns.is_empty() {
        return Err("at least one column is required".to_string());
    }
    if columns.len() > 100 {
        return Err("too many columns (max 100)".to_string());
    }
    let mut seen = std::collections::HashSet::new();
    for column in &columns {
        let name = column.name.trim();
        if name.is_empty() {
            return Err("column name is required".to_string());
        }
        if !seen.insert(name.to_lowercase()) {
            return Err(format!("duplicate column name: {name}"));
        }
    }
    let pk_cols: Vec<String> = columns
        .iter()
        .filter(|c| c.is_primary)
        .map(|c| ora_quote_ident(&c.name.trim().to_uppercase()))
        .collect::<Result<Vec<_>, _>>()?;
    let inline_pk = pk_cols.len() == 1;
    let mut defs = Vec::with_capacity(columns.len() + 1);
    for column in &columns {
        defs.push(ora_column_sql(column, inline_pk)?);
    }
    if pk_cols.len() > 1 {
        let constraint = ora_quote_ident(&format!("{table_name}_PK"))?;
        defs.push(format!(
            "CONSTRAINT {constraint} PRIMARY KEY ({})",
            pk_cols.join(", ")
        ));
    }
    let sql = format!("CREATE TABLE {qs}.{qt} ({})", defs.join(", "));
    ora_with(conn, move |c| ora_execute_sync(c, &sql, &[])).await
}

async fn ora_drop_table(
    conn: Arc<Mutex<OraConnection>>,
    schema: String,
    table: String,
) -> Result<u64, String> {
    let qs = ora_quote_ident(&schema)?;
    let qt = ora_quote_ident(&table)?;
    let sql = format!("DROP TABLE {qs}.{qt}");
    ora_with(conn, move |c| ora_execute_sync(c, &sql, &[])).await
}

async fn ora_add_column(
    conn: Arc<Mutex<OraConnection>>,
    schema: String,
    table: String,
    column: NewColumnDef,
) -> Result<u64, String> {
    let qs = ora_quote_ident(&schema)?;
    let qt = ora_quote_ident(&table)?;
    let definition = ora_column_sql(&column, column.is_primary)?;
    let sql = format!("ALTER TABLE {qs}.{qt} ADD ({definition})");
    ora_with(conn, move |c| ora_execute_sync(c, &sql, &[])).await
}

async fn ora_drop_column(
    conn: Arc<Mutex<OraConnection>>,
    schema: String,
    table: String,
    column: String,
) -> Result<u64, String> {
    let qs = ora_quote_ident(&schema)?;
    let qt = ora_quote_ident(&table)?;
    let qc = ora_quote_ident(&column)?;
    let sql = format!("ALTER TABLE {qs}.{qt} DROP COLUMN {qc}");
    ora_with(conn, move |c| ora_execute_sync(c, &sql, &[])).await
}

async fn ora_rename_column(
    conn: Arc<Mutex<OraConnection>>,
    schema: String,
    table: String,
    old_name: String,
    new_name: String,
) -> Result<u64, String> {
    if new_name.trim().is_empty() {
        return Err("new column name is required".to_string());
    }
    let qs = ora_quote_ident(&schema)?;
    let qt = ora_quote_ident(&table)?;
    let qo = ora_quote_ident(&old_name)?;
    let qn = ora_quote_ident(&new_name.trim().to_uppercase())?;
    let sql = format!("ALTER TABLE {qs}.{qt} RENAME COLUMN {qo} TO {qn}");
    ora_with(conn, move |c| ora_execute_sync(c, &sql, &[])).await
}

async fn ora_alter_column_type(
    conn: Arc<Mutex<OraConnection>>,
    schema: String,
    table: String,
    column: String,
    new_type: String,
) -> Result<u64, String> {
    let qs = ora_quote_ident(&schema)?;
    let qt = ora_quote_ident(&table)?;
    let qc = ora_quote_ident(&column)?;
    let data_type = validate_column_type(&new_type)?;
    let sql = format!("ALTER TABLE {qs}.{qt} MODIFY ({qc} {data_type})");
    ora_with(conn, move |c| ora_execute_sync(c, &sql, &[])).await
}

async fn ora_set_column_nullable(
    conn: Arc<Mutex<OraConnection>>,
    schema: String,
    table: String,
    column: String,
    nullable: bool,
) -> Result<u64, String> {
    let qs = ora_quote_ident(&schema)?;
    let qt = ora_quote_ident(&table)?;
    let qc = ora_quote_ident(&column)?;
    let action = if nullable { "NULL" } else { "NOT NULL" };
    let sql = format!("ALTER TABLE {qs}.{qt} MODIFY ({qc} {action})");
    ora_with(conn, move |c| ora_execute_sync(c, &sql, &[])).await
}

async fn ora_set_column_default(
    conn: Arc<Mutex<OraConnection>>,
    schema: String,
    table: String,
    column: String,
    default_value: Option<String>,
) -> Result<u64, String> {
    let qs = ora_quote_ident(&schema)?;
    let qt = ora_quote_ident(&table)?;
    let qc = ora_quote_ident(&column)?;
    let expression = match default_value
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        Some(expr) => validate_default_expr(expr)?,
        None => "NULL".to_string(),
    };
    let sql = format!("ALTER TABLE {qs}.{qt} MODIFY ({qc} DEFAULT {expression})");
    ora_with(conn, move |c| ora_execute_sync(c, &sql, &[])).await
}

async fn ora_get_table_ddl(
    conn: Arc<Mutex<OraConnection>>,
    schema: String,
    table: String,
) -> Result<TableDdl, String> {
    ora_with(conn, move |c| {
        let kind = ora_object_kind(c, &schema, &table)?;
        let object_type = match kind.as_str() {
            "view" => "VIEW",
            "materialized_view" => "MATERIALIZED_VIEW",
            _ => "TABLE",
        };
        let result = ora_query_rows_excluded(
            c,
            "SELECT DBMS_METADATA.GET_DDL(:1, :2, :3) FROM dual",
            &[&object_type, &table, &schema],
        )?;
        let ddl = result
            .rows
            .first()
            .and_then(|r| r.first())
            .and_then(|v| v.as_str())
            .ok_or_else(|| format!("could not read DDL for \"{schema}\".\"{table}\""))?;
        let mut ddl = ddl.trim().to_string();
        if !ddl.ends_with(';') {
            ddl.push(';');
        }
        Ok(TableDdl {
            schema,
            table,
            kind,
            ddl,
        })
    })
    .await
}

// ── Oracle multi-statement splitter ────────────────────────────
// Regular SQL is split on top-level `;`. Anonymous PL/SQL blocks
// (`DECLARE … END;` / `BEGIN … END;`) keep their terminating semicolon and
// are split when block depth returns to zero. Stored program units
// (`CREATE PROCEDURE/FUNCTION/PACKAGE/TRIGGER …`) are terminated by a `/`
// line (SQL*Plus style) so their internal semicolons are preserved.

struct OraSplitState {
    cur: String,
    first_word_done: bool,
    maybe_procedural: bool,
    plsql: bool,
    plsql_terminator: bool,
    depth: i32,
    skip_first_begin: bool,
    pending_end: bool,
}

impl OraSplitState {
    fn new() -> Self {
        Self {
            cur: String::new(),
            first_word_done: false,
            maybe_procedural: false,
            plsql: false,
            plsql_terminator: false,
            depth: 0,
            skip_first_begin: false,
            pending_end: false,
        }
    }

    fn reset(&mut self) {
        *self = Self::new();
    }

    fn resolve_end(&mut self, next: Option<&str>) {
        if self.pending_end {
            let skip = matches!(next, Some("IF") | Some("LOOP") | Some("CASE"));
            if !skip {
                self.depth -= 1;
            }
            self.pending_end = false;
        }
    }

    fn word(&mut self, word: &str) {
        let upper = word.to_ascii_uppercase();
        if !self.first_word_done {
            self.first_word_done = true;
            match upper.as_str() {
                "DECLARE" => {
                    self.plsql = true;
                    self.depth = 1;
                    self.skip_first_begin = true;
                }
                "BEGIN" => {
                    self.plsql = true;
                    self.depth = 1;
                }
                "CREATE" => {
                    self.maybe_procedural = true;
                }
                _ => {}
            }
            return;
        }
        self.resolve_end(Some(&upper));
        if self.maybe_procedural {
            if matches!(
                upper.as_str(),
                "PROCEDURE" | "FUNCTION" | "PACKAGE" | "TRIGGER" | "TYPE"
            ) {
                self.plsql = true;
                self.plsql_terminator = true;
            } else if matches!(
                upper.as_str(),
                "TABLE" | "VIEW" | "MATERIALIZED" | "INDEX" | "SEQUENCE" | "SYNONYM"
            ) {
                self.maybe_procedural = false;
            }
        }
        if self.plsql && !self.plsql_terminator {
            match upper.as_str() {
                "BEGIN" => {
                    if self.skip_first_begin {
                        self.skip_first_begin = false;
                    } else {
                        self.depth += 1;
                    }
                }
                "DECLARE" => self.depth += 1,
                "END" => self.pending_end = true,
                _ => {}
            }
        }
    }
}

fn ora_slash_line(chars: &[char], i: usize) -> bool {
    let mut j = i;
    while j > 0 && chars[j - 1] != '\n' {
        if !chars[j - 1].is_whitespace() {
            return false;
        }
        j -= 1;
    }
    let mut k = i + 1;
    while k < chars.len() && chars[k] != '\n' {
        if !chars[k].is_whitespace() {
            return false;
        }
        k += 1;
    }
    true
}

fn split_statements_oracle(sql: &str) -> Vec<String> {
    let chars: Vec<char> = sql.chars().collect();
    let n = chars.len();
    let mut out = Vec::new();
    let mut state = OraSplitState::new();
    let mut word = String::new();
    let mut i = 0usize;

    macro_rules! flush_word {
        () => {
            if !word.is_empty() {
                state.word(&word);
                word.clear();
            }
        };
    }

    while i < n {
        let c = chars[i];

        // Line comment.
        if c == '-' && i + 1 < n && chars[i + 1] == '-' {
            flush_word!();
            state.cur.push('-');
            state.cur.push('-');
            i += 2;
            while i < n && chars[i] != '\n' {
                state.cur.push(chars[i]);
                i += 1;
            }
            continue;
        }

        // Block comment (Oracle doesn't nest, but nesting is harmless here).
        if c == '/' && i + 1 < n && chars[i + 1] == '*' {
            flush_word!();
            let mut depth = 1usize;
            state.cur.push('/');
            state.cur.push('*');
            i += 2;
            while i < n && depth > 0 {
                if chars[i] == '/' && i + 1 < n && chars[i + 1] == '*' {
                    depth += 1;
                    state.cur.push('/');
                    state.cur.push('*');
                    i += 2;
                } else if chars[i] == '*' && i + 1 < n && chars[i + 1] == '/' {
                    depth -= 1;
                    state.cur.push('*');
                    state.cur.push('/');
                    i += 2;
                } else {
                    state.cur.push(chars[i]);
                    i += 1;
                }
            }
            continue;
        }

        // Single-quoted string, including Oracle q'[...]' alternative quoting.
        if c == '\'' {
            let trimmed = state.cur.trim_end();
            let is_q_quote = {
                let mut iter = trimmed.chars().rev();
                match (iter.next(), iter.next()) {
                    (Some(q), prev) if q == 'q' || q == 'Q' => prev
                        .map(|p| !(p.is_alphanumeric() || p == '_' || p == '$' || p == '#'))
                        .unwrap_or(true),
                    _ => false,
                }
            };
            if is_q_quote && i + 1 < n {
                word.clear();
                let open = chars[i + 1];
                let close = match open {
                    '[' => ']',
                    '{' => '}',
                    '(' => ')',
                    '<' => '>',
                    other => other,
                };
                state.cur.push('\'');
                state.cur.push(open);
                i += 2;
                while i < n {
                    if chars[i] == close && i + 1 < n && chars[i + 1] == '\'' {
                        state.cur.push(close);
                        state.cur.push('\'');
                        i += 2;
                        break;
                    }
                    state.cur.push(chars[i]);
                    i += 1;
                }
                continue;
            }
            flush_word!();
            state.cur.push('\'');
            i += 1;
            while i < n {
                let d = chars[i];
                state.cur.push(d);
                if d == '\'' {
                    if i + 1 < n && chars[i + 1] == '\'' {
                        state.cur.push('\'');
                        i += 2;
                        continue;
                    }
                    i += 1;
                    break;
                }
                i += 1;
            }
            continue;
        }

        // Double-quoted identifier.
        if c == '"' {
            flush_word!();
            state.cur.push('"');
            i += 1;
            while i < n {
                state.cur.push(chars[i]);
                if chars[i] == '"' {
                    if i + 1 < n && chars[i + 1] == '"' {
                        state.cur.push('"');
                        i += 2;
                        continue;
                    }
                    i += 1;
                    break;
                }
                i += 1;
            }
            continue;
        }

        // Identifier word characters.
        if c.is_alphanumeric() || c == '_' || c == '$' || c == '#' {
            state.cur.push(c);
            word.push(c);
            i += 1;
            continue;
        }

        flush_word!();

        // A `/` alone on its line terminates the current statement.
        if c == '/' && ora_slash_line(&chars, i) && !state.cur.trim().is_empty() {
            let mut stmt = state.cur.trim().to_string();
            if !state.plsql {
                stmt = stmt.trim_end_matches(';').trim().to_string();
            }
            if !stmt.is_empty() {
                out.push(stmt);
            }
            state.reset();
            while i < n && chars[i] != '\n' {
                i += 1;
            }
            continue;
        }

        if c == ';' {
            if state.plsql && !state.plsql_terminator {
                state.resolve_end(None);
                if state.depth <= 0 {
                    state.cur.push(';');
                    let stmt = state.cur.trim().to_string();
                    if !stmt.is_empty() {
                        out.push(stmt);
                    }
                    state.reset();
                } else {
                    state.cur.push(';');
                }
                i += 1;
                continue;
            }
            if state.plsql_terminator {
                state.cur.push(';');
                i += 1;
                continue;
            }
            let stmt = state.cur.trim().to_string();
            if !stmt.is_empty() {
                out.push(stmt);
            }
            state.reset();
            i += 1;
            continue;
        }

        state.cur.push(c);
        i += 1;
    }

    flush_word!();
    state.resolve_end(None);
    let mut stmt = state.cur.trim().to_string();
    if !state.plsql {
        stmt = stmt.trim_end_matches(';').trim().to_string();
    }
    if !stmt.is_empty() {
        out.push(stmt);
    }
    out
}

#[cfg(test)]
mod filter_tests {
    use super::*;

    #[test]
    fn parses_bare_and_operator_forms() {
        assert!(matches!(parse_filter("abc"), Some(FilterExpr::Compare("=", v)) if v == "abc"));
        assert!(matches!(parse_filter("'a b'"), Some(FilterExpr::Compare("=", v)) if v == "a b"));
        assert!(matches!(parse_filter(">= 10"), Some(FilterExpr::Compare(">=", v)) if v == "10"));
        assert!(matches!(parse_filter("!=x"), Some(FilterExpr::Compare("<>", v)) if v == "x"));
        assert!(matches!(parse_filter("<> x"), Some(FilterExpr::Compare("<>", v)) if v == "x"));
        assert!(matches!(parse_filter("= 5"), Some(FilterExpr::Compare("=", v)) if v == "5"));
        assert!(parse_filter("").is_none());
        assert!(parse_filter("=").is_none());
    }

    #[test]
    fn parses_null_like_and_in() {
        assert!(matches!(
            parse_filter("null"),
            Some(FilterExpr::IsNull(false))
        ));
        assert!(matches!(
            parse_filter("is not null"),
            Some(FilterExpr::IsNull(true))
        ));
        match parse_filter("like %foo%") {
            Some(FilterExpr::Like {
                pattern,
                case_insensitive: false,
                negate: false,
            }) => assert_eq!(pattern, "%foo%"),
            _ => panic!("expected LIKE"),
        }
        assert!(matches!(
            parse_filter("ilike FOO"),
            Some(FilterExpr::Like {
                case_insensitive: true,
                ..
            })
        ));
        assert!(matches!(
            parse_filter("not like x"),
            Some(FilterExpr::Like { negate: true, .. })
        ));
        assert!(matches!(parse_filter("%x%"), Some(FilterExpr::Like { .. })));
        match parse_filter("in (1, 'a,b', null)") {
            Some(FilterExpr::In { values, negate }) => {
                assert!(!negate);
                assert_eq!(values, vec!["1", "a,b", "null"]);
            }
            _ => panic!("expected IN"),
        }
        assert!(matches!(
            parse_filter("not in (1)"),
            Some(FilterExpr::In { negate: true, .. })
        ));
    }

    #[test]
    fn pg_casts_and_oracle_date_literals() {
        assert_eq!(pg_filter_cast("integer"), Some("integer"));
        assert_eq!(
            pg_filter_cast("timestamp with time zone"),
            Some("timestamptz")
        );
        assert_eq!(pg_filter_cast("ARRAY"), None);
        assert_eq!(
            ora_filter_literal("2026-01-02", "DATE"),
            "TO_DATE('2026-01-02', 'YYYY-MM-DD')"
        );
        assert_eq!(ora_filter_literal("abc", "NUMBER"), "'abc'");
    }
}

#[cfg(test)]
mod oracle_tests {
    use super::*;

    #[test]
    fn split_regular_statements_strips_terminators() {
        let parts = split_statements_oracle("SELECT 1 FROM dual;\nSELECT 2 FROM dual;\n");
        assert_eq!(parts, vec!["SELECT 1 FROM dual", "SELECT 2 FROM dual"]);
    }

    #[test]
    fn split_keeps_semicolons_in_strings_and_q_quotes() {
        let parts = split_statements_oracle(
            "SELECT 'a;b' FROM dual; SELECT q'[x;y]' FROM dual; SELECT 1 FROM dual",
        );
        assert_eq!(parts.len(), 3);
        assert!(parts[0].contains("'a;b'"));
        assert!(parts[1].contains("q'[x;y]'"));
    }

    #[test]
    fn split_anonymous_plsql_block_keeps_inner_semicolons() {
        let parts = split_statements_oracle(
            "BEGIN NULL; IF 1 = 1 THEN NULL; END IF; END;\nSELECT 1 FROM dual;",
        );
        assert_eq!(parts.len(), 2);
        assert!(parts[0].starts_with("BEGIN"));
        assert!(parts[0].ends_with("END;"));
        assert_eq!(parts[1], "SELECT 1 FROM dual");
    }

    #[test]
    fn split_stored_procedure_uses_slash_terminator() {
        let sql = "CREATE OR REPLACE PROCEDURE p AS\nBEGIN\n  NULL;\nEND;\n/\nSELECT 1 FROM dual;";
        let parts = split_statements_oracle(sql);
        assert_eq!(parts.len(), 2);
        assert!(parts[0].contains("CREATE OR REPLACE PROCEDURE"));
        assert!(parts[0].ends_with("END;"));
        assert_eq!(parts[1], "SELECT 1 FROM dual");
    }

    #[test]
    fn pretty_bytes_formats_units() {
        assert_eq!(pretty_bytes(0), "0 B");
        assert_eq!(pretty_bytes(512), "512 B");
        assert_eq!(pretty_bytes(1024), "1.0 kB");
        assert_eq!(pretty_bytes(1024 * 1024), "1.0 MB");
    }

    #[test]
    fn connect_string_uses_service_name() {
        let profile = ConnectionProfile {
            id: "t".into(),
            name: "t".into(),
            host: "db.example.com".into(),
            port: 1521,
            user: "scott".into(),
            password: "tiger".into(),
            database: "ORCLPDB1".into(),
            sslmode: "disable".into(),
            engine: "oracle".into(),
        };
        assert_eq!(
            ora_connect_string(&profile).unwrap(),
            "db.example.com:1521/ORCLPDB1"
        );
        let mut descriptor = profile.clone();
        descriptor.database = "(DESCRIPTION=(ADDRESS=(PROTOCOL=TCP)(HOST=h)(PORT=1521)))".into();
        assert_eq!(
            ora_connect_string(&descriptor).unwrap(),
            descriptor.database
        );
        let mut empty = profile;
        empty.database = "  ".into();
        assert!(ora_connect_string(&empty).is_err());
    }

    #[test]
    fn oracle_identifier_quoting_rejects_embedded_quotes() {
        assert_eq!(ora_quote_ident("EMP").unwrap(), "\"EMP\"");
        assert!(ora_quote_ident("A\"B").is_err());
        assert!(ora_quote_ident("").is_err());
    }
}

#[cfg(test)]
mod connection_tests {
    use super::*;

    #[test]
    fn connect_string_sets_keepalives_and_user_timeout() {
        let profile = ConnectionProfile {
            id: "t".into(),
            name: "t".into(),
            host: "localhost".into(),
            port: 5432,
            user: "postgres".into(),
            password: "secret".into(),
            database: "demo_db".into(),
            sslmode: "prefer".into(),
            engine: "postgres".into(),
        };
        let s = conn_string(&profile);
        assert!(s.contains("connect_timeout=8"));
        assert!(s.contains("keepalives=1"));
        assert!(s.contains("keepalives_idle=30"));
        assert!(s.contains("tcp_user_timeout=20000"));
    }

    #[tokio::test]
    async fn ping_rejects_stale_connection_id() {
        let state = DbState::default();
        let err = op_ping(&state, "does-not-exist").await.unwrap_err();
        assert!(err.contains("not connected"), "unexpected error: {err}");
    }
}
