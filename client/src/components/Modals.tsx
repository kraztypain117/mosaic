import { useEffect, useState, type ReactNode } from "react";
import { api, ApiError, serverBase, setToken, uploadFile } from "../api";
import { disconnectGateway } from "../gateway";
import { has, P } from "../perms";
import { useStore } from "../store";
import type { Channel, Space, User } from "../types";
import { formatStamp, hex, inviteLink, memberName, parseInvite } from "../util";
import { Avatar } from "./Avatar";
import { SpaceSettings } from "./SpaceSettings";
import { VoiceSettingsTab } from "./Voice";
import { ChannelIcon, X } from "./icons";
import { engine } from "../voice";

export function ModalShell({ title, children, onClose, wide }: { title: string; children: ReactNode; onClose: () => void; wide?: boolean }) {
  useEffect(() => {
    const k = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    document.addEventListener("keydown", k);
    return () => document.removeEventListener("keydown", k);
  }, [onClose]);
  return (
    <div className="modal-backdrop" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className={"modal" + (wide ? " wide" : "")} role="dialog" aria-label={title}>
        <header>
          <h3>{title}</h3>
          <button className="icon-btn" onClick={onClose} aria-label="Close">
            <X size={20} />
          </button>
        </header>
        <div className="modal-body">{children}</div>
      </div>
    </div>
  );
}

/** Run an async action, surfacing errors inline. */
export function useAction() {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const run = async <T,>(fn: () => Promise<T>): Promise<T | undefined> => {
    setBusy(true);
    setError("");
    try {
      return await fn();
    } catch (e: any) {
      setError(e instanceof ApiError ? e.message : String(e?.message ?? e));
    } finally {
      setBusy(false);
    }
  };
  return { busy, error, run, setError };
}

function AddSpace({ close }: { close: () => void }) {
  const [name, setName] = useState("");
  const [code, setCode] = useState("");
  const selectSpace = useStore((s) => s.selectSpace);
  const instance = useStore((s) => s.instance);
  const me = useStore((s) => s.me);
  const create = useAction();
  const join = useAction();
  const canCreate = instance?.allow_space_creation || me?.instance_role !== "user";

  return (
    <div className="stack">
      {canCreate && (
        <form
          className="stack"
          onSubmit={async (e) => {
            e.preventDefault();
            const sp = await create.run(() => api<Space>("POST", "/spaces", { name }));
            if (sp) {
              useStore.getState().handleEvent({ t: "SPACE_UPSERT", d: sp });
              selectSpace(sp.id);
              close();
            }
          }}
        >
          <h4>Create a space</h4>
          <p className="muted small">Your own place for a group of friends or a community. You can add channels, roles and emoji after.</p>
          <input placeholder="Space name" value={name} onChange={(e) => setName(e.target.value)} maxLength={100} />
          {create.error && <div className="error">{create.error}</div>}
          <button className="primary" disabled={!name.trim() || create.busy}>
            Create
          </button>
        </form>
      )}
      <form
        className="stack"
        onSubmit={async (e) => {
          e.preventDefault();
          const sp = await join.run(() => api<Space>("POST", `/invites/${parseInvite(code)}`));
          if (sp) {
            useStore.getState().handleEvent({ t: "SPACE_UPSERT", d: sp });
            selectSpace(sp.id);
            close();
          }
        }}
      >
        <h4>Join a space</h4>
        <input placeholder="Invite link or code" value={code} onChange={(e) => setCode(e.target.value)} />
        {join.error && <div className="error">{join.error}</div>}
        <button className="primary" disabled={!code.trim() || join.busy}>
          Join
        </button>
      </form>
    </div>
  );
}

