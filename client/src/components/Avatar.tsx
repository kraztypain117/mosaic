import { media } from "../api";
import type { User } from "../types";
import { colorFor, initials } from "../util";

export function Avatar({ user, size = 40, status }: { user: User; size?: number; status?: "online" | "offline" }) {
  const style = { width: size, height: size, fontSize: size * 0.4 };
  return (
    <span className="avatar" style={style}>
      {user.avatar_url ? (
        <img src={media(user.avatar_url)} alt="" draggable={false} />
      ) : (
        <span className="avatar-fallback" style={{ background: colorFor(user.id) }}>
          {initials(user.display_name || user.username).slice(0, 2)}
        </span>
      )}
      {status && <span className={`status-dot ${status}`} />}
    </span>
  );
}

export function SpaceIcon({ name, url, id, size = 48 }: { name: string; url: string | null; id: string; size?: number }) {
  return url ? (
    <img className="space-icon-img" src={media(url)} alt="" style={{ width: size, height: size }} draggable={false} />
  ) : (
    <span className="space-icon-fallback" style={{ width: size, height: size, background: colorFor(id) }}>
      {initials(name).slice(0, 3)}
    </span>
  );
}
