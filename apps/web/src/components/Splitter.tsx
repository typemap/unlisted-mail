import { useRef, useState, type KeyboardEvent, type PointerEvent } from "react";

export const KEY_STEP = 16;
export const KEY_STEP_LARGE = 64;

export interface SplitterProps {
  /** Accessible name, e.g. "Resize sidebar". */
  label: string;
  /** Current size in px of the pane this splitter resizes (the pane on its left). */
  value: number;
  min: number;
  max: number;
  defaultValue: number;
  onChange: (next: number) => void;
}

const clamp = (n: number, min: number, max: number) => Math.min(max, Math.max(min, n));

/** Vertical separator: pointer drag + keyboard (arrows, Shift = large step, Home/End, Enter resets). */
export function Splitter({ label, value, min, max, defaultValue, onChange }: SplitterProps) {
  const drag = useRef<{ startX: number; startValue: number } | null>(null);
  const [dragging, setDragging] = useState(false);

  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    const step = e.shiftKey ? KEY_STEP_LARGE : KEY_STEP;
    let next: number | null = null;
    if (e.key === "ArrowLeft") next = value - step;
    else if (e.key === "ArrowRight") next = value + step;
    else if (e.key === "Home") next = min;
    else if (e.key === "End") next = max;
    else if (e.key === "Enter") next = defaultValue;
    if (next === null) return;
    e.preventDefault();
    onChange(clamp(next, min, max));
  };

  const onPointerDown = (e: PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return;
    e.currentTarget.setPointerCapture(e.pointerId);
    drag.current = { startX: e.clientX, startValue: value };
    setDragging(true);
  };
  const onPointerMove = (e: PointerEvent<HTMLDivElement>) => {
    const d = drag.current;
    if (!d) return;
    onChange(clamp(d.startValue + (e.clientX - d.startX), min, max));
  };
  const endDrag = (e: PointerEvent<HTMLDivElement>) => {
    if (!drag.current) return;
    drag.current = null;
    setDragging(false);
    if (e.currentTarget.hasPointerCapture(e.pointerId))
      e.currentTarget.releasePointerCapture(e.pointerId);
  };

  return (
    <div
      role="separator"
      aria-orientation="vertical"
      aria-label={label}
      aria-valuenow={value}
      aria-valuemin={min}
      aria-valuemax={max}
      tabIndex={0}
      onKeyDown={onKeyDown}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={endDrag}
      onPointerCancel={endDrag}
      onDoubleClick={() => onChange(defaultValue)}
      data-dragging={dragging || undefined}
      className="group relative z-10 hidden w-px cursor-col-resize touch-none bg-line outline-none md:block"
    >
      {/* 9px hit area centred on the 1px line; the visible bar appears on hover/focus/drag */}
      <span
        aria-hidden="true"
        className="absolute inset-y-0 -left-1 w-[9px] after:absolute after:inset-y-0 after:left-1 after:w-px after:bg-transparent after:transition-colors after:duration-100 group-hover:after:bg-line-strong group-focus-visible:after:w-0.5 group-focus-visible:after:-translate-x-px group-focus-visible:after:bg-ring group-data-[dragging]:after:bg-accent"
      />
    </div>
  );
}
