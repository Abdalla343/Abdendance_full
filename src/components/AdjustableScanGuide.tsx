import { useRef, type PointerEvent } from "react";
import type { ScanGuide } from "../lib/useScanLoop";

type Props = { guide: ScanGuide; onChange: (guide: ScanGuide) => void; onEditing: (editing: boolean) => void };
const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));
export function AdjustableScanGuide({ guide, onChange, onEditing }: Props) {
  const start = useRef<{ x: number; y: number; guide: ScanGuide; action: string; w: number; h: number } | null>(null);
  const begin = (e: PointerEvent<HTMLDivElement>, action: string) => {
    e.preventDefault(); e.stopPropagation();
    // Always measure against the video viewport, not the resize handle's parent (the guide).
    const parent = e.currentTarget.closest<HTMLElement>("[data-scan-guide]")?.parentElement;
    if (!parent) return;
    start.current = { x: e.clientX, y: e.clientY, guide, action, w: parent.clientWidth, h: parent.clientHeight };
    onEditing(true);
    e.currentTarget.setPointerCapture(e.pointerId);
  };
  const move = (e: PointerEvent<HTMLDivElement>) => {
    const a = start.current;
    if (!a) return;
    const dx = (e.clientX - a.x) / a.w, dy = (e.clientY - a.y) / a.h;
    if (a.action === "move") onChange({ ...a.guide, x: clamp(a.guide.x + dx, 0, 1 - a.guide.w), y: clamp(a.guide.y + dy, 0, 1 - a.guide.h) });
    else {
      const left = a.action.includes("l"), top = a.action.includes("t");
      const x = left ? clamp(a.guide.x + dx, 0, a.guide.x + a.guide.w - 0.12) : a.guide.x;
      const y = top ? clamp(a.guide.y + dy, 0, a.guide.y + a.guide.h - 0.08) : a.guide.y;
      const right = left ? a.guide.x + a.guide.w : clamp(a.guide.x + a.guide.w + dx, a.guide.x + 0.12, 1);
      const bottom = top ? a.guide.y + a.guide.h : clamp(a.guide.y + a.guide.h + dy, a.guide.y + 0.08, 1);
      onChange({ x, y, w: right - x, h: bottom - y });
    }
  };
  const end = () => { if (start.current) { start.current = null; onEditing(false); } };
  return <div aria-label="Adjust scan area" data-scan-guide className="absolute border-[3px] border-white shadow-[0_0_0_9999px_rgba(20,33,43,.55)]"
    style={{ left: `${guide.x * 100}%`, top: `${guide.y * 100}%`, width: `${guide.w * 100}%`, height: `${guide.h * 100}%`, touchAction: "none" }}
    onPointerDown={(e) => begin(e, "move")} onPointerMove={move} onPointerUp={end} onPointerCancel={end}>
    <span className="pointer-events-none absolute inset-0 grid place-items-center text-xs font-semibold text-white drop-shadow"></span>
    {(["tl", "tr", "bl", "br"] as const).map((corner) => <div key={corner} role="button" aria-label={`Resize ${corner}`} tabIndex={-1}
      className="absolute h-5 w-5 rounded border-2 border-white bg-sky-600"
      style={{ left: corner.includes("l") ? -10 : undefined, right: corner.includes("r") ? -10 : undefined, top: corner.includes("t") ? -10 : undefined, bottom: corner.includes("b") ? -10 : undefined, touchAction: "none" }}
      onPointerDown={(e) => begin(e, corner)} onPointerMove={move} onPointerUp={end} onPointerCancel={end} />)}
  </div>;
}
