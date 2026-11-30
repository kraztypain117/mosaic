// Voice & video engine. One RTCPeerConnection to the server's SFU per call.
//
// The connection is created with four fixed send slots (the server relies on this
// order): 0 mic (audio), 1 camera (video), 2 screen (video), 3 screen audio.
// Turning the camera/screen on or off is a replaceTrack, never a renegotiation.
// The server renegotiates over the "signal" data channel as people join/leave;
// remote stream ids look like "mic-<userId>", "cam-<userId>", "screen-<userId>".

import { create } from "zustand";
import { api, desktop } from "./api";
import { useStore } from "./store";

export type InputMode = "vad" | "ptt";

export interface VoiceSettings {
  inputDeviceId: string;
  outputDeviceId: string;
  mode: InputMode;
  pttKey: string; // KeyboardEvent.code
  noiseSuppression: boolean;
  echoCancellation: boolean;
  autoGain: boolean;
  musicMode: boolean;
  userVolumes: Record<string, number>; // percent, 0-200
}

const SETTINGS_KEY = "mosaic.voiceSettings";
const defaults: VoiceSettings = {
  inputDeviceId: "",
  outputDeviceId: "",
  mode: "vad",
  pttKey: "Backquote",
  noiseSuppression: true,
  echoCancellation: true,
  autoGain: true,
  musicMode: false,
  userVolumes: {},
};

function loadSettings(): VoiceSettings {
  try {
    return { ...defaults, ...JSON.parse(localStorage.getItem(SETTINGS_KEY) || "{}") };
  } catch {
    return defaults;
  }
}

export interface RemoteMedia {
  cam?: MediaStream;
  screen?: MediaStream;
  camLive?: boolean;
  screenLive?: boolean;
}

interface VoiceUI {
  channelId: string | null;
  spaceId: string | null;
  status: "idle" | "connecting" | "connected" | "failed";
  selfMute: boolean;
  selfDeaf: boolean;
  camera: MediaStream | null;
  screen: MediaStream | null;
  pttActive: boolean;
  speaking: Record<string, boolean>;
  remote: Record<string, RemoteMedia>;
  settings: VoiceSettings;
  canSpeak: boolean;
  canVideo: boolean;
}

export const useVoice = create<VoiceUI>(() => ({
  channelId: null,
  spaceId: null,
  status: "idle",
  selfMute: false,
  selfDeaf: false,
  camera: null,
  screen: null,
  pttActive: false,
  speaking: {},
  remote: {},
  settings: loadSettings(),
  canSpeak: true,
  canVideo: true,
}));

export function updateSettings(patch: Partial<VoiceSettings>) {
  const settings = { ...useVoice.getState().settings, ...patch };
  localStorage.setItem(SETTINGS_KEY, JSON.stringify(settings));
  useVoice.setState({ settings });
  engine.applySettings(patch);
  if ("mode" in patch || "pttKey" in patch) syncGlobalPtt();
}

/** Desktop app: register the push-to-talk key as a system-wide shortcut. */
export const globalPtt = { ok: false, reason: "" };
async function syncGlobalPtt() {
  if (!desktop) return;
  const s = useVoice.getState().settings;
  const r = await desktop.setPushToTalkKey(s.mode === "ptt" ? s.pttKey : null);
  globalPtt.ok = r.ok && s.mode === "ptt";
  globalPtt.reason = r.reason ?? "";
}

interface RemoteAudio {
  userId: string;
  source: "mic" | "screenaudio";
  el: HTMLAudioElement;
  node: MediaStreamAudioSourceNode;
  gain: GainNode;
  analyser: AnalyserNode;
}

const SPEAK_THRESHOLD = 0.012;

class VoiceEngine {
  private pc: RTCPeerConnection | null = null;
  private dc: RTCDataChannel | null = null;
  private ctx: AudioContext | null = null;
  private mic: MediaStream | null = null;
  private micAnalyser: AnalyserNode | null = null;
  private senders: RTCRtpSender[] = [];
  private audios: RemoteAudio[] = [];
  private bitrate = 96000;
  private signalQueue: Promise<unknown> = Promise.resolve();
  private meterTimer: number | undefined;
  private pttDown = false;

  constructor() {
    window.addEventListener("keydown", (e) => this.onKey(e, true));
    window.addEventListener("keyup", (e) => this.onKey(e, false));
    window.addEventListener("blur", () => this.pttDown && this.setPtt(false));
  }

  get active() {
    return this.pc !== null;
  }

