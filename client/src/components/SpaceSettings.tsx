import { useEffect, useState } from "react";
import { api, media, serverBase, uploadFile } from "../api";
import { has, P, PERMISSION_LABELS } from "../perms";
import { useStore } from "../store";
import type { Role, Space } from "../types";
import { formatStamp, hex, inviteLink, memberName } from "../util";
import { Avatar, SpaceIcon } from "./Avatar";
import { useAction } from "./Modals";
import { X } from "./icons";

type Tab = "overview" | "roles" | "emoji" | "members" | "invites" | "bans" | "audit";

export function SpaceSettings({ space, initialTab, close }: { space: Space; initialTab?: string; close: () => void }) {
  const me = useStore((s) => s.me);
  const p = space.my_permissions;
  const tabs: [Tab, string, boolean][] = [
    ["overview", "Overview", has(p, P.MANAGE_SPACE)],
    ["roles", "Roles", has(p, P.MANAGE_ROLES)],
    ["emoji", "Emoji", has(p, P.MANAGE_EMOJI)],
    ["members", "Members", has(p, P.MANAGE_ROLES | P.KICK_MEMBERS | P.BAN_MEMBERS)],
    ["invites", "Invites", has(p, P.MANAGE_SPACE)],
    ["bans", "Bans", has(p, P.BAN_MEMBERS)],
    ["audit", "Audit log", has(p, P.MANAGE_SPACE)],
  ];
  const visible = tabs.filter(([, , ok]) => ok);
  const [tab, setTab] = useState<Tab>((visible.find(([t]) => t === initialTab)?.[0] ?? visible[0]?.[0] ?? "overview") as Tab);

  return (
    <div className="settings">
      <nav className="settings-nav">
        {visible.map(([t, label]) => (
          <button key={t} className={tab === t ? "active" : ""} onClick={() => setTab(t)}>
            {label}
          </button>
        ))}
        {space.owner_id === me?.id && (
          <button
            className="danger"
            onClick={async () => {
              const typed = prompt(`This deletes ${space.name}, its channels and all messages forever. Type the space name to confirm.`);
              if (typed !== space.name) return;
              await api("DELETE", `/spaces/${space.id}`).catch((e) => alert(e.message));
              close();
            }}
          >
            Delete space
          </button>
        )}
      </nav>
      <div className="settings-body">
        {tab === "overview" && <Overview space={space} />}
        {tab === "roles" && <Roles space={space} />}
        {tab === "emoji" && <EmojiTab space={space} />}
        {tab === "members" && <Members space={space} />}
        {tab === "invites" && <Invites space={space} />}
        {tab === "bans" && <Bans space={space} />}
        {tab === "audit" && <Audit space={space} />}
      </div>
    </div>
  );
}

function Overview({ space }: { space: Space }) {
  const [name, setName] = useState(space.name);
  const { busy, error, run } = useAction();
  return (
    <div className="stack">
      <div className="row">
        <SpaceIcon name={space.name} url={space.icon_url} id={space.id} size={80} />
        <label className="button-like">
          Upload icon
          <input type="file" hidden accept="image/png,image/jpeg,image/gif,image/webp" onChange={(e) => {
            const f = e.target.files?.[0];
            if (f) run(() => uploadFile(`/spaces/${space.id}/icon`, f));
          }} />
        </label>
      </div>
      <label>
        Space name
        <input value={name} onChange={(e) => setName(e.target.value)} maxLength={100} />
      </label>
      <button className="primary" disabled={busy || name === space.name} onClick={() => run(() => api("PATCH", `/spaces/${space.id}`, { name }))}>
        Save
      </button>
      {error && <div className="error">{error}</div>}
    </div>
  );
}

function Roles({ space }: { space: Space }) {
  const [selected, setSelected] = useState<string | null>(space.roles[0]?.id ?? null);
  const role = space.roles.find((r) => r.id === selected);
  const { error, run } = useAction();
  return (
    <div className="roles-layout">
      <div className="role-list">
        <button
          className="primary"
          onClick={() => run(async () => {
            const r = await api<{ id: string }>("POST", `/spaces/${space.id}/roles`, { name: "new role" });
            setSelected(r.id);
          })}
        >
          Create role
        </button>
        {space.roles.map((r) => (
          <button key={r.id} className={"role-item" + (r.id === selected ? " active" : "")} onClick={() => setSelected(r.id)}>
            <i style={{ background: r.color ? hex(r.color) : "var(--text-muted)" }} />
            {r.name}
          </button>
        ))}
        {error && <div className="error">{error}</div>}
      </div>
      {role && <RoleEditor key={role.id} role={role} />}
    </div>
  );
}

