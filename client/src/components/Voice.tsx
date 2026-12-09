import { useEffect, useRef, useState } from "react";
import { api, desktop } from "../api";
import { has, P } from "../perms";
import { useStore } from "../store";
import type { Channel, Space, VoiceStateT } from "../types";
import { memberName } from "../util";
import { engine, globalPtt, updateSettings, useVoice, type VoiceSettings } from "../voice";
import { Avatar } from "./Avatar";
import { Ellipsis, HeadphoneOff, Headphones, Maximize2, Mic, MicOff, MonitorUp, PhoneOff, Video as VideoIcon, Volume2, X } from "./icons";
import { MembersButton } from "./Layout";

// ---------------------------------------------------------------- small parts

function Video({ stream, mirror, contain }: { stream: MediaStream; mirror?: boolean; contain?: boolean }) {
  const ref = useRef<HTMLVideoElement>(null);
  useEffect(() => {
    if (ref.current && ref.current.srcObject !== stream) ref.current.srcObject = stream;
  }, [stream]);
  return <video ref={ref} autoPlay playsInline muted className={"tile-video" + (mirror ? " mirror" : "") + (contain ? " contain" : "")} />;
}

export function StateIcons({ v }: { v: VoiceStateT }) {
  return (
    <span className="voice-icons">
      {v.screen && <span className="live-badge">LIVE</span>}
      {v.camera && (
        <span title="Camera on">
          <VideoIcon size={14} />
        </span>
      )}
      {v.server_mute && (
        <span title="Muted by a moderator" className="danger-icon">
          <MicOff size={14} />
        </span>
      )}
      {v.self_deaf ? (
        <span title="Deafened" className="danger-icon">
          <HeadphoneOff size={14} />
        </span>
      ) : v.self_mute && !v.server_mute ? (
        <span title="Muted" className="danger-icon">
          <MicOff size={14} />
        </span>
      ) : null}
    </span>
  );
}

/** Participants listed under a voice channel in the sidebar. */
export function VoiceChannelMembers({ channel, space }: { channel: Channel; space: Space }) {
  const speaking = useVoice((s) => s.speaking);
  const states = space.voice_states.filter((v) => v.channel_id === channel.id);
  if (!states.length) return null;
  return (
    <div className="voice-members">
      {states.map((v) => {
        const m = space.members.find((x) => x.user.id === v.user_id);
        if (!m) return null;
        return (
          <div key={v.user_id} className={"voice-member" + (v.connected ? "" : " pending")}>
            <span className={"speak-ring" + (speaking[v.user_id] ? " on" : "")}>
              <Avatar user={m.user} size={22} />
            </span>
            <span className="voice-member-name">{memberName(m)}</span>
            <StateIcons v={v} />
          </div>
        );
      })}
    </div>
  );
}

// ---------------------------------------------------------------- tile menu

function TileMenu({ space, userId, onClose }: { space: Space; userId: string; onClose: () => void }) {
  const me = useStore((s) => s.me);
  const volume = useVoice((s) => s.settings.userVolumes[userId] ?? 100);
  const v = space.voice_states.find((x) => x.user_id === userId);
  const ref = useRef<HTMLDivElement>(null);
  const showToast = useStore((s) => s.showToast);
  useEffect(() => {
    const close = (e: MouseEvent) => ref.current && !ref.current.contains(e.target as Node) && onClose();
    setTimeout(() => document.addEventListener("mousedown", close));
    return () => document.removeEventListener("mousedown", close);
  }, [onClose]);
  const canMod = has(space.my_permissions, P.MUTE_MEMBERS);
  const run = (fn: () => Promise<unknown>) => fn().catch((e) => showToast(e.message));
  return (
    <div className="tile-menu" ref={ref} onClick={(e) => e.stopPropagation()}>
      {userId !== me?.id && (
        <label>
          User volume · {volume}%
          <input type="range" min={0} max={200} step={5} value={volume} onChange={(e) => engine.setUserVolume(userId, Number(e.target.value))} />
        </label>
      )}
      {canMod && v && (
        <>
          <button onClick={() => run(() => api("PATCH", `/spaces/${space.id}/voice/${userId}`, { server_mute: !v.server_mute }))}>
            {v.server_mute ? "Server unmute" : "Server mute"}
          </button>
          {userId !== me?.id && (
            <button className="danger-text" onClick={() => run(() => api("DELETE", `/spaces/${space.id}/voice/${userId}`))}>
              Disconnect from voice
            </button>
          )}
        </>
      )}
    </div>
  );
}

