import { create } from "zustand";
import type { GatewayEvent, Instance, Member, Message, Space, User } from "./types";
import { cmpId } from "./util";

export type Modal =
  | { kind: "add-space" }
  | { kind: "invite"; spaceId: string }
  | { kind: "space-settings"; spaceId: string; tab?: string }
  | { kind: "create-channel"; spaceId: string; categoryId: string | null }
  | { kind: "create-category"; spaceId: string }
  | { kind: "channel-settings"; channelId: string; spaceId: string }
  | { kind: "user-settings" }
  | { kind: "admin" }
  | { kind: "profile"; spaceId: string; userId: string };

interface State {
  me: User | null;
  instance: Instance | null;
  connection: "connecting" | "ready" | "offline";
  spaces: Record<string, Space>;
  spaceOrder: string[];
  activeSpace: string | null;
  activeChannel: Record<string, string>;
  messages: Record<string, Message[]>;
  reachedStart: Record<string, boolean>;
  readStates: Record<string, string>;
  typing: Record<string, Record<string, number>>;
  replyTo: Record<string, Message | null>;
  modal: Modal | null;
  toast: string | null;
  showMembers: boolean;
  toggleMembers(): void;

  setInstance(i: Instance): void;
  setMe(u: User | null): void;
  setConnection(c: State["connection"]): void;
  selectSpace(id: string | null): void;
  selectChannel(spaceId: string, channelId: string): void;
  setHistory(channelId: string, msgs: Message[], older: boolean, reachedStart: boolean): void;
  addPending(msg: Message): void;
  failPending(channelId: string, nonce: string): void;
  removeMessage(channelId: string, id: string): void;
  markRead(channelId: string, messageId: string): void;
  setReply(channelId: string, msg: Message | null): void;
  openModal(m: Modal | null): void;
  showToast(text: string): void;
  handleEvent(ev: GatewayEvent): void;
  reset(): void;
}

const initial = {
  me: null,
  connection: "connecting" as const,
  spaces: {},
  spaceOrder: [],
  activeSpace: null,
  activeChannel: loadJSON<Record<string, string>>("mosaic.activeChannel", {}),
  messages: {},
  reachedStart: {},
  readStates: {},
  typing: {},
  replyTo: {},
  modal: null,
  toast: null,
};

function loadJSON<T>(key: string, fallback: T): T {
  try {
    return JSON.parse(localStorage.getItem(key) || "") as T;
  } catch {
    return fallback;
  }
}

function patchMessage(list: Message[] | undefined, id: string, fn: (m: Message) => Message): Message[] | undefined {
  if (!list) return list;
  const i = list.findIndex((m) => m.id === id);
  if (i < 0) return list;
  const next = list.slice();
  next[i] = fn(list[i]);
  return next;
}

let toastTimer: number | undefined;

