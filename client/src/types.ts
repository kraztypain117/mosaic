export interface User {
  id: string;
  username: string;
  display_name: string;
  avatar_url: string | null;
  bio: string;
  instance_role?: "owner" | "admin" | "user";
}

export interface Role {
  id: string;
  name: string;
  color: number;
  position: number;
  permissions: number;
  is_default: boolean;
  hoist: boolean;
}

export interface Member {
  user: User;
  nickname: string | null;
  joined_at: number;
  role_ids: string[];
  status: "online" | "offline";
}

export interface Category {
  id: string;
  name: string;
  position: number;
}

export type ChannelKind = "text" | "voice" | "announcement";

export interface Channel {
  id: string;
  space_id: string;
  category_id: string | null;
  kind: ChannelKind;
  name: string;
  topic: string;
  position: number;
  last_message_id: string | null;
  bitrate: number;
  user_limit: number;
}

export interface VoiceStateT {
  user_id: string;
  space_id: string;
  channel_id: string;
  self_mute: boolean;
  self_deaf: boolean;
  server_mute: boolean;
  camera: boolean;
  screen: boolean;
  connected: boolean;
}

export interface CustomEmoji {
  id: string;
  space_id: string;
  name: string;
  animated: boolean;
  url: string;
}

export interface Space {
  id: string;
  name: string;
  icon_url: string | null;
  owner_id: string;
  my_permissions: number;
  roles: Role[];
  categories: Category[];
  channels: Channel[];
  members: Member[];
  emojis: CustomEmoji[];
  voice_states: VoiceStateT[];
}

export interface Attachment {
  id: string;
  filename: string;
  content_type: string;
  size: number;
  width: number | null;
  height: number | null;
  url: string;
}

export interface Reaction {
  emoji: string;
  user_ids: string[];
}

export interface Message {
  id: string;
  channel_id: string;
  space_id: string;
  author: User;
  content: string;
  reply_to: { id: string; author?: User | null; content?: string; deleted?: boolean } | null;
  pinned: boolean;
  created_at: number;
  edited_at: number | null;
  attachments: Attachment[];
  reactions: Reaction[];
  nonce?: string;
  /** client-only: sending, not yet confirmed */
  pending?: boolean;
  failed?: boolean;
}

export interface Instance {
  name: string;
  registration: "open" | "invite" | "closed";
  needs_setup: boolean;
  allow_space_creation: boolean;
  gifs_enabled: boolean;
  max_upload_mb: number;
  version: string;
}

export interface GatewayEvent {
  t: string;
  d: any;
}