  // ---- joining & leaving ----------------------------------------------------

  async join(spaceId: string, channelId: string) {
    if (useVoice.getState().channelId === channelId && this.pc) return;
    await this.leave(false);
    const toast = useStore.getState().showToast;
    // Create the AudioContext inside the click handler's task so autoplay is allowed.
    this.ctx = new AudioContext({ latencyHint: "interactive", sampleRate: 48000 });
    this.applyOutputDevice();
    useVoice.setState({ channelId, spaceId, status: "connecting", speaking: {}, remote: {} });

    try {
      this.mic = await this.openMic();
    } catch (e: any) {
      toast(`Microphone unavailable (${e?.name ?? e}). You joined listen-only.`);
      this.mic = null;
    }

    const pc = new RTCPeerConnection({ bundlePolicy: "max-bundle" });
    this.pc = pc;
    const micTrack = this.mic?.getAudioTracks()[0];
    this.senders = [
      pc.addTransceiver(micTrack ?? "audio", { direction: "sendonly" }).sender,
      pc.addTransceiver("video", { direction: "sendonly" }).sender,
      pc.addTransceiver("video", { direction: "sendonly" }).sender,
      pc.addTransceiver("audio", { direction: "sendonly" }).sender,
    ];
    this.dc = pc.createDataChannel("signal");
    this.dc.onmessage = (m) => {
      this.signalQueue = this.signalQueue.then(() => this.onSignal(String(m.data))).catch((e) => console.warn("voice signal", e));
    };
    pc.ontrack = (e) => this.onTrack(e.track, e.streams[0]?.id);
    pc.onconnectionstatechange = () => {
      if (this.pc !== pc) return;
      if (pc.connectionState === "connected") useVoice.setState({ status: "connected" });
      if (pc.connectionState === "failed") {
        toast("Lost the voice connection. The server's UDP media port may be blocked.");
        this.leave();
      }
    };

    try {
      const offer = await pc.createOffer();
      await pc.setLocalDescription(offer);
      await waitForIce(pc, 1500);
      const { selfMute, selfDeaf } = useVoice.getState();
      const r = await api<{ answer: RTCSessionDescriptionInit; bitrate: number; can_speak: boolean; can_video: boolean }>(
        "POST",
        `/channels/${channelId}/voice`,
        { offer: pc.localDescription, self_mute: selfMute, self_deaf: selfDeaf },
      );
      if (this.pc !== pc) return; // left while waiting
      this.bitrate = r.bitrate;
      useVoice.setState({ canSpeak: r.can_speak, canVideo: r.can_video });
      await pc.setRemoteDescription({ type: "answer", sdp: tuneOpus(r.answer.sdp!, this.bitrate, useVoice.getState().settings.musicMode) });
      await this.applySendBitrates();
      this.updateMicEnabled();
      this.startMeters();
    } catch (e: any) {
      toast(e.message || "Couldn't join voice");
      await this.leave(false);
    }
  }

  async leave(notifyServer = true) {
    const was = this.pc;
    this.pc = null;
    window.clearInterval(this.meterTimer);
    this.dc?.close();
    was?.close();
    this.dc = null;
    for (const s of [this.mic, useVoice.getState().camera, useVoice.getState().screen]) s?.getTracks().forEach((t) => t.stop());
    for (const a of this.audios) {
      a.el.srcObject = null;
      a.node.disconnect();
    }
    this.audios = [];
    this.mic = null;
    this.micAnalyser = null;
    await this.ctx?.close().catch(() => {});
    this.ctx = null;
    useVoice.setState({ channelId: null, spaceId: null, status: "idle", camera: null, screen: null, speaking: {}, remote: {} });
    if (was && notifyServer) await api("DELETE", "/voice/@me").catch(() => {});
  }

  /** The server removed us (kicked, channel deleted, …): clean up locally. */
  serverDisconnected() {
    if (this.pc) this.leave(false);
  }

  // ---- signaling -------------------------------------------------------------

  private async onSignal(json: string) {
    const pc = this.pc;
    if (!pc) return;
    const msg = JSON.parse(json);
    if (msg.type === "offer") {
      const music = useVoice.getState().settings.musicMode;
      await pc.setRemoteDescription({ type: "offer", sdp: tuneOpus(msg.sdp, this.bitrate, music) });
      const answer = await pc.createAnswer();
      await pc.setLocalDescription(answer);
      this.dc?.send(JSON.stringify(pc.localDescription));
    }
  }

