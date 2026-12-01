import { useCallback, useRef, useState, type PointerEvent as ReactPointerEvent, type RefObject } from "react";

export function clampSize(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

interface ResizableOptions {
  /** localStorage key — the last dragged size is restored on the next launch. */
  storageKey: string;
  defaultSize: number;
  min: number;
  max: number;
  /** `x` = horizontal drag (width), `y` = vertical drag (height). */
  axis?: "x" | "y";
  /** Set when the panel is left of / above the handle (dragging back grows it). */
  invert?: boolean;
  /**
   * Pixels that must stay visible on the far side of the handle, so a panel can
   * never be dragged over the whole workspace. Defaults to 360 (x) / 180 (y).
   */
  reserve?: number;
  /**
   * Element the panel lives in. When given, dragging is clamped against its
   * measured size instead of the whole window, so small windows stay usable.
   */
  containerRef?: RefObject<HTMLElement | null>;
}

/**
 * Drag-to-resize a panel dimension. Attach `startDrag` to a separator and use
 * `size` for the panel's width/height. Double-clicking the separator resets.
 */
export function useResizable({
  storageKey,
  defaultSize,
  min,
  max,
  axis = "x",
  invert = false,
  reserve,
  containerRef,
}: ResizableOptions) {
  const [size, setSizeState] = useState(() => {
    try {
      const raw = localStorage.getItem(storageKey);
      if (raw !== null) {
        const n = Number(raw);
        if (Number.isFinite(n)) return clampSize(n, min, max);
      }
    } catch {
      /* storage unavailable */
    }
    return defaultSize;
  });
  const sizeRef = useRef(size);

  const applySize = useCallback(
    (n: number) => {
      const v = clampSize(n, min, max);
      sizeRef.current = v;
      setSizeState(v);
    },
    [min, max],
  );

  const startDrag = useCallback(
    (e: ReactPointerEvent<HTMLElement>) => {
      if (e.button !== 0) return;
      e.preventDefault();
      e.stopPropagation();
      const start = axis === "x" ? e.clientX : e.clientY;
      const from = sizeRef.current;
      // Never let a panel grow past the visible workspace.
      const keepVisible = reserve ?? (axis === "x" ? 360 : 180);
      const box = containerRef?.current;
      const available = axis === "x" ? (box?.clientWidth ?? window.innerWidth) : (box?.clientHeight ?? window.innerHeight);
      const dynamicMax = Math.max(min, Math.min(max, available - keepVisible));
      const body = document.body;
      const prevCursor = body.style.cursor;
      const prevSelect = body.style.userSelect;
      body.style.cursor = axis === "x" ? "col-resize" : "row-resize";
      body.style.userSelect = "none";

      const onMove = (ev: PointerEvent) => {
        const delta = (axis === "x" ? ev.clientX : ev.clientY) - start;
        const v = clampSize(from + delta * (invert ? -1 : 1), min, dynamicMax);
        sizeRef.current = v;
        setSizeState(v);
      };
      const finish = () => {
        window.removeEventListener("pointermove", onMove);
        window.removeEventListener("pointerup", finish);
        window.removeEventListener("pointercancel", finish);
        body.style.cursor = prevCursor;
        body.style.userSelect = prevSelect;
        try {
          localStorage.setItem(storageKey, String(sizeRef.current));
        } catch {
          /* storage unavailable */
        }
      };
      window.addEventListener("pointermove", onMove);
      window.addEventListener("pointerup", finish);
      window.addEventListener("pointercancel", finish);
    },
    [axis, invert, min, max, reserve, containerRef, storageKey],
  );

  const reset = useCallback(() => {
    applySize(defaultSize);
    try {
      localStorage.removeItem(storageKey);
    } catch {
      /* ignore */
    }
  }, [applySize, defaultSize, storageKey]);

  return { size, setSize: applySize, startDrag, reset };
}
