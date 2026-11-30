// Mosaic desktop: the web client in a Chromium window, plus native extras —
// global push-to-talk, a screen/window picker with system audio (Windows),
// tray icon, and single-instance behaviour.

const {
  app,
  BrowserWindow,
  Menu,
  Tray,
  desktopCapturer,
  ipcMain,
  nativeImage,
  net,
  protocol,
  session,
  shell,
} = require("electron");
const path = require("node:path");
const { pathToFileURL } = require("node:url");

const APP_DIR = path.join(__dirname, "app");

// Scripts only from the app bundle. The server address is chosen by the user,
// so API/WebSocket/media connections may go to any http(s)/ws(s) origin.
const APP_CSP = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob: http: https:",
  "media-src 'self' blob: http: https:",
  "connect-src 'self' http: https: ws: wss:",
  "font-src 'self'",
  "object-src 'none'",
  "base-uri 'none'",
  "form-action 'none'",
  "frame-src 'none'",
].join("; ");
const isAppOrigin = (url) => typeof url === "string" && url.startsWith("app://mosaic");
const ICON = path.join(__dirname, "build", "icon.png");

// Serve the bundled client from app://mosaic/ — a secure origin, so microphone,
// camera and screen capture are allowed, and it never touches the filesystem directly.
protocol.registerSchemesAsPrivileged([
  { scheme: "app", privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true, stream: true } },
]);

let win = null;
let tray = null;
let quitting = false;
let pendingSourceId = null;

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on("second-instance", () => showWindow());
}

function showWindow() {
  if (!win) return createWindow();
  if (win.isMinimized()) win.restore();
  win.show();
  win.focus();
}

function createWindow() {
  win = new BrowserWindow({
    width: 1280,
    height: 820,
    minWidth: 900,
    minHeight: 600,
    title: "Mosaic",
    backgroundColor: "#16181d",
    autoHideMenuBar: true,
    icon: ICON,
    webPreferences: {
      preload: path.join(__dirname, "preload.js"),
      contextIsolation: true,
      sandbox: true,
      // Keep audio processing running when the window is in the background.
      backgroundThrottling: false,
    },
  });
  win.loadURL("app://mosaic/index.html");

  // Links open in the user's browser, never inside the app.
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//.test(url)) shell.openExternal(url);
    return { action: "deny" };
  });
  // Never attach webviews or load remote content in the app window.
  win.webContents.on("will-attach-webview", (e) => e.preventDefault());
  win.webContents.on("will-navigate", (e, url) => {
    if (!url.startsWith("app://mosaic/")) {
      e.preventDefault();
      if (/^https?:\/\//.test(url)) shell.openExternal(url);
    }
  });

  // Closing the window keeps Mosaic running in the tray (so voice stays connected),
  // except on macOS where the dock handles that.
  win.on("close", (e) => {
    if (!quitting && process.platform !== "darwin" && tray) {
      e.preventDefault();
      win.hide();
    }
  });
  win.on("closed", () => (win = null));
}

function createTray() {
  if (process.platform === "darwin") return;
  try {
    tray = new Tray(nativeImage.createFromPath(ICON).resize({ width: 16, height: 16 }));
    tray.setToolTip("Mosaic");
    tray.setContextMenu(
      Menu.buildFromTemplate([
        { label: "Open Mosaic", click: showWindow },
        { type: "separator" },
        { label: "Quit", click: () => ((quitting = true), app.quit()) },
      ]),
    );
    tray.on("click", showWindow);
  } catch {
    tray = null; // some Linux desktops have no tray
  }
}

// ---- Global push-to-talk ---------------------------------------------------

let hook = null;
let hookKeycode = null;
let hookStarted = false;

function setupPushToTalk(code) {
  hookKeycode = null;
  if (!code) return { ok: true };
  try {
    hook ??= require("uiohook-napi");
  } catch (e) {
    return { ok: false, reason: "Global shortcuts aren't available on this system" };
  }
  const name = codeToUiohook(code);
  const keycode = name && hook.UiohookKey[name];
  if (keycode === undefined) return { ok: false, reason: `Key ${code} can't be used as a global shortcut` };
  hookKeycode = keycode;
  if (!hookStarted) {
    hook.uIOhook.on("keydown", (e) => e.keycode === hookKeycode && win?.webContents.send("ptt", true));
    hook.uIOhook.on("keyup", (e) => e.keycode === hookKeycode && win?.webContents.send("ptt", false));
    try {
      hook.uIOhook.start();
      hookStarted = true;
    } catch (e) {
      // macOS needs Accessibility permission; Wayland doesn't allow global hooks.
      return { ok: false, reason: "Allow Mosaic in your system's Accessibility / input monitoring settings" };
    }
  }
  return { ok: true };
}

