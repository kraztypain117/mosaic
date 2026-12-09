import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { api } from "../api";
import { useStore } from "../store";
import type { Channel, Message, Space } from "../types";
import { formatDay, formatStamp, memberName } from "../util";
import { Avatar } from "./Avatar";
import { Composer } from "./Composer";
import { Markdown } from "./Markdown";
import { MessageItem } from "./MessageItem";
import { ChannelIcon, Hash, Pin, Search, X } from "./icons";
import { MembersButton } from "./Layout";

const PAGE = 50;
const GROUP_MS = 7 * 60 * 1000;

function sameDay(a: number, b: number) {
  return new Date(a).toDateString() === new Date(b).toDateString();
}

function TypingIndicator({ channelId, space }: { channelId: string; space: Space }) {
  const typing = useStore((s) => s.typing[channelId]);
  const ids = Object.keys(typing ?? {});
  if (!ids.length) return <div className="typing" />;
  const names = ids.map((id) => memberName(space.members.find((m) => m.user.id === id), "Someone"));
  const text =
    names.length === 1 ? `${names[0]} is typing…` : names.length <= 3 ? `${names.join(", ")} are typing…` : "Several people are typing…";
  return (
    <div className="typing">
      <span className="dots">
        <i />
        <i />
        <i />
      </span>
      {text}
    </div>
  );
}

function SidePanel({ kind, channel, space, onClose }: { kind: "pins" | "search"; channel: Channel; space: Space; onClose: () => void }) {
  const [q, setQ] = useState("");
  const [results, setResults] = useState<Message[] | null>(null);
  const [error, setError] = useState("");

  useEffect(() => {
    if (kind === "pins") {
      api<Message[]>("GET", `/channels/${channel.id}/pins`).then(setResults).catch((e) => setError(e.message));
    }
  }, [kind, channel.id]);

  const search = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!q.trim()) return;
    try {
      setResults(await api<Message[]>("GET", `/spaces/${space.id}/search?q=${encodeURIComponent(q)}`));
    } catch (err: any) {
      setError(err.message);
    }
  };

  const selectChannel = useStore((s) => s.selectChannel);

  return (
    <aside className="side-panel">
      <header>
        <strong>{kind === "pins" ? "Pinned messages" : "Search"}</strong>
        <button className="icon-btn" title="Close" onClick={onClose}>
          <X size={18} />
        </button>
      </header>
      {kind === "search" && (
        <form onSubmit={search} className="pad">
          <input autoFocus placeholder={`Search ${space.name}`} value={q} onChange={(e) => setQ(e.target.value)} />
        </form>
      )}
      <div className="side-results">
        {error && <div className="error pad">{error}</div>}
        {results?.length === 0 && <div className="muted pad">{kind === "pins" ? "No pinned messages yet." : "No results."}</div>}
        {results?.map((m) => {
          const ch = space.channels.find((c) => c.id === m.channel_id);
          return (
            <div
              key={m.id}
              className="result"
              onClick={() => {
                selectChannel(space.id, m.channel_id);
                setTimeout(() => document.getElementById(`msg-${m.id}`)?.scrollIntoView({ block: "center" }), 300);
              }}
            >
              <div className="small muted">
                #{ch?.name} · {formatStamp(m.created_at)}
              </div>
              <div className="result-head">
                <Avatar user={m.author} size={20} /> <strong>{m.author.display_name}</strong>
              </div>
              <div className="content">
                <Markdown text={m.content || "(attachment)"} ctx={{ space }} />
              </div>
            </div>
          );
        })}
      </div>
    </aside>
  );
}

