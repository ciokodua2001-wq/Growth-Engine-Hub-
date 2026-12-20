"use client";

import { useState, useRef, useCallback } from "react";
import { createPortal } from "react-dom";
import { Info } from "lucide-react";

interface InfoTipProps {
  explanation: string;
  /** Optional extra line (e.g. per-plan video allowance breakdown). */
  detail?: string;
  color?: string;
}

/** Small information icon with an accessible hover/click/focus popover. */
export function InfoTip({ explanation, detail, color }: InfoTipProps) {
  const [open, setOpen] = useState(false);
  const [pos, setPos] = useState({ top: 0, left: 0 });
  const btnRef = useRef<HTMLButtonElement>(null);

  const show = useCallback(() => {
    const r = btnRef.current?.getBoundingClientRect();
    if (r) setPos({ top: r.bottom + 6, left: r.left });
    setOpen(true);
  }, []);

  const close = useCallback(() => setOpen(false), []);

  return (
    <>
      <button
        ref={btnRef}
        type="button"
        aria-label="Feature explanation"
        aria-expanded={open}
        className="inline-flex items-center justify-center rounded-full p-0.5 transition-opacity hover:opacity-70 focus-visible:ring-1 focus-visible:ring-white/40 focus-visible:outline-none align-middle"
        onMouseEnter={show}
        onMouseLeave={close}
        onFocus={show}
        onBlur={close}
        onClick={(e) => {
          e.stopPropagation();
          if (open) close();
          else show();
        }}
      >
        <Info className="w-3 h-3 shrink-0" style={{ color: color ?? "rgba(255,255,255,0.35)" }} />
      </button>
      {open &&
        typeof document !== "undefined" &&
        createPortal(
          <div
            role="tooltip"
            className="fixed z-[9999] w-[260px] rounded-lg border border-white/10 bg-[#0b1322] p-3 shadow-2xl"
            style={{
              top: pos.top,
              left: Math.min(pos.left, typeof window !== "undefined" ? window.innerWidth - 274 : 0),
            }}
          >
            <p className="text-xs leading-relaxed text-white/85">{explanation}</p>
            {detail && <p className="mt-1.5 text-[11px] leading-relaxed text-white/60">{detail}</p>}
          </div>,
          document.body,
        )}
    </>
  );
}