function RoleEditor({ role }: { role: Role }) {
  const [name, setName] = useState(role.name);
  const [color, setColor] = useState(role.color ? hex(role.color) : "#99aab5");
  const [perms, setPerms] = useState(role.permissions);
  const [hoist, setHoist] = useState(role.hoist);
  const { busy, error, run } = useAction();
  const dirty = name !== role.name || perms !== role.permissions || hoist !== role.hoist || (role.color ? hex(role.color) : "#99aab5") !== color;
  return (
    <div className="role-editor stack">
      {!role.is_default && (
        <div className="row">
          <label className="grow">
            Role name
            <input value={name} onChange={(e) => setName(e.target.value)} maxLength={64} />
          </label>
          <label>
            Color
            <input type="color" value={color} onChange={(e) => setColor(e.target.value)} />
          </label>
        </div>
      )}
      {role.is_default && <p className="muted">@everyone applies to every member of the space.</p>}
      {!role.is_default && (
        <label className="check">
          <input type="checkbox" checked={hoist} onChange={(e) => setHoist(e.target.checked)} />
          Show members with this role separately in the member list
        </label>
      )}
      <h4>Permissions</h4>
      <div className="perm-list">
        {PERMISSION_LABELS.map(([key, label, desc]) => (
          <label key={key} className="perm-row">
            <span>
              <strong>{label}</strong>
              {desc && <div className="muted small">{desc}</div>}
            </span>
            <input type="checkbox" className="toggle" checked={(perms & P[key]) !== 0} onChange={(e) => setPerms(e.target.checked ? perms | P[key] : perms & ~P[key])} />
          </label>
        ))}
      </div>
      {error && <div className="error">{error}</div>}
      <div className="row between sticky-actions">
        {!role.is_default ? (
          <button className="danger" onClick={() => confirm(`Delete the ${role.name} role?`) && run(() => api("DELETE", `/roles/${role.id}`))}>
            Delete role
          </button>
        ) : (
          <span />
        )}
        <button
          className="primary"
          disabled={!dirty || busy}
          onClick={() =>
            run(() =>
              api("PATCH", `/roles/${role.id}`, {
                ...(role.is_default ? {} : { name, color: parseInt(color.slice(1), 16), hoist }),
                permissions: perms,
              }),
            )
          }
        >
          Save changes
        </button>
      </div>
    </div>
  );
}

function EmojiTab({ space }: { space: Space }) {
  const { busy, error, run } = useAction();
  const upload = (files: FileList) =>
    run(async () => {
      for (const f of Array.from(files)) {
        const base = f.name.replace(/\.[^.]+$/, "").replace(/[^a-zA-Z0-9_]/g, "_").slice(0, 32).padEnd(2, "_");
        await uploadFile(`/spaces/${space.id}/emojis`, f, { name: base });
      }
    });
  return (
    <div className="stack">
      <p className="muted">
        Upload PNG, GIF or WebP images (animated GIFs work). Anyone in this space can use them, and members can use them in other spaces on this server too.
      </p>
      <label className="button-like primary">
        {busy ? "Uploading…" : "Upload emoji"}
        <input type="file" hidden multiple accept="image/png,image/gif,image/webp,image/jpeg" onChange={(e) => e.target.files && upload(e.target.files)} />
      </label>
      {error && <div className="error">{error}</div>}
      <div className="emoji-admin-grid">
        {space.emojis.map((e) => (
          <div key={e.id} className="emoji-admin">
            <img src={media(e.url)} alt={e.name} />
            <input
              defaultValue={e.name}
              onBlur={(ev) => ev.target.value !== e.name && run(() => api("PATCH", `/emojis/${e.id}`, { name: ev.target.value }))}
            />
            <button className="icon-btn" title="Delete" onClick={() => confirm(`Delete :${e.name}:?`) && run(() => api("DELETE", `/emojis/${e.id}`))}>
              <X size={14} />
            </button>
          </div>
        ))}
      </div>
      <div className="muted small">{space.emojis.length} emoji</div>
    </div>
  );
}

