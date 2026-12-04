<div align="center">
  <img src="src-tauri/icons/icon.png" width="96" alt="PostiExplorer logo" />
  <h1>PostiExplorer</h1>
  <p>Modern single-binary PostgreSQL &amp; Oracle explorer — Tauri v2 (Rust) + React + TypeScript + Tailwind.</p>
  <p>
    <a href="https://johngrubba.github.io/postiexplorer/"><strong>🌐 Website & downloads</strong></a> ·
    <a href="https://github.com/JohnGrubba/postiexplorer/releases/latest">latest release</a>
  </p>
  <p>
    <a href="https://github.com/JohnGrubba/postiexplorer/actions/workflows/build.yml"><img src="https://github.com/JohnGrubba/postiexplorer/actions/workflows/build.yml/badge.svg" alt="build" /></a>
    <a href="https://github.com/JohnGrubba/postiexplorer/blob/main/LICENSE"><img src="https://img.shields.io/github/license/JohnGrubba/postiexplorer" alt="license: MIT" /></a>
    <img src="https://img.shields.io/badge/platform-windows%20%7C%20linux%20%7C%20macos-8b5cf6" alt="platforms" />
    <img src="https://img.shields.io/badge/postgres-16+-22d3ee" alt="postgres 16+" />
    <img src="https://img.shields.io/badge/oracle-12c%2B-f97316" alt="oracle 12c+" />
  </p>
</div>

## Website

The marketing + download site lives in [`docs/`](docs/) (plain HTML/CSS/JS,
zero build step) and auto-deploys to
**https://johngrubba.github.io/postiexplorer/** via
[`.github/workflows/pages.yml`](.github/workflows/pages.yml) on every push to
`main` that touches `docs/`. One-time setup: repo Settings → Pages → Source →
**GitHub Actions**. It auto-detects the visitor's OS for one-click downloads;
all links point at the rolling `latest` release from `build.yml`.

## Download

