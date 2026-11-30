// The only bridge between the web client and native code. Exposes a tiny API.
const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("mosaicDesktop", {
  platform: process.platform,
  /** Screens and windows available for sharing, with thumbnails. */
  getSources: () => ipcRenderer.invoke("get-sources"),
  /** Choose which source the next getDisplayMedia() call captures. */
  selectSource: (id) => ipcRenderer.invoke("select-source", id),
  /** Register a global push-to-talk key (KeyboardEvent.code), or null to disable. */
  setPushToTalkKey: (code) => ipcRenderer.invoke("set-ptt-key", code),
  /** Called with true/false as the global push-to-talk key goes down/up. */
  onPushToTalk: (cb) => {
    const listener = (_e, down) => cb(!!down);
    ipcRenderer.on("ptt", listener);
    return () => ipcRenderer.removeListener("ptt", listener);
  },
});
