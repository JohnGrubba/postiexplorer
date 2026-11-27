import type { PointerEvent as ReactPointerEvent } from "react";

interface Props {
  axis: "x" | "y";
  onPointerDown: (e: ReactPointerEvent<HTMLElement>) => void;
  onDoubleClick?: () => void;
  title?: string;
  className?: string;
}

/**
 * Slim draggable separator. Shows a subtle line and highlights on hover; the
 * hit area is wider than the line so it is easy to grab.
 */
export default function ResizeHandle({ axis, onPointerDown, onDoubleClick, title, className }: Props) {
  const vertical = axis === "x";
  return (
    <div
      role="separator"
      aria-orientation={vertical ? "vertical" : "horizontal"}
      title={title ?? "Drag to resize · double-click to reset"}
      onPointerDown={onPointerDown}
      onDoubleClick={(e) => {
        e.preventDefault();
        e.stopPropagation();
        onDoubleClick?.();
      }}
      onClick={(e) => e.stopPropagation()}
      style={{ touchAction: "none" }}
      className={`group relative z-20 flex shrink-0 items-center justify-center ${
        vertical ? "w-1.5 cursor-col-resize" : "h-1.5 cursor-row-resize"
      } ${className ?? ""}`}
    >
      <span
        className={`rounded-full bg-white/10 transition-colors group-hover:bg-neon/60 ${
          vertical ? "h-full w-[2px]" : "h-[2px] w-full"
        }`}
      />
    </div>
  );
}