/** KeyboardEvent.code → uiohook key name */
function codeToUiohook(code) {
  const m = code.match(/^Key([A-Z])$/) || code.match(/^Digit(\d)$/);
  if (m) return m[1];
  const map = {
    ControlLeft: "Ctrl", ControlRight: "CtrlRight", AltLeft: "Alt", AltRight: "AltRight",
    ShiftLeft: "Shift", ShiftRight: "ShiftRight", MetaLeft: "Meta", MetaRight: "MetaRight",
  };
  return map[code] ?? code; // F1-F24, Backquote, Space, CapsLock, Numpad*, arrows… share names
}

// ---- App lifecycle -----------------------------------------------------------

app.whenReady().then(() => {
  protocol.handle("app", async (req) => {
    const { pathname } = new URL(req.url);
    let rel = decodeURIComponent(pathname);
    if (rel === "/" || !path.extname(rel)) rel = "/index.html"; // SPA routes
    const file = path.normalize(path.join(APP_DIR, rel));
    // Must stay inside app/ (the separator check stops "app-evil/" matching "app").
    if (!file.startsWith(APP_DIR + path.sep)) return new Response("Not found", { status: 404 });
    const res = await net.fetch(pathToFileURL(file).toString());
    const headers = new Headers(res.headers);
    headers.set("Content-Security-Policy", APP_CSP);
    headers.set("X-Content-Type-Options", "nosniff");
    return new Response(res.body, { status: res.status, headers });
  });

  const allowed = new Set(["media", "display-capture", "notifications", "fullscreen", "clipboard-sanitized-write"]);
  // Grant camera/mic/screen only to Mosaic's own pages, never to anything else.
  session.defaultSession.setPermissionRequestHandler((wc, permission, cb, details) =>
    cb(allowed.has(permission) && isAppOrigin(details?.requestingUrl ?? wc.getURL())),
  );
  session.defaultSession.setPermissionCheckHandler((_wc, permission, origin) => allowed.has(permission) && isAppOrigin(origin));

  // getDisplayMedia(): use the source picked in Mosaic's own picker.
  session.defaultSession.setDisplayMediaRequestHandler(async (req, cb) => {
    if (!isAppOrigin(req.frame?.url ?? req.securityOrigin)) return cb({});
    const sources = await desktopCapturer.getSources({ types: ["screen", "window"] });
    const source = sources.find((s) => s.id === pendingSourceId) ?? sources[0];
    pendingSourceId = null;
    if (!source) return cb({});
    // System audio capture ("loopback") is supported on Windows.
    cb({ video: source, ...(process.platform === "win32" ? { audio: "loopback" } : {}) });
  });

  // IPC is only answered for Mosaic's own window.
  const fromApp = (e) => isAppOrigin(e.senderFrame?.url);
  ipcMain.handle("get-sources", async (e) => {
    if (!fromApp(e)) return [];
    const sources = await desktopCapturer.getSources({
      types: ["screen", "window"],
      thumbnailSize: { width: 320, height: 180 },
    });
    return sources.map((s) => ({ id: s.id, name: s.name, thumbnail: s.thumbnail.toDataURL() }));
  });
  ipcMain.handle("select-source", (e, id) => {
    if (fromApp(e)) pendingSourceId = typeof id === "string" ? id : null;
  });
  ipcMain.handle("set-ptt-key", (e, code) =>
    fromApp(e) ? setupPushToTalk(typeof code === "string" && /^[A-Za-z0-9]{1,24}$/.test(code) ? code : null) : { ok: false },
  );

  createWindow();
  createTray();
});

app.on("before-quit", () => {
  quitting = true;
  if (hookStarted) {
    try {
      hook.uIOhook.stop();
    } catch {}
  }
});
app.on("activate", showWindow);
app.on("window-all-closed", () => {
  if (process.platform !== "darwin") app.quit();
});