// ---------------------------------------------------------------- call view

type Tile = { key: string; userId: string; kind: "user" | "screen"; stream?: MediaStream; local?: boolean };

export function VoiceView({ channel, space }: { channel: Channel; space: Space }) {
  const me = useStore((s) => s.me)!;
  const voice = useVoice();
  const [focus, setFocus] = useState<string | null>(null);
  const [menu, setMenu] = useState<string | null>(null);
  const inThis = voice.channelId === channel.id;
  const states = space.voice_states.filter((v) => v.channel_id === channel.id);
  const canConnect = has(space.my_permissions, P.CONNECT);
  const full = channel.user_limit > 0 && states.length >= channel.user_limit && !states.some((s) => s.user_id === me.id);

  const tiles: Tile[] = [];
  for (const v of states) {
    const local = v.user_id === me.id;
    const remote = voice.remote[v.user_id];
    const cam = local ? voice.camera ?? undefined : v.camera && remote?.camLive ? remote.cam : undefined;
    tiles.push({ key: `u${v.user_id}`, userId: v.user_id, kind: "user", stream: inThis ? cam : undefined, local });
    if (v.screen) {
      const scr = local ? voice.screen ?? undefined : remote?.screenLive ? remote.screen : undefined;
      tiles.push({ key: `s${v.user_id}`, userId: v.user_id, kind: "screen", stream: inThis ? scr : undefined, local });
    }
  }
  const focused = focus ? tiles.find((t) => t.key === focus) : undefined;
  const others = focused ? tiles.filter((t) => t !== focused) : tiles;

  const renderTile = (t: Tile, big = false) => {
    const m = space.members.find((x) => x.user.id === t.userId);
    const v = states.find((s) => s.user_id === t.userId);
    if (!m || !v) return null;
    const name = memberName(m);
    return (
      <div
        key={t.key}
        className={"tile" + (big ? " big" : "") + (t.kind === "screen" ? " screen" : "") + (voice.speaking[t.userId] && t.kind === "user" ? " speaking" : "")}
        onClick={() => setFocus(focus === t.key ? null : t.key)}
        onContextMenu={(e) => {
          e.preventDefault();
          setMenu(t.key);
        }}
      >
        {t.stream ? (
          <Video stream={t.stream} mirror={t.local && t.kind === "user"} contain={t.kind === "screen"} />
        ) : t.kind === "screen" ? (
          <div className="tile-placeholder muted">{inThis ? "Starting stream…" : "Join to watch"}</div>
        ) : (
          <div className="tile-avatar">
            <Avatar user={m.user} size={big ? 112 : 72} />
          </div>
        )}
        <div className="tile-label">
          {t.kind === "screen" ? `${name}'s screen` : name}
          {t.kind === "user" && <StateIcons v={{ ...v, screen: false, camera: false }} />}
        </div>
        {t.stream && (
          <button
            className="tile-fullscreen icon-btn"
            title="Fullscreen"
            onClick={(e) => {
              e.stopPropagation();
              (e.currentTarget.parentElement as HTMLElement).requestFullscreen?.();
            }}
          >
            <Maximize2 size={16} />
          </button>
        )}
        <button
          className="tile-more icon-btn"
          title="Options"
          onClick={(e) => {
            e.stopPropagation();
            setMenu(menu === t.key ? null : t.key);
          }}
        >
          <Ellipsis size={18} />
        </button>
        {menu === t.key && <TileMenu space={space} userId={t.userId} onClose={() => setMenu(null)} />}
      </div>
    );
  };

  return (
    <main className="chat voice-view">
      <header className="chat-header">
        <Volume2 className="header-glyph" size={22} />
        <strong className="header-title">{channel.name}</strong>
        <span className="topic">
          {states.length} {states.length === 1 ? "person" : "people"}
          {channel.user_limit > 0 && ` / ${channel.user_limit}`} · {Math.round(channel.bitrate / 1000)} kbps Opus
        </span>
        <span className="grow" />
        <div className="header-actions">
          <MembersButton />
        </div>
      </header>
      <div className="stage">
        {states.length === 0 && !inThis && (
          <div className="empty-state stage-empty">
            <div className="intro-glyph"><Volume2 size={36} /></div>
            <h2>No one's here yet</h2>
          </div>
        )}
        {focused ? (
          <div className="spotlight">
            {renderTile(focused, true)}
            <div className="filmstrip">{others.map((t) => renderTile(t))}</div>
          </div>
        ) : (
          <div className={"tile-grid n" + Math.min(tiles.length, 9)}>{tiles.map((t) => renderTile(t))}</div>
        )}
      </div>
      <div className="call-bar">
        {inThis ? (
          <CallControls />
        ) : (
          <button
            className="primary join-btn"
            disabled={!canConnect || full}
            onClick={() => engine.join(space.id, channel.id)}
            title={!canConnect ? "You don't have permission to connect" : full ? "Channel is full" : undefined}
          >
            {full ? "Channel full" : "Join voice"}
          </button>
        )}
      </div>
    </main>
  );
}

