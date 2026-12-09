import { useState } from "react";
import { api } from "../api";
import { has, P } from "../perms";
import { isUnread, useStore } from "../store";
import type { Channel, Member, Space } from "../types";
import { memberName, roleColor, topRole } from "../util";
import { Avatar, SpaceIcon } from "./Avatar";
import { MuteButtons, VoiceChannelMembers, VoicePanel } from "./Voice";
import { ChannelIcon, ChevronDown, ChevronRight, Crown, Plus, Server, Settings, Users, Volume2, X } from "./icons";
import { engine, useVoice } from "../voice";

export function SpaceRail() {
  const spaces = useStore((s) => s.spaces);
  const order = useStore((s) => s.spaceOrder);
  const active = useStore((s) => s.activeSpace);
  const readStates = useStore((s) => s.readStates);
  const selectSpace = useStore((s) => s.selectSpace);
  const openModal = useStore((s) => s.openModal);
  const me = useStore((s) => s.me);
  const isAdmin = me?.instance_role === "owner" || me?.instance_role === "admin";

  return (
    <nav className="space-rail">
      {order.map((id) => {
        const sp = spaces[id];
        if (!sp) return null;
        const unread = sp.channels.some((c) => c.kind !== "voice" && isUnread(c, readStates));
        return (
          <button key={id} className={"space-btn" + (active === id ? " active" : "")} title={sp.name} onClick={() => selectSpace(id)}>
            <span className={"rail-pill" + (active === id ? " active" : unread ? " unread" : "")} />
            <SpaceIcon name={sp.name} url={sp.icon_url} id={sp.id} />
          </button>
        );
      })}
      <div className="rail-sep" />
      <button className="space-btn add" title="Create or join a space" onClick={() => openModal({ kind: "add-space" })}>
        <span className="space-icon-fallback add"><Plus size={24} /></span>
      </button>
      {isAdmin && (
        <button className="space-btn add" title="Instance administration" onClick={() => openModal({ kind: "admin" })}>
          <span className="space-icon-fallback add"><Server size={20} /></span>
        </button>
      )}
    </nav>
  );
}

function ChannelRow({ c, space, active }: { c: Channel; space: Space; active: boolean }) {
  const readStates = useStore((s) => s.readStates);
  const selectChannel = useStore((s) => s.selectChannel);
  const openModal = useStore((s) => s.openModal);
  const unread = c.kind !== "voice" && isUnread(c, readStates);
  const canManage = has(space.my_permissions, P.MANAGE_CHANNELS);
  const connectedHere = useVoice((s) => s.channelId === c.id);
  const onClick = () => {
    selectChannel(space.id, c.id);
    if (c.kind === "voice" && !connectedHere && has(space.my_permissions, P.CONNECT)) engine.join(space.id, c.id);
  };
  return (
    <>
    <div className={"channel-row" + (active ? " active" : "") + (unread ? " unread" : "") + (connectedHere ? " connected" : "")} onClick={onClick}>
      <ChannelIcon kind={c.kind} className="channel-glyph" size={20} />
      <span className="channel-name">{c.name}</span>
      {canManage && (
        <button
          className="icon-btn row-gear"
          title="Edit channel"
          onClick={(e) => {
            e.stopPropagation();
            openModal({ kind: "channel-settings", channelId: c.id, spaceId: space.id });
          }}
        >
          <Settings size={15} />
        </button>
      )}
    </div>
    {c.kind === "voice" && <VoiceChannelMembers channel={c} space={space} />}
    </>
  );
}

export function ChannelList({ space }: { space: Space }) {
  const activeId = useStore((s) => s.activeChannel[space.id]);
  const openModal = useStore((s) => s.openModal);
  const showToast = useStore((s) => s.showToast);
  const me = useStore((s) => s.me);
  const [menu, setMenu] = useState(false);
  const [collapsed, setCollapsed] = useState<Record<string, boolean>>({});
  const perms = space.my_permissions;
  const canManage = has(perms, P.MANAGE_CHANNELS);

  const uncategorized = space.channels.filter((c) => !c.category_id || !space.categories.some((k) => k.id === c.category_id));
  const sections = [
    ...(uncategorized.length ? [{ id: "", name: "", channels: uncategorized }] : []),
    ...space.categories.map((cat) => ({ id: cat.id, name: cat.name, channels: space.channels.filter((c) => c.category_id === cat.id) })),
  ];

  const leave = async () => {
    setMenu(false);
    if (!confirm(`Leave ${space.name}?`)) return;
    try {
      await api("DELETE", `/spaces/${space.id}/members/@me`);
    } catch (e: any) {
      showToast(e.message);
    }
  };

  const items: [string, () => void, boolean][] = [
    ["Invite people", () => openModal({ kind: "invite", spaceId: space.id }), has(perms, P.CREATE_INVITE)],
    ["Space settings", () => openModal({ kind: "space-settings", spaceId: space.id }), has(perms, P.MANAGE_SPACE | P.MANAGE_ROLES | P.MANAGE_EMOJI | P.KICK_MEMBERS | P.BAN_MEMBERS)],
    ["Create channel", () => openModal({ kind: "create-channel", spaceId: space.id, categoryId: null }), canManage],
    ["Create category", () => openModal({ kind: "create-category", spaceId: space.id }), canManage],
    ["Leave space", leave, space.owner_id !== me?.id],
  ];

  return (
    <div className="channel-list">
      <header className="space-header" onClick={() => setMenu(!menu)}>
        <strong>{space.name}</strong>
        {menu ? <X size={18} /> : <ChevronDown size={18} />}
      </header>
      {menu && (
        <div className="dropdown" onMouseLeave={() => setMenu(false)}>
          {items
            .filter(([, , ok]) => ok)
            .map(([label, fn]) => (
              <button
                key={label}
                className={label === "Leave space" ? "danger" : ""}
                onClick={() => {
                  setMenu(false);
                  fn();
                }}
              >
                {label}
              </button>
            ))}
        </div>
      )}
      <div className="channels-scroll">
        {sections.map((sec) => (
          <div key={sec.id || "none"} className="category">
            {sec.name && (
              <div className="category-head" onClick={() => setCollapsed({ ...collapsed, [sec.id]: !collapsed[sec.id] })}>
                {collapsed[sec.id] ? <ChevronRight size={12} strokeWidth={3} /> : <ChevronDown size={12} strokeWidth={3} />}
                <span className="category-name">{sec.name}</span>
                {canManage && (
                  <button
                    className="icon-btn"
                    title="Create channel"
                    onClick={(e) => {
                      e.stopPropagation();
                      openModal({ kind: "create-channel", spaceId: space.id, categoryId: sec.id });
                    }}
                  >
                    <Plus size={16} />
                  </button>
                )}
              </div>
            )}
            {sec.channels
              .filter((c) => !collapsed[sec.id] || c.id === activeId)
              .map((c) => (
                <ChannelRow key={c.id} c={c} space={space} active={c.id === activeId} />
              ))}
          </div>
        ))}
      </div>
      <UserPanel />
    </div>
  );
}

