import { memo, useState } from "react";
import { api, media } from "../api";
import { isEmojiOnly } from "../emoji";
import { has, P } from "../perms";
import { useStore } from "../store";
import type { Attachment, Message, Space } from "../types";
import { formatBytes, formatStamp, formatTime, memberName, roleColor } from "../util";
import { Avatar } from "./Avatar";
import { EmojiPicker, type Picked } from "./EmojiPicker";
import { Markdown } from "./Markdown";
import { Copy, FileText, Pencil, Pin, Reply, SmilePlus, Trash2 } from "./icons";

const TENOR_RE = /^https:\/\/media\d*\.tenor\.com\/\S+\.(gif|webp|mp4)$/i;

export function ReactionEmoji({ emoji }: { emoji: string }) {
  if (emoji.startsWith("c:")) return <img className="emoji custom" src={media(`/media/e/${emoji.slice(2)}`)} alt="" />;
  return <span className="emoji">{emoji}</span>;
}

function AttachmentView({ a }: { a: Attachment }) {
  const url = media(a.url)!;
  if (a.content_type.startsWith("image/")) {
    const ratio = a.width && a.height ? `${a.width} / ${a.height}` : undefined;
    return (
      <a href={url} target="_blank" rel="noopener noreferrer" className="att-image">
        <img
          src={url}
          alt={a.filename}
          loading="lazy"
          style={{ aspectRatio: ratio, width: a.width ? Math.min(a.width, 400) : undefined }}
        />
      </a>
    );
  }
  if (a.content_type.startsWith("video/")) return <video className="att-video" src={url} controls preload="metadata" />;
  if (a.content_type.startsWith("audio/"))
    return (
      <div className="att-file">
        <div className="att-name">{a.filename}</div>
        <audio src={url} controls preload="metadata" />
      </div>
    );
  return (
    <a className="att-file" href={url} target="_blank" rel="noopener noreferrer" download={a.filename}>
      <FileText className="att-icon" size={28} />
      <span>
        <div className="att-name">{a.filename}</div>
        <div className="muted small">{formatBytes(a.size)}</div>
      </span>
    </a>
  );
}

interface Props {
  msg: Message;
  grouped: boolean;
  space: Space;
}

