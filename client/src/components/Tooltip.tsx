// App-wide tooltips. Any element with a `title` gets a fast, styled tooltip
// instead of the browser's slow native one. The title moves to aria-label (if
// there isn't one) so screen readers still get the name.
import { useEffect, useLayoutEffect, useRef, useState } from "react";

interface Tip {
  text: string;
  x: number;
  y: number;
  below: boolean;
}

export function Tooltip() {
  const [tip, setTip] = useState<Tip | null>(null);
  const timer = useRef<number | undefined>(undefined);
  const box = useRef<HTMLDivElement>(null);

  // Keep the bubble inside the window once we know how wide it is.
  useLayoutEffect(() => {
    const el = box.current;
    if (!el || !tip) return;
    const half = el.offsetWidth / 2;
    const x = Math.max(8 + half, Math.min(tip.x, window.innerWidth - 8 - half));
    el.style.left = x + "px";
  }, [tip]);

  useEffect(() => {
    const show = (e: MouseEvent) => {
      const el = (e.target as Element | null)?.closest?.("[title],[data-tip]") as HTMLElement | null;
      if (!el) return;
      const title = el.getAttribute("title");
      if (title) {
        el.setAttribute("data-tip", title);
        el.removeAttribute("title");
        if (!el.hasAttribute("aria-label") && !el.textContent?.trim()) el.setAttribute("aria-label", title);
      }
      const text = el.getAttribute("data-tip");
      if (!text) return;
      window.clearTimeout(timer.current);
      timer.current = window.setTimeout(() => {
        if (!el.isConnected) return;
        const r = el.getBoundingClientRect();
        const below = r.top < 48;
        setTip({ text, x: r.left + r.width / 2, y: below ? r.bottom + 8 : r.top - 8, below });
      }, 250);
    };
    const hide = (e: MouseEvent) => {
      const from = (e.target as Element | null)?.closest?.("[data-tip]");
      const to = (e.relatedTarget as Element | null)?.closest?.("[data-tip]");
      if (from && from === to) return;
      window.clearTimeout(timer.current);
      setTip(null);
    };
    const clear = () => {
      window.clearTimeout(timer.current);
      setTip(null);
    };
    document.addEventListener("mouseover", show);
    document.addEventListener("mouseout", hide);
    document.addEventListener("mousedown", clear);
    window.addEventListener("scroll", clear, true);
    return () => {
      document.removeEventListener("mouseover", show);
      document.removeEventListener("mouseout", hide);
      document.removeEventListener("mousedown", clear);
      window.removeEventListener("scroll", clear, true);
    };
  }, []);

  if (!tip) return null;
  return (
    <div
      ref={box}
      className={"tooltip" + (tip.below ? " below" : "")}
      role="tooltip"
      style={{ left: tip.x, top: tip.y }}
    >
      {tip.text}
    </div>
  );
}
