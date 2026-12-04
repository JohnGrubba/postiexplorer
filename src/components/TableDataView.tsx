import { useEffect, useMemo, useRef, useState } from "react";
import { ChevronLeft, ChevronRight, ClipboardCopy, CopyPlus, Download, FileCode, Filter, FilterX, Pencil, Plus, RefreshCw, Save, Shrink, Tags, Trash2, Undo2, Upload, X } from "lucide-react";
import { deleteRows, getColumns, getTableData, insertRow, updateRow } from "../lib/api";
import { buildCsv, downloadTextFile } from "../lib/download";
import { exportTableSql } from "../lib/dump";
import type { ColumnEntry, ColumnFilter, DbEngine, TableDataResult } from "../types";
import { EXPORT_MAX_ROWS } from "../types";
import DataGrid from "./DataGrid";
import RowEditorDialog, { type EditorValues } from "./RowEditorDialog";
import RowExportDialog from "./RowExportDialog";
import CsvImportDialog from "./CsvImportDialog";

interface Props {
  schema: string | null;
  table: string | null;
  engine: DbEngine;
}

const PAGE_SIZES = [25, 50, 100, 250];

function rowToRecord(data: TableDataResult, rowIndex: number): Record<string, unknown> {
  const rec: Record<string, unknown> = {};
  data.columns.forEach((c, i) => {
    rec[c] = data.rows[rowIndex]?.[i];
  });
  return rec;
}

function sameValue(original: unknown, next: string | null): boolean {
  if (next === null) return original === null || original === undefined;
  if (original === null || original === undefined) return false;
  if (typeof original === "object") return JSON.stringify(original) === next;
  if (typeof original === "boolean") return (original ? "true" : "false") === next;
  return String(original) === next;
}

function cellText(v: unknown): string {
  if (v === null || v === undefined) return "NULL";
  if (typeof v === "object") return JSON.stringify(v);
  if (typeof v === "boolean") return v ? "true" : "false";
  return String(v);
}

/** One outstanding inline cell edit, addressed by row id (ctid/ROWID) + column. */
interface CellDraft {
  ctid: string;
  column: string;
  text: string;
  isNull: boolean;
  original: unknown;
  nullable: boolean;
}

/**
 * A duplicated row that only exists in the grid until the top Save button
 * inserts it. `original` keeps the duplicated values so Esc can revert a cell
 * and only edited cells are highlighted.
 */
interface PendingRow {
  id: string;
  values: Record<string, string | null>;
  original: Record<string, string | null>;
}

const PENDING_KEY_PREFIX = "\u0000new\u0000";

function draftKey(ctid: string, column: string): string {
  return `${ctid}\u0000${column}`;
}

function pendingCellKey(rowId: string, column: string): string {
  return `${PENDING_KEY_PREFIX}${rowId}\u0000${column}`;
}

function pendingRowKeyPrefix(rowId: string): string {
  return `${PENDING_KEY_PREFIX}${rowId}\u0000`;
}

function draftDirty(draft: CellDraft): boolean {
  if (draft.isNull) return draft.original !== null && draft.original !== undefined;
  if (draft.original === null || draft.original === undefined) return true;
  return !sameValue(draft.original, draft.text);
}

function filterKey(filters: Record<string, string>): string {
  return JSON.stringify(
    Object.entries(filters)
      .filter(([, v]) => v.trim() !== "")
      .sort(([a], [b]) => a.localeCompare(b)),
  );
}

function toFilterList(filters: Record<string, string>): ColumnFilter[] {
  return Object.entries(filters)
    .filter(([, v]) => v.trim() !== "")
    .map(([column, value]) => ({ column, value }));
}

const FIT_COLUMNS_KEY = "px.fitColumns";
const FILTER_ROW_KEY = "px.showFilterRow";
const SHOW_TYPES_KEY = "px.showColumnTypes";