export function ChatView({ channel, space }: { channel: Channel; space: Space }) {
  const messages = useStore((s) => s.messages[channel.id]);
  const reachedStart = useStore((s) => s.reachedStart[channel.id]);
  const connection = useStore((s) => s.connection);
  const setHistory = useStore((s) => s.setHistory);
  const markRead = useStore((s) => s.markRead);
  const showToast = useStore((s) => s.showToast);
  const [loadingOlder, setLoadingOlder] = useState(false);
  const [panel, setPanel] = useState<"pins" | "search" | null>(null);
  const scroller = useRef<HTMLDivElement>(null);
  const stick = useRef(true);
  const prevHeight = useRef<number | null>(null);

  // Initial load (and reload after reconnect clears the cache).
  useEffect(() => {
    if (messages || connection !== "ready") return;
    let cancelled = false;
    api<Message[]>("GET", `/channels/${channel.id}/messages?limit=${PAGE}`)
      .then((msgs) => !cancelled && setHistory(channel.id, msgs, false, msgs.length < PAGE))
      .catch((e) => showToast(e.message));
    return () => {
      cancelled = true;
    };
  }, [channel.id, messages, connection, setHistory, showToast]);

  useEffect(() => {
    stick.current = true;
  }, [channel.id]);

  const loadOlder = useCallback(async () => {
    if (loadingOlder || reachedStart || !messages?.length) return;
    setLoadingOlder(true);
    prevHeight.current = scroller.current?.scrollHeight ?? null;
    try {
      const first = messages.find((m) => !m.pending);
      const older = await api<Message[]>("GET", `/channels/${channel.id}/messages?limit=${PAGE}&before=${first?.id ?? ""}`);
      setHistory(channel.id, older, true, older.length < PAGE);
    } catch (e: any) {
      showToast(e.message);
    } finally {
      setLoadingOlder(false);
    }
  }, [loadingOlder, reachedStart, messages, channel.id, setHistory, showToast]);

  // Keep the viewport pinned to the bottom, or stable when older messages load.
  useLayoutEffect(() => {
    const el = scroller.current;
    if (!el) return;
    if (prevHeight.current !== null) {
      el.scrollTop += el.scrollHeight - prevHeight.current;
      prevHeight.current = null;
    } else if (stick.current) {
      el.scrollTop = el.scrollHeight;
    }
  }, [messages]);

  // Mark as read when viewing the bottom.
  const last = messages?.filter((m) => !m.pending && !m.failed).at(-1);
  useEffect(() => {
    if (!last || !stick.current || document.hidden) return;
    const t = setTimeout(() => {
      markRead(channel.id, last.id);
      api("POST", `/channels/${channel.id}/ack`, { message_id: last.id }).catch(() => {});
    }, 500);
    return () => clearTimeout(t);
  }, [last?.id, channel.id, markRead]);

  const onScroll = () => {
    const el = scroller.current!;
    stick.current = el.scrollHeight - el.scrollTop - el.clientHeight < 80;
    if (el.scrollTop < 300) loadOlder();
  };

  return (
    <div className="chat-area">
      <main className="chat">
        <header className="chat-header">
          <ChannelIcon kind={channel.kind} className="header-glyph" size={22} />
          <strong className="header-title">{channel.name}</strong>
          {channel.topic && <span className="topic" title={channel.topic}>{channel.topic}</span>}
          <span className="grow" />
          <div className="header-actions">
            <button className={"icon-btn" + (panel === "pins" ? " active" : "")} title="Pinned messages" onClick={() => setPanel(panel === "pins" ? null : "pins")}>
              <Pin size={20} />
            </button>
            <button className={"icon-btn" + (panel === "search" ? " active" : "")} title="Search" onClick={() => setPanel(panel === "search" ? null : "search")}>
              <Search size={20} />
            </button>
            <MembersButton />
          </div>
        </header>
        <div className="messages" ref={scroller} onScroll={onScroll}>
          {reachedStart && (
            <div className="channel-intro">
              <div className="intro-glyph"><Hash size={40} /></div>
              <h2>Welcome to #{channel.name}</h2>
              <p className="muted">This is the start of the #{channel.name} channel.</p>
            </div>
          )}
          {loadingOlder && <div className="muted center pad">Loading older messages…</div>}
          {!messages && <div className="muted center pad">Loading messages…</div>}
          {messages?.map((m, i) => {
            const prev = messages[i - 1];
            const newDay = !prev || !sameDay(prev.created_at, m.created_at);
            const grouped =
              !!prev && !newDay && prev.author.id === m.author.id && m.created_at - prev.created_at < GROUP_MS && !m.reply_to;
            return (
              <div key={m.nonce && m.pending ? m.nonce : m.id}>
                {newDay && (
                  <div className="day-divider">
                    <span>{formatDay(m.created_at)}</span>
                  </div>
                )}
                <MessageItem msg={m} grouped={grouped} space={space} />
              </div>
            );
          })}
        </div>
        <Composer channel={channel} space={space} />
        <TypingIndicator channelId={channel.id} space={space} />
      </main>
      {panel && <SidePanel kind={panel} channel={channel} space={space} onClose={() => setPanel(null)} />}
    </div>
  );
}