export const useStore = create<State>((set, get) => ({
  instance: null,
  ...initial,

  setInstance: (instance) => set({ instance }),
  setMe: (me) => set({ me }),
  setConnection: (connection) => set({ connection }),

  selectSpace: (id) => {
    set({ activeSpace: id });
    if (id) localStorage.setItem("mosaic.activeSpace", id);
  },

  selectChannel: (spaceId, channelId) => {
    const activeChannel = { ...get().activeChannel, [spaceId]: channelId };
    localStorage.setItem("mosaic.activeChannel", JSON.stringify(activeChannel));
    set({ activeChannel, activeSpace: spaceId });
  },

  setHistory: (channelId, msgs, older, reachedStart) =>
    set((s) => {
      const existing = s.messages[channelId] ?? [];
      let merged: Message[];
      if (older) {
        const ids = new Set(existing.map((m) => m.id));
        merged = [...msgs.filter((m) => !ids.has(m.id)), ...existing];
      } else {
        // Fresh load: keep any pending (unsent) messages at the end.
        merged = [...msgs, ...existing.filter((m) => m.pending || m.failed)];
      }
      return {
        messages: { ...s.messages, [channelId]: merged },
        reachedStart: { ...s.reachedStart, [channelId]: reachedStart },
      };
    }),

  addPending: (msg) =>
    set((s) => ({
      messages: { ...s.messages, [msg.channel_id]: [...(s.messages[msg.channel_id] ?? []), msg] },
    })),

  failPending: (channelId, nonce) =>
    set((s) => ({
      messages: {
        ...s.messages,
        [channelId]: (s.messages[channelId] ?? []).map((m) => (m.nonce === nonce ? { ...m, pending: false, failed: true } : m)),
      },
    })),

  removeMessage: (channelId, id) =>
    set((s) => ({
      messages: { ...s.messages, [channelId]: (s.messages[channelId] ?? []).filter((m) => m.id !== id) },
    })),

  markRead: (channelId, messageId) =>
    set((s) => {
      const cur = s.readStates[channelId];
      if (cur && cmpId(cur, messageId) >= 0) return {};
      return { readStates: { ...s.readStates, [channelId]: messageId } };
    }),

  setReply: (channelId, msg) => set((s) => ({ replyTo: { ...s.replyTo, [channelId]: msg } })),

  showMembers: localStorage.getItem("mosaic.showMembers") !== null
    ? localStorage.getItem("mosaic.showMembers") === "1"
    : window.innerWidth > 1100,
  toggleMembers: () =>
    set((s) => {
      localStorage.setItem("mosaic.showMembers", s.showMembers ? "0" : "1");
      return { showMembers: !s.showMembers };
    }),

  openModal: (modal) => set({ modal }),

  showToast: (toast) => {
    set({ toast });
    window.clearTimeout(toastTimer);
    toastTimer = window.setTimeout(() => set({ toast: null }), 3500);
  },

  reset: () => set({ ...initial, instance: get().instance }),

  handleEvent: (ev) => {
    const s = get();
    const d = ev.d;
    switch (ev.t) {
      case "READY": {
        const spaces: Record<string, Space> = {};
        for (const sp of d.spaces as Space[]) spaces[sp.id] = sp;
        const order = (d.spaces as Space[]).map((sp) => sp.id);
        const saved = localStorage.getItem("mosaic.activeSpace");
        set({
          me: d.user,
          spaces,
          spaceOrder: order,
          readStates: d.read_states ?? {},
          connection: "ready",
          // Drop cached history: we may have missed events while offline.
          messages: {},
          reachedStart: {},
          activeSpace: s.activeSpace && spaces[s.activeSpace] ? s.activeSpace : saved && spaces[saved] ? saved : order[0] ?? null,
        });
        break;
      }
      case "SPACE_UPSERT": {
        const sp = d as Space;
        set({
          spaces: { ...s.spaces, [sp.id]: sp },
          spaceOrder: s.spaceOrder.includes(sp.id) ? s.spaceOrder : [...s.spaceOrder, sp.id],
        });
        break;
      }
      case "SPACE_DELETE": {
        const spaces = { ...s.spaces };
        delete spaces[d.id];
        const spaceOrder = s.spaceOrder.filter((id) => id !== d.id);
        set({
          spaces,
          spaceOrder,
          activeSpace: s.activeSpace === d.id ? spaceOrder[0] ?? null : s.activeSpace,
          modal: s.modal && "spaceId" in s.modal && s.modal.spaceId === d.id ? null : s.modal,
        });
        break;
      }
      case "MEMBER_REMOVE": {
        const sp = s.spaces[d.space_id];
        if (sp) set({ spaces: { ...s.spaces, [sp.id]: { ...sp, members: sp.members.filter((m) => m.user.id !== d.user_id) } } });
        break;
      }
      case "MEMBER_UPDATE": {
        const sp = s.spaces[d.space_id];
        const mem = d.member as Member;
        if (sp)
          set({
            spaces: { ...s.spaces, [sp.id]: { ...sp, members: sp.members.map((m) => (m.user.id === mem.user.id ? mem : m)) } },
          });
        break;
      }
      case "PRESENCE_UPDATE":
      case "USER_UPDATE": {
        const uid: string = ev.t === "USER_UPDATE" ? d.id : d.user_id;
        const spaces: Record<string, Space> = {};
        for (const [id, sp] of Object.entries(s.spaces)) {
          if (!sp.members.some((m) => m.user.id === uid)) {
            spaces[id] = sp;
            continue;
          }
          spaces[id] = {
            ...sp,
            members: sp.members.map((m) =>
              m.user.id !== uid ? m : ev.t === "USER_UPDATE" ? { ...m, user: { ...m.user, ...d } } : { ...m, status: d.status },
            ),
          };
        }
        set({ spaces, me: ev.t === "USER_UPDATE" && s.me?.id === uid ? { ...s.me, ...d } : s.me });
        break;
      }
      case "MESSAGE_CREATE": {
        const msg = d as Message;
        const list = s.messages[msg.channel_id];
        let next = list;
        if (list) {
          const withoutPending = msg.nonce ? list.filter((m) => m.nonce !== msg.nonce || !m.pending) : list;
          next = withoutPending.some((m) => m.id === msg.id) ? withoutPending : [...withoutPending, msg];
        }
        // Clear the author's typing indicator.
        const typing = { ...s.typing };
        if (typing[msg.channel_id]?.[msg.author.id]) {
          typing[msg.channel_id] = { ...typing[msg.channel_id] };
          delete typing[msg.channel_id][msg.author.id];
        }
        const sp = s.spaces[msg.space_id];
        const spaces = sp
          ? {
              ...s.spaces,
              [sp.id]: { ...sp, channels: sp.channels.map((c) => (c.id === msg.channel_id ? { ...c, last_message_id: msg.id } : c)) },
            }
          : s.spaces;
        const readStates =
          msg.author.id === s.me?.id ? { ...s.readStates, [msg.channel_id]: msg.id } : s.readStates;
        set({ messages: next ? { ...s.messages, [msg.channel_id]: next } : s.messages, typing, spaces, readStates });
        break;
      }
      case "MESSAGE_UPDATE": {
        const msg = d as Message;
        const list = patchMessage(s.messages[msg.channel_id], msg.id, () => msg);
        if (list) set({ messages: { ...s.messages, [msg.channel_id]: list } });
        break;
      }
      case "MESSAGE_DELETE": {
        const list = s.messages[d.channel_id];
        if (list) set({ messages: { ...s.messages, [d.channel_id]: list.filter((m) => m.id !== d.id) } });
        break;
      }
      case "REACTION_ADD":
      case "REACTION_REMOVE": {
        const add = ev.t === "REACTION_ADD";
        const list = patchMessage(s.messages[d.channel_id], d.message_id, (m) => {
          const reactions = m.reactions.map((r) => ({ ...r, user_ids: [...r.user_ids] }));
          let r = reactions.find((x) => x.emoji === d.emoji);
          if (add) {
            if (!r) reactions.push((r = { emoji: d.emoji, user_ids: [] }));
            if (!r.user_ids.includes(d.user_id)) r.user_ids.push(d.user_id);
          } else if (r) {
            r.user_ids = r.user_ids.filter((u) => u !== d.user_id);
          }
          return { ...m, reactions: reactions.filter((x) => x.user_ids.length > 0) };
        });
        if (list) set({ messages: { ...s.messages, [d.channel_id]: list } });
        break;
      }
      case "VOICE_STATE_UPDATE": {
        window.dispatchEvent(new CustomEvent("mosaic:voice-state", { detail: d }));
        const sp = s.spaces[d.space_id];
        if (!sp) break;
        const others = sp.voice_states.filter((v) => v.user_id !== d.user_id);
        const voice_states = d.channel_id ? [...others, d] : others;
        set({ spaces: { ...s.spaces, [sp.id]: { ...sp, voice_states } } });
        break;
      }
      case "TYPING_START": {
        if (d.user_id === s.me?.id) break;
        set({
          typing: { ...s.typing, [d.channel_id]: { ...(s.typing[d.channel_id] ?? {}), [d.user_id]: Date.now() + 8000 } },
        });
        break;
      }
    }
  },
}));

// Expire typing indicators.
setInterval(() => {
  const { typing } = useStore.getState();
  const now = Date.now();
  let changed = false;
  const next: State["typing"] = {};
  for (const [cid, users] of Object.entries(typing)) {
    const kept: Record<string, number> = {};
    for (const [uid, until] of Object.entries(users)) {
      if (until > now) kept[uid] = until;
      else changed = true;
    }
    next[cid] = kept;
  }
  if (changed) useStore.setState({ typing: next });
}, 1500);

export function isUnread(channel: { id: string; last_message_id: string | null }, readStates: Record<string, string>): boolean {
  if (!channel.last_message_id) return false;
  const read = readStates[channel.id];
  return !read || cmpId(channel.last_message_id, read) > 0;
}