function InviteModal({ space }: { space: Space }) {
  const [link, setLink] = useState("");
  const [copied, setCopied] = useState(false);
  const [expiry, setExpiry] = useState(7 * 86400);
  const [maxUses, setMaxUses] = useState(0);
  const { error, run } = useAction();

  useEffect(() => {
    run(async () => {
      const r = await api<{ code: string }>("POST", `/spaces/${space.id}/invites`, { expires_in_secs: expiry, max_uses: maxUses });
      setLink(inviteLink(r.code, serverBase()));
      setCopied(false);
    });
  }, [space.id, expiry, maxUses]);

  return (
    <div className="stack">
      <p className="muted">Send this link to friends. If they don't have an account on this server yet, they can create one from the link.</p>
      <div className="row">
        <input readOnly value={link} onFocus={(e) => e.target.select()} />
        <button
          className="primary"
          onClick={() => {
            navigator.clipboard?.writeText(link);
            setCopied(true);
          }}
        >
          {copied ? "Copied" : "Copy"}
        </button>
      </div>
      <div className="row">
        <label className="grow">
          Expires after
          <select value={expiry} onChange={(e) => setExpiry(Number(e.target.value))}>
            <option value={3600}>1 hour</option>
            <option value={86400}>1 day</option>
            <option value={7 * 86400}>7 days</option>
            <option value={0}>Never</option>
          </select>
        </label>
        <label className="grow">
          Max uses
          <select value={maxUses} onChange={(e) => setMaxUses(Number(e.target.value))}>
            <option value={0}>No limit</option>
            <option value={1}>1 use</option>
            <option value={5}>5 uses</option>
            <option value={25}>25 uses</option>
          </select>
        </label>
      </div>
      {error && <div className="error">{error}</div>}
    </div>
  );
}

function CreateChannel({ space, categoryId, close }: { space: Space; categoryId: string | null; close: () => void }) {
  const [name, setName] = useState("");
  const [kind, setKind] = useState<Channel["kind"]>("text");
  const [cat, setCat] = useState(categoryId ?? "");
  const selectChannel = useStore((s) => s.selectChannel);
  const { busy, error, run } = useAction();
  return (
    <form
      className="stack"
      onSubmit={async (e) => {
        e.preventDefault();
        const ch = await run(() => api<Channel>("POST", `/spaces/${space.id}/channels`, { name, kind, category_id: cat || null }));
        if (ch) {
          if (ch.kind !== "voice") selectChannel(space.id, ch.id);
          close();
        }
      }}
    >
      <div className="kind-picker">
        {(
          [
            ["text", "Text", "Messages, images, GIFs and emoji"],
            ["voice", "Voice", "Hang out with voice, video and screen share"],
            ["announcement", "Announcement", "Only moderators can post"],
          ] as const
        ).map(([k, label, desc]) => (
          <label key={k} className={"kind-option" + (kind === k ? " active" : "")}>
            <input type="radio" name="kind" checked={kind === k} onChange={() => setKind(k)} />
            <ChannelIcon kind={k} className="channel-glyph" size={22} />
            <span>
              <strong>{label}</strong>
              <div className="muted small">{desc}</div>
            </span>
          </label>
        ))}
      </div>
      <label>
        Channel name
        <input autoFocus value={name} onChange={(e) => setName(e.target.value)} placeholder={kind === "voice" ? "Lounge" : "new-channel"} maxLength={100} />
      </label>
      <label>
        Category
        <select value={cat} onChange={(e) => setCat(e.target.value)}>
          <option value="">No category</option>
          {space.categories.map((c) => (
            <option key={c.id} value={c.id}>
              {c.name}
            </option>
          ))}
        </select>
      </label>
      {error && <div className="error">{error}</div>}
      <button className="primary" disabled={!name.trim() || busy}>
        Create channel
      </button>
    </form>
  );
}

function CreateCategory({ space, close }: { space: Space; close: () => void }) {
  const [name, setName] = useState("");
  const { busy, error, run } = useAction();
  return (
    <form
      className="stack"
      onSubmit={async (e) => {
        e.preventDefault();
        if (await run(() => api("POST", `/spaces/${space.id}/categories`, { name }))) close();
      }}
    >
      <label>
        Category name
        <input autoFocus value={name} onChange={(e) => setName(e.target.value)} maxLength={100} />
      </label>
      {error && <div className="error">{error}</div>}
      <button className="primary" disabled={!name.trim() || busy}>
        Create category
      </button>
      {space.categories.length > 0 && (
        <div className="stack">
          <h4>Existing categories</h4>
          {space.categories.map((c) => (
            <div key={c.id} className="row between">
              <span>{c.name}</span>
              <button className="danger-link" onClick={() => confirm(`Delete category ${c.name}? Its channels are kept.`) && run(() => api("DELETE", `/categories/${c.id}`))}>
                Delete
              </button>
            </div>
          ))}
        </div>
      )}
    </form>
  );
}