  private onTrack(track: MediaStreamTrack, streamId?: string) {
    const [source, userId] = splitTrackId(streamId || track.id);
    if (!userId) return;
    if (track.kind === "audio" && (source === "mic" || source === "screenaudio") && this.ctx) {
      // Chrome only feeds remote WebRTC audio into WebAudio if it's also attached to a media element.
      const stream = new MediaStream([track]);
      const el = new Audio();
      el.muted = true;
      el.srcObject = stream;
      el.play().catch(() => {});
      const node = this.ctx.createMediaStreamSource(stream);
      const gain = this.ctx.createGain();
      const analyser = this.ctx.createAnalyser();
      analyser.fftSize = 512;
      node.connect(analyser);
      node.connect(gain).connect(this.ctx.destination);
      const entry: RemoteAudio = { userId, source, el, node, gain, analyser };
      this.audios = this.audios.filter((a) => !(a.userId === userId && a.source === source));
      this.audios.push(entry);
      this.applyGain(entry);
      track.addEventListener("ended", () => {
        node.disconnect();
        this.audios = this.audios.filter((a) => a !== entry);
      });
    } else if (track.kind === "video" && (source === "cam" || source === "screen")) {
      const stream = new MediaStream([track]);
      const set = (live: boolean) =>
        useVoice.setState((s) => ({
          remote: {
            ...s.remote,
            [userId]: { ...s.remote[userId], [source]: stream, [source === "cam" ? "camLive" : "screenLive"]: live },
          },
        }));
      set(!track.muted);
      track.addEventListener("mute", () => set(false));
      track.addEventListener("unmute", () => set(true));
      track.addEventListener("ended", () => set(false));
    }
  }

  // ---- microphone ------------------------------------------------------------

  private async openMic(): Promise<MediaStream> {
    const s = useVoice.getState().settings;
    const music = s.musicMode;
    return navigator.mediaDevices.getUserMedia({
      audio: {
        deviceId: s.inputDeviceId ? { exact: s.inputDeviceId } : undefined,
        echoCancellation: !music && s.echoCancellation,
        noiseSuppression: !music && s.noiseSuppression,
        autoGainControl: !music && s.autoGain,
        channelCount: music ? 2 : 1,
        sampleRate: 48000,
      },
    });
  }

  private async reopenMic() {
    if (!this.pc) return;
    try {
      const fresh = await this.openMic();
      this.mic?.getTracks().forEach((t) => t.stop());
      this.mic = fresh;
      this.micAnalyser = null;
      await this.senders[0]?.replaceTrack(fresh.getAudioTracks()[0]);
      this.updateMicEnabled();
      this.startMeters();
    } catch (e: any) {
      useStore.getState().showToast(`Couldn't switch microphone: ${e?.message ?? e}`);
    }
  }

  private updateMicEnabled() {
    const { selfMute, selfDeaf, settings } = useVoice.getState();
    const open = !selfMute && !selfDeaf && (settings.mode === "vad" || this.pttDown);
    this.mic?.getAudioTracks().forEach((t) => (t.enabled = open));
  }

  private onKey(e: KeyboardEvent, down: boolean) {
    const { settings } = useVoice.getState();
    if (!this.pc || settings.mode !== "ptt" || e.code !== settings.pttKey) return;
    // Don't hijack typing in text fields unless the key is a modifier/function-style key.
    const t = e.target as HTMLElement | null;
    const typing = t && (t.tagName === "TEXTAREA" || t.tagName === "INPUT" || t.isContentEditable);
    if (typing && /^(Key|Digit|Space|Backquote)/.test(e.code)) return;
    if (e.repeat) return;
    e.preventDefault();
    this.setPtt(down);
  }

  /** Also used by the desktop app's global shortcut. */
  setPtt(down: boolean) {
    this.pttDown = down;
    useVoice.setState({ pttActive: down });
    this.updateMicEnabled();
  }

  // ---- controls ---------------------------------------------------------------

  async setMute(muted: boolean) {
    useVoice.setState({ selfMute: muted, ...(muted ? {} : { selfDeaf: false }) });
    this.updateMicEnabled();
    this.audios.forEach((a) => this.applyGain(a));
    if (this.pc) await api("PATCH", "/voice/@me", { self_mute: muted, ...(muted ? {} : { self_deaf: false }) }).catch(() => {});
  }

