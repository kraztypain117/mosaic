// Unicode emoji data is loaded lazily (it's ~200 KB) from emojibase.
import type { CustomEmoji, Space } from "./types";

export interface UnicodeEmoji {
  char: string;
  label: string;
  group: number;
  shortcodes: string[];
  tags: string[];
}

export const GROUPS = [
  { id: 0, name: "Smileys", icon: "😀" },
  { id: 1, name: "People", icon: "👋" },
  { id: 3, name: "Nature", icon: "🐻" },
  { id: 4, name: "Food", icon: "🍔" },
  { id: 5, name: "Travel", icon: "✈️" },
  { id: 6, name: "Activities", icon: "⚽" },
  { id: 7, name: "Objects", icon: "💡" },
  { id: 8, name: "Symbols", icon: "❤️" },
  { id: 9, name: "Flags", icon: "🏳️" },
];

let cache: UnicodeEmoji[] | null = null;
let byShortcode: Map<string, string> | null = null;
let loading: Promise<UnicodeEmoji[]> | null = null;

export function loadEmoji(): Promise<UnicodeEmoji[]> {
  if (cache) return Promise.resolve(cache);
  if (!loading) {
    loading = Promise.all([
      import("emojibase-data/en/compact.json"),
      import("emojibase-data/en/shortcodes/github.json"),
    ]).then(([compact, codes]) => {
      const shortcodes = (codes as any).default as Record<string, string | string[]>;
      const list: UnicodeEmoji[] = [];
      byShortcode = new Map();
      for (const e of (compact as any).default as any[]) {
        if (e.group === undefined || e.group === 2) continue; // skip components (skin tone swatches)
        const sc = shortcodes[e.hexcode];
        const scs = sc ? (Array.isArray(sc) ? sc : [sc]) : [];
        for (const c of scs) byShortcode.set(c, e.unicode);
        list.push({ char: e.unicode, label: e.label, group: e.group, shortcodes: scs, tags: e.tags ?? [] });
      }
      cache = list;
      return list;
    });
  }
  return loading;
}

export function unicodeFor(shortcode: string): string | undefined {
  return byShortcode?.get(shortcode);
}

/** Markup stored in messages for a custom emoji. */
export function customMarkup(e: CustomEmoji): string {
  return `<${e.animated ? "a" : ""}:${e.name}:${e.id}>`;
}

export function allCustomEmoji(spaces: Record<string, Space>, order: string[]): CustomEmoji[] {
  return order.flatMap((id) => spaces[id]?.emojis ?? []);
}

/** Replace :shortcode: with Unicode or custom emoji markup before sending. */
export function expandShortcodes(text: string, custom: CustomEmoji[], preferSpace?: string): string {
  // Leave code spans and blocks alone.
  return text
    .split(/(```[\s\S]*?```|`[^`\n]+`)/g)
    .map((part, i) => {
      if (i % 2 === 1) return part;
      return part.replace(/(^|[^<a-zA-Z0-9]):([a-zA-Z0-9_+-]{2,32}):/g, (whole, pre: string, name: string) => {
        const local = custom.find((e) => e.name === name && e.space_id === preferSpace) ?? custom.find((e) => e.name === name);
        if (local) return pre + customMarkup(local);
        const uni = unicodeFor(name);
        return uni ? pre + uni : whole;
      });
    })
    .join("");
}

const emojiRe = /^(?:\p{Extended_Pictographic}|\p{Regional_Indicator}|‍|️|\p{Emoji_Modifier}|[⃣#*0-9])+$/u;

/** True if the message is only emoji (up to 27) — rendered large. */
export function isEmojiOnly(text: string): boolean {
  const stripped = text.replace(/<a?:\w+:\d+>/g, "⭐").replace(/\s+/g, "");
  if (!stripped || stripped.length > 27 * 8) return false;
  if (!emojiRe.test(stripped)) return false;
  const segs = [...new Intl.Segmenter(undefined, { granularity: "grapheme" }).segment(stripped)];
  return segs.length <= 27 && !/^[#*0-9]+$/.test(stripped);
}

// Recently used (shared across spaces), most recent first.
const RECENT_KEY = "mosaic.recentEmoji";
export function recentEmoji(): string[] {
  try {
    return JSON.parse(localStorage.getItem(RECENT_KEY) || "[]");
  } catch {
    return [];
  }
}
export function pushRecent(key: string) {
  const list = [key, ...recentEmoji().filter((k) => k !== key)].slice(0, 24);
  localStorage.setItem(RECENT_KEY, JSON.stringify(list));
}
