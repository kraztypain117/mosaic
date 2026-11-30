// HTTP helpers. In the browser the client talks to the server that served it;
// the desktop app stores the server URL the user typed on the sign-in screen.

const SERVER_KEY = "mosaic.server";
const TOKEN_KEY = "mosaic.token";

export interface DesktopBridge {
  platform: string;
  getSources(): Promise<{ id: string; name: string; thumbnail: string }[]>;
  selectSource(id: string | null): Promise<void>;
  setPushToTalkKey(code: string | null): Promise<{ ok: boolean; reason?: string }>;
  onPushToTalk(cb: (down: boolean) => void): () => void;
}

/** Native helpers exposed by the Electron desktop app (undefined in browsers). */
export const desktop: DesktopBridge | undefined = (window as any).mosaicDesktop;
export const isDesktop = !!desktop;
const isWebOrigin = !isDesktop && (location.protocol === "http:" || location.protocol === "https:");

export function serverBase(): string {
  const saved = localStorage.getItem(SERVER_KEY);
  if (saved) return saved.replace(/\/+$/, "");
  return "";
}

export function needsServerChoice(): boolean {
  return !isWebOrigin && !localStorage.getItem(SERVER_KEY);
}

export function setServerBase(url: string) {
  const clean = url.trim().replace(/\/+$/, "");
  if (clean) localStorage.setItem(SERVER_KEY, clean);
  else localStorage.removeItem(SERVER_KEY);
}

export function getToken(): string | null {
  return localStorage.getItem(TOKEN_KEY);
}

export function setToken(token: string | null) {
  if (token) localStorage.setItem(TOKEN_KEY, token);
  else localStorage.removeItem(TOKEN_KEY);
}

/** Absolute URL for a server-relative media path. */
export function media(url: string | null | undefined): string | undefined {
  if (!url) return undefined;
  if (/^https?:\/\//.test(url)) return url;
  return serverBase() + url;
}

export function gatewayUrl(): string {
  const base = serverBase() || location.origin;
  return base.replace(/^http/, "ws") + "/api/gateway";
}

/** True when talking to a server over plain HTTP that isn't this machine or a LAN address. */
export function isInsecureRemote(url: string): boolean {
  try {
    const u = new URL(url || location.origin);
    if (u.protocol === "https:") return false;
    return !/^(localhost|127\.|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|\[::1\]|[^.]+$)/.test(u.hostname);
  } catch {
    return false;
  }
}

export class ApiError extends Error {
  constructor(public status: number, message: string) {
    super(message);
  }
}

export async function api<T = any>(method: string, path: string, body?: unknown): Promise<T> {
  const headers: Record<string, string> = {};
  const token = getToken();
  if (token) headers.Authorization = `Bearer ${token}`;
  let payload: BodyInit | undefined;
  if (body instanceof FormData) payload = body;
  else if (body !== undefined) {
    headers["Content-Type"] = "application/json";
    payload = JSON.stringify(body);
  }
  let res: Response;
  try {
    res = await fetch(serverBase() + "/api" + path, { method, headers, body: payload });
  } catch {
    throw new ApiError(0, "Can't reach the server");
  }
  const data = await res.json().catch(() => null);
  if (!res.ok) {
    if (res.status === 401 && token) window.dispatchEvent(new Event("mosaic:unauthorized"));
    throw new ApiError(res.status, data?.error || `Request failed (${res.status})`);
  }
  return data as T;
}

export function uploadFile<T = any>(path: string, file: File | Blob, fields: Record<string, string> = {}, filename?: string): Promise<T> {
  const fd = new FormData();
  for (const [k, v] of Object.entries(fields)) fd.append(k, v);
  fd.append("file", file, filename ?? (file instanceof File ? file.name : "file"));
  return api<T>("POST", path, fd);
}
