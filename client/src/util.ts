import type { Member, Role, Space } from "./types";

/** Compare snowflake ID strings numerically. */
export function cmpId(a: string, b: string): number {
  if (a.length !== b.length) return a.length - b.length;
  return a < b ? -1 : a > b ? 1 : 0;
}

export function memberName(m: Member | undefined, fallback = "Unknown"): string {
  if (!m) return fallback;
  return m.nickname || m.user.display_name || m.user.username;
}

export function roleColor(space: Space | undefined, member: Member | undefined): string | undefined {
  if (!space || !member) return undefined;
  const roles = space.roles
    .filter((r) => member.role_ids.includes(r.id) && r.color)
    .sort((a, b) => b.position - a.position);
  return roles[0] ? hex(roles[0].color) : undefined;
}

export function hex(color: number): string {
  return "#" + color.toString(16).padStart(6, "0");
}

export function topRole(space: Space, member: Member): Role | undefined {
  return space.roles
    .filter((r) => member.role_ids.includes(r.id) && r.hoist)
    .sort((a, b) => b.position - a.position)[0];
}

const timeFmt = new Intl.DateTimeFormat(undefined, { hour: "numeric", minute: "2-digit" });
const dateFmt = new Intl.DateTimeFormat(undefined, { year: "numeric", month: "long", day: "numeric" });

export function formatTime(ms: number): string {
  return timeFmt.format(ms);
}

export function formatStamp(ms: number): string {
  const d = new Date(ms);
  const now = new Date();
  const yesterday = new Date(now);
  yesterday.setDate(now.getDate() - 1);
  if (d.toDateString() === now.toDateString()) return `Today at ${timeFmt.format(d)}`;
  if (d.toDateString() === yesterday.toDateString()) return `Yesterday at ${timeFmt.format(d)}`;
  return `${d.toLocaleDateString()} ${timeFmt.format(d)}`;
}

export function formatDay(ms: number): string {
  return dateFmt.format(ms);
}

export function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / 1024 / 1024).toFixed(1)} MB`;
}

export function initials(name: string): string {
  return name
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 3)
    .map((w) => w[0])
    .join("")
    .toUpperCase();
}

/** Stable pleasant color for avatar placeholders. */
export function colorFor(id: string): string {
  const palette = ["#e8743b", "#3b9be8", "#8c5be8", "#2fb37c", "#e84b6a", "#d4a62b", "#4bb8c9"];
  let h = 0;
  for (const c of id) h = (h * 31 + c.charCodeAt(0)) >>> 0;
  return palette[h % palette.length];
}

export function inviteLink(code: string, base: string): string {
  return `${base || location.origin}/invite/${code}`;
}

/** Extract an invite code from a full link or bare code. */
export function parseInvite(input: string): string {
  const t = input.trim();
  const m = t.match(/invite\/([A-Za-z0-9]+)/);
  return m ? m[1] : t;
}