function ChannelSettings({ space, channel, close }: { space: Space; channel: Channel; close: () => void }) {
  const [name, setName] = useState(channel.name);
  const [topic, setTopic] = useState(channel.topic);
  const [cat, setCat] = useState(channel.category_id ?? "");
  const [bitrate, setBitrate] = useState(Math.round(channel.bitrate / 1000));
  const [limit, setLimit] = useState(channel.user_limit);
  const { busy, error, run } = useAction();
  const voice = channel.kind === "voice";
  return (
    <form
      className="stack"
      onSubmit={async (e) => {
        e.preventDefault();
        const body: Record<string, unknown> = { name, topic, category_id: cat };
        if (voice) Object.assign(body, { bitrate: bitrate * 1000, user_limit: limit });
        if (await run(() => api("PATCH", `/channels/${channel.id}`, body))) close();
      }}
    >
      <label>
        Name
        <input value={name} onChange={(e) => setName(e.target.value)} />
      </label>
      {channel.kind !== "voice" && (
        <label>
          Topic
          <textarea value={topic} onChange={(e) => setTopic(e.target.value)} maxLength={1024} rows={3} />
        </label>
      )}
      <label>
        Category
        <select value={cat} onChange={(e) => setCat(e.target.value)}>
          <option value="">No category</option>
          {space.categories.map((c) => (
            <option key={c.id} value={c.id}>
              {c.name}
            </option>
          ))}
        </select>
      </label>
      {voice && (
        <>
          <label>
            Audio bitrate · {bitrate} kbps
            <input type="range" min={8} max={510} step={8} value={bitrate} onChange={(e) => setBitrate(Number(e.target.value))} />
            <span className="muted small">96 kbps sounds great for voice. Use 256+ kbps for music. Higher uses more bandwidth for everyone in the channel.</span>
          </label>
          <label>
            User limit · {limit === 0 ? "no limit" : limit}
            <input type="range" min={0} max={99} value={limit} onChange={(e) => setLimit(Number(e.target.value))} />
          </label>
        </>
      )}
      {error && <div className="error">{error}</div>}
      <div className="row between">
        <button
          type="button"
          className="danger"
          onClick={async () => {
            if (!confirm(`Delete #${channel.name} and all its messages? This can't be undone.`)) return;
            if (await run(() => api("DELETE", `/channels/${channel.id}`))) close();
          }}
        >
          Delete channel
        </button>
        <button className="primary" disabled={busy}>
          Save
        </button>
      </div>
    </form>
  );
}

function Profile({ space, userId, close }: { space: Space; userId: string; close: () => void }) {
  const me = useStore((s) => s.me);
  const member = space.members.find((m) => m.user.id === userId);
  const { error, run } = useAction();
  const [nick, setNick] = useState(member?.nickname ?? "");
  if (!member) return <div className="muted">This person is no longer a member.</div>;
  const roles = space.roles.filter((r) => member.role_ids.includes(r.id)).sort((a, b) => b.position - a.position);
  const isMe = me?.id === userId;
  const perms = space.my_permissions;
  const notOwner = space.owner_id !== userId;
  return (
    <div className="stack profile">
      <div className="row">
        <Avatar user={member.user} size={80} status={member.status} />
        <div>
          <h2>{memberName(member)}</h2>
          <div className="muted">@{member.user.username}</div>
        </div>
      </div>
      {member.user.bio && <p>{member.user.bio}</p>}
      <div className="small muted">Member since {formatStamp(member.joined_at)}</div>
      {roles.length > 0 && (
        <div className="role-chips">
          {roles.map((r) => (
            <span key={r.id} className="role-chip">
              <i style={{ background: r.color ? hex(r.color) : "var(--text-muted)" }} />
              {r.name}
            </span>
          ))}
        </div>
      )}
      {isMe && has(perms, P.CHANGE_NICKNAME) && (
        <form
          className="row"
          onSubmit={(e) => {
            e.preventDefault();
            run(() => api("PATCH", `/spaces/${space.id}/members/@me`, { nickname: nick }));
          }}
        >
          <input placeholder="Nickname in this space" value={nick} onChange={(e) => setNick(e.target.value)} maxLength={32} />
          <button className="primary">Save</button>
        </form>
      )}
      {!isMe && notOwner && (has(perms, P.KICK_MEMBERS) || has(perms, P.BAN_MEMBERS)) && (
        <div className="row">
          {has(perms, P.KICK_MEMBERS) && (
            <button
              className="danger"
              onClick={async () => {
                if (confirm(`Kick ${memberName(member)}? They can rejoin with an invite.`) && (await run(() => api("DELETE", `/spaces/${space.id}/members/${userId}`)))) close();
              }}
            >
              Kick
            </button>
          )}
          {has(perms, P.BAN_MEMBERS) && (
            <button
              className="danger"
              onClick={async () => {
                const reason = prompt(`Ban ${memberName(member)}? Optional reason:`);
                if (reason === null) return;
                const purge = confirm("Also delete their messages from the last 24 hours?");
                if (await run(() => api("PUT", `/spaces/${space.id}/bans/${userId}`, { reason, purge_hours: purge ? 24 : 0 }))) close();
              }}
            >
              Ban
            </button>
          )}
        </div>
      )}
      {error && <div className="error">{error}</div>}
    </div>
  );
}

