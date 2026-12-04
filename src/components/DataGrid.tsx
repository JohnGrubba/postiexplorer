import { useEffect, useMemo, useRef, useState, type PointerEvent as ReactPointerEvent, type ReactNode } from "react";
import { ArrowDown, ArrowUp, ChevronsUpDown } from "lucide-react";

interface Props {
  columns: string[];
  columnTypes?: string[];
  rows: unknown[][];
  orderBy?: string | null;
  orderDir?: string | null;
  onSort?: (col: string) => void;
  emptyHint?: string;
  maxHeightClass?: string;
  // Row selection (used by the editable data view; ignored elsewhere)
  selectable?: boolean;
  selected?: Set<number>;
  onToggleRow?: (idx: number) => void;
  onToggleAll?: (selectAll: boolean) => void;
  /** Restrict which rows can be selected (e.g. staged insert rows are not). */
  rowSelectable?: (rowIndex: number) => boolean;
  /** Extra classes for a row, e.g. the tint used by unsaved duplicate rows. */
  rowClassName?: (rowIndex: number) => string;
  // Per-row action buttons (edit/delete) rendered in a trailing column
  actions?: (rowIndex: number) => ReactNode;
  // Shrink every column to its content width; the header name truncates.
  compact?: boolean;
  // SQL Developer style filter row under the header.
  filterRow?: boolean;
  filters?: Record<string, string>;
  onFilterChange?: (col: string, value: string) => void;
  onApplyFilters?: () => void;
  /** Persist manually dragged column widths under this localStorage key. */
  widthStorageKey?: string;
  /** Override a cell's rendered value (e.g. an unsaved inline edit). */
  cellDisplay?: (rowIndex: number, columnIndex: number) => { text: string; isNull: boolean; dirty: boolean } | undefined;
  /** Render an inline editor inside a cell instead of its value. */
  cellEditor?: (rowIndex: number, columnIndex: number) => ReactNode | undefined;
  /** Double-clicking a cell starts inline editing. */
  onCellDoubleClick?: (rowIndex: number, columnIndex: number) => void;
}

const MONO_FONT = "12.5px ui-monospace, SFMono-Regular, Menlo, Consolas, monospace";
const NULL_FONT = "11px ui-monospace, SFMono-Regular, Menlo, Consolas, monospace";

let measureCanvas: HTMLCanvasElement | null = null;

/** Width of `text` in the grid's cell font (0 when there is no DOM). */
function textWidth(text: string, font: string): number {
  if (typeof document === "undefined") return text.length * 7;
  if (!measureCanvas) measureCanvas = document.createElement("canvas");
  const ctx = measureCanvas.getContext("2d");
  if (!ctx) return text.length * 7;
  ctx.font = font;
  return ctx.measureText(text).width;
}

function cell(v: unknown): string {
  if (v === null || v === undefined) return "NULL";
  if (typeof v === "boolean") return v ? "true" : "false";
  if (typeof v === "object") return JSON.stringify(v);
  return String(v);
}

