import { useEffect, useState } from "react";
import { api, getToken, needsServerChoice, setToken } from "./api";
import { AuthScreen, Logo } from "./components/AuthScreen";
import { ChatView } from "./components/ChatView";
import { ChannelList, MemberList, SpaceRail, UserPanel } from "./components/Layout";
import { Modals } from "./components/Modals";
import { VoiceView } from "./components/Voice";
import { connectGateway, disconnectGateway } from "./gateway";
import { useStore } from "./store";
import type { Instance, Space } from "./types";

function readInviteFromUrl(): string | null {
  const m = location.pathname.match(/^\/invite\/([A-Za-z0-9]+)/);
  return m ? m[1] : null;
}

function Home() {
  const openModal = useStore((s) => s.openModal);
  return (
    <main className="chat empty-state">
      <Logo />
      <h2>You're not in any spaces yet</h2>
      <p className="muted">Create a space for your friends or community, or join one with an invite link.</p>
      <button className="primary" onClick={() => openModal({ kind: "add-space" })}>
        Create or join a space
      </button>
    </main>
  );
}

function SpaceView({ space }: { space: Space }) {
  const activeId = useStore((s) => s.activeChannel[space.id]);
  const selectChannel = useStore((s) => s.selectChannel);
  const [showMembers, setShowMembers] = useState(() => window.innerWidth > 1100);
  const textChannels = space.channels.filter((c) => c.kind !== "voice");
  const channel = space.channels.find((c) => c.id === activeId) ?? textChannels[0];

  useEffect(() => {
    if (channel && channel.id !== activeId) selectChannel(space.id, channel.id);
  }, [channel?.id, activeId, space.id, selectChannel]);

  return (
    <>
      <ChannelList space={space} />
      {channel ? (
        channel.kind === "voice" ? (
          <VoiceView channel={channel} space={space} />
        ) : (
          <ChatView key={channel.id} channel={channel} space={space} />
        )
      ) : (
        <main className="chat empty-state">
          <p className="muted">This space has no channels you can see.</p>
        </main>
      )}
      <button className="member-toggle icon-btn" title="Toggle member list" onClick={() => setShowMembers(!showMembers)}>
        👥
      </button>
      {showMembers && <MemberList space={space} />}
    </>
  );
}

export function App() {
  const me = useStore((s) => s.me);
  const instance = useStore((s) => s.instance);
  const setInstance = useStore((s) => s.setInstance);
  const spaces = useStore((s) => s.spaces);
  const activeSpace = useStore((s) => s.activeSpace);
  const connection = useStore((s) => s.connection);
  const toast = useStore((s) => s.toast);
  const [booting, setBooting] = useState(true);
  const [invite, setInvite] = useState<string | null>(readInviteFromUrl);
  const [token, setTok] = useState<string | null>(getToken);

  useEffect(() => {
    if (needsServerChoice()) {
      setBooting(false);
      return;
    }
    api<Instance>("GET", "/instance")
      .then(setInstance)
      .catch(() => {})
      .finally(() => setBooting(false));
  }, [setInstance]);

  useEffect(() => {
    if (!token) return;
    connectGateway(token);
    return () => disconnectGateway();
  }, [token]);

  // Logged-in user opened an invite link: join and clean the URL.
  useEffect(() => {
    if (!token || !invite || connection !== "ready") return;
    api<Space>("POST", `/invites/${invite}`)
      .then((sp) => {
        useStore.getState().handleEvent({ t: "SPACE_UPSERT", d: sp });
        useStore.getState().selectSpace(sp.id);
      })
      .catch((e) => useStore.getState().showToast(e.message))
      .finally(() => {
        setInvite(null);
        history.replaceState(null, "", "/");
      });
  }, [token, invite, connection]);

  useEffect(() => {
    const onUnauthorized = () => {
      disconnectGateway();
      setToken(null);
      setTok(null);
      useStore.getState().reset();
    };
    window.addEventListener("mosaic:unauthorized", onUnauthorized);
    return () => window.removeEventListener("mosaic:unauthorized", onUnauthorized);
  }, []);

  // Logging out from settings clears `me`; drop the token too.
  useEffect(() => {
    if (!me && token && !getToken()) setTok(null);
  }, [me, token]);

  if (booting) return <div className="boot"><Logo /></div>;

  if (!token || !instance) {
    return (
      <AuthScreen
        invite={invite}
        onAuthed={(t) => {
          setTok(t);
          if (invite) {
            setInvite(null);
            history.replaceState(null, "", "/");
          }
        }}
      />
    );
  }

  if (connection !== "ready" && Object.keys(spaces).length === 0) {
    return (
      <div className="boot">
        <Logo />
        <p className="muted">{connection === "offline" ? "Can't reach the server, retrying…" : "Connecting…"}</p>
      </div>
    );
  }

  const space = activeSpace ? spaces[activeSpace] : undefined;

  return (
    <div className="app">
      {connection !== "ready" && <div className="conn-banner">Reconnecting to {instance.name}…</div>}
      <div className="shell">
        <SpaceRail />
        {space ? <SpaceView key={space.id} space={space} /> : (
          <>
            <div className="channel-list"><div className="channels-scroll" /><UserPanel /></div>
            <Home />
          </>
        )}
      </div>
      <Modals />
      {toast && <div className="toast">{toast}</div>}
    </div>
  );
}