  async setDeaf(deaf: boolean) {
    // Deafening also mutes; undeafening restores the previous mute state like Discord.
    const prevMute = useVoice.getState().selfMute;
    useVoice.setState({ selfDeaf: deaf, selfMute: deaf ? true : prevMute });
    this.updateMicEnabled();
    this.audios.forEach((a) => this.applyGain(a));
    if (this.pc) await api("PATCH", "/voice/@me", { self_deaf: deaf, self_mute: deaf ? true : prevMute }).catch(() => {});
  }

  async toggleCamera() {
    const st = useVoice.getState();
    if (!this.pc) return;
    if (st.camera) {
      st.camera.getTracks().forEach((t) => t.stop());
      await this.senders[1].replaceTrack(null);
      useVoice.setState({ camera: null });
      await api("PATCH", "/voice/@me", { camera: false }).catch(() => {});
      return;
    }
    try {
      const cam = await navigator.mediaDevices.getUserMedia({ video: { width: { ideal: 1280 }, height: { ideal: 720 }, frameRate: { ideal: 30 } } });
      await this.senders[1].replaceTrack(cam.getVideoTracks()[0]);
      await setMaxBitrate(this.senders[1], 2_500_000);
      useVoice.setState({ camera: cam });
      await api("PATCH", "/voice/@me", { camera: true });
    } catch (e: any) {
      useStore.getState().showToast(e.message || "Couldn't start the camera");
    }
  }

  async toggleScreen(opts: { fps?: number; sourceId?: string } = {}) {
    const st = useVoice.getState();
    if (!this.pc) return;
    if (st.screen) return this.stopScreen();
    try {
      if (desktop && opts.sourceId) await desktop.selectSource(opts.sourceId);
      const fps = opts.fps ?? 30;
      const screen = await navigator.mediaDevices.getDisplayMedia({
        video: { frameRate: { ideal: fps, max: 60 }, width: { max: 1920 }, height: { max: 1080 } },
        audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false } as MediaTrackConstraints,
      });
      const v = screen.getVideoTracks()[0];
      v.contentHint = fps >= 60 ? "motion" : "detail";
      v.addEventListener("ended", () => this.stopScreen());
      await this.senders[2].replaceTrack(v);
      await setMaxBitrate(this.senders[2], fps >= 60 ? 6_000_000 : 4_000_000);
      await this.senders[3].replaceTrack(screen.getAudioTracks()[0] ?? null);
      await setMaxBitrate(this.senders[3], 128_000);
      useVoice.setState({ screen });
      await api("PATCH", "/voice/@me", { screen: true });
    } catch (e: any) {
      if (e?.name !== "NotAllowedError") useStore.getState().showToast(e.message || "Couldn't share your screen");
    }
  }

  private async stopScreen() {
    const screen = useVoice.getState().screen;
    if (!screen) return;
    screen.getTracks().forEach((t) => t.stop());
    await this.senders[2]?.replaceTrack(null).catch(() => {});
    await this.senders[3]?.replaceTrack(null).catch(() => {});
    useVoice.setState({ screen: null });
    await api("PATCH", "/voice/@me", { screen: false }).catch(() => {});
  }

  setUserVolume(userId: string, percent: number) {
    const s = useVoice.getState().settings;
    updateSettings({ userVolumes: { ...s.userVolumes, [userId]: percent } });
    this.audios.filter((a) => a.userId === userId).forEach((a) => this.applyGain(a));
  }

  private applyGain(a: RemoteAudio) {
    const { selfDeaf, settings } = useVoice.getState();
    const pct = settings.userVolumes[a.userId] ?? 100;
    a.gain.gain.value = selfDeaf ? 0 : pct / 100;
  }

  applySettings(patch: Partial<VoiceSettings>) {
    if (!this.pc) return;
    if (
      "inputDeviceId" in patch ||
      "noiseSuppression" in patch ||
      "echoCancellation" in patch ||
      "autoGain" in patch ||
      "musicMode" in patch
    ) {
      this.reopenMic();
    }
    if ("musicMode" in patch) this.applySendBitrates();
    if ("outputDeviceId" in patch) this.applyOutputDevice();
    if ("mode" in patch) this.updateMicEnabled();
    if ("userVolumes" in patch) this.audios.forEach((a) => this.applyGain(a));
  }

  private applyOutputDevice() {
    const id = useVoice.getState().settings.outputDeviceId;
    const ctx = this.ctx as (AudioContext & { setSinkId?: (id: string) => Promise<void> }) | null;
    if (ctx?.setSinkId) ctx.setSinkId(id || "").catch(() => {});
  }

  private async applySendBitrates() {
    const music = useVoice.getState().settings.musicMode;
    // Music mode gets at least 256 kbps stereo regardless of the channel setting.
    await setMaxBitrate(this.senders[0], music ? Math.max(this.bitrate, 256_000) : this.bitrate);
  }

  // ---- speaking indicators ---------------------------------------------------

  private startMeters() {
    window.clearInterval(this.meterTimer);
    const buf = new Float32Array(512);
    const level = (a: AnalyserNode) => {
      a.getFloatTimeDomainData(buf);
      let sum = 0;
      for (let i = 0; i < buf.length; i++) sum += buf[i] * buf[i];
      return Math.sqrt(sum / buf.length);
    };
    if (this.ctx && this.mic && !this.micAnalyser) {
      this.micAnalyser = this.ctx.createAnalyser();
      this.micAnalyser.fftSize = 512;
      this.ctx.createMediaStreamSource(this.mic).connect(this.micAnalyser);
    }
    this.meterTimer = window.setInterval(() => {
      const me = useStore.getState().me?.id;
      const next: Record<string, boolean> = {};
      for (const a of this.audios) if (a.source === "mic" && level(a.analyser) > SPEAK_THRESHOLD) next[a.userId] = true;
      const micOpen = this.mic?.getAudioTracks()[0]?.enabled;
      if (me && this.micAnalyser && micOpen && level(this.micAnalyser) > SPEAK_THRESHOLD) next[me] = true;
      const prev = useVoice.getState().speaking;
      const changed = Object.keys(next).length !== Object.keys(prev).length || Object.keys(next).some((k) => !prev[k]);
      if (changed) useVoice.setState({ speaking: next });
    }, 120);
  }
}

