import { gatewayUrl } from "./api";
import { useStore } from "./store";

let socket: WebSocket | null = null;
let retry = 0;
let stopped = true;
let pingTimer: number | undefined;
let retryTimer: number | undefined;

export function connectGateway(token: string) {
  stopped = false;
  open(token);
}

export function disconnectGateway() {
  stopped = true;
  window.clearTimeout(retryTimer);
  window.clearInterval(pingTimer);
  socket?.close();
  socket = null;
}

function open(token: string) {
  const store = useStore.getState();
  store.setConnection("connecting");
  const ws = new WebSocket(gatewayUrl());
  socket = ws;

  ws.onopen = () => {
    // Authenticate with the first message; the token never goes in the URL.
    ws.send(JSON.stringify({ op: "identify", token }));
    retry = 0;
    window.clearInterval(pingTimer);
    pingTimer = window.setInterval(() => ws.readyState === WebSocket.OPEN && ws.send('{"op":"ping"}'), 30000);
  };
  ws.onmessage = (m) => {
    try {
      const ev = JSON.parse(m.data);
      if (ev.t === "INVALID_SESSION") {
        if (ev.d?.status === 401 || ev.d?.status === 403) {
          stopped = true;
          window.dispatchEvent(new Event("mosaic:unauthorized"));
        }
        return;
      }
      useStore.getState().handleEvent(ev);
    } catch (e) {
      console.error("bad gateway event", e);
    }
  };
  ws.onclose = () => {
    window.clearInterval(pingTimer);
    if (socket !== ws || stopped) return;
    useStore.getState().setConnection("offline");
    const delay = Math.min(30000, 1000 * 2 ** retry++) + Math.random() * 500;
    retryTimer = window.setTimeout(() => open(token), delay);
  };
}
