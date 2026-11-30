// A small Discord-flavoured Markdown renderer that builds React nodes directly
// (never HTML strings), so message content can't inject markup.
import { Fragment, useState, type ReactNode } from "react";
import { media } from "../api";
import type { Space } from "../types";
import { hex, memberName } from "../util";
import { useStore } from "../store";

export interface MdCtx {
  space?: Space;
  jumbo?: boolean;
}

type Rule = [RegExp, (m: RegExpExecArray, ctx: MdCtx) => ReactNode];

function Spoiler({ children }: { children: ReactNode }) {
  const [open, setOpen] = useState(false);
  return (
    <span className={"spoiler" + (open ? " open" : "")} onClick={() => setOpen(true)} title={open ? undefined : "Spoiler: click to reveal"}>
      {children}
    </span>
  );
}

function UserMention({ id, ctx }: { id: string; ctx: MdCtx }) {
  const me = useStore((s) => s.me);
  const openModal = useStore((s) => s.openModal);
  const member = ctx.space?.members.find((m) => m.user.id === id);
  return (
    <span
      className={"mention" + (me?.id === id ? " me" : "")}
      onClick={() => ctx.space && member && openModal({ kind: "profile", spaceId: ctx.space.id, userId: id })}
    >
      @{member ? memberName(member) : "unknown-user"}
    </span>
  );
}

const RULES: Rule[] = [
  [/`([^`\n]+)`/, (m) => <code className="inline-code">{m[1]}</code>],
  [/\|\|([\s\S]+?)\|\|/, (m, c) => <Spoiler>{inline(m[1], c)}</Spoiler>],
  [/\*\*([\s\S]+?)\*\*/, (m, c) => <strong>{inline(m[1], c)}</strong>],
  [/__([\s\S]+?)__/, (m, c) => <u>{inline(m[1], c)}</u>],
  [/\*([^\s*][\s\S]*?)\*/, (m, c) => <em>{inline(m[1], c)}</em>],
  [/(?<![\p{L}\p{N}])_([^\s_][\s\S]*?)_(?![\p{L}\p{N}])/u, (m, c) => <em>{inline(m[1], c)}</em>],
  [/~~([\s\S]+?)~~/, (m, c) => <s>{inline(m[1], c)}</s>],
  [
    /<(a?):(\w{2,32}):(\d+)>/,
    (m, c) => (
      <img
        className={"emoji custom" + (c.jumbo ? " jumbo" : "")}
        src={media(`/media/e/${m[3]}`)}
        alt={`:${m[2]}:`}
        title={`:${m[2]}:`}
        draggable={false}
        loading="lazy"
      />
    ),
  ],
  [/<@(\d+)>/, (m, c) => <UserMention id={m[1]} ctx={c} />],
  [
    /<@&(\d+)>/,
    (m, c) => {
      const role = c.space?.roles.find((r) => r.id === m[1]);
      const color = role?.color ? hex(role.color) : undefined;
      return (
        <span className="mention" style={color ? { color, background: color + "26" } : undefined}>
          @{role?.name ?? "deleted-role"}
        </span>
      );
    },
  ],
  [
    /<#(\d+)>/,
    (m, c) => {
      const ch = c.space?.channels.find((x) => x.id === m[1]);
      return <ChannelMention id={m[1]} name={ch?.name} spaceId={c.space?.id} />;
    },
  ],
  [
    /https?:\/\/[^\s<]+[^\s<.,:;"')\]!?*_~|]/,
    (m) => (
      <a href={m[0]} target="_blank" rel="noopener noreferrer nofollow">
        {m[0]}
      </a>
    ),
  ],
  [/@(everyone|here)\b/, (m) => <span className="mention">@{m[1]}</span>],
];

function ChannelMention({ id, name, spaceId }: { id: string; name?: string; spaceId?: string }) {
  const select = useStore((s) => s.selectChannel);
  return (
    <span className="mention" onClick={() => spaceId && name && select(spaceId, id)}>
      #{name ?? "unknown-channel"}
    </span>
  );
}

export function inline(text: string, ctx: MdCtx): ReactNode[] {
  const out: ReactNode[] = [];
  let rest = text;
  let key = 0;
  while (rest) {
    let best: { m: RegExpExecArray; fn: Rule[1] } | null = null;
    for (const [re, fn] of RULES) {
      const m = re.exec(rest);
      if (m && (!best || m.index < best.m.index)) best = { m, fn };
    }
    if (!best) {
      out.push(rest);
      break;
    }
    if (best.m.index > 0) out.push(rest.slice(0, best.m.index));
    out.push(<Fragment key={key++}>{best.fn(best.m, ctx)}</Fragment>);
    rest = rest.slice(best.m.index + best.m[0].length);
  }
  return out;
}

function textBlock(text: string, ctx: MdCtx, keyBase: string): ReactNode[] {
  // Group consecutive "> " lines into quotes; "# " lines into headings.
  const lines = text.split("\n");
  const out: ReactNode[] = [];
  let buf: string[] = [];
  let quote: string[] = [];
  let k = 0;
  const flush = () => {
    if (buf.length) out.push(<Fragment key={`${keyBase}-t${k++}`}>{inline(buf.join("\n"), ctx)}</Fragment>);
    buf = [];
  };
  const flushQuote = () => {
    if (quote.length) out.push(<blockquote key={`${keyBase}-q${k++}`}>{inline(quote.join("\n"), ctx)}</blockquote>);
    quote = [];
  };
  lines.forEach((line, i) => {
    const last = i === lines.length - 1;
    const q = line.match(/^> ?(.*)$/);
    const h = line.match(/^(#{1,3}) (.+)$/);
    if (q) {
      flush();
      quote.push(q[1]);
    } else if (h) {
      flush();
      flushQuote();
      out.push(
        <span key={`${keyBase}-h${k++}`} className={`md-h md-h${h[1].length}`}>
          {inline(h[2], ctx)}
        </span>,
      );
    } else {
      flushQuote();
      buf.push(line + (last ? "" : ""));
    }
  });
  flush();
  flushQuote();
  return out;
}

export function Markdown({ text, ctx }: { text: string; ctx: MdCtx }) {
  const parts = text.split(/```(?:([a-zA-Z0-9_+-]+)\n)?([\s\S]*?)```/g);
  const out: ReactNode[] = [];
  for (let i = 0; i < parts.length; i += 3) {
    if (parts[i]) out.push(...textBlock(parts[i].replace(/^\n|\n$/g, ""), ctx, `b${i}`));
    if (i + 2 < parts.length) {
      out.push(
        <pre key={`code${i}`} className="code-block" data-lang={parts[i + 1] || undefined}>
          <code>{(parts[i + 2] ?? "").replace(/^\n/, "")}</code>
        </pre>,
      );
    }
  }
  return <>{out}</>;
}