Direct downloads from the rolling
[`latest` release](https://github.com/JohnGrubba/postiexplorer/releases/latest)
(rebuilt by [CI](.github/workflows/build.yml) on every push to `main`):

| OS | Recommended | Alternative |
| -- | ----------- | ----------- |
| Windows x64 | [Installer (`PostiExplorer_x64-setup.exe`)](https://github.com/JohnGrubba/postiexplorer/releases/latest/download/PostiExplorer_x64-setup.exe) | [Portable `postiexplorer.exe`](https://github.com/JohnGrubba/postiexplorer/releases/latest/download/postiexplorer.exe) |
| Windows ARM64 | [Installer (`PostiExplorer_arm64-setup.exe`)](https://github.com/JohnGrubba/postiexplorer/releases/latest/download/PostiExplorer_arm64-setup.exe) | — (installer-only; `SKIP_PORTABLE=1` avoids a `postiexplorer.exe` name collision with x64) |
| Linux (x64) | [`.deb` (`PostiExplorer_amd64.deb`)](https://github.com/JohnGrubba/postiexplorer/releases/latest/download/PostiExplorer_amd64.deb) — compact, `sudo dpkg -i` to install | [AppImage (`PostiExplorer_amd64.AppImage`)](https://github.com/JohnGrubba/postiexplorer/releases/latest/download/PostiExplorer_amd64.AppImage) — portable single file, `chmod +x` to run (much larger) |
| macOS (Apple Silicon) | [`PostiExplorer_aarch64.dmg`](https://github.com/JohnGrubba/postiexplorer/releases/latest/download/PostiExplorer_aarch64.dmg) | — |

See the [full file list](https://github.com/JohnGrubba/postiexplorer/releases/latest)
for everything else (`.msi`, `.rpm`, `.app.tar.gz`). File names carry no
version on purpose (`scripts/artifact-names.mjs` strips it at collect time;
`KEEP_VERSIONED_NAMES=1` keeps Tauri's originals), so these links stay valid
across releases — the running app's version (single source: `package.json`,
baked in as `__APP_VERSION__`) is shown in its header and status bar.
Or build locally — see [BUILD.md](BUILD.md).

## Screenshots

![connected database grid](screenshots/app-02-connected.png)
![workspace tabs with filter row and fitted columns](screenshots/app-16-tabs-filter-fit.png)
![resizable explorer, query editor and results](screenshots/app-17-resizable-layout.png)
![ER diagram](screenshots/app-11-er-diagram.png)
![insert row dialog](screenshots/app-12-row-editor.png)
![structure editing](screenshots/app-13-structure.png)
![database picker](screenshots/app-09-db-picker.png)
![SQL editor](screenshots/app-03-query.png)
![Oracle connection](screenshots/app-14-oracle.png)
![Oracle connection profile](screenshots/app-15-oracle-connection.png)
![SQL Developer connection import with key verification](screenshots/app-18-sqldeveloper-import.png)
![SQL Developer connection export with password encryption](screenshots/app-19-sqldeveloper-export.png)
![selected rows exported as SQL INSERT statements](screenshots/app-20-row-sql-export.png)
![duplicate row staged as an unsaved insert](screenshots/app-21-duplicate-row.png)

## Features

### ✅ Implemented

| Area | What you get |
| ---- | ------------ |
| **Connections** | Profiles (engine, host, port, user, password, database/service, sslmode) persisted to `localStorage` (`src/lib/profiles.ts`), managed in the sidebar's Connections tab; choose **PostgreSQL** or **Oracle** per profile; demo `Localhost` PostgreSQL profile seeded on first run; test-connection with latency + server version; detailed errors with SQLSTATE codes for PostgreSQL (e.g. `28P01`, `3D000`) and `ORA-xxxxx` codes for Oracle — never bare `db error` |
| **Connection health** | The open session is health-checked every few seconds (`ping_connection` → `SELECT 1` / Oracle `ping`); when the server or network disappears (Wi-Fi/VPN off, server restart, silently dropped socket) the UI flips to **disconnected** automatically and shows a *Connection lost* banner instead of staying stale. A dead socket can never wedge the UI: **Disconnect** updates the state immediately and closes the backend handle best-effort. PostgreSQL connections use TCP keepalives + `tcp_user_timeout` so even an in-flight query eventually fails instead of hanging forever; a genuinely busy session is treated as alive, so long queries are not mistaken for a lost connection |
| **SQL Developer connections** | Import and export Oracle profiles in Oracle SQL Developer's own `connections.json` format (Connections tab → **Import** / **Export**); legacy JNDI **XML** exports are accepted too. Import previews every connection, lets you pick a subset, preserves service names / SIDs / full `(DESCRIPTION=…)` descriptors, and flags TNS aliases that need a descriptor. Password handling mirrors SQL Developer: exports offer **Encrypt passwords** (AES-256-CBC + PBKDF2-HMAC-SHA256, 5000 iterations, random IV; plus the `ExportPasswordMode=Key` and encrypted `ValidKey` `ExportKeyChecksum` fields) or **Remove passwords**; imports decrypt files encrypted with any SQL Developer release — `v2$…` AES-GCM (current), legacy AES-GCM/AES-CBC (19.2+), `PBEWithMD5AndDES` (4–19.1), and self-contained `05…` DES (v3) — verify the checksum before trusting a key, and fall back to metadata-only import when the key is unknown. Written files are accepted by SQL Developer/SQLcl with the same key (verified against SQLcl 26.3); wrong keys are rejected by the checksum exactly as in SQL Developer |
| **Database picker** | PostgreSQL: leave the database empty to land on the `postgres` maintenance DB (`effectiveProfile` in `api.ts` + `conn_string` in `db.rs`), then switch databases from the sidebar without reconnecting manually (old connection id is closed, tree is refreshed); databases without `CONNECT` are shown disabled with `(no CONNECT)`. Oracle: a profile is bound to one service; the sidebar shows the connected **Service** instead of a picker |
| **Explorer** | Schemas / tables / views / matviews / foreign tables with table filter, row estimates, sizes, and refresh; per-schema `+` button opens a create-table dialog (gated by `can_create`); lock icons + disabled rows for missing `USAGE` / `SELECT`; per-schema failure never wipes the whole tree. Oracle schemas are user schemas (`ALL_USERS`), tables/views/mviews come from `ALL_TABLES` / `ALL_VIEWS` / `ALL_MVIEWS` |
| **Workspace tabs** | SQL Developer-style document tabs above the grid: opening a table starts (or focuses) its own tab, so several tables stay open with independent page, sort, filter and scroll state; each table tab has **Data** / **Structure** sub-views; Query, ER Model, Server and Roles open as singleton tool tabs from the right-hand tab bar; tabs show schema-qualified names, close with `×`, and closing the active tab falls back to a neighbour; **drag any tab left/right to reorder the strip** (pointer-based, so it works in WebKitGTK too), and the new order is saved with the workspace. Open tabs (including the active tab and Data/Structure view) are persisted per connection profile + database in `localStorage` (`postiexplorer.workspaces.v1`) and reopened on the next connect; switching databases restores that database's saved workspace. Nothing is opened automatically — a first connect, or a connection with no saved tabs, starts with an empty workspace |
| **Resizable layout** | Drag the separators to size the workspace: explorer sidebar width, SQL editor height vs results, query-history panel width, data/query result column widths, and structure-table columns. The SQL editor can be dragged up until only the result toolbar (~90 px) is left — its drag is clamped to the measured pane, not the window, so small windows and the separator stay usable — and a stored height from a larger window is re-clamped on resize. Sizes persist in `localStorage` (`px.sidebarWidth`, `px.queryEditorHeight`, `px.queryHistoryWidth`, per-table `px.colWidths.*`, `px.structureColWidths`); double-click a separator to reset it. Column drag handles sit on every header edge and never trigger the sort click |
| **Dark native controls** | `color-scheme: dark` plus a custom (non-native) `<select>` chevron in `styles.css` keep form controls and dropdown popups dark on Ubuntu/WebKitGTK instead of rendering as white GTK widgets; each select's Tailwind `bg-*` still supplies its background. Checkboxes are drawn by `styles.css` too (rounded dark box, cyan fill, centred SVG check) instead of using GTK's off-centre check glyph |
| **Data** | Paginated grid (25 / 50 / 100 / 250 per page, server-side `LIMIT`/`OFFSET` for PostgreSQL, `OFFSET … FETCH NEXT` for Oracle), 3-state click-to-sort, totals + timing; **SQL Developer style filter row** under the headers (`=`, `!=`/`<>`, `>`, `>=`, `<`, `<=`, bare value = equality, `like`/`ilike`/`not like`, `in (…)` / `not in`, `null` / `not null`, `%`/`_` wildcards), applied with Enter or on blur, filter-aware row counts + pagination + CSV export; a **Types** toggle (off by default, persisted) shows each column's data type in the header, and **Fit** shrinks every column to its content width (header names truncate, types hidden; all preferences persisted, hiding the filter row clears all filters); checkbox multi-select on every relation (read-only views included) with bulk delete and **selected-row SQL export** (PostgreSQL/Oracle `INSERT` statements — preview, copy to clipboard or save `.sql`; unsaved inline edits are included with a warning); **Duplicate** stages a copy of the selected row as an unsaved insert at the bottom of the grid — it appears with a `NEW` badge, opens its PK cell (or first column) for editing, keeps every cell editable inline, and is written only by the top **Save** button together with outstanding cell edits (Esc reverts a duplicated cell, the `×` discards just that row, **Discard** drops all staged rows and edits); **double-click any cell for inline editing** — several cells/rows can stay open or dirty at once, nullable cells get a `NULL` toggle, unsaved values are highlighted amber, and a **Save N changes** / **Discard** pair appears at the top of the grid until applied (all edited columns of a row go into one `UPDATE`; Enter closes an editor, Esc reverts it); insert / edit / delete via `RowEditorDialog` with `NULL` / `DEFAULT` / `Value` modes per column, JSON validation and bool dropdowns (PostgreSQL addresses rows by **ctid**, Oracle by **ROWID** — both work without a PK; views/matviews are read-only with a badge); stale row id after `UPDATE` fails with "row no longer exists — please refresh" (expected); empty tables report columns so Add works; buttons gated up-front by `can_insert` / `can_update` / `can_delete` (`limited privileges` pill) |
| **Structure (DDL)** | Columns, types, nullable, defaults, PK badges **plus full editing**: create table (sidebar dialog, single-column PK inlined / composite PK as table constraint), add column, rename column, alter type (PostgreSQL `USING col::type`, Oracle `MODIFY`), set/drop `NOT NULL` (Oracle `NULL`/`NOT NULL`), set/drop `DEFAULT` (Oracle uses `DEFAULT NULL`), drop column, drop table — all privilege-gated (`can_alter` / `can_drop`, views read-only); identifiers always double-quoted; type/default expressions validated (no `;`, NUL, comments or quotes in types; no statement chaining in defaults; PostgreSQL 63-char / Oracle 128-char table limits, 100-column cap) |
| **Privileges** | `get_table_privileges` / `get_schema_privileges` surface as `editable` badges in Structure, `read-only` / `limited privileges` pills in Data, and disabled sidebar / dialog buttons — writes still fail server-side for bypass attempts (covered by a dedicated readonly-role live test on PostgreSQL). PostgreSQL checks catalog + role membership; Oracle checks `ALL_TAB_PRIVS`, `SESSION_ROLES`, `SESSION_PRIVS` and `SYS_CONTEXT('USERENV','ISDBA')` |
| **ER Model** | Interactive diagram of all user tables + FK edges on a GPU-composited canvas edge layer (devicePixelRatio-crisp, geometric hit-testing): pan/zoom (25–220%), drag-to-arrange, fit-to-view, 4 auto-layouts (Auto `related` / Grid / By schema / Hub & spokes) with relayout, search across tables **and** columns, schema filter chips, click-to-isolate with dimming, click-to-copy table/column names, `+N more — show all` in compact mode, viewport culling + memoized nodes for large diagrams, SVG export + Mermaid copy (native save dialog on desktop); Oracle reads `ALL_CONSTRAINTS` / `ALL_CONS_COLUMNS` |
| **ER detail toggles** | 9 toggles persisted to `localStorage`: relations-only (keys-only compact mode) · column types · nullability dots · defaults · row counts · views · isolated tables · relation labels (auto-throttled past 150 edges, hidden below 0.45× zoom) · schema colours |
| **Query** | SQL editor (Ctrl/Cmd+Enter) with **multi-statement batches** (max 100 statements, autocommit semantics, failures report `statement N failed`): PostgreSQL uses a quote/comment/dollar-quote-aware splitter; Oracle uses an Oracle-aware splitter that keeps `DECLARE`/`BEGIN … END;` blocks intact and accepts SQL*Plus `/` terminators for stored procedures. Per-statement result tabs (`#N COMMAND · rows`), total + per-statement timing; results grid with type badges, per-profile+database persisted SQL/history/batch (`localStorage`, debounced, each result capped at 200 rows × 10 statements); 20-entry deduped history with clear + click-to-rerun; selection-following starter (`LIMIT 100` on PostgreSQL, `FETCH FIRST 100 ROWS ONLY` on Oracle) until first edit/run; timing + row count + command + `rows affected` notice for writes; CSV export with BOM for Excel (native Save dialog via `@tauri-apps/plugin-dialog` + `plugin-fs` on desktop, anchor download in browser) |
| **Import / export** | Table **CSV export** (paged `getTableData`, up to 50k rows, BOM CSV + native save), **CSV import** (`CsvImportDialog`: file picker or paste, RFC-4180 parser in `src/lib/csv.ts`, header-name or positional mapping, `Empty → NULL` toggle, preview, chunked `importRows` in 500-row batches), and **selected-row SQL export** (`RowExportDialog` → `buildRowInserts` in `src/lib/dump.ts`): one `INSERT` per row with quoted identifiers, PostgreSQL literals / Oracle `TO_DATE`/`TO_TIMESTAMP`/`HEXTORAW` conversions, unsaved grid edits overlaid, then **Copy SQL** to the clipboard or **Save .sql** through the native dialog. CSV import: PostgreSQL uses one multi-row `INSERT`; Oracle executes one bound `INSERT` per row inside a single transaction (500-row batches, 1000-row cap). Query-result CSV export as before |
| **SQL dump / restore (PostgreSQL)** | Logical **`.sql` dump + restore**: per-table DDL from the catalog (`get_table_ddl` — server-formatted types via `format_type`, `NOT NULL`/`DEFAULT`, PK/FK/UNIQUE/CHECK as `ALTER … ADD CONSTRAINT`, plain indexes via `pg_get_indexdef`, views as `CREATE OR REPLACE VIEW`, matviews `WITH NO DATA`, foreign tables noted-skipped) plus multi-row `INSERT`s (500 rows each, `BEGIN;`/`COMMIT;`, parents-first via ER FK topology, views last, 50k rows/table cap) in `src/lib/dump.ts`; **Export** per-database (`Dump / Restore` in the sidebar) and per-table (`Dump` button in Data tab); **Restore** chunked through `execute_sql_batch` with progress; `.sql` files also open directly in the Query editor. Hidden on Oracle connections (Oracle's `DBMS_METADATA` DDL is available through `get_table_ddl`, but logical restore is not implemented yet) |
| **Server** | Version, database/service size, table count, connections (`n / max`), uptime cards; PostgreSQL uses `pg_*` functions; Oracle uses `PRODUCT_COMPONENT_VERSION`, `USER_SEGMENTS`, `USER_TABLES`, `V$SESSION`, `V$PARAMETER`, `V$INSTANCE` and degrades restricted values gracefully |
| **Roles / users (PostgreSQL)** | Role manager in the **Roles** tab (PostgreSQL has no separate users — every login is a `LOGIN` role): searchable list with attribute badges (`SUPERUSER`, `LOGIN`/`NOLOGIN` group marker, `CREATEDB`, `CREATEROLE`, `REPLICATION`, `NOINHERIT`, connection limit, expiry, grant counts, `you` marker); create / edit (password with show toggle, all attributes, connection limit, `VALID UNTIL`, empty clears expiry via `infinity`) / drop with confirm (own-role guard, server dependency errors surfaced); membership editor (member-of list with revoke, make-member-of grant, members display); read-only with a pill for non-superusers, writes gated server-side; names quoted via `quote_ident`, passwords/expiry as quoted literals (any content except NUL); mock dataset for web preview. The Roles tab is hidden for Oracle connections |
| **Web preview vs desktop** | `isTauri()` checks **both** `__TAURI__` and `__TAURI_INTERNALS__`; browser (`npm run dev`) uses `src/lib/mock.ts` demo dataset (PostgreSQL `demo_db` / `analytics` / `postgres`; Oracle-flavoured `SCOTT` / `HR` / `SYSTEM`, Oracle types and `Oracle Database 19c` banner when an Oracle profile is selected); header shows `web preview · mock data`; desktop (`npm run tauri dev`) calls the Rust backend, header shows `desktop · live backend` |
| **Offline & privacy** | The UI makes **no external web requests**: Inter (variable 400–700) and JetBrains Mono (variable 400–500) are self-hosted from `src/assets/fonts/` with their full Google Fonts unicode ranges, so the old `fonts.googleapis.com` import is gone and the app renders identically without a network. No telemetry, analytics, crash reporting or auto-updater is included; the only traffic is the database you connect to (plus Tauri's local IPC). A strict CSP in `tauri.conf.json` (`default-src 'self'`, `script-src 'self'`, `connect-src 'self' ipc: http://ipc.localhost`, `object-src 'none'`) blocks any accidental remote asset |

### ❌ Not yet implemented (roadmap)

| Area | Status |
| ---- | ------ |
| Functions / procedures explorer | Planned |
| Triggers explorer | Planned |
| Extensions manager | Planned |
| EXPLAIN ANALYZE visualizer | Planned |
| TLS for PostgreSQL (`sslmode=require`) | Accepted + validated, still connects via `NoTls` — see `TLS TODO` in `src-tauri/src/db.rs` |
| Oracle user/role management | Planned (Roles tab hidden for Oracle) |
| Oracle logical dump / restore | Planned (PostgreSQL-only today) |
| Oracle wallet / TCPS settings UI | Planned (pass a full `(DESCRIPTION=…)` connect string today) |

Extension points for these already exist (`FutureModule` in `src/types.ts`;
modular command layer in `src-tauri/src/db.rs` — 34 thin `#[tauri::command]`
wrappers in `src-tauri/src/main.rs` over `db.rs` operations).

## Architecture

All database access lives in `src-tauri/src/db.rs`. `DbState` holds live
connections keyed by UUID as a `DbConnection` enum:
`Postgres(Arc<tokio::sync::Mutex<tokio_postgres::Client>>)` or
`Oracle(Arc<std::sync::Mutex<oracledb::Connection>>)`. Every `op_*` function
dispatches on that enum; PostgreSQL calls stay async, Oracle calls run on
`spawn_blocking` workers because the pure-Rust `oracledb` driver is blocking.
Every Tauri command in `src-tauri/src/main.rs` is a thin wrapper — a new
feature only needs:

1. a new function in `db.rs` (`op_*`, with PG and Oracle branches as needed),
2. a new `#[tauri::command]` in `main.rs` (+ registration in `generate_handler!`),
3. a frontend call in `src/lib/api.ts` (+ mock in `src/lib/mock.ts` for web preview),
4. shared types in `src/types.ts` mirroring `src-tauri/src/models.rs`.

Backend details (PostgreSQL): `pg_err` renders severity + SQLSTATE + message +
detail/hint; `cell_to_json` maps `bool/int/float/numeric/text/uuid/json/bytea/date/time/ts`
to JSON; rows are ctid-addressed (`ctid::text AS "__postiexplorer_ctid"`,
strict `(block,offset)` validation); `quote_ident` + `quote_literal` /
`json_to_literal` keep DDL/DML/import injection-safe; `split_statements`
runs multi-statement batches (`'…'`/`"…"`, `--`/`/*…*/`, `$tag$…$tag$`
aware, comment-only filtered, max 100); `importRows` builds multi-row
`INSERT` (max 1000 rows / ~10 MB per call); `get_table_ddl` renders
`CREATE TABLE` + constraints + indexes from `pg_attribute` /
`pg_constraint` / `pg_indexes` (`format_type`, `pg_get_constraintdef`,
`pg_get_indexdef`) and view definitions from `pg_views` / `pg_matviews`;
role management from `pg_roles` / `pg_auth_members` (`list_roles` carries
`current_user` + `is_superuser` for gating; `CREATE/ALTER ROLE … WITH`
built from fixed keywords with quoted names/literals; own-role drop guard);
the data-grid filter row is parsed in Rust (`FilterExpr`: comparison, `LIKE`/
`ILIKE`, `IN`, `NULL`) and folded into **both** the `COUNT(*)` and page
queries with bound values — comparison parameters are `$n::text`-cast to the
catalog type so numbers/dates compare correctly without text semantics —
and unknown filter columns return a clear error;
empty `profile.database` connects to the `postgres` maintenance DB;
`conn_string` sets `keepalives*` + `tcp_user_timeout=20` so dropped networks
surface as connection errors instead of hanging, and `op_ping` (backed by
`ping_connection`) probes idle connections without queueing behind a running
statement.

Backend details (Oracle): `oracledb` is Oracle's official **pure-Rust**
driver — no Instant Client/OCI install, so the single-binary promise holds.
`ora_err` renders `ORA-xxxxx` + message; `ora_connect` builds an Easy Connect
string (`host:port/service`) unless the profile holds a full `(DESCRIPTION=…)`
string; `ora_cell_to_json` maps strings/numbers/booleans/timestamps/intervals/
JSON/RAW to JSON; rows are **ROWID**-addressed (`ROWIDTOCHAR(ROWID)` on read,
`CHARTOROWID(:n)` on write); catalog queries use `ALL_*` / `USER_*` /
`SESSION_*` views (`ALL_TABLES`, `ALL_VIEWS`, `ALL_MVIEWS`, `ALL_TAB_COLUMNS`,
`ALL_CONSTRAINTS`, `ALL_CONS_COLUMNS`, `ALL_TAB_PRIVS`, `SESSION_ROLES`,
`SESSION_PRIVS`); catalog values are bound (`:1`, `:2`, …) and identifiers are
double-quoted via `ora_quote_ident`; reads use `OFFSET … FETCH NEXT`; the
data-grid filter row uses `TO_CHAR(col)` for `LIKE`/`ILIKE` and
`TO_DATE`/`TO_TIMESTAMP` for ISO date input, with every user value quoted as
a literal (`'` doubled) and identifiers quoted; writes
commit explicitly (the driver has no autocommit flag); `importRows` runs one
bound `INSERT` per row inside a single transaction; `get_table_ddl` uses
`DBMS_METADATA.GET_DDL`; `split_statements_oracle` preserves anonymous
PL/SQL blocks and supports SQL*Plus `/` terminators for stored procedures.
Role management and logical dump/restore are PostgreSQL-only for now and are
hidden in the Oracle UI.

Frontend details: `src/lib/api.ts` (`isTauri` dual-check, `effectiveProfile`,
`connectionId` handle, identical signatures for Tauri/mock) ·
`src/lib/profiles.ts` (`localStorage`) · `src/lib/download.ts` (Tauri native
save vs anchor fallback, BOM CSV builder) · `src/lib/clipboard.ts` (clipboard
write with textarea fallback) · `src/lib/csv.ts` (RFC-4180
`parseCsv` + header/positional `mapCsvToColumns`) · `src/lib/sqlsplit.ts`
(shared top-level-`;` splitter) · `src/lib/dump.ts` (`toSqlLiteral`,
`buildRowInserts`, parents-first `exportDump`, chunked `restoreDump`,
single-table `exportTableSql`). Layout is `h-screen` flex with
internal scroll (1280×800 window, 960px min width — no horizontal overflow).

## Quick start (development)

```bash
npm install
npm run dev        # web preview with mock data (no database needed)
```

Open http://127.0.0.1:1420 — click **Connect** to browse mock data.
The header shows `web preview · mock data` in this mode.

For a live database, run the desktop window:

```bash
docker compose up -d   # local postgres:16, seeds demo_db from seed.sql
npm run tauri dev      # header shows "desktop · live backend"
```

`docker-compose.yml` mounts `./seed.sql` into
`/docker-entrypoint-initdb.d/` (applied only on first start — `pgdata`
persists). Reseed with `docker compose down -v && docker compose up -d`.
Seed creates `demo_db` with `public.users` / `orders` / `products`, view
`public.order_summary`, plus `auth.sessions` and `billing.invoices`.

### Connecting to Oracle

No extra client libraries are needed — Oracle support uses Oracle's official
pure-Rust [`oracledb`](https://crates.io/crates/oracledb) driver (currently a
beta release; Rust 1.89+). In **Connections → +**, switch **Engine** to
**Oracle**, set host/port (default `1521`), user/password and the **Service**
(e.g. `ORCLPDB1`). For TNS descriptors, TCPS or wallets, paste a full
`(DESCRIPTION=…)` string into the Service field. Existing profiles can be
brought over from SQL Developer with **Connections → Import** (JSON or legacy
XML); an export key is prompted for only when the file contains encrypted
passwords, and a checksum mismatch is reported before any profile is added.
**Export** writes a `connections.json` that SQL Developer 19.2+ / SQLcl can
import, either with passwords encrypted under a key you choose or with all
passwords removed. Oracle 12c or later is required (`OFFSET … FETCH NEXT` and
identity/default DDL are used). Oracle connections expose Explorer / Data /
Structure / ER / Query / Server; the
Roles tab and SQL dump/restore are PostgreSQL-only in this build. Oracle
catalog/ROWID paths are covered by unit tests and were verified against a live
Oracle Database 26ai Free instance (users, views, materialized views, LOBs,
paging/sorting, ROWID CRUD, CSV import, DDL, PL/SQL batches). There is no
Oracle container in this repo by design, so re-run against your target Oracle
version when upgrading.

## Project layout

```
src/                  React frontend
  App.tsx             Profiles, connect/switch/disconnect, workspace tab state,
                      per-profile+db query persist key and tab restore
  lib/workspace.ts    Per-profile+database workspace tabs persisted to
                      localStorage (`postiexplorer.workspaces.v1`)
  assets/logo.svg     App logo (header)
  assets/fonts/       Self-hosted Inter + JetBrains Mono woff2 + OFL texts
                      (offline; no Google Fonts request)
  components/         Header, Sidebar (+ engine-aware CreateTableDialog,
                      Dump/Restore button → DumpDialog, SQL Developer import/
                      export buttons), ResizeHandle,
                      DataGrid (filter row + content-fit + optional column
                      types + draggable column widths), TableDataView (+ CsvImportDialog for CSV import,
                      RowExportDialog for selected-row SQL export, CSV/Dump buttons,
                      staged duplicate rows), RowEditorDialog, StructureView
                      (+ ColumnDialog, draggable column widths),
                      ErDiagramView, QueryView (multi-statement tabs, Open .sql,
                      draggable editor/results/history),
                      InfoView, RolesView, ConnectionDialog (engine selector),
                      ConnectionImportDialog / ConnectionExportDialog
                      (SQL Developer JSON/XML + password-key handling), StatusBar
  lib/api.ts          Tauri invoke wrapper + browser mock fallback (isTauri,
                      engine-aware effectiveProfile, connectionId)
  lib/mock.ts         Demo dataset (PostgreSQL and Oracle-flavoured preview)
  lib/profiles.ts     localStorage persistence + engine migration for old profiles
  lib/sqldeveloper.ts SQL Developer JSON/XML parse + build, SID/descriptor/TNS
                      mapping, password-state preview, unique imported names
  lib/sqlDevCrypto.ts SQL Developer password codecs (WebCrypto AES-GCM/AES-CBC +
                      legacy DES/MD5): v2$, AES-GCM, AES-CBC, PBEWithMD5AndDES,
                      v3 05-hex, key checksum (`ValidKey`)
  lib/download.ts     Native save-dialog vs anchor download + BOM CSV builder
  lib/clipboard.ts    Clipboard write with textarea fallback (WebView2/WebKitGTK)
  lib/csv.ts          RFC-4180 parseCsv + mapCsvToColumns for imports
  lib/useResizable.ts Drag-to-resize hook (pointer drag, clamp vs measured pane,
                      persist, reset)
  lib/sqlsplit.ts     Shared top-level-`;` splitter (+ isEmptyStatement/splitBatch)
  lib/dump.ts         toSqlLiteral + buildRowInserts (selected-row INSERTs)
                      + exportDump/restoreDump/exportTableSql
                      (500-row INSERTs, ≤100-statement restore batches, 50k rows/table)
  types.ts            Shared TS types (mirror of Rust models.rs + FutureModule stub
                      + BatchQueryResult, TableDdl, RoleEntry/RoleListResult/
                      RoleMemberships/RoleOptions, IMPORT_BATCH_SIZE, EXPORT_MAX_ROWS)
docs/                 GitHub Pages site (index.html + styles.css + app.js, no build):
                      OS-detected smart download, full platform matrix, features,
                      screenshots, FAQ — auto-deployed by .github/workflows/pages.yml
src-tauri/
  src/lib.rs          Library root (re-exports db + models for tests)
  src/main.rs         34 thin Tauri commands (wrappers over db.rs)
  src/db.rs           All PostgreSQL + Oracle SQL, DbConnection dispatch,
                      Oracle unit tests (splitter/connect string/size helper)
  src/models.rs       Serde structs (engine on ConnectionProfile)
  tests/live_db.rs    Integration tests vs real PostgreSQL (14 tests)
  tauri.conf.json     Window (1280×800, min 960×600) + bundle config + strict CSP
  capabilities/default.json  Permissions
  icons/              App icons
scripts/              sync-version.mjs (package.json → tauri.conf.json + Cargo.toml),
                      artifact-names.mjs (versionless bundle names),
                      build-release.mjs (collects bundles into ./releases/),
                      generate-notices.mjs (THIRD_PARTY_NOTICES.md),
                      check-licenses.mjs (CI GPL/AGPL/unknown-license gate)
screenshots/          21 verified UI states (app-01 … app-21, incl. Oracle,
                      SQL Developer import/export, selected-row SQL export and
                      staged duplicate rows)
licenses/             Vendored third-party license/NOTICE texts (oracledb)
THIRD_PARTY_NOTICES.md Generated attribution for all Rust + production npm
                      dependencies (`npm run notices`); bundled with releases
seed.sql              demo_db seed (users/orders/products, order_summary view,
                      auth.sessions, billing.invoices)
docker-compose.yml    Local postgres:16 + seed mount
BUILD.md              Full build / bundle / CI / versioning guide
```

## Testing

Mandatory order — always test against the live DB (mock-only is not enough).
Tauri embeds `../dist` at compile time, so the frontend must be built before
any `cargo` command:

```bash
npx tsc --noEmit
npm run build            # required before any cargo command (embeds ../dist)
docker compose up -d     # postgres:16 on 5432, password `postgres`
npm run test:db          # = build + cargo test --test live_db; needs the compose DB
# Oracle splitter / connect-string / ROWID helper unit tests (no Oracle server needed):
cargo test --lib --manifest-path src-tauri/Cargo.toml
npm run license:check    # fails on GPL/AGPL/unknown Rust or production npm deps
```

After dependency changes, run `npm run notices` and commit the regenerated
`THIRD_PARTY_NOTICES.md`.

Env overrides: `PG_HOST PG_PORT PG_USER PG_PASSWORD PG_DB` (defaults
`localhost 5432 postgres postgres demo_db`).
Reseed with `docker compose down -v && docker compose up -d`.

`src-tauri/tests/live_db.rs` (14 tests) covers connect, empty-database picker
flow, wrong-password (`28P01`) / wrong-database (`3D000`) errors, databases →
schemas → tables → columns → paged/sorted rows → raw SQL → server info, the
data-grid filter row (equality, `like`/`ilike`, numeric comparison, `IN`,
`null`/`not null`, combined filters, filtered totals and unknown-column
errors), ctid
CRUD on a PK-less temp table (insert, injection-as-literal, update, stale-ctid
failure, default reset, bulk delete; views read-only), owner privilege flags,
readonly-role gating (reads allowed, DDL/DML denied server-side), the full
DDL flow (create → add → rename → alter type → nullable → default → drop
column → drop table + validation rejections), multi-statement batches
(splitter: quotes/comments/dollar-quotes, comment-only rejected, `statement N
failed` with `42P01`), CSV import (`importRows` multi-row INSERT,
injection-as-literal, ragged/duplicate/unsafe validation), and SQL dump DDL
(`get_table_ddl`: PK/FK/UNIQUE/CHECK/DEFAULT/NOT NULL/index/view definitions,
missing-table error, DDL round-trip recreate), and role management
(`list_roles` current-user/superuser flags, create with password + limit,
duplicate rejection, injection-as-identifier, alter incl. expiry set/clear,
empty-name/bad-limit validation, grant/revoke both directions, unknown-role
error, own-role drop guard). CI runs the same suite on every
push (Linux job with `postgres:16` service + `seed.sql`).

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md). Bug reports and small, well-scoped PRs
welcome — please include the header subtitle, exact error text, and (for UI)
a screenshot. By participating you agree to the
[Code of Conduct](CODE_OF_CONDUCT.md).

## Security

See [SECURITY.md](SECURITY.md) for supported versions and how to report
vulnerabilities privately.

## License, trademarks and third-party notices

The **source code, documentation, and original assets** in this repository
are released under the [MIT License](LICENSE) © 2026 Jonas Grubbauer, except
for the bundled fonts described below.

**Bundled fonts are not MIT-licensed.** Inter and JetBrains Mono are licensed
under the SIL Open Font License 1.1 — see
[`src/assets/fonts/Inter-OFL.txt`](src/assets/fonts/Inter-OFL.txt) and
[`src/assets/fonts/JetBrainsMono-OFL.txt`](src/assets/fonts/JetBrainsMono-OFL.txt).
They are subsetted builds downloaded from Google Fonts; `tauri.conf.json`
ships both license texts as application resources.

Third-party libraries keep their own licenses. No GPL/AGPL code is included:
the dependency set is permissive or weak-copyleft (MPL-2.0), with the Oracle
driver dual-licensed under UPL-1.0/Apache-2.0 (its verbatim license and NOTICE
are vendored in [`licenses/oracledb/`](licenses/oracledb/)). See `Cargo.lock`,
`package-lock.json`, and the packages' own license files for details. The MIT,
BSD, ISC, Apache-2.0, UPL-1.0, MPL-2.0, and CDLA-Permissive-2.0 licenses require
their copyright/license notices to accompany **binary distributions**. The
complete attribution set is generated by `npm run notices` into
[`THIRD_PARTY_NOTICES.md`](THIRD_PARTY_NOTICES.md), bundled into the installers
via `tauri.conf.json`, and copied next to the portable binary by
`scripts/build-release.mjs`. `npm run license:check` runs in CI and fails on
GPL/AGPL/unknown licenses. On Linux the app uses the operating system's WebKitGTK (LGPL)
dynamically; on Windows/macOS it uses the system WebView2/WKWebView. Those
runtimes are not bundled or statically linked by this project.

**Trademarks.** PostiExplorer is an independent project and is not affiliated
with, endorsed by, or sponsored by Oracle Corporation, the PostgreSQL Community
Association of Canada, or the PostgreSQL project.

- Oracle, Java, MySQL, and NetSuite are registered trademarks of Oracle and/or
  its affiliates. Oracle Database and Oracle SQL Developer are trademarks or
  registered trademarks of Oracle and/or its affiliates. Other names may be
  trademarks of their respective owners.
- PostgreSQL and Postgres are registered trademarks of the PostgreSQL Community
  Association of Canada. The Slonik logo is a trademark of the same association
  and is not used by this project.

The Oracle and PostgreSQL names are used only to describe compatibility.
PostiExplorer is a client: it does not include, license, or replace Oracle
Database or PostgreSQL, and you are responsible for having the right to connect
to the databases you use. The PostiExplorer name and logo are original to this
project; the MIT license grants copyright rights only and does not grant
trademark rights or permission to imply endorsement of a fork or derivative.

Built with [Tauri](https://tauri.app),
[tokio-postgres](https://github.com/sfackler/rust-postgres), the
Oracle-maintained [`oracledb`](https://crates.io/crates/oracledb) crate,
React and Tailwind CSS.