export default function DataGrid({
  columns,
  columnTypes,
  rows,
  orderBy,
  orderDir,
  onSort,
  emptyHint,
  maxHeightClass,
  selectable,
  selected,
  onToggleRow,
  onToggleAll,
  rowSelectable,
  rowClassName,
  actions,
  compact,
  filterRow,
  filters,
  onFilterChange,
  onApplyFilters,
  widthStorageKey,
  cellDisplay,
  cellEditor,
  onCellDoubleClick,
}: Props) {
  const [manualWidths, setManualWidths] = useState<Record<string, number>>(() => {
    if (!widthStorageKey) return {};
    try {
      const raw = localStorage.getItem(widthStorageKey);
      const parsed = raw ? (JSON.parse(raw) as unknown) : null;
      if (parsed && typeof parsed === "object") {
        const clean: Record<string, number> = {};
        for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
          if (typeof v === "number" && Number.isFinite(v)) clean[k] = v;
        }
        return clean;
      }
    } catch {
      /* ignore corrupt storage */
    }
    return {};
  });

  // Persist dragged widths per table.
  useEffect(() => {
    if (!widthStorageKey) return;
    try {
      if (Object.keys(manualWidths).length === 0) localStorage.removeItem(widthStorageKey);
      else localStorage.setItem(widthStorageKey, JSON.stringify(manualWidths));
    } catch {
      /* storage unavailable */
    }
  }, [manualWidths, widthStorageKey]);

  // Toggling Fit starts from content-sized columns again.
  const prevCompact = useRef(compact);
  useEffect(() => {
    if (prevCompact.current !== compact) {
      prevCompact.current = compact;
      setManualWidths({});
    }
  }, [compact]);

  // Content-only widths (header names are deliberately excluded so long
  // column names do not widen the grid — they truncate instead).
  const colWidths = useMemo(() => {
    if (!compact || columns.length === 0) return null;
    return columns.map((_, ci) => {
      let width = 40;
      for (const r of rows) {
        const v = r[ci];
        const isNull = v === null || v === undefined;
        const px = textWidth(cell(v), isNull ? NULL_FONT : MONO_FONT) + (isNull ? 18 : 26);
        if (px > width) width = px;
      }
      return Math.min(420, Math.max(filterRow ? 88 : 48, Math.ceil(width)));
    });
  }, [columns, rows, compact, filterRow]);

  const hasManual = Object.keys(manualWidths).length > 0;
  const widths = useMemo(() => {
    if (!hasManual) return colWidths;
    return columns.map((c, i) => Math.round(manualWidths[c] ?? colWidths?.[i] ?? 160));
  }, [hasManual, manualWidths, columns, colWidths]);

  /** Freeze the current rendered widths, then drag one column. */
  function startColumnResize(e: ReactPointerEvent<HTMLElement>, column: string) {
    if (e.button !== 0) return;
    e.preventDefault();
    e.stopPropagation();
    const table = e.currentTarget.closest("table");
    const ths = table?.querySelectorAll<HTMLTableCellElement>("thead tr:first-child th");
    const offset = selectable ? 1 : 0;
    const snapshot: Record<string, number> = {};
    columns.forEach((c, i) => {
      const el = ths?.[i + offset];
      snapshot[c] = Math.max(40, Math.round(el ? el.getBoundingClientRect().width : (widths?.[i] ?? 160)));
    });
    const startX = e.clientX;
    const startWidth = snapshot[column] ?? 160;
    const body = document.body;
    const prevCursor = body.style.cursor;
    const prevSelect = body.style.userSelect;
    body.style.cursor = "col-resize";
    body.style.userSelect = "none";
    const onMove = (ev: PointerEvent) => {
      const next = Math.max(48, Math.min(800, startWidth + (ev.clientX - startX)));
      setManualWidths({ ...snapshot, [column]: Math.round(next) });
    };
    const finish = () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", finish);
      window.removeEventListener("pointercancel", finish);
      body.style.cursor = prevCursor;
      body.style.userSelect = prevSelect;
    };
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", finish);
    window.addEventListener("pointercancel", finish);
  }

  if (columns.length === 0) return <div className="p-6 text-center text-sm text-slate-500">{emptyHint ?? "No columns"}</div>;
  const selectableIdxs = selectable ? rows.map((_, i) => i).filter((i) => rowSelectable?.(i) ?? true) : [];
  const allSelected = selectableIdxs.length > 0 && selectableIdxs.every((i) => selected?.has(i));
  const selectWidth = selectable ? 36 : 0;
  const actionsWidth = actions ? 80 : 0;
  const totalWidth = widths ? widths.reduce((a, b) => a + b, 0) + selectWidth + actionsWidth : undefined;
  return (
    <div className={`min-h-0 flex-1 overflow-auto ${maxHeightClass ?? ""}`}>
      <table
        className={`border-collapse text-[13px] ${widths ? "table-fixed" : "w-full"}`}
        style={totalWidth ? { width: `${totalWidth}px` } : undefined}
      >
        {widths && (
          <colgroup>
            {selectable && <col style={{ width: `${selectWidth}px` }} />}
            {widths.map((w, i) => (
              <col key={columns[i]} style={{ width: `${w}px` }} />
            ))}
            {actions && <col style={{ width: `${actionsWidth}px` }} />}
          </colgroup>
        )}
        <thead className="sticky top-0 z-10">
          <tr>
            {selectable && (
              <th className="w-9 border-b border-edge bg-panel2 px-2 py-2 text-center">
                <input
                  type="checkbox"
                  checked={!!allSelected}
                  onChange={(e) => onToggleAll?.(e.target.checked)}
                  disabled={selectableIdxs.length === 0}
                  className="h-3.5 w-3.5 cursor-pointer accent-cyan-400"
                  title={allSelected ? "Deselect all" : "Select all"}
                />
              </th>
            )}
            {columns.map((c, i) => {
              const active = orderBy === c;
              return (
                <th
                  key={c}
                  onClick={() => onSort?.(c)}
                  title={c}
                  className={`relative whitespace-nowrap overflow-hidden border-b border-edge bg-panel2 px-3 py-2 text-left font-semibold text-slate-200 ${
                    onSort ? "cursor-pointer select-none hover:text-white" : ""
                  }`}
                >
                  <span className="inline-flex max-w-full min-w-0 items-center gap-1">
                    <span className={`inline-block truncate ${compact ? "max-w-full" : "max-w-[220px]"}`}>{c}</span>
                    {onSort &&
                      (active ? (
                        orderDir === "DESC" ? <ArrowDown size={12} className="shrink-0 text-neon" /> : <ArrowUp size={12} className="shrink-0 text-neon" />
                      ) : (
                        <ChevronsUpDown size={12} className="shrink-0 text-slate-600" />
                      ))}
                    {!compact && columnTypes?.[i] && (
                      <span className="rounded bg-white/5 px-1 font-mono text-[10px] font-normal text-slate-500">{columnTypes[i]}</span>
                    )}
                  </span>
                  <span
                    role="separator"
                    aria-orientation="vertical"
                    title="Drag to resize column · double-click to reset all column widths"
                    onPointerDown={(e) => startColumnResize(e, c)}
                    onClick={(e) => e.stopPropagation()}
                    onDoubleClick={(e) => {
                      e.preventDefault();
                      e.stopPropagation();
                      setManualWidths({});
                    }}
                    style={{ touchAction: "none" }}
                    className="group absolute right-0 top-0 z-10 flex h-full w-1.5 cursor-col-resize items-center justify-center"
                  >
                    <span className="h-full w-px bg-transparent transition-colors group-hover:bg-neon/70" />
                  </span>
                </th>
              );
            })}
            {actions && <th className="w-20 border-b border-edge bg-panel2 px-2 py-2 text-right font-semibold text-slate-500">Row</th>}
          </tr>
          {filterRow && (
            <tr>
              {selectable && <th className="border-b border-edge bg-panel2" />}
              {columns.map((c) => (
                <th key={`filter-${c}`} className="border-b border-edge bg-panel2 px-1 py-1">
                  <input
                    value={filters?.[c] ?? ""}
                    onChange={(e) => onFilterChange?.(c, e.target.value)}
                    onClick={(e) => e.stopPropagation()}
                    onKeyDown={(e) => {
                      if (e.key === "Enter") {
                        e.preventDefault();
                        onApplyFilters?.();
                      }
                    }}
                    onBlur={() => onApplyFilters?.()}
                    spellCheck={false}
                    placeholder="filter"
                    title="=, !=, >, <, >=, <=, like %x%, ilike %x%, not like, in (a, b), null, not null"
                    className="h-6 w-full min-w-0 rounded border border-edge bg-void px-1.5 font-mono text-[11px] text-slate-200 outline-none placeholder:text-slate-600 focus:border-neon/60"
                  />
                </th>
              ))}
              {actions && <th className="border-b border-edge bg-panel2" />}
            </tr>
          )}
        </thead>
        <tbody>
          {rows.map((r, ri) => {
            const isSel = selected?.has(ri) ?? false;
            const canSelect = selectable && (rowSelectable?.(ri) ?? true);
            return (
              <tr
                key={ri}
                onClick={() => canSelect && onToggleRow?.(ri)}
                className={`cursor-default border-b border-white/[0.04] hover:bg-white/[0.03] ${isSel ? "bg-neon/[0.07] hover:bg-neon/[0.1]" : ""} ${rowClassName?.(ri) ?? ""}`}
              >
                {selectable && (
                  <td className="px-2 py-1.5 text-center" onClick={(e) => e.stopPropagation()}>
                    {canSelect && (
                      <input
                        type="checkbox"
                        checked={isSel}
                        onChange={() => onToggleRow?.(ri)}
                        className="h-3.5 w-3.5 cursor-pointer accent-cyan-400"
                      />
                    )}
                  </td>
                )}
                {r.map((v, ci) => {
                  const isNull = v === null || v === undefined;
                  const override = cellDisplay?.(ri, ci);
                  const editor = cellEditor?.(ri, ci);
                  const shown = override ?? { text: cell(v), isNull, dirty: false };
                  return (
                    <td
                      key={ci}
                      onDoubleClick={
                        onCellDoubleClick
                          ? (e) => {
                              e.preventDefault();
                              e.stopPropagation();
                              onCellDoubleClick(ri, ci);
                            }
                          : undefined
                      }
                      className={`truncate px-3 py-1.5 text-slate-300 ${compact ? "" : "max-w-[320px]"} ${
                        onCellDoubleClick ? "cursor-text" : ""
                      }`}
                    >
                      {editor ?? (
                        <span
                          className={
                            shown.dirty
                              ? "rounded bg-amber-400/15 px-1 font-mono text-[12.5px] text-amber-200 ring-1 ring-inset ring-amber-400/30"
                              : shown.isNull
                                ? "rounded bg-white/5 px-1 font-mono text-[11px] text-slate-600"
                                : "font-mono text-[12.5px]"
                          }
                          title={shown.dirty ? "Unsaved edit" : undefined}
                        >
                          {shown.text}
                        </span>
                      )}
                    </td>
                  );
                })}
                {actions && (
                  <td className="whitespace-nowrap px-2 py-1 text-right" onClick={(e) => e.stopPropagation()}>
                    {actions(ri)}
                  </td>
                )}
              </tr>
            );
          })}
        </tbody>
      </table>
      {rows.length === 0 && <div className="p-6 text-center text-sm text-slate-500">{emptyHint ?? "No rows"}</div>}
    </div>
  );
}