/** Desktop app: choose which screen or window to share. */
function SourcePicker({ onPick, onClose }: { onPick: (id: string, fps: number) => void; onClose: () => void }) {
  const [sources, setSources] = useState<{ id: string; name: string; thumbnail: string }[] | null>(null);
  const [fps, setFps] = useState(30);
  useEffect(() => {
    desktop?.getSources().then(setSources).catch(() => setSources([]));
  }, []);
  return (
    <div className="modal-backdrop" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className="modal wide-ish">
        <header>
          <h3>Share your screen</h3>
          <button className="icon-btn" title="Close" onClick={onClose}><X size={20} /></button>
        </header>
        <div className="modal-body stack">
          <div className="row">
            <label className="check"><input type="radio" checked={fps === 30} onChange={() => setFps(30)} /> Clarity · 30 fps</label>
            <label className="check"><input type="radio" checked={fps === 60} onChange={() => setFps(60)} /> Smoothness · 60 fps</label>
          </div>
          {!sources && <div className="muted">Loading screens and windows…</div>}
          <div className="source-grid">
            {sources?.map((s) => (
              <button key={s.id} className="source" onClick={() => onPick(s.id, fps)}>
                <img src={s.thumbnail} alt="" />
                <span>{s.name}</span>
              </button>
            ))}
          </div>
          {desktop?.platform === "win32" && <p className="muted small">Your computer's audio is shared along with the screen.</p>}
        </div>
      </div>
    </div>
  );
}

function CallControls() {
  const v = useVoice();
  const [screenMenu, setScreenMenu] = useState(false);
  const [picker, setPicker] = useState(false);
  return (
    <div className="call-controls">
      <button className={"round" + (v.selfMute ? " off" : "")} title={v.selfMute ? "Unmute" : "Mute"} onClick={() => engine.setMute(!v.selfMute)}>
        {v.selfMute ? <MicOff size={22} /> : <Mic size={22} />}
      </button>
      <button className={"round" + (v.selfDeaf ? " off" : "")} title={v.selfDeaf ? "Undeafen" : "Deafen"} onClick={() => engine.setDeaf(!v.selfDeaf)}>
        {v.selfDeaf ? <HeadphoneOff size={22} /> : <Headphones size={22} />}
      </button>
      <button className={"round" + (v.camera ? " on" : "")} title={v.camera ? "Turn off camera" : "Turn on camera"} disabled={!v.canVideo} onClick={() => engine.toggleCamera()}>
        <VideoIcon size={22} />
      </button>
      <span className="screen-wrap">
        <button
          className={"round" + (v.screen ? " on" : "")}
          title={v.screen ? "Stop sharing" : "Share your screen"}
          disabled={!v.canVideo}
          onClick={() => (v.screen ? engine.toggleScreen() : desktop ? setPicker(true) : setScreenMenu(!screenMenu))}
        >
          <MonitorUp size={22} />
        </button>
        {screenMenu && (
          <div className="screen-menu">
            <button onClick={() => (setScreenMenu(false), engine.toggleScreen({ fps: 30 }))}>
              <strong>Clarity</strong> · 1080p 30fps, best for text
            </button>
            <button onClick={() => (setScreenMenu(false), engine.toggleScreen({ fps: 60 }))}>
              <strong>Smoothness</strong> · 1080p 60fps, best for games and video
            </button>
          </div>
        )}
      </span>
      {picker && (
        <SourcePicker
          onClose={() => setPicker(false)}
          onPick={(id, fps) => {
            setPicker(false);
            engine.toggleScreen({ sourceId: id, fps });
          }}
        />
      )}
      <button className="round leave" title="Disconnect" onClick={() => engine.leave()}>
        <PhoneOff size={22} />
      </button>
      {v.settings.mode === "ptt" && (
        <span className={"ptt-hint" + (v.pttActive ? " active" : "")}>Push to talk: {keyLabel(v.settings.pttKey)}</span>
      )}
    </div>
  );
}

/** Shown above the user panel while connected to voice anywhere. */
export function VoicePanel() {
  const v = useVoice();
  const spaces = useStore((s) => s.spaces);
  const selectChannel = useStore((s) => s.selectChannel);
  if (!v.channelId || !v.spaceId) return null;
  const space = spaces[v.spaceId];
  const channel = space?.channels.find((c) => c.id === v.channelId);
  return (
    <div className="voice-panel">
      <div className="voice-panel-info" onClick={() => space && channel && selectChannel(space.id, channel.id)}>
        <div className={"voice-status " + v.status}>{v.status === "connected" ? "Voice connected" : v.status === "connecting" ? "Connecting…" : "Voice"}</div>
        <div className="muted small">
          {channel?.name} / {space?.name}
        </div>
      </div>
      <button className={"icon-btn" + (v.camera ? " active" : "")} title="Camera" disabled={!v.canVideo} onClick={() => engine.toggleCamera()}>
        <VideoIcon size={18} />
      </button>
      <button className={"icon-btn" + (v.screen ? " active" : "")} title="Share screen" disabled={!v.canVideo} onClick={() => engine.toggleScreen()}>
        <MonitorUp size={18} />
      </button>
      <button className="icon-btn danger-text" title="Disconnect" onClick={() => engine.leave()}>
        <PhoneOff size={18} />
      </button>
    </div>
  );
}

/** Mute/deafen buttons for the user panel (work in and out of calls). */
export function MuteButtons() {
  const v = useVoice();
  return (
    <>
      <button className={"icon-btn" + (v.selfMute ? " off" : "")} title={v.selfMute ? "Unmute" : "Mute"} onClick={() => engine.setMute(!v.selfMute)}>
        {v.selfMute ? <MicOff size={18} /> : <Mic size={18} />}
      </button>
      <button className={"icon-btn" + (v.selfDeaf ? " off" : "")} title={v.selfDeaf ? "Undeafen" : "Deafen"} onClick={() => engine.setDeaf(!v.selfDeaf)}>
        {v.selfDeaf ? <HeadphoneOff size={18} /> : <Headphones size={18} />}
      </button>
    </>
  );
}

// ---------------------------------------------------------------- settings

export function keyLabel(code: string): string {
  return code.replace(/^Key/, "").replace(/^Digit/, "").replace("Backquote", "`").replace(/(Left|Right)$/, " ($1)");
}

function MicTest({ deviceId }: { deviceId: string }) {
  const [level, setLevel] = useState(0);
  const [on, setOn] = useState(false);
  useEffect(() => {
    if (!on) return;
    let stream: MediaStream | null = null;
    let ctx: AudioContext | null = null;
    let raf = 0;
    (async () => {
      stream = await navigator.mediaDevices.getUserMedia({ audio: deviceId ? { deviceId: { exact: deviceId } } : true });
      ctx = new AudioContext();
      const an = ctx.createAnalyser();
      ctx.createMediaStreamSource(stream).connect(an);
      const buf = new Float32Array(512);
      const tick = () => {
        an.getFloatTimeDomainData(buf);
        let sum = 0;
        for (const x of buf) sum += x * x;
        setLevel(Math.min(1, Math.sqrt(sum / buf.length) * 8));
        raf = requestAnimationFrame(tick);
      };
      tick();
    })().catch(() => setOn(false));
    return () => {
      cancelAnimationFrame(raf);
      stream?.getTracks().forEach((t) => t.stop());
      ctx?.close();
    };
  }, [on, deviceId]);
  return (
    <div className="row">
      <button onClick={() => setOn(!on)}>{on ? "Stop test" : "Test microphone"}</button>
      <div className="meter">
        <i style={{ width: `${level * 100}%` }} />
      </div>
    </div>
  );
}

export function VoiceSettingsTab() {
  const s = useVoice((x) => x.settings);
  const [devices, setDevices] = useState<MediaDeviceInfo[]>([]);
  const [capturing, setCapturing] = useState(false);

  useEffect(() => {
    const load = () => navigator.mediaDevices?.enumerateDevices().then(setDevices).catch(() => {});
    load();
    navigator.mediaDevices?.addEventListener("devicechange", load);
    return () => navigator.mediaDevices?.removeEventListener("devicechange", load);
  }, []);

  useEffect(() => {
    if (!capturing) return;
    const k = (e: KeyboardEvent) => {
      e.preventDefault();
      updateSettings({ pttKey: e.code });
      setCapturing(false);
    };
    window.addEventListener("keydown", k, { once: true });
    return () => window.removeEventListener("keydown", k);
  }, [capturing]);

  const inputs = devices.filter((d) => d.kind === "audioinput");
  const outputs = devices.filter((d) => d.kind === "audiooutput");
  const toggle = (key: keyof VoiceSettings, label: string, desc: string, disabled = false) => (
    <label className="perm-row">
      <span>
        <strong>{label}</strong>
        <div className="muted small">{desc}</div>
      </span>
      <input type="checkbox" className="toggle" disabled={disabled} checked={!!s[key]} onChange={(e) => updateSettings({ [key]: e.target.checked } as Partial<VoiceSettings>)} />
    </label>
  );

  return (
    <div className="stack">
      <div className="row">
        <label className="grow">
          Input device
          <select value={s.inputDeviceId} onChange={(e) => updateSettings({ inputDeviceId: e.target.value })}>
            <option value="">Default</option>
            {inputs.map((d) => (
              <option key={d.deviceId} value={d.deviceId}>
                {d.label || "Microphone"}
              </option>
            ))}
          </select>
        </label>
        <label className="grow">
          Output device
          <select value={s.outputDeviceId} onChange={(e) => updateSettings({ outputDeviceId: e.target.value })}>
            <option value="">Default</option>
            {outputs.map((d) => (
              <option key={d.deviceId} value={d.deviceId}>
                {d.label || "Speaker"}
              </option>
            ))}
          </select>
        </label>
      </div>
      {inputs.length > 0 && !inputs[0].label && <p className="muted small">Device names appear after you allow microphone access once.</p>}
      <MicTest deviceId={s.inputDeviceId} />

      <h4>Input mode</h4>
      <div className="row">
        <label className="check">
          <input type="radio" checked={s.mode === "vad"} onChange={() => updateSettings({ mode: "vad" })} /> Voice activity
        </label>
        <label className="check">
          <input type="radio" checked={s.mode === "ptt"} onChange={() => updateSettings({ mode: "ptt" })} /> Push to talk
        </label>
      </div>
      {s.mode === "ptt" && (
        <div className="row">
          <span>Shortcut:</span>
          <button onClick={() => setCapturing(true)}>{capturing ? "Press any key…" : keyLabel(s.pttKey)}</button>
          <span className="muted small">
            {!desktop
              ? "Works while this tab is focused. The desktop app makes it work everywhere."
              : globalPtt.ok
                ? "Works even when Mosaic isn't focused."
                : globalPtt.reason || "Works while Mosaic is focused."}
          </span>
        </div>
      )}

      <h4>Audio processing</h4>
      {toggle("musicMode", "Music mode", "Turns off all processing and sends stereo at 256 kbps or more. Use for instruments or playing audio.")}
      {toggle("noiseSuppression", "Noise suppression", "Filters keyboard, fans and background noise.", s.musicMode)}
      {toggle("echoCancellation", "Echo cancellation", "Stops others hearing themselves through your speakers.", s.musicMode)}
      {toggle("autoGain", "Automatic gain control", "Keeps your volume level steady.", s.musicMode)}
    </div>
  );
}