function UserSettings({ close }: { close: () => void }) {
  const me = useStore((s) => s.me)!;
  const reset = useStore((s) => s.reset);
  const [tab, setTab] = useState<"profile" | "voice" | "security">("profile");
  const [displayName, setDisplayName] = useState(me.display_name);
  const [bio, setBio] = useState(me.bio);
  const [current, setCurrent] = useState("");
  const [next, setNext] = useState("");
  const [sessions, setSessions] = useState<any[]>([]);
  const [saved, setSaved] = useState("");
  const { busy, error, run } = useAction();

  useEffect(() => {
    if (tab === "security") api<any[]>("GET", "/users/@me/sessions").then(setSessions).catch(() => {});
  }, [tab]);

  const logout = async () => {
    await engine.leave();
    await api("POST", "/auth/logout").catch(() => {});
    disconnectGateway();
    setToken(null);
    reset();
    useStore.getState().setMe(null);
    close();
  };

  return (
    <div className="settings">
      <nav className="settings-nav">
        <button className={tab === "profile" ? "active" : ""} onClick={() => setTab("profile")}>
          Profile
        </button>
        <button className={tab === "voice" ? "active" : ""} onClick={() => setTab("voice")}>
          Voice & video
        </button>
        <button className={tab === "security" ? "active" : ""} onClick={() => setTab("security")}>
          Password & sessions
        </button>
        <button className="danger" onClick={logout}>
          Log out
        </button>
      </nav>
      <div className="settings-body stack">
        {tab === "voice" ? (
          <VoiceSettingsTab />
        ) : tab === "profile" ? (
          <>
            <div className="row">
              <Avatar user={me} size={80} />
              <div className="stack">
                <label className="button-like">
                  Change avatar
                  <input
                    type="file"
                    accept="image/png,image/jpeg,image/gif,image/webp"
                    hidden
                    onChange={(e) => {
                      const f = e.target.files?.[0];
                      if (f) run(() => uploadFile<User>("/users/@me/avatar", f));
                    }}
                  />
                </label>
                {me.avatar_url && (
                  <button className="danger-link" onClick={() => run(() => api("DELETE", "/users/@me/avatar"))}>
                    Remove avatar
                  </button>
                )}
              </div>
            </div>
            <label>
              Display name
              <input value={displayName} onChange={(e) => setDisplayName(e.target.value)} maxLength={32} />
            </label>
            <label>
              About me
              <textarea value={bio} onChange={(e) => setBio(e.target.value)} maxLength={190} rows={3} />
            </label>
            <div className="muted small">Username: @{me.username}</div>
            <button
              className="primary"
              disabled={busy}
              onClick={async () => {
                if (await run(() => api("PATCH", "/users/@me", { display_name: displayName, bio }))) setSaved("Saved");
              }}
            >
              Save profile
            </button>
          </>
        ) : (
          <>
            <h4>Change password</h4>
            <input type="password" placeholder="Current password" value={current} onChange={(e) => setCurrent(e.target.value)} autoComplete="current-password" />
            <input type="password" placeholder="New password (8+ characters)" value={next} onChange={(e) => setNext(e.target.value)} autoComplete="new-password" />
            <button
              className="primary"
              disabled={busy || next.length < 8}
              onClick={async () => {
                if (await run(() => api("PATCH", "/users/@me", { current_password: current, new_password: next }))) {
                  setCurrent("");
                  setNext("");
                  setSaved("Password changed");
                }
              }}
            >
              Change password
            </button>
            <h4>Signed-in devices</h4>
            {sessions.map((s) => (
              <div key={s.id} className="row between session-row">
                <div>
                  <div>{s.user_agent || "Unknown device"}</div>
                  <div className="muted small">
                    Last active {formatStamp(s.last_used)} {s.current && "· this device"}
                  </div>
                </div>
                {!s.current && (
                  <button
                    className="danger-link"
                    onClick={() => run(async () => {
                      await api("DELETE", `/users/@me/sessions/${s.id}`);
                      setSessions((all) => all.filter((x) => x.id !== s.id));
                    })}
                  >
                    Sign out
                  </button>
                )}
              </div>
            ))}
          </>
        )}
        {error && <div className="error">{error}</div>}
        {saved && !error && <div className="success">{saved}</div>}
      </div>
    </div>
  );
}