function Members({ space }: { space: Space }) {
  const [q, setQ] = useState("");
  const { error, run } = useAction();
  const assignable = space.roles.filter((r) => !r.is_default);
  const canRoles = has(space.my_permissions, P.MANAGE_ROLES);
  const members = space.members.filter((m) => memberName(m).toLowerCase().includes(q.toLowerCase()) || m.user.username.includes(q.toLowerCase()));
  return (
    <div className="stack">
      <input placeholder="Search members" value={q} onChange={(e) => setQ(e.target.value)} />
      {error && <div className="error">{error}</div>}
      <div className="table">
        {members.map((m) => (
          <div key={m.user.id} className="row between table-row">
            <div className="row">
              <Avatar user={m.user} size={32} />
              <div>
                <strong>{memberName(m)}</strong> <span className="muted">@{m.user.username}</span>
                <div className="muted small">Joined {formatStamp(m.joined_at)}</div>
              </div>
            </div>
            {canRoles && m.user.id !== space.owner_id && (
              <div className="role-toggles">
                {assignable.map((r) => {
                  const on = m.role_ids.includes(r.id);
                  return (
                    <button
                      key={r.id}
                      className={"role-chip" + (on ? " on" : "")}
                      onClick={() => run(() => api(on ? "DELETE" : "PUT", `/spaces/${space.id}/members/${m.user.id}/roles/${r.id}`))}
                    >
                      <i style={{ background: r.color ? hex(r.color) : "var(--text-muted)" }} />
                      {r.name}
                    </button>
                  );
                })}
              </div>
            )}
          </div>
        ))}
      </div>
    </div>
  );
}

function Invites({ space }: { space: Space }) {
  const [list, setList] = useState<any[]>([]);
  const { error, run } = useAction();
  const load = () => run(async () => setList(await api("GET", `/spaces/${space.id}/invites`)));
  useEffect(() => {
    load();
  }, []);
  return (
    <div className="stack">
      {error && <div className="error">{error}</div>}
      {list.length === 0 && <div className="muted">No invites yet.</div>}
      {list.map((i) => {
        const creator = space.members.find((m) => m.user.id === i.creator_id);
        return (
          <div key={i.code} className="row between table-row">
            <div>
              <code>{inviteLink(i.code, serverBase())}</code>
              <div className="muted small">
                by {memberName(creator, "former member")} · {i.uses}
                {i.max_uses ? `/${i.max_uses}` : ""} uses · {i.expires_at ? `expires ${formatStamp(i.expires_at)}` : "never expires"}
              </div>
            </div>
            <button className="danger-link" onClick={() => run(async () => { await api("DELETE", `/invites/${i.code}`); await load(); })}>
              Revoke
            </button>
          </div>
        );
      })}
    </div>
  );
}

function Bans({ space }: { space: Space }) {
  const [list, setList] = useState<any[]>([]);
  const { error, run } = useAction();
  const load = () => run(async () => setList(await api("GET", `/spaces/${space.id}/bans`)));
  useEffect(() => {
    load();
  }, []);
  return (
    <div className="stack">
      {error && <div className="error">{error}</div>}
      {list.length === 0 && <div className="muted">Nobody is banned.</div>}
      {list.map((b) => (
        <div key={b.user?.id} className="row between table-row">
          <div className="row">
            {b.user && <Avatar user={b.user} size={32} />}
            <div>
              <strong>{b.user?.display_name}</strong>
              <div className="muted small">{b.reason || "No reason given"}</div>
            </div>
          </div>
          <button onClick={() => run(async () => { await api("DELETE", `/spaces/${space.id}/bans/${b.user.id}`); await load(); })}>Unban</button>
        </div>
      ))}
    </div>
  );
}

const ACTIONS: Record<string, string> = {
  member_join: "joined",
  member_leave: "left",
  member_kick: "kicked",
  member_ban: "banned",
  member_unban: "unbanned",
  member_role_add: "gave a role to",
  member_role_remove: "removed a role from",
  role_create: "created a role",
  role_update: "updated a role",
  role_delete: "deleted a role",
  channel_create: "created a channel",
  channel_update: "updated a channel",
  channel_delete: "deleted a channel",
  emoji_create: "added an emoji",
  emoji_delete: "deleted an emoji",
  message_delete: "deleted a message by",
  space_update: "updated the space",
};

function Audit({ space }: { space: Space }) {
  const [list, setList] = useState<any[]>([]);
  const { error, run } = useAction();
  useEffect(() => {
    run(async () => setList(await api("GET", `/spaces/${space.id}/audit-log`)));
  }, []);
  const name = (id: string | null) => (id ? memberName(space.members.find((m) => m.user.id === id), "someone") : "");
  return (
    <div className="stack">
      {error && <div className="error">{error}</div>}
      {list.map((e) => {
        const targetIsUser = e.action.startsWith("member_") || e.action === "message_delete";
        return (
          <div key={e.id} className="table-row">
            <strong>{name(e.actor_id)}</strong> {ACTIONS[e.action] ?? e.action} {targetIsUser && e.target_id !== e.actor_id && <strong>{name(e.target_id)}</strong>}
            {e.detail && !e.action.startsWith("member_join") && <span className="muted"> · {e.detail}</span>}
            <div className="muted small">{formatStamp(e.created_at)}</div>
          </div>
        );
      })}
    </div>
  );
}