export const engine = new VoiceEngine();

if (desktop) {
  desktop.onPushToTalk((down) => engine.setPtt(down));
  syncGlobalPtt();
}

// The server removed us from voice (kicked, channel deleted, timed out): clean up.
window.addEventListener("mosaic:voice-state", (e) => {
  const d = (e as CustomEvent).detail;
  const me = useStore.getState().me?.id;
  const { channelId } = useVoice.getState();
  if (d.user_id === me && d.channel_id === null && d.left_channel_id === channelId) engine.serverDisconnected();
});

function splitTrackId(id: string): [string, string | null] {
  const m = id.match(/^(mic|cam|screen|screenaudio)-(\d+)$/);
  return m ? [m[1], m[2]] : ["", null];
}

function waitForIce(pc: RTCPeerConnection, ms: number): Promise<void> {
  if (pc.iceGatheringState === "complete") return Promise.resolve();
  return new Promise((resolve) => {
    const done = () => {
      pc.removeEventListener("icegatheringstatechange", check);
      resolve();
    };
    const check = () => pc.iceGatheringState === "complete" && done();
    pc.addEventListener("icegatheringstatechange", check);
    setTimeout(done, ms);
  });
}

/** Ask the far end (the SFU, and through it every listener) for high-quality Opus. */
export function tuneOpus(sdp: string, bitrate: number, stereo: boolean): string {
  const pt = sdp.match(/a=rtpmap:(\d+) opus\/48000/i)?.[1];
  if (!pt) return sdp;
  const params = [`maxaveragebitrate=${bitrate}`, "useinbandfec=1", "usedtx=1", ...(stereo ? ["stereo=1", "sprop-stereo=1"] : [])];
  const re = new RegExp(`a=fmtp:${pt} ([^\\r\\n]*)`);
  if (re.test(sdp)) {
    return sdp.replace(re, (_all, existing: string) => {
      const kept = existing.split(";").filter((p) => !/^(maxaveragebitrate|stereo|sprop-stereo|useinbandfec|usedtx)=/.test(p.trim()));
      return `a=fmtp:${pt} ${[...kept, ...params].join(";")}`;
    });
  }
  return sdp.replace(new RegExp(`(a=rtpmap:${pt} opus/48000[^\\r\\n]*\\r?\\n)`), `$1a=fmtp:${pt} ${params.join(";")}\r\n`);
}

async function setMaxBitrate(sender: RTCRtpSender | undefined, bps: number) {
  if (!sender) return;
  const p = sender.getParameters();
  if (!p.encodings?.length) p.encodings = [{}];
  p.encodings[0].maxBitrate = bps;
  await sender.setParameters(p).catch(() => {});
}

// Exposed for diagnostics (e.g. inspecting getStats() from the console).
(window as any).__mosaicVoice = engine;
