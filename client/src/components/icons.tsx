// One place for every icon in the app (Lucide, MIT). Consistent size and
// stroke everywhere; never emoji, which render differently on every OS.
import { Hash, Megaphone, Volume2, type LucideProps } from "lucide-react";
import type { ChannelKind } from "../types";

export {
  ChevronDown,
  ChevronRight,
  Copy,
  Crown,
  Ellipsis,
  FileText,
  Hash,
  HeadphoneOff,
  Headphones,
  Maximize2,
  Megaphone,
  Mic,
  MicOff,
  MonitorUp,
  Pencil,
  PhoneOff,
  Pin,
  Plus,
  Reply,
  Search,
  Server,
  Settings,
  Smile,
  SmilePlus,
  Trash2,
  Users,
  Video,
  Volume2,
  X,
} from "lucide-react";

/** The glyph for a channel of a given kind. */
export function ChannelIcon({ kind, ...props }: { kind: ChannelKind } & LucideProps) {
  const Icon = kind === "voice" ? Volume2 : kind === "announcement" ? Megaphone : Hash;
  return <Icon aria-hidden {...props} />;
}