function Admin() {
  const [users, setUsers] = useState<any[]>([]);
  const [invites, setInvites] = useState<any[]>([]);
  const me = useStore((s) => s.me);
  const { error, run } = useAction();
  const load = () =>
    run(async () => {
      setUsers(await api("GET", "/admin/users"));
      setInvites(await api("GET", "/admin/invites"));
    });
  useEffect(() => {
    load();
  }, []);
  return (
    <div className="stack">
      <h4>Account invites</h4>
      <p className="muted small">
        A one-time code that lets someone create an account on this server without joining a particular space. (A space invite link also lets people sign up.)
      </p>
      <button className="primary" onClick={() => run(async () => { await api("POST", "/admin/invites"); await load(); })}>
        Create account invite
      </button>
      {invites.slice(0, 10).map((i) => (
        <div key={i.code} className="row between">
          <code>{inviteLink(i.code, serverBase())}</code>
          <span className="muted small">{i.used_by ? "used" : "unused"}</span>
        </div>
      ))}
      <h4>Users ({users.length})</h4>
      <div className="table">
        {users.map((u) => (
          <div key={u.id} className="row between table-row">
            <div>
              <strong>{u.display_name}</strong> <span className="muted">@{u.username}</span>
              <div className="muted small">
                {u.instance_role} · joined {formatStamp(u.created_at)} {u.disabled && "· disabled"}
              </div>
            </div>
            {u.instance_role !== "owner" && u.id !== me?.id && (
              <div className="row">
                {me?.instance_role === "owner" && (
                  <button onClick={() => run(async () => { await api("PATCH", `/admin/users/${u.id}`, { instance_role: u.instance_role === "admin" ? "user" : "admin" }); await load(); })}>
                    {u.instance_role === "admin" ? "Remove admin" : "Make admin"}
                  </button>
                )}
                <button className={u.disabled ? "" : "danger"} onClick={() => run(async () => { await api("PATCH", `/admin/users/${u.id}`, { disabled: !u.disabled }); await load(); })}>
                  {u.disabled ? "Enable" : "Disable"}
                </button>
              </div>
            )}
          </div>
        ))}
      </div>
      {error && <div className="error">{error}</div>}
    </div>
  );
}

export function Modals() {
  const modal = useStore((s) => s.modal);
  const spaces = useStore((s) => s.spaces);
  const openModal = useStore((s) => s.openModal);
  if (!modal) return null;
  const close = () => openModal(null);
  const space = "spaceId" in modal ? spaces[modal.spaceId] : undefined;
  if ("spaceId" in modal && !space) return null;

  switch (modal.kind) {
    case "add-space":
      return (
        <ModalShell title="Add a space" onClose={close}>
          <AddSpace close={close} />
        </ModalShell>
      );
    case "invite":
      return (
        <ModalShell title={`Invite friends to ${space!.name}`} onClose={close}>
          <InviteModal space={space!} />
        </ModalShell>
      );
    case "create-channel":
      return (
        <ModalShell title="Create channel" onClose={close}>
          <CreateChannel space={space!} categoryId={modal.categoryId} close={close} />
        </ModalShell>
      );
    case "create-category":
      return (
        <ModalShell title="Categories" onClose={close}>
          <CreateCategory space={space!} close={close} />
        </ModalShell>
      );
    case "channel-settings": {
      const ch = space!.channels.find((c) => c.id === modal.channelId);
      if (!ch) return null;
      return (
        <ModalShell title={`Edit ${ch.kind === "voice" ? "" : "#"}${ch.name}`} onClose={close}>
          <ChannelSettings space={space!} channel={ch} close={close} />
        </ModalShell>
      );
    }
    case "profile":
      return (
        <ModalShell title="Profile" onClose={close}>
          <Profile space={space!} userId={modal.userId} close={close} />
        </ModalShell>
      );
    case "space-settings":
      return (
        <ModalShell title={`${space!.name} settings`} onClose={close} wide>
          <SpaceSettings space={space!} initialTab={modal.tab} close={close} />
        </ModalShell>
      );
    case "user-settings":
      return (
        <ModalShell title="User settings" onClose={close} wide>
          <UserSettings close={close} />
        </ModalShell>
      );
    case "admin":
      return (
        <ModalShell title="Server administration" onClose={close} wide>
          <Admin />
        </ModalShell>
      );
  }
}

