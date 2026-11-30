import { useEffect, useRef, useState } from "react";
import { api } from "../api";
import { useStore } from "../store";

interface Gif {
  id: string;
  title: string;
  url: string;
  preview: string;
}

export function GifPicker({ onPick, onClose }: { onPick: (url: string) => void; onClose: () => void }) {
  const enabled = useStore((s) => s.instance?.gifs_enabled);
  const [q, setQ] = useState("");
  const [gifs, setGifs] = useState<Gif[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const ref = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const onDown = (e: MouseEvent) => ref.current && !ref.current.contains(e.target as Node) && onClose();
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    setTimeout(() => document.addEventListener("mousedown", onDown));
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [onClose]);

  useEffect(() => {
    if (!enabled) return;
    const t = setTimeout(async () => {
      setLoading(true);
      setError("");
      try {
        const r = await api<{ results: Gif[] }>("GET", `/gifs/search?q=${encodeURIComponent(q)}`);
        setGifs(r.results);
      } catch (e: any) {
        setError(e.message);
      } finally {
        setLoading(false);
      }
    }, 300);
    return () => clearTimeout(t);
  }, [q, enabled]);

  return (
    <div className="gif-picker" ref={ref}>
      {!enabled ? (
        <div className="pad muted">
          GIF search isn't set up on this server. An admin can add a Tenor API key to <code>mosaic.toml</code>. You can still upload GIF files with the + button.
        </div>
      ) : (
        <>
          <div className="emoji-search">
            <input autoFocus placeholder="Search GIFs" value={q} onChange={(e) => setQ(e.target.value)} />
          </div>
          <div className="gif-grid">
            {gifs.map((g) => (
              <button key={g.id} className="gif-cell" onClick={() => onPick(g.url)} title={g.title}>
                <img src={g.preview} alt={g.title} loading="lazy" />
              </button>
            ))}
            {loading && gifs.length === 0 && <div className="pad muted">Loading…</div>}
            {error && <div className="pad error">{error}</div>}
          </div>
          <div className="emoji-footer">Powered by Tenor</div>
        </>
      )}
    </div>
  );
}