export default function TableDataView({ schema, table, engine }: Props) {
  const [data, setData] = useState<TableDataResult | null>(null);
  const [page, setPage] = useState(0);
  const [pageSize, setPageSize] = useState(50);
  const [orderBy, setOrderBy] = useState<string | null>(null);
  const [orderDir, setOrderDir] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const [selected, setSelected] = useState<Set<number>>(new Set());
  const [cols, setCols] = useState<ColumnEntry[]>([]);
  const [editIndex, setEditIndex] = useState<number | null>(null);
  const [showInsert, setShowInsert] = useState(false);
  const [showDelete, setShowDelete] = useState(false);
  const [showImport, setShowImport] = useState(false);
  const [showSqlExport, setShowSqlExport] = useState(false);
  const [exporting, setExporting] = useState(false);
  const [saving, setSaving] = useState(false);
  const [mutError, setMutError] = useState<string | null>(null);
  // Inline cell edits stay outstanding until the top Save button applies them.
  const [drafts, setDrafts] = useState<Record<string, CellDraft>>({});
  const [editing, setEditing] = useState<Set<string>>(() => new Set());
  const [pendingRows, setPendingRows] = useState<PendingRow[]>([]);
  const pendingSeq = useRef(0);

  const [filters, setFilters] = useState<Record<string, string>>({});
  const [showFilters, setShowFilters] = useState(() => localStorage.getItem(FILTER_ROW_KEY) !== "0");
  const [fitColumns, setFitColumns] = useState(() => localStorage.getItem(FIT_COLUMNS_KEY) === "1");
  const [showTypes, setShowTypes] = useState(
    () => localStorage.getItem(SHOW_TYPES_KEY) === "1" && localStorage.getItem(FIT_COLUMNS_KEY) !== "1",
  );
  const appliedFilters = useRef(filterKey({}));

  useEffect(() => {
    localStorage.setItem(FIT_COLUMNS_KEY, fitColumns ? "1" : "0");
  }, [fitColumns]);
  useEffect(() => {
    localStorage.setItem(FILTER_ROW_KEY, showFilters ? "1" : "0");
  }, [showFilters]);
  useEffect(() => {
    localStorage.setItem(SHOW_TYPES_KEY, showTypes ? "1" : "0");
  }, [showTypes]);

  async function load(
    p = page,
    ps = pageSize,
    ob = orderBy,
    od = orderDir,
    fl = filters,
  ) {
    if (!schema || !table) return;
    appliedFilters.current = filterKey(fl);
    setLoading(true);
    setError(null);
    try {
      const res = await getTableData(schema, table, ps, p * ps, ob, od, toFilterList(fl));
      setData(res);
      setSelected(new Set());
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setLoading(false);
    }
  }

  function applyFilters() {
    if (filterKey(filters) === appliedFilters.current) return;
    setPage(0);
    void load(0, pageSize, orderBy, orderDir, filters);
  }

  function clearFilters() {
    if (filterKey(filters) === filterKey({})) return;
    setFilters({});
    setPage(0);
    void load(0, pageSize, orderBy, orderDir, {});
  }

  useEffect(() => {
    setPage(0);
    setOrderBy(null);
    setOrderDir(null);
    setData(null);
    setSelected(new Set());
    setCols([]);
    setEditIndex(null);
    setShowInsert(false);
    setShowDelete(false);
    setShowImport(false);
    setShowSqlExport(false);
    setMutError(null);
    setDrafts({});
    setEditing(new Set());
    setPendingRows([]);
    pendingSeq.current = 0;
    setFilters({});
    if (schema && table) load(0, pageSize, null, null, {});
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [schema, table]);

  const dataRowCount = data?.rows.length ?? 0;
  // Existing rows stay addressable by index; staged duplicates are appended.
  const displayRows = useMemo(() => {
    if (!data) return [];
    if (pendingRows.length === 0) return data.rows;
    return [...data.rows, ...pendingRows.map((row) => data.columns.map((column) => row.values[column] ?? null))];
  }, [data, pendingRows]);

  if (!schema || !table) {
    return (
      <div className="grid flex-1 place-items-center p-8">
        <div className="max-w-sm text-center">
          <div className="text-sm font-semibold text-slate-200">No table selected</div>
          <div className="mt-1 text-[13px] text-slate-500">Pick a table from the explorer to browse its rows.</div>
        </div>
      </div>
    );
  }

  const totalPages = data ? Math.max(1, Math.ceil(data.total / pageSize)) : 1;
  const editable = data?.editable ?? false;
  const canInsert = data?.can_insert ?? false;
  const canUpdate = data?.can_update ?? false;
  const canDelete = data?.can_delete ?? false;
  const canEditRows = editable && (canUpdate || canDelete);
  const activeFilters = toFilterList(filters);
  const dirtyDraftCount = Object.values(drafts).filter(draftDirty).length;
  const pendingCount = pendingRows.length;
  const unsavedCount = pendingCount + dirtyDraftCount;
  const unsavedSummary = [
    pendingCount > 0 ? `${pendingCount} new row${pendingCount === 1 ? "" : "s"}` : "",
    dirtyDraftCount > 0 ? `${dirtyDraftCount} cell edit${dirtyDraftCount === 1 ? "" : "s"}` : "",
  ]
    .filter(Boolean)
    .join(" + ");
  const addTitle = !data
    ? "Loading…"
    : !editable
      ? "This relation is read-only"
      : !canInsert
        ? "Missing INSERT privilege on this table"
        : "Insert a new row";
  const editTitle =
    selected.size !== 1
      ? "Select exactly one row to edit"
      : !editable
        ? "This relation is read-only"
        : !canUpdate
          ? "Missing UPDATE privilege on this table"
          : "Edit selected row";
  const duplicateTitle =
    selected.size !== 1
      ? "Select exactly one row to duplicate"
      : !editable
        ? "This relation is read-only"
        : !canInsert
          ? "Missing INSERT privilege on this table"
          : "Duplicate the selected row as an unsaved draft";
  const sqlExport = showSqlExport ? selectedRowsForExport() : null;

  async function ensureColumns(): Promise<ColumnEntry[]> {
    if (cols.length > 0) return cols;
    if (!schema || !table) return [];
    const c = await getColumns(schema, table);
    setCols(c);
    return c;
  }

  function toggleSort(col: string) {
    let nb: string | null = col;
    let nd: string | null = "ASC";
    if (orderBy === col && orderDir === "ASC") nd = "DESC";
    else if (orderBy === col && orderDir === "DESC") {
      nb = null;
      nd = null;
    }
    setOrderBy(nb);
    setOrderDir(nd);
    load(page, pageSize, nb, nd);
  }

  function toggleRow(idx: number) {
    setSelected((s) => {
      const n = new Set(s);
      if (n.has(idx)) n.delete(idx);
      else n.add(idx);
      return n;
    });
  }

  function toggleAll(selectAll: boolean) {
    if (!data) return;
    setSelected(selectAll ? new Set(data.rows.map((_, i) => i)) : new Set());
  }

  /** Selected rows in grid order, with outstanding inline edits overlaid. */
  function selectedRowsForExport(): { rows: unknown[][]; dirty: number } {
    if (!data) return { rows: [], dirty: 0 };
    let dirty = 0;
    const rows = [...selected]
      .sort((a, b) => a - b)
      .map((ri) => {
        const ctid = data.ctids[ri];
        return data.columns.map((column, ci) => {
          const draft = ctid ? drafts[draftKey(ctid, column)] : undefined;
          if (!draft || !draftDirty(draft)) return data.rows[ri]?.[ci] ?? null;
          dirty++;
          return draft.isNull ? null : draft.text;
        });
      });
    return { rows, dirty };
  }

  /** Stage a copy of the selected row as an unsaved insert, focused on its PK. */
  async function duplicateSelectedRow() {
    if (saving || !data || !schema || !table || !editable || !canInsert || selected.size !== 1) return;
    const [rowIndex] = [...selected];
    const source = rowIndex !== undefined ? data.rows[rowIndex] : undefined;
    if (!source) return;
    setMutError(null);
    try {
      await ensureColumns();
    } catch (e) {
      setMutError(e instanceof Error ? e.message : String(e));
      return;
    }
    const values: Record<string, string | null> = {};
    const sourceCtid = data.ctids[rowIndex];
    data.columns.forEach((column, ci) => {
      // Duplicate what the grid shows, including outstanding inline edits.
      const draft = sourceCtid ? drafts[draftKey(sourceCtid, column)] : undefined;
      if (draft && draftDirty(draft)) {
        values[column] = draft.isNull ? null : draft.text;
        return;
      }
      const value = source[ci];
      values[column] = value === null || value === undefined ? null : cellText(value);
    });
    const id = `dup-${++pendingSeq.current}`;
    setPendingRows((prev) => [...prev, { id, values, original: { ...values } }]);
    // Duplicates normally need a new key first, so open that cell right away.
    const pk = data.primary_keys.find((column) => data.columns.includes(column));
    const focusColumn = pk ?? data.columns[0];
    if (focusColumn) setEditing((prev) => new Set(prev).add(pendingCellKey(id, focusColumn)));
  }

  function setPendingValue(rowId: string, column: string, value: string | null) {
    setPendingRows((prev) => prev.map((row) => (row.id === rowId ? { ...row, values: { ...row.values, [column]: value } } : row)));
  }

  function closePendingEditor(rowId: string, column: string) {
    setEditing((prev) => {
      const next = new Set(prev);
      next.delete(pendingCellKey(rowId, column));
      return next;
    });
  }

  function cancelPendingCell(rowId: string, column: string) {
    setPendingRows((prev) => prev.map((row) => (row.id === rowId ? { ...row, values: { ...row.values, [column]: row.original[column] } } : row)));
    closePendingEditor(rowId, column);
  }

  function discardPendingRow(rowId: string) {
    if (saving) return;
    setPendingRows((prev) => prev.filter((row) => row.id !== rowId));
    setEditing((prev) => {
      const next = new Set(prev);
      const prefix = pendingRowKeyPrefix(rowId);
      for (const key of next) {
        if (key.startsWith(prefix)) next.delete(key);
      }
      return next;
    });
    setMutError(null);
  }

  async function openEdit(idx: number) {
    setMutError(null);
    try {
      await ensureColumns();
      setEditIndex(idx);
    } catch (e) {
      setMutError(e instanceof Error ? e.message : String(e));
    }
  }

  async function startCellEdit(rowIndex: number, columnIndex: number) {
    if (!data || !schema || !table || !editable || !canUpdate) return;
    const ctid = data.ctids[rowIndex];
    const column = data.columns[columnIndex];
    if (!ctid || !column) {
      setMutError("Row id missing — please refresh and try again.");
      return;
    }
    const original = data.rows[rowIndex]?.[columnIndex];
    setMutError(null);
    let meta = cols.find((c) => c.name === column);
    if (!meta) {
      try {
        meta = (await ensureColumns()).find((c) => c.name === column);
      } catch (e) {
        setMutError(e instanceof Error ? e.message : String(e));
        return;
      }
    }
    const key = draftKey(ctid, column);
    setDrafts((prev) =>
      prev[key]
        ? prev
        : {
            ...prev,
            [key]: {
              ctid,
              column,
              text: original === null || original === undefined ? "" : cellText(original),
              isNull: original === null || original === undefined,
              original,
              nullable: meta?.is_nullable ?? true,
            },
          },
    );
    // Every double-clicked cell keeps its own editor open — several edits can
    // be outstanding at once and are all applied by the top Save button.
    setEditing((prev) => new Set(prev).add(key));
  }

  function patchDraft(key: string, patch: Partial<CellDraft>) {
    setDrafts((prev) => {
      const draft = prev[key];
      if (!draft) return prev;
      return { ...prev, [key]: { ...draft, ...patch } };
    });
  }

  function commitCell(key: string) {
    setEditing((prev) => {
      const next = new Set(prev);
      next.delete(key);
      return next;
    });
    setDrafts((prev) => {
      const draft = prev[key];
      if (draft && draftDirty(draft)) return prev;
      const next = { ...prev };
      delete next[key];
      return next;
    });
  }

  function cancelCell(key: string) {
    setEditing((prev) => {
      const next = new Set(prev);
      next.delete(key);
      return next;
    });
    setDrafts((prev) => {
      const next = { ...prev };
      delete next[key];
      return next;
    });
  }

  function discardEdits() {
    setDrafts({});
    setEditing(new Set());
    setPendingRows([]);
    setMutError(null);
  }

  /** Drop inline drafts for rows whose ctid/ROWID is about to become stale. */
  function discardDraftRows(ctids: string[]) {
    const stale = new Set(ctids);
    const keys = Object.entries(drafts)
      .filter(([, draft]) => stale.has(draft.ctid))
      .map(([key]) => key);
    if (keys.length === 0) return;
    setDrafts((prev) => {
      const next = { ...prev };
      for (const key of keys) delete next[key];
      return next;
    });
    setEditing((prev) => {
      const next = new Set(prev);
      for (const key of keys) next.delete(key);
      return next;
    });
  }

  async function handleSaveEdits() {
    if (!schema || !table || !data) return;
    const entries = Object.entries(drafts).filter(([, draft]) => draftDirty(draft));
    const inserts = pendingRows;
    if (entries.length === 0 && inserts.length === 0) {
      setEditing(new Set());
      return;
    }
    // Catch NULLs on required columns before any write starts.
    for (const row of inserts) {
      for (const column of data.columns) {
        if (row.values[column] !== null) continue;
        const meta = cols.find((c) => c.name === column);
        if (meta && !meta.is_nullable) {
          setMutError(`"${column}" is NOT NULL — provide a value.`);
          return;
        }
      }
    }
    const groups = new Map<string, { patch: Record<string, unknown>; keys: string[] }>();
    for (const [key, draft] of entries) {
      if (draft.isNull && !draft.nullable) {
        setMutError(`"${draft.column}" is NOT NULL — provide a value.`);
        return;
      }
      let group = groups.get(draft.ctid);
      if (!group) {
        group = { patch: {}, keys: [] };
        groups.set(draft.ctid, group);
      }
      group.patch[draft.column] = draft.isNull ? null : draft.text;
      group.keys.push(key);
    }
    setSaving(true);
    setMutError(null);
    const savedKeys: string[] = [];
    const insertedIds: string[] = [];
    try {
      // Staged duplicates are inserted first, then existing rows are updated.
      for (const row of inserts) {
        await insertRow(schema, table, { ...row.values });
        insertedIds.push(row.id);
      }
      // One UPDATE per row, with all edited columns of that row in a single patch.
      for (const [ctid, group] of groups) {
        await updateRow(schema, table, ctid, group.patch);
        savedKeys.push(...group.keys);
      }
      setDrafts({});
      setEditing(new Set());
      setPendingRows([]);
      if (insertedIds.length > 0) {
        // Match Add: jump to the last page so inserted rows are visible.
        const newTotal = (data.total ?? 0) + insertedIds.length;
        const last = Math.max(0, Math.ceil(newTotal / pageSize) - 1);
        setPage(last);
        await load(last, pageSize);
      } else {
        await load();
      }
    } catch (e) {
      // Rows saved before the failure are gone; keep the rest editable.
      setPendingRows((prev) => prev.filter((row) => !insertedIds.includes(row.id)));
      setDrafts((prev) => {
        const next = { ...prev };
        for (const key of savedKeys) delete next[key];
        return next;
      });
      setEditing((prev) => {
        const next = new Set(prev);
        for (const key of savedKeys) next.delete(key);
        for (const rowId of insertedIds) {
          const prefix = pendingRowKeyPrefix(rowId);
          for (const key of next) {
            if (key.startsWith(prefix)) next.delete(key);
          }
        }
        return next;
      });
      setMutError(e instanceof Error ? e.message : String(e));
      await load();
    } finally {
      setSaving(false);
    }
  }

  async function openInsert() {
    setMutError(null);
    try {
      await ensureColumns();
      setShowInsert(true);
    } catch (e) {
      setMutError(e instanceof Error ? e.message : String(e));
    }
  }

  async function handleInsert(values: EditorValues) {
    if (!schema || !table) return;
    setSaving(true);
    setMutError(null);
    try {
      await insertRow(schema, table, values);
      setShowInsert(false);
      // Jump to the last page so the new row is visible.
      const newTotal = (data?.total ?? 0) + 1;
      const last = Math.max(0, Math.ceil(newTotal / pageSize) - 1);
      setPage(last);
      await load(last, pageSize);
    } catch (e) {
      setMutError(e instanceof Error ? e.message : String(e));
    } finally {
      setSaving(false);
    }
  }

  async function handleUpdate(values: EditorValues, defaultCols: string[]) {
    if (!schema || !table || !data || editIndex === null) return;
    const ctid = data.ctids[editIndex];
    if (!ctid) {
      setMutError("Row id missing — please refresh and try again.");
      return;
    }
    const original = rowToRecord(data, editIndex);
    const patch: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(values)) {
      if (!sameValue(original[k], v)) patch[k] = v;
    }
    // Columns switched to "Default" are always a change (initial state never uses it).
    const defaults = [...new Set(defaultCols)].sort();
    if (Object.keys(patch).length === 0 && defaults.length === 0) {
      setEditIndex(null);
      return;
    }
    setSaving(true);
    setMutError(null);
    try {
      await updateRow(schema, table, ctid, patch, defaults);
      discardDraftRows([ctid]);
      setEditIndex(null);
      await load();
    } catch (e) {
      setMutError(e instanceof Error ? e.message : String(e));
    } finally {
      setSaving(false);
    }
  }

  async function handleDelete() {
    if (!schema || !table || !data || selected.size === 0) return;
    const ctids = [...selected].map((i) => data.ctids[i]).filter(Boolean);
    if (ctids.length === 0) {
      setMutError("Row ids missing — please refresh and try again.");
      return;
    }
    setSaving(true);
    setMutError(null);
    try {
      await deleteRows(schema, table, ctids);
      discardDraftRows(ctids);
      setShowDelete(false);
      setSelected(new Set());
      // If the page was emptied, step back so we never sit on a blank page.
      const newTotal = Math.max(0, data.total - ctids.length);
      const last = Math.max(0, Math.ceil(Math.max(newTotal, 1) / pageSize) - 1);
      const target = Math.min(page, last);
      setPage(target);
      await load(target, pageSize);
    } catch (e) {
      setMutError(e instanceof Error ? e.message : String(e));
    } finally {
      setSaving(false);
    }
  }

  async function openImport() {
    setMutError(null);
    try {
      await ensureColumns();
      setShowImport(true);
    } catch (e) {
      setMutError(e instanceof Error ? e.message : String(e));
    }
  }

  /** Export the whole table (paged, up to EXPORT_MAX_ROWS) as BOM CSV. */
  async function handleExport() {
    if (!schema || !table || !data || exporting) return;
    setExporting(true);
    setMutError(null);
    try {
      const total = Math.min(data.total, EXPORT_MAX_ROWS);
      const all: unknown[][] = [];
      let columns = data.columns;
      const PAGE = 1000;
      for (let off = 0; off < total; off += PAGE) {
        const chunk = await getTableData(schema, table, Math.min(PAGE, total - off), off, orderBy, orderDir, activeFilters);
        columns = chunk.columns;
        all.push(...chunk.rows);
        if (chunk.rows.length === 0) break;
      }
      const csv = buildCsv(columns, all);
      await downloadTextFile(`${schema}_${table}.csv`, csv, "text/csv;charset=utf-8");
      if (data.total > EXPORT_MAX_ROWS) {
        setMutError(`Exported first ${EXPORT_MAX_ROWS.toLocaleString()} of ${data.total.toLocaleString()} rows (cap).`);
      }
    } catch (e) {
      setMutError(e instanceof Error ? e.message : String(e));
    } finally {
      setExporting(false);
    }
  }

  /** Export table DDL + INSERTs as .sql (single-table dump). */
  async function handleExportSql() {
    if (!schema || !table || !data || exporting) return;
    setExporting(true);
    setMutError(null);
    try {
      const { sql, rows } = await exportTableSql(schema, table, true);
      await downloadTextFile(`${schema}_${table}.sql`, sql, "text/sql;charset=utf-8");
      if (data.total > rows) {
        setMutError(`Exported DDL + first ${rows.toLocaleString()} of ${data.total.toLocaleString()} rows (cap).`);
      }
    } catch (e) {
      setMutError(e instanceof Error ? e.message : String(e));
    } finally {
      setExporting(false);
    }
  }

  const btn =
    "flex h-8 items-center gap-1.5 rounded-lg border border-edge bg-white/5 px-2.5 text-xs text-slate-200 hover:bg-white/10 disabled:cursor-not-allowed disabled:opacity-40";
  const iconBtn =
    "grid h-6 w-6 place-items-center rounded-md text-slate-500 hover:bg-white/10 hover:text-white disabled:cursor-not-allowed disabled:opacity-30";

  /** Shared inline cell editor for stored rows and staged duplicates. */
  function inlineEditor(opts: {
    text: string;
    isNull: boolean;
    nullable: boolean;
    onChange: (value: string | null) => void;
    onCommit: () => void;
    onCancel: () => void;
    /** Select the existing value so typing replaces a duplicated key. */
    selectOnFocus?: boolean;
  }) {
    return (
      <span
        className="flex min-w-0 items-center gap-1"
        onClick={(e) => e.stopPropagation()}
        onDoubleClick={(e) => e.stopPropagation()}
      >
        <input
          autoFocus
          disabled={saving}
          value={opts.isNull ? "" : opts.text}
          placeholder={opts.isNull ? "NULL" : undefined}
          onChange={(e) => opts.onChange(e.target.value)}
          onFocus={opts.selectOnFocus ? (e) => e.currentTarget.select() : undefined}
          onKeyDown={(e) => {
            if (e.key === "Enter") {
              e.preventDefault();
              opts.onCommit();
            } else if (e.key === "Escape") {
              e.preventDefault();
              opts.onCancel();
            }
          }}
          spellCheck={false}
          title="Enter closes this editor · Esc reverts it · Save applies every outstanding edit"
          className="h-6 w-full min-w-[60px] rounded border border-neon/60 bg-void px-1 font-mono text-[12px] text-slate-100 outline-none"
        />
        {opts.nullable && (
          <button
            type="button"
            disabled={saving}
            title="Store SQL NULL"
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => opts.onChange(null)}
            className={`rounded px-1 py-0.5 text-[10px] font-semibold ${
              opts.isNull ? "bg-amber-400/20 text-amber-200" : "bg-white/5 text-slate-500 hover:text-slate-300"
            }`}
          >
            NULL
          </button>
        )}
      </span>
    );
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
      <div className="flex shrink-0 flex-wrap items-center gap-2 border-b border-edge px-3 py-2">
        <div className="min-w-[200px] flex-1 truncate font-mono text-[13px] text-slate-300">
          <span className="text-slate-500">{schema}.</span>
          <span className="font-semibold text-white">{table}</span>
          {data && <span className="ml-2 text-xs text-slate-500">{data.total.toLocaleString()} rows · {data.execution_ms} ms</span>}
          {data && !editable && (
            <span className="ml-2 rounded-full bg-white/5 px-2 py-0.5 text-[10px] text-slate-500" title="Views and similar relations cannot be edited row-by-row">
              read-only
            </span>
          )}
          {data && editable && (!canInsert || !canUpdate || !canDelete) && (
            <span
              className="ml-2 rounded-full bg-amber-400/10 px-2 py-0.5 text-[10px] text-amber-300"
              title={`Privileges: SELECT ${data.can_select ? "✓" : "✗"} · INSERT ${canInsert ? "✓" : "✗"} · UPDATE ${canUpdate ? "✓" : "✗"} · DELETE ${canDelete ? "✓" : "✗"}`}
            >
              limited privileges
            </span>
          )}
          {selected.size > 0 && <span className="ml-2 rounded-full bg-neon/15 px-2 py-0.5 text-[10px] font-semibold text-neon">{selected.size} selected</span>}
          {pendingCount > 0 && (
            <span className="ml-2 rounded-full bg-emerald-400/15 px-2 py-0.5 text-[10px] font-semibold text-emerald-300" title="Duplicated rows stay editable until the top Save button inserts them">
              {pendingCount} new
            </span>
          )}
          {activeFilters.length > 0 && (
            <span className="ml-2 rounded-full bg-violet2/15 px-2 py-0.5 text-[10px] font-semibold text-violet-300" title={activeFilters.map((f) => `${f.column}: ${f.value}`).join("\n")}>
              {activeFilters.length} filter{activeFilters.length === 1 ? "" : "s"}
            </span>
          )}
        </div>
        {unsavedCount > 0 && (
          <>
            <button
              onClick={() => void handleSaveEdits()}
              disabled={saving}
              title="Insert staged rows and apply outstanding cell edits"
              className="flex h-8 items-center gap-1.5 rounded-lg bg-gradient-to-r from-neon to-violet2 px-2.5 text-xs font-semibold text-void shadow-glow transition disabled:opacity-50"
            >
              <Save size={13} /> {saving ? "Saving…" : `Save ${unsavedSummary}`}
            </button>
            <button onClick={discardEdits} disabled={saving} title="Discard all unsaved cell edits and duplicated rows" className={btn}>
              <Undo2 size={13} /> Discard
            </button>
          </>
        )}
        <button onClick={openInsert} disabled={!editable || !canInsert} title={addTitle} className={btn}>
          <Plus size={13} /> Add
        </button>
        <button
          onClick={() => {
            const [first] = [...selected];
            if (first !== undefined) void openEdit(first);
          }}
          disabled={!editable || !canUpdate || selected.size !== 1}
          title={editTitle}
          className={btn}
        >
          <Pencil size={13} /> Edit
        </button>
        <button
          onClick={() => void duplicateSelectedRow()}
          disabled={!editable || !canInsert || selected.size !== 1 || saving}
          title={duplicateTitle}
          className={btn}
        >
          <CopyPlus size={13} /> Duplicate
        </button>
        <button
          onClick={() => {
            setMutError(null);
            setShowDelete(true);
          }}
          disabled={!editable || !canDelete || selected.size === 0}
          title={
            selected.size === 0
              ? "Select at least one row to delete"
              : !editable
                ? "This relation is read-only"
                : !canDelete
                  ? "Missing DELETE privilege on this table"
                  : `Delete ${selected.size} row(s)`
          }
          className={`${btn} hover:border-red-500/40 hover:text-red-300`}
        >
          <Trash2 size={13} /> Delete{selected.size > 1 ? ` (${selected.size})` : ""}
        </button>
        <button
          onClick={() => void handleExport()}
          disabled={!data || data.total === 0 || exporting}
          title={data && data.total > EXPORT_MAX_ROWS ? `Export first ${EXPORT_MAX_ROWS.toLocaleString()} rows as CSV` : "Export table as CSV"}
          className={btn}
        >
          <Download size={13} /> {exporting ? "Exporting…" : "CSV"}
        </button>
        {engine !== "oracle" && (
          <button
            onClick={() => void handleExportSql()}
            disabled={!data || exporting}
            title="Export table DDL + INSERTs as a .sql dump file"
            className={btn}
          >
            <FileCode size={13} /> Dump
          </button>
        )}
        <button
          onClick={() => {
            setMutError(null);
            setShowSqlExport(true);
          }}
          disabled={selected.size === 0}
          title={
            selected.size === 0
              ? "Select rows in the grid to export INSERT statements"
              : `Export ${selected.size} selected row${selected.size === 1 ? "" : "s"} as SQL INSERT statements (copy or save)`
          }
          className={btn}
        >
          <ClipboardCopy size={13} /> SQL
        </button>
        <button
          onClick={() => void openImport()}
          disabled={!editable || !canInsert}
          title={!editable ? "This relation is read-only" : !canInsert ? "Missing INSERT privilege on this table" : "Import CSV rows"}
          className={btn}
        >
          <Upload size={13} /> Import
        </button>
        <button
          onClick={() => {
            // Hiding the filter row resets every column filter.
            if (showFilters) {
              setShowFilters(false);
              clearFilters();
            } else {
              setShowFilters(true);
            }
          }}
          title={showFilters ? "Hide the filter row and clear all filters" : "Show the SQL Developer style filter row under the headers"}
          className={`${btn} ${showFilters ? "border-neon/40 text-neon" : ""}`}
        >
          <Filter size={13} /> Filter{activeFilters.length > 0 ? ` (${activeFilters.length})` : ""}
        </button>
        {activeFilters.length > 0 && (
          <button onClick={clearFilters} title="Clear all column filters" className={btn}>
            <FilterX size={13} /> Clear
          </button>
        )}
        <button
          onClick={() => {
            const next = !showTypes;
            setShowTypes(next);
            // Types need header room; leave content-fit mode when enabling them.
            if (next) setFitColumns(false);
          }}
          title={showTypes ? "Hide the column types in the header" : "Show the column types next to the column names"}
          className={`${btn} ${showTypes ? "border-neon/40 text-neon" : ""}`}
        >
          <Tags size={13} /> Types
        </button>
        <button
          onClick={() => {
            const next = !fitColumns;
            setFitColumns(next);
            // Content-fit headers truncate, so types cannot be shown with it.
            if (next) setShowTypes(false);
          }}
          title="Shrink every column to its content width — long header names truncate and column types are hidden"
          className={`${btn} ${fitColumns ? "border-neon/40 text-neon" : ""}`}
        >
          <Shrink size={13} /> Fit
        </button>
        <select
          value={pageSize}
          onChange={(e) => {
            const ps = Number(e.target.value);
            setPageSize(ps);
            setPage(0);
            load(0, ps);
          }}
          className="h-8 rounded-lg border border-edge bg-void px-2 text-xs text-slate-200"
        >
          {PAGE_SIZES.map((s) => (
            <option key={s} value={s}>
              {s} / page
            </option>
          ))}
        </select>
        <button onClick={() => load()} className={btn}>
          <RefreshCw size={13} className={loading ? "animate-spin" : ""} /> Refresh
        </button>
      </div>

      {error && <div className="shrink-0 border-b border-red-500/30 bg-red-500/10 px-3 py-2 text-xs text-red-300">{error}</div>}
      {mutError && editIndex === null && !showInsert && !showDelete && !showImport && !showSqlExport && (
        <div className="shrink-0 border-b border-red-500/30 bg-red-500/10 px-3 py-2 text-xs text-red-300">{mutError}</div>
      )}

      <DataGrid
        columns={data?.columns ?? []}
        columnTypes={showTypes ? data?.column_types : undefined}
        rows={displayRows}
        orderBy={orderBy}
        orderDir={orderDir}
        onSort={toggleSort}
        emptyHint={
          loading
            ? "Loading rows…"
            : activeFilters.length > 0
              ? "No rows match the current filters"
              : editable
                ? "No rows in this table — use Add to insert one"
                : "No rows in this relation"
        }
        compact={fitColumns}
        filterRow={showFilters}
        filters={filters}
        onFilterChange={(col, value) => setFilters((f) => ({ ...f, [col]: value }))}
        onApplyFilters={applyFilters}
        widthStorageKey={`px.colWidths.${schema}.${table}`}
        selectable={!!data && data.rows.length > 0}
        selected={selected}
        onToggleRow={toggleRow}
        onToggleAll={toggleAll}
        rowSelectable={(ri) => ri < dataRowCount}
        rowClassName={(ri) => (ri >= dataRowCount ? "bg-emerald-400/[0.04]" : "")}
        cellDisplay={(ri, ci) => {
          const column = data?.columns[ci];
          if (!data || !column) return undefined;
          if (ri >= dataRowCount) {
            const pending = pendingRows[ri - dataRowCount];
            if (!pending) return undefined;
            const value = pending.values[column] ?? null;
            return {
              text: value === null ? "NULL" : value,
              isNull: value === null,
              dirty: pending.values[column] !== pending.original[column],
            };
          }
          const ctid = data.ctids[ri];
          if (!ctid) return undefined;
          const draft = drafts[draftKey(ctid, column)];
          if (!draft || !draftDirty(draft)) return undefined;
          return { text: draft.isNull ? "NULL" : draft.text, isNull: draft.isNull, dirty: true };
        }}
        cellEditor={(ri, ci) => {
          const column = data?.columns[ci];
          if (!data || !column) return undefined;
          if (ri >= dataRowCount) {
            const pending = pendingRows[ri - dataRowCount];
            if (!pending) return undefined;
            const key = pendingCellKey(pending.id, column);
            if (!editing.has(key)) return undefined;
            const value = pending.values[column] ?? null;
            const meta = cols.find((c) => c.name === column);
            return inlineEditor({
              text: value ?? "",
              isNull: value === null,
              nullable: meta?.is_nullable ?? true,
              onChange: (next) => setPendingValue(pending.id, column, next),
              onCommit: () => closePendingEditor(pending.id, column),
              onCancel: () => cancelPendingCell(pending.id, column),
              selectOnFocus: true,
            });
          }
          const ctid = data.ctids[ri];
          if (!ctid) return undefined;
          const key = draftKey(ctid, column);
          const draft = drafts[key];
          if (!draft || !editing.has(key)) return undefined;
          return inlineEditor({
            text: draft.text,
            isNull: draft.isNull,
            nullable: draft.nullable,
            onChange: (next) => patchDraft(key, next === null ? { isNull: true } : { text: next, isNull: false }),
            onCommit: () => commitCell(key),
            onCancel: () => cancelCell(key),
          });
        }}
        onCellDoubleClick={
          editable && (canUpdate || pendingCount > 0)
            ? (ri, ci) => {
                const column = data?.columns[ci];
                if (!data || !column) return;
                if (ri >= dataRowCount) {
                  const pending = pendingRows[ri - dataRowCount];
                  if (pending) setEditing((prev) => new Set(prev).add(pendingCellKey(pending.id, column)));
                  return;
                }
                if (canUpdate) void startCellEdit(ri, ci);
              }
            : undefined
        }
        actions={
          canEditRows || pendingCount > 0
            ? (ri) => {
                if (ri >= dataRowCount) {
                  const pending = pendingRows[ri - dataRowCount];
                  if (!pending) return null;
                  return (
                    <span className="inline-flex items-center gap-1">
                      <span className="rounded bg-emerald-400/15 px-1 text-[9px] font-semibold uppercase tracking-wide text-emerald-300">new</span>
                      <button onClick={() => discardPendingRow(pending.id)} disabled={saving} title="Discard this unsaved row" className={iconBtn}>
                        <X size={13} />
                      </button>
                    </span>
                  );
                }
                if (!canEditRows) return null;
                return (
                  <span className="inline-flex gap-0.5">
                    <button
                      onClick={() => void openEdit(ri)}
                      title={canUpdate ? "Edit row" : "Missing UPDATE privilege"}
                      disabled={!canUpdate}
                      className={iconBtn}
                    >
                      <Pencil size={13} />
                    </button>
                    <button
                      onClick={() => {
                        setSelected(new Set([ri]));
                        setMutError(null);
                        setShowDelete(true);
                      }}
                      title={canDelete ? "Delete row" : "Missing DELETE privilege"}
                      disabled={!canDelete}
                      className={iconBtn}
                    >
                      <Trash2 size={13} />
                    </button>
                  </span>
                );
              }
            : undefined
        }
      />

      <div className="flex shrink-0 items-center gap-2 border-t border-edge px-3 py-2 text-xs text-slate-400">
        <button
          disabled={page === 0}
          onClick={() => {
            const p = Math.max(0, page - 1);
            setPage(p);
            load(p);
          }}
          className="grid h-7 w-7 place-items-center rounded-lg border border-edge bg-white/5 disabled:opacity-40"
        >
          <ChevronLeft size={14} />
        </button>
        <div className="min-w-[120px] text-center">
          Page {page + 1} / {totalPages}
        </div>
        <button
          disabled={page + 1 >= totalPages}
          onClick={() => {
            const p = page + 1;
            setPage(p);
            load(p);
          }}
          className="grid h-7 w-7 place-items-center rounded-lg border border-edge bg-white/5 disabled:opacity-40"
        >
          <ChevronRight size={14} />
        </button>
        <div className="flex-1" />
        <div className="hidden sm:block">
          rows {(page * pageSize + 1).toLocaleString()}–{Math.min((page + 1) * pageSize, data?.total ?? 0).toLocaleString()} of{" "}
          {(data?.total ?? 0).toLocaleString()}
        </div>
      </div>

      {editIndex !== null && data && (
        <RowEditorDialog
          mode="edit"
          columns={cols}
          initial={rowToRecord(data, editIndex)}
          saving={saving}
          error={mutError}
          onClose={() => {
            if (!saving) {
              setEditIndex(null);
              setMutError(null);
            }
          }}
          onSave={(v, d) => void handleUpdate(v, d)}
        />
      )}

      {showInsert && (
        <RowEditorDialog
          mode="insert"
          columns={cols}
          initial={{}}
          saving={saving}
          error={mutError}
          onClose={() => {
            if (!saving) {
              setShowInsert(false);
              setMutError(null);
            }
          }}
          onSave={(v) => void handleInsert(v)}
        />
      )}

      {showDelete && (
        <div className="fixed inset-0 z-50 grid place-items-center bg-black/60 p-4 backdrop-blur-sm" onClick={() => !saving && setShowDelete(false)}>
          <div
            className="w-full max-w-[400px] overflow-hidden rounded-2xl border border-edge bg-panel shadow-card"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="border-b border-edge px-4 py-3 text-sm font-bold text-white">
              Delete {selected.size} row{selected.size === 1 ? "" : "s"}?
            </div>
            <div className="px-4 py-3 text-[13px] text-slate-400">
              This permanently removes the selected row{selected.size === 1 ? "" : "s"} from{" "}
              <span className="font-mono text-slate-200">
                {schema}.{table}
              </span>
              . This cannot be undone.
              {mutError && (
                <div className="mt-2 rounded-lg border border-red-500/30 bg-red-500/10 px-2.5 py-2 font-mono text-[11px] text-red-300">
                  {mutError}
                </div>
              )}
            </div>
            <div className="flex gap-2 border-t border-edge p-3">
              <button
                onClick={() => !saving && setShowDelete(false)}
                disabled={saving}
                className="h-9 flex-1 rounded-lg border border-edge bg-white/5 text-sm text-slate-200 hover:bg-white/10 disabled:opacity-50"
              >
                Cancel
              </button>
              <button
                onClick={() => void handleDelete()}
                disabled={saving}
                className="h-9 flex-1 rounded-lg bg-red-500/90 text-sm font-bold text-white hover:bg-red-500 disabled:opacity-50"
              >
                {saving ? "Deleting…" : "Delete"}
              </button>
            </div>
          </div>
        </div>
      )}

      {showSqlExport && data && sqlExport && (
        <RowExportDialog
          schema={schema}
          table={table}
          engine={engine}
          columns={data.columns}
          columnTypes={data.column_types}
          rows={sqlExport.rows}
          dirtyEdits={sqlExport.dirty}
          onClose={() => setShowSqlExport(false)}
        />
      )}

      {showImport && schema && table && (
        <CsvImportDialog
          schema={schema}
          table={table}
          columns={cols}
          onClose={() => setShowImport(false)}
          onImported={() => {
            setPage(0);
            void load(0, pageSize);
          }}
        />
      )}
    </div>
  );
}
