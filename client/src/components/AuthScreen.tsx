import { useEffect, useState } from "react";
import { api, isInsecureRemote, needsServerChoice, serverBase, setServerBase, setToken } from "../api";
import { useStore } from "../store";
import type { Instance, User } from "../types";
import { SpaceIcon } from "./Avatar";
import { useAction } from "./Modals";

interface InvitePreview {
  code: string;
  space: { id: string; name: string; icon_url: string | null; member_count: number };
}

export function AuthScreen({ invite, onAuthed }: { invite: string | null; onAuthed: (token: string) => void }) {
  const instance = useStore((s) => s.instance);
  const setInstance = useStore((s) => s.setInstance);
  const [mode, setMode] = useState<"login" | "register">(instance?.needs_setup || invite ? "register" : "login");
  const [username, setUsername] = useState("");
  const [displayName, setDisplayName] = useState("");
  const [password, setPassword] = useState("");
  const [inviteCode, setInviteCode] = useState(invite ?? "");
  const [preview, setPreview] = useState<InvitePreview | null>(null);
  const [server, setServer] = useState(serverBase());
  const [editServer, setEditServer] = useState(needsServerChoice());
  const { busy, error, run, setError } = useAction();

  useEffect(() => {
    if (!invite) return;
    api<InvitePreview>("GET", `/invites/${invite}`)
      .then(setPreview)
      .catch(() => setError("This invite link is invalid or has expired."));
  }, [invite]);

  const connectServer = (e: React.FormEvent) => {
    e.preventDefault();
    setServerBase(server);
    run(async () => {
      const info = await api<Instance>("GET", "/instance");
      setInstance(info);
      setEditServer(false);
      if (info.needs_setup) setMode("register");
    });
  };

  const submit = (e: React.FormEvent) => {
    e.preventDefault();
    run(async () => {
      const body =
        mode === "login"
          ? { username, password }
          : { username, password, display_name: displayName || undefined, invite: inviteCode || undefined };
      const r = await api<{ token: string; user: User }>("POST", mode === "login" ? "/auth/login" : "/auth/register", body);
      setToken(r.token);
      useStore.getState().setMe(r.user);
      if (mode === "login" && invite) {
        await api("POST", `/invites/${invite}`).catch(() => {});
      }
      onAuthed(r.token);
    });
  };

  if (editServer || !instance) {
    return (
      <div className="auth-screen">
        <form className="auth-card" onSubmit={connectServer}>
          <Logo />
          <h1>Connect to a server</h1>
          <p className="muted">Enter the address of the Mosaic server you want to join, for example https://chat.example.com</p>
          <input autoFocus placeholder="https://" value={server} onChange={(e) => setServer(e.target.value)} />
          {server && isInsecureRemote(server) && (
            <p className="error small">This address isn't HTTPS. Your password and messages would travel unencrypted, and voice won't work. Ask the server owner for an https:// address.</p>
          )}
          {error && <div className="error">{error}</div>}
          <button className="primary" disabled={busy || !server.trim()}>
            {busy ? "Connecting…" : "Connect"}
          </button>
        </form>
      </div>
    );
  }

  const closedSignup = mode === "register" && !instance.needs_setup && instance.registration === "closed";
  const needsInvite = mode === "register" && !instance.needs_setup && instance.registration === "invite";

  return (
    <div className="auth-screen">
      <form className="auth-card" onSubmit={submit}>
        <Logo />
        {preview ? (
          <div className="invite-preview">
            <SpaceIcon name={preview.space.name} url={preview.space.icon_url} id={preview.space.id} size={64} />
            <div className="muted">You've been invited to join</div>
            <h1>{preview.space.name}</h1>
            <div className="muted small">{preview.space.member_count} members</div>
          </div>
        ) : (
          <>
            <h1>{instance.needs_setup ? "Set up your server" : mode === "login" ? "Welcome back" : "Create an account"}</h1>
            <p className="muted">
              {instance.needs_setup
                ? "No one has signed up yet. The first account becomes the server owner."
                : `on ${instance.name}`}
            </p>
          </>
        )}
        {isInsecureRemote(serverBase()) && (
          <p className="error small">Warning: this server isn't using HTTPS, so your password would be sent unencrypted.</p>
        )}
        {closedSignup ? (
          <p className="error">Sign-ups are closed on this server. Ask an admin for an account.</p>
        ) : (
          <>
            <label>
              Username
              <input autoFocus value={username} onChange={(e) => setUsername(e.target.value)} autoComplete="username" maxLength={32} />
            </label>
            {mode === "register" && (
              <label>
                Display name <span className="muted small">(optional)</span>
                <input value={displayName} onChange={(e) => setDisplayName(e.target.value)} maxLength={32} />
              </label>
            )}
            <label>
              Password
              <input
                type="password"
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                autoComplete={mode === "login" ? "current-password" : "new-password"}
              />
            </label>
            {needsInvite && !invite && (
              <label>
                Invite code
                <input value={inviteCode} onChange={(e) => setInviteCode(e.target.value)} placeholder="Required on this server" />
              </label>
            )}
            {error && <div className="error">{error}</div>}
            <button className="primary" disabled={busy || !username || password.length < (mode === "register" ? 8 : 1)}>
              {busy ? "…" : mode === "login" ? (invite ? "Log in and join" : "Log in") : invite ? "Create account and join" : "Create account"}
            </button>
          </>
        )}
        {!instance.needs_setup && (
          <div className="muted small center">
            {mode === "login" ? (
              <>
                Need an account? <a onClick={() => setMode("register")}>Register</a>
              </>
            ) : (
              <>
                Already have an account? <a onClick={() => setMode("login")}>Log in</a>
              </>
            )}
          </div>
        )}
        <div className="muted small center">
          {instance.name} · <a onClick={() => setEditServer(true)}>change server</a>
        </div>
      </form>
    </div>
  );
}

export function Logo() {
  return (
    <div className="logo">
      <img src="/favicon.svg" alt="" width={40} height={40} />
      <span>Mosaic</span>
    </div>
  );
}