export function UserPanel() {
  const me = useStore((s) => s.me);
  const connection = useStore((s) => s.connection);
  const openModal = useStore((s) => s.openModal);
  if (!me) return null;
  return (
    <>
    <VoicePanel />
    <div className="user-panel">
      <Avatar user={me} size={32} status={connection === "ready" ? "online" : "offline"} />
      <div className="user-panel-names">
        <strong>{me.display_name}</strong>
        <span className="muted small">{connection === "ready" ? me.username : connection === "connecting" ? "Connecting…" : "Reconnecting…"}</span>
      </div>
      <MuteButtons />
      <button className="icon-btn" title="User settings" onClick={() => openModal({ kind: "user-settings" })}>
        <Settings size={18} />
      </button>
    </div>
    </>
  );
}

function MemberRow({ m, space }: { m: Member; space: Space }) {
  const openModal = useStore((s) => s.openModal);
  return (
    <div className={"member-row" + (m.status === "offline" ? " offline" : "")} onClick={() => openModal({ kind: "profile", spaceId: space.id, userId: m.user.id })}>
      <Avatar user={m.user} size={32} status={m.status} />
      <span className="member-name" style={{ color: roleColor(space, m) }}>
        {memberName(m)}
      </span>
      {space.voice_states.some((v) => v.user_id === m.user.id) && (
        <span title="In voice" className="member-badge">
          <Volume2 size={14} />
        </span>
      )}
      {space.owner_id === m.user.id && (
        <span title="Space owner" className="member-badge owner">
          <Crown size={14} />
        </span>
      )}
    </div>
  );
}

export function MemberList({ space }: { space: Space }) {
  const toggleMembers = useStore((s) => s.toggleMembers);
  const online = space.members.filter((m) => m.status === "online");
  const offline = space.members.filter((m) => m.status !== "online");
  // Group online members under their highest hoisted role, like Discord.
  const groups = new Map<string, { name: string; position: number; members: Member[] }>();
  for (const m of online) {
    const r = topRole(space, m);
    const key = r?.id ?? "online";
    if (!groups.has(key)) groups.set(key, { name: r?.name ?? "Online", position: r?.position ?? -1, members: [] });
    groups.get(key)!.members.push(m);
  }
  const sorted = [...groups.values()].sort((a, b) => b.position - a.position);
  const byName = (a: Member, b: Member) => memberName(a).localeCompare(memberName(b));
  return (
    <aside className="member-list">
      <header className="member-list-header">
        Members — {space.members.length}
        <button className="icon-btn member-list-close" title="Close member list" onClick={toggleMembers}>
          <X size={18} />
        </button>
      </header>
      <div className="member-list-scroll">
      {sorted.map((g) => (
        <section key={g.name}>
          <h4>
            {g.name} — {g.members.length}
          </h4>
          {g.members.sort(byName).map((m) => (
            <MemberRow key={m.user.id} m={m} space={space} />
          ))}
        </section>
      ))}
      {offline.length > 0 && (
        <section>
          <h4>Offline — {offline.length}</h4>
          {offline.sort(byName).map((m) => (
            <MemberRow key={m.user.id} m={m} space={space} />
          ))}
        </section>
      )}
      </div>
    </aside>
  );
}

/** Show/hide the member list; lives in the channel header. */
export function MembersButton() {
  const show = useStore((s) => s.showMembers);
  const toggle = useStore((s) => s.toggleMembers);
  return (
    <button className={"icon-btn" + (show ? " active" : "")} title={show ? "Hide member list" : "Show member list"} onClick={toggle}>
      <Users size={20} />
    </button>
  );
}
