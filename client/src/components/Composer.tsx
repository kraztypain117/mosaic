import { useEffect, useMemo, useRef, useState } from "react";
import { api, media, uploadFile } from "../api";
import { allCustomEmoji, customMarkup, expandShortcodes, loadEmoji, type UnicodeEmoji } from "../emoji";
import { has, P } from "../perms";
import { useStore } from "../store";
import type { Attachment, Channel, Message, Space } from "../types";
import { formatBytes, memberName } from "../util";
import { Avatar } from "./Avatar";
import { EmojiPicker, type Picked } from "./EmojiPicker";
import { GifPicker } from "./GifPicker";
import { FileText, Plus, Smile, X } from "./icons";

interface PendingFile {
  key: string;
  file: File;
  progress: "uploading" | "done" | "error";
  attachment?: Attachment;
  preview?: string;
}

type Suggestion = { key: string; label: string; insert: string; icon?: React.ReactNode; sub?: string };

const drafts: Record<string, string> = {};

export function Composer({ channel, space }: { channel: Channel; space: Space }) {
  const me = useStore((s) => s.me)!;
  const replyTo = useStore((s) => s.replyTo[channel.id] ?? null);
  const setReply = useStore((s) => s.setReply);
  const addPending = useStore((s) => s.addPending);
  const failPending = useStore((s) => s.failPending);
  const showToast = useStore((s) => s.showToast);
  const spaces = useStore((s) => s.spaces);
  const order = useStore((s) => s.spaceOrder);
  const [text, setText] = useState(drafts[channel.id] ?? "");
  const [files, setFiles] = useState<PendingFile[]>([]);
  const [picker, setPicker] = useState<"emoji" | "gif" | null>(null);
  const [unicode, setUnicode] = useState<UnicodeEmoji[]>([]);
  const [sel, setSel] = useState(0);
  const [caret, setCaret] = useState(0);
  const ta = useRef<HTMLTextAreaElement>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  const lastTyping = useRef(0);

  const canSend =
    has(space.my_permissions, P.SEND_MESSAGES) &&
    (channel.kind !== "announcement" || has(space.my_permissions, P.MANAGE_MESSAGES));
  const canAttach = has(space.my_permissions, P.ATTACH_FILES);

  useEffect(() => {
    setText(drafts[channel.id] ?? "");
    setFiles([]);
    ta.current?.focus();
  }, [channel.id]);

  useEffect(() => {
    loadEmoji().then(setUnicode);
  }, []);

  useEffect(() => {
    if (replyTo) ta.current?.focus();
  }, [replyTo]);

  // Auto-grow
  useEffect(() => {
    const el = ta.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = Math.min(el.scrollHeight, 300) + "px";
  }, [text]);

  const custom = useMemo(() => allCustomEmoji(spaces, order), [spaces, order]);

  // Autocomplete for @mentions, :emoji: and #channels at the caret.
  const suggestions: Suggestion[] = useMemo(() => {
    const before = text.slice(0, caret);
    const m = before.match(/(^|\s)([@:#])([\w.]{1,32})$/);
    if (!m) return [];
    const [, , sigil, q] = m;
    const lq = q.toLowerCase();
    if (sigil === "@") {
      const members = space.members
        .filter((mm) => mm.user.username.toLowerCase().startsWith(lq) || memberName(mm).toLowerCase().startsWith(lq))
        .slice(0, 8)
        .map((mm) => ({
          key: mm.user.id,
          label: memberName(mm),
          sub: mm.user.username,
          insert: `<@${mm.user.id}> `,
          icon: <Avatar user={mm.user} size={20} />,
        }));
      const roles = space.roles
        .filter((r) => !r.is_default && r.name.toLowerCase().startsWith(lq))
        .slice(0, 4)
        .map((r) => ({ key: r.id, label: "@" + r.name, sub: "role", insert: `<@&${r.id}> ` }));
      const everyone = ["everyone", "here"]
        .filter((w) => w.startsWith(lq) && has(space.my_permissions, P.MENTION_EVERYONE))
        .map((w) => ({ key: w, label: "@" + w, sub: "notify everyone", insert: `@${w} ` }));
      return [...members, ...roles, ...everyone];
    }
    if (sigil === "#") {
      return space.channels
        .filter((c) => c.kind !== "voice" && c.name.startsWith(lq))
        .slice(0, 8)
        .map((c) => ({ key: c.id, label: "#" + c.name, insert: `<#${c.id}> ` }));
    }
    if (q.length < 2) return [];
    const cust = custom
      .filter((e) => e.name.toLowerCase().includes(lq))
      .slice(0, 5)
      .map((e) => ({ key: e.id, label: `:${e.name}:`, insert: customMarkup(e) + " ", icon: <img className="emoji" src={media(e.url)} alt="" /> }));
    const best = (e: UnicodeEmoji) => Math.min(...e.shortcodes.filter((s) => s.startsWith(lq)).map((s) => (s === lq ? 0 : s.length)));
    const uni = unicode
      .filter((e) => e.shortcodes.some((s) => s.startsWith(lq)))
      .sort((a, b) => best(a) - best(b))
      .slice(0, 10 - cust.length)
      .map((e) => ({ key: e.char, label: `:${e.shortcodes[0]}:`, insert: e.char + " ", icon: <span className="emoji">{e.char}</span> }));
    return [...cust, ...uni];
  }, [text, caret, space, custom, unicode]);

  useEffect(() => setSel(0), [suggestions.length]);

  const applySuggestion = (sug: Suggestion) => {
    const before = text.slice(0, caret);
    const after = text.slice(caret);
    const start = before.search(/[@:#][\w.]{1,32}$/);
    const next = before.slice(0, start) + sug.insert + after;
    const pos = start + sug.insert.length;
    setText(next);
    drafts[channel.id] = next;
    requestAnimationFrame(() => {
      ta.current?.setSelectionRange(pos, pos);
      setCaret(pos);
      ta.current?.focus();
    });
  };

  const insertAtCaret = (s: string) => {
    const el = ta.current;
    const start = el?.selectionStart ?? text.length;
    const end = el?.selectionEnd ?? text.length;
    const next = text.slice(0, start) + s + text.slice(end);
    setText(next);
    drafts[channel.id] = next;
    requestAnimationFrame(() => {
      el?.focus();
      el?.setSelectionRange(start + s.length, start + s.length);
    });
  };

  const addFiles = (list: FileList | File[]) => {
    if (!canAttach) return showToast("You can't attach files in this channel");
    const max = (useStore.getState().instance?.max_upload_mb ?? 25) * 1024 * 1024;
    for (const file of Array.from(list).slice(0, 10)) {
      if (file.size > max) {
        showToast(`${file.name} is larger than ${formatBytes(max)}`);
        continue;
      }
      const key = Math.random().toString(36).slice(2);
      const preview = file.type.startsWith("image/") ? URL.createObjectURL(file) : undefined;
      setFiles((f) => [...f, { key, file, progress: "uploading", preview }]);
      uploadFile<Attachment>("/attachments", file)
        .then((attachment) => setFiles((f) => f.map((p) => (p.key === key ? { ...p, progress: "done", attachment } : p))))
        .catch((e) => {
          showToast(e.message);
          setFiles((f) => f.map((p) => (p.key === key ? { ...p, progress: "error" } : p)));
        });
    }
  };

  const send = async (overrideContent?: string) => {
    if (files.some((f) => f.progress === "uploading")) return showToast("Wait for uploads to finish");
    const content = expandShortcodes(overrideContent ?? text, custom, space.id).trim();
    const attachmentIds = overrideContent ? [] : files.filter((f) => f.attachment).map((f) => f.attachment!.id);
    if (!content && attachmentIds.length === 0) return;
    const nonce = Math.random().toString(36).slice(2) + Date.now();
    const reply = replyTo;
    if (!overrideContent) {
      setText("");
      drafts[channel.id] = "";
      setFiles([]);
    }
    setReply(channel.id, null);
    const pending: Message = {
      id: "pending-" + nonce,
      channel_id: channel.id,
      space_id: space.id,
      author: me,
      content,
      reply_to: reply ? { id: reply.id, author: reply.author, content: reply.content } : null,
      pinned: false,
      created_at: Date.now(),
      edited_at: null,
      attachments: [],
      reactions: [],
      nonce,
      pending: true,
    };
    if (attachmentIds.length === 0) addPending(pending);
    try {
      await api("POST", `/channels/${channel.id}/messages`, {
        content,
        reply_to: reply?.id,
        attachment_ids: attachmentIds,
        nonce,
      });
    } catch (e: any) {
      showToast(e.message);
      failPending(channel.id, nonce);
    }
  };

  const onKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (suggestions.length) {
      if (e.key === "ArrowDown") {
        e.preventDefault();
        return setSel((s) => (s + 1) % suggestions.length);
      }
      if (e.key === "ArrowUp") {
        e.preventDefault();
        return setSel((s) => (s - 1 + suggestions.length) % suggestions.length);
      }
      if (e.key === "Tab" || (e.key === "Enter" && !e.shiftKey)) {
        e.preventDefault();
        return applySuggestion(suggestions[sel]);
      }
    }
    if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
      e.preventDefault();
      send();
    }
    if (e.key === "Escape" && replyTo) setReply(channel.id, null);
  };

  const onChange = (v: string, pos: number) => {
    setText(v);
    setCaret(pos);
    drafts[channel.id] = v;
    const now = Date.now();
    if (v && now - lastTyping.current > 8000) {
      lastTyping.current = now;
      api("POST", `/channels/${channel.id}/typing`).catch(() => {});
    }
  };

  const onPickEmoji = (p: Picked) => {
    insertAtCaret(p.kind === "unicode" ? p.char : customMarkup(p.emoji) + " ");
  };

  if (!canSend) {
    return (
      <div className="composer disabled">
        {channel.kind === "announcement" ? "Only moderators can post in this announcement channel." : "You don't have permission to send messages here."}
      </div>
    );
  }

  const replyMember = replyTo && space.members.find((m) => m.user.id === replyTo.author.id);

  return (
    <div
      className="composer-wrap"
      onDragOver={(e) => e.preventDefault()}
      onDrop={(e) => {
        e.preventDefault();
        if (e.dataTransfer.files.length) addFiles(e.dataTransfer.files);
      }}
    >
      {suggestions.length > 0 && (
        <div className="autocomplete">
          {suggestions.map((s, i) => (
            <button key={s.key} className={i === sel ? "active" : ""} onMouseEnter={() => setSel(i)} onMouseDown={(e) => (e.preventDefault(), applySuggestion(s))}>
              {s.icon}
              <span>{s.label}</span>
              {s.sub && <span className="muted small">{s.sub}</span>}
            </button>
          ))}
        </div>
      )}
      {replyTo && (
        <div className="reply-bar">
          Replying to <strong>{replyMember ? memberName(replyMember) : replyTo.author.display_name}</strong>
          <button className="icon-btn" onClick={() => setReply(channel.id, null)} title="Cancel reply">
            <X size={16} />
          </button>
        </div>
      )}
      {files.length > 0 && (
        <div className="upload-tray">
          {files.map((f) => (
            <div key={f.key} className={"upload-chip " + f.progress}>
              {f.preview ? <img src={f.preview} alt="" /> : <FileText className="att-icon" size={32} />}
              <span className="upload-name">{f.file.name}</span>
              <span className="muted small">{f.progress === "uploading" ? "Uploading…" : f.progress === "error" ? "Failed" : formatBytes(f.file.size)}</span>
              <button className="icon-btn" title="Remove" onClick={() => setFiles((all) => all.filter((x) => x.key !== f.key))}>
                <X size={14} />
              </button>
            </div>
          ))}
        </div>
      )}
      <div className="composer">
        {canAttach && (
          <>
            <button className="composer-btn" title="Upload files" onClick={() => fileInput.current?.click()}>
              <Plus size={20} />
            </button>
            <input
              ref={fileInput}
              type="file"
              multiple
              hidden
              onChange={(e) => {
                if (e.target.files) addFiles(e.target.files);
                e.target.value = "";
              }}
            />
          </>
        )}
        <textarea
          ref={ta}
          rows={1}
          value={text}
          placeholder={`Message ${channel.kind === "voice" ? "" : "#"}${channel.name}`}
          onChange={(e) => onChange(e.target.value, e.target.selectionStart)}
          onKeyDown={onKeyDown}
          onKeyUp={(e) => setCaret(e.currentTarget.selectionStart)}
          onClick={(e) => setCaret(e.currentTarget.selectionStart)}
          onPaste={(e) => {
            if (e.clipboardData.files.length) {
              e.preventDefault();
              addFiles(e.clipboardData.files);
            }
          }}
        />
        <button className={"composer-btn" + (picker === "gif" ? " active" : "")} title="GIFs" onClick={() => setPicker(picker === "gif" ? null : "gif")}>
          <span className="gif-label">GIF</span>
        </button>
        <button className={"composer-btn" + (picker === "emoji" ? " active" : "")} title="Emoji" onClick={() => setPicker(picker === "emoji" ? null : "emoji")}>
          <Smile size={22} />
        </button>
      </div>
      {picker === "emoji" && (
        <div className="composer-picker">
          <EmojiPicker onPick={onPickEmoji} onClose={() => setPicker(null)} />
        </div>
      )}
      {picker === "gif" && (
        <div className="composer-picker">
          <GifPicker
            onClose={() => setPicker(null)}
            onPick={(url) => {
              setPicker(null);
              send(url);
            }}
          />
        </div>
      )}
    </div>
  );
}