export const MessageItem = memo(function MessageItem({ msg, grouped, space }: Props) {
  const me = useStore((s) => s.me);
  const setReply = useStore((s) => s.setReply);
  const openModal = useStore((s) => s.openModal);
  const showToast = useStore((s) => s.showToast);
  const removeMessage = useStore((s) => s.removeMessage);
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(msg.content);
  const [picker, setPicker] = useState(false);

  const member = space.members.find((m) => m.user.id === msg.author.id);
  const name = member ? memberName(member) : msg.author.display_name;
  const color = roleColor(space, member);
  const mine = msg.author.id === me?.id;
  const canManage = has(space.my_permissions, P.MANAGE_MESSAGES);
  const myRoles = space.members.find((m) => m.user.id === me?.id)?.role_ids ?? [];
  const mentioned =
    !!me &&
    (msg.content.includes(`<@${me.id}>`) ||
      /@(everyone|here)\b/.test(msg.content) ||
      myRoles.some((r) => msg.content.includes(`<@&${r}>`)));

  const trimmed = msg.content.trim();
  const gifOnly = TENOR_RE.test(trimmed);
  const jumbo = !gifOnly && isEmojiOnly(trimmed);

  const run = async (fn: () => Promise<unknown>) => {
    try {
      await fn();
    } catch (e: any) {
      showToast(e.message);
    }
  };

  const toggleReaction = (emoji: string) => {
    const r = msg.reactions.find((x) => x.emoji === emoji);
    const reacted = r?.user_ids.includes(me?.id ?? "");
    run(() => api(reacted ? "DELETE" : "PUT", `/messages/${msg.id}/reactions/${encodeURIComponent(emoji)}`));
  };

  const onPick = (p: Picked) => {
    setPicker(false);
    toggleReaction(p.kind === "unicode" ? p.char : `c:${p.emoji.id}`);
  };

  const saveEdit = () => {
    setEditing(false);
    if (draft.trim() === msg.content.trim()) return;
    run(() => api("PATCH", `/messages/${msg.id}`, { content: draft }));
  };

  const del = (e: React.MouseEvent) => {
    if (msg.failed) return removeMessage(msg.channel_id, msg.id);
    if (!e.shiftKey && !confirm("Delete this message? (Hold Shift to skip this)")) return;
    run(() => api("DELETE", `/messages/${msg.id}`));
  };

  const profile = () => openModal({ kind: "profile", spaceId: space.id, userId: msg.author.id });

  return (
    <div
      className={"message" + (grouped ? " grouped" : "") + (mentioned ? " mentioned" : "") + (msg.pending ? " pending" : "") + (msg.failed ? " failed" : "")}
      id={`msg-${msg.id}`}
    >
      {msg.reply_to && (
        <div className="reply-ref" onClick={() => document.getElementById(`msg-${msg.reply_to!.id}`)?.scrollIntoView({ block: "center", behavior: "smooth" })}>
          <span className="reply-spine" />
          {msg.reply_to.deleted ? (
            <span className="muted">Original message was deleted</span>
          ) : (
            <>
              {msg.reply_to.author && <Avatar user={msg.reply_to.author} size={16} />}
              <strong>{msg.reply_to.author?.display_name}</strong>
              <span className="reply-text">{msg.reply_to.content || "Click to see attachment"}</span>
            </>
          )}
        </div>
      )}
      <div className="message-row">
        <div className="message-gutter">
          {grouped && !msg.reply_to ? (
            <span className="hover-time">{formatTime(msg.created_at)}</span>
          ) : (
            <button className="avatar-btn" onClick={profile}>
              <Avatar user={msg.author} size={40} />
            </button>
          )}
        </div>
        <div className="message-body">
          {(!grouped || msg.reply_to) && (
            <div className="message-head">
              <button className="author" style={{ color }} onClick={profile}>
                {name}
              </button>
              <span className="stamp">{formatStamp(msg.created_at)}</span>
              {msg.pinned && (
                <span className="pin-badge" title="Pinned">
                  <Pin size={12} />
                </span>
              )}
            </div>
          )}
          {editing ? (
            <div className="edit-box">
              <textarea
                autoFocus
                value={draft}
                onChange={(e) => setDraft(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && !e.shiftKey) {
                    e.preventDefault();
                    saveEdit();
                  }
                  if (e.key === "Escape") {
                    setDraft(msg.content);
                    setEditing(false);
                  }
                }}
              />
              <div className="small muted">
                Escape to <a onClick={() => setEditing(false)}>cancel</a> · Enter to <a onClick={saveEdit}>save</a>
              </div>
            </div>
          ) : (
            <>
              {gifOnly ? (
                <img className="att-gif" src={trimmed} alt="GIF" loading="lazy" />
              ) : (
                trimmed && (
                  <div className={"content" + (jumbo ? " jumbo" : "")}>
                    <Markdown text={msg.content} ctx={{ space, jumbo }} />
                    {msg.edited_at && <span className="edited" title={formatStamp(msg.edited_at)}> (edited)</span>}
                  </div>
                )
              )}
              {msg.attachments.length > 0 && (
                <div className="attachments">
                  {msg.attachments.map((a) => (
                    <AttachmentView key={a.id} a={a} />
                  ))}
                </div>
              )}
              {msg.failed && <div className="error small">Failed to send. Delete it and try again.</div>}
            </>
          )}
          {msg.reactions.length > 0 && (
            <div className="reactions">
              {msg.reactions.map((r) => {
                const mineR = !!me && r.user_ids.includes(me.id);
                const names = r.user_ids
                  .map((id) => memberName(space.members.find((m) => m.user.id === id), "someone"))
                  .slice(0, 8)
                  .join(", ");
                return (
                  <button key={r.emoji} className={"reaction" + (mineR ? " mine" : "")} onClick={() => toggleReaction(r.emoji)} title={names}>
                    <ReactionEmoji emoji={r.emoji} />
                    <span>{r.user_ids.length}</span>
                  </button>
                );
              })}
            </div>
          )}
        </div>
      </div>
      {!msg.pending && !editing && (
        <div className="message-tools">
          {has(space.my_permissions, P.ADD_REACTIONS) && (
            <button title="Add reaction" onClick={() => setPicker(true)}>
              <SmilePlus size={18} />
            </button>
          )}
          <button title="Reply" onClick={() => setReply(msg.channel_id, msg)}>
            <Reply size={18} />
          </button>
          {mine && !msg.failed && (
            <button title="Edit" onClick={() => setEditing(true)}>
              <Pencil size={16} />
            </button>
          )}
          {canManage && !msg.failed && (
            <button title={msg.pinned ? "Unpin" : "Pin"} onClick={() => run(() => api(msg.pinned ? "DELETE" : "PUT", `/channels/${msg.channel_id}/pins/${msg.id}`))}>
              <Pin size={16} />
            </button>
          )}
          <button title="Copy text" onClick={() => navigator.clipboard?.writeText(msg.content)}>
            <Copy size={16} />
          </button>
          {(mine || canManage) && (
            <button className="danger" title="Delete" onClick={del}>
              <Trash2 size={16} />
            </button>
          )}
        </div>
      )}
      {picker && (
        <div className="picker-anchor">
          <EmojiPicker onPick={onPick} onClose={() => setPicker(false)} />
        </div>
      )}
    </div>
  );
});
