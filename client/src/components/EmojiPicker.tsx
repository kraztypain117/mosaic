import { useEffect, useMemo, useRef, useState } from "react";
import { media } from "../api";
import { GROUPS, loadEmoji, pushRecent, recentEmoji, type UnicodeEmoji } from "../emoji";
import { useStore } from "../store";
import type { CustomEmoji } from "../types";
import { SpaceIcon } from "./Avatar";

export type Picked = { kind: "unicode"; char: string } | { kind: "custom"; emoji: CustomEmoji };

export function EmojiPicker({ onPick, onClose }: { onPick: (p: Picked) => void; onClose: () => void }) {
  const [all, setAll] = useState<UnicodeEmoji[] | null>(null);
  const [q, setQ] = useState("");
  const [hover, setHover] = useState<string>("");
  const spaces = useStore((s) => s.spaces);
  const order = useStore((s) => s.spaceOrder);
  const ref = useRef<HTMLDivElement>(null);
  const bodyRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    loadEmoji().then(setAll);
  }, []);

  useEffect(() => {
    const onDown = (e: MouseEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) onClose();
    };
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    setTimeout(() => document.addEventListener("mousedown", onDown));
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [onClose]);

  const customBySpace = useMemo(
    () => order.map((id) => spaces[id]).filter((s) => s && s.emojis.length > 0),
    [spaces, order],
  );
  const customById = useMemo(() => {
    const m = new Map<string, CustomEmoji>();
    for (const sp of customBySpace) for (const e of sp.emojis) m.set(e.id, e);
    return m;
  }, [customBySpace]);

  const pick = (p: Picked) => {
    pushRecent(p.kind === "unicode" ? p.char : "c:" + p.emoji.id);
    onPick(p);
  };

  const term = q.trim().toLowerCase();
  const matches = useMemo(() => {
    if (!term || !all) return null;
    const custom = customBySpace.flatMap((s) => s.emojis).filter((e) => e.name.toLowerCase().includes(term));
    const uni = all
      .filter((e) => e.shortcodes.some((s) => s.includes(term)) || e.label.includes(term) || e.tags.some((t) => t.startsWith(term)))
      .slice(0, 120);
    return { custom, uni };
  }, [term, all, customBySpace]);

  const recents = recentEmoji();

  const renderUni = (e: UnicodeEmoji) => (
    <button key={e.char} className="emoji-cell" onClick={() => pick({ kind: "unicode", char: e.char })} onMouseEnter={() => setHover(`:${e.shortcodes[0] ?? e.label}:`)}>
      {e.char}
    </button>
  );
  const renderCustom = (e: CustomEmoji) => (
    <button key={e.id} className="emoji-cell" onClick={() => pick({ kind: "custom", emoji: e })} onMouseEnter={() => setHover(`:${e.name}:`)}>
      <img src={media(e.url)} alt={e.name} loading="lazy" />
    </button>
  );

  const jump = (id: string) => bodyRef.current?.querySelector(`[data-section="${id}"]`)?.scrollIntoView({ block: "start" });

  return (
    <div className="emoji-picker" ref={ref} onMouseDown={(e) => e.stopPropagation()}>
      <div className="emoji-search">
        <input autoFocus placeholder="Find the perfect emoji" value={q} onChange={(e) => setQ(e.target.value)} />
      </div>
      <div className="emoji-main">
        {!term && (
          <nav className="emoji-nav">
            {customBySpace.map((sp) => (
              <button key={sp.id} title={sp.name} onClick={() => jump("s" + sp.id)}>
                <SpaceIcon name={sp.name} url={sp.icon_url} id={sp.id} size={24} />
              </button>
            ))}
            {GROUPS.map((g) => (
              <button key={g.id} title={g.name} onClick={() => jump("g" + g.id)}>
                {g.icon}
              </button>
            ))}
          </nav>
        )}
        <div className="emoji-body" ref={bodyRef}>
          {!all && <div className="muted pad">Loading emoji…</div>}
          {matches ? (
            <>
              <div className="emoji-grid">
                {matches.custom.map(renderCustom)}
                {matches.uni.map(renderUni)}
              </div>
              {matches.custom.length + matches.uni.length === 0 && <div className="muted pad">No emoji match “{q}”.</div>}
            </>
          ) : (
            all && (
              <>
                {recents.length > 0 && (
                  <section>
                    <h4>Recently used</h4>
                    <div className="emoji-grid">
                      {recents.map((k) => {
                        if (k.startsWith("c:")) {
                          const e = customById.get(k.slice(2));
                          return e ? renderCustom(e) : null;
                        }
                        const e = all.find((x) => x.char === k);
                        return e ? renderUni(e) : null;
                      })}
                    </div>
                  </section>
                )}
                {customBySpace.map((sp) => (
                  <section key={sp.id} data-section={"s" + sp.id}>
                    <h4>{sp.name}</h4>
                    <div className="emoji-grid">{sp.emojis.map(renderCustom)}</div>
                  </section>
                ))}
                {GROUPS.map((g) => (
                  <section key={g.id} data-section={"g" + g.id}>
                    <h4>{g.name}</h4>
                    <div className="emoji-grid">{all.filter((e) => e.group === g.id).map(renderUni)}</div>
                  </section>
                ))}
              </>
            )
          )}
        </div>
      </div>
      <div className="emoji-footer">{hover || " "}</div>
    </div>
  );
}
