const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("hushDesktop", {
  isDesktop: true,
  onDownload(callback) {
    if (typeof callback !== "function") return () => {};
    const listener = (_event, item) => {
      if (item && typeof item.filename === "string") callback(item);
    };
    ipcRenderer.on("download-update", listener);
    return () => ipcRenderer.removeListener("download-update", listener);
  },
  openDownload(savePath) {
    return ipcRenderer.invoke("open-download", savePath);
  },
  showDownload(savePath) {
    return ipcRenderer.invoke("show-download", savePath);
  },
  coverWindow() {
    return ipcRenderer.invoke("cover-window");
  },
  closePopups() {
    return ipcRenderer.invoke("close-popups");
  },
  onSaveImage(callback) {
    if (typeof callback !== "function") return () => {};
    const listener = (_event, payload) => callback(payload);
    ipcRenderer.on("browser-save-image", listener);
    return () => ipcRenderer.removeListener("browser-save-image", listener);
  },
  onSaveMedia(callback) {
    if (typeof callback !== "function") return () => {};
    const listener = (_event, payload) => callback(payload);
    ipcRenderer.on("browser-save-media", listener);
    return () => ipcRenderer.removeListener("browser-save-media", listener);
  },
  expectLibraryDownload(contentsId) {
    return ipcRenderer.invoke("expect-library-download", contentsId);
  },
  cancelLibraryDownload(contentsId) {
    return ipcRenderer.invoke("cancel-library-download", contentsId);
  },
  onLibraryDownload(callback) {
    if (typeof callback !== "function") return () => {};
    const listener = (_event, payload) => callback(payload);
    ipcRenderer.on("library-download", listener);
    return () => ipcRenderer.removeListener("library-download", listener);
  },
  readImportRange(savePath, start, end) {
    return ipcRenderer.invoke("read-import-range", savePath, start, end);
  },
  releaseImport(savePath) {
    return ipcRenderer.invoke("release-import", savePath);
  },
  captureBrowserImage(request) {
    return ipcRenderer.invoke("capture-browser-image", request);
  },
  readDownloadImage(savePath) {
    return ipcRenderer.invoke("read-download-image", savePath);
  },
  onShortcut(callback) {
    if (typeof callback !== "function") return;
    ipcRenderer.on("browser-shortcut", (_event, name) => {
      if (typeof name === "string") callback(name);
    });
  },
  setMenuMode(mode) {
    return ipcRenderer.invoke("set-menu-mode", mode);
  },
  onMenu(callback) {
    if (typeof callback !== "function") return () => {};
    const listener = (_event, command) => {
      if (typeof command === "string") callback(command);
    };
    ipcRenderer.on("menu-command", listener);
    return () => ipcRenderer.removeListener("menu-command", listener);
  },
  setContentBlocker(enabled) {
    return ipcRenderer.invoke("set-content-blocker", enabled !== false);
  },
  setBrowserKey(rawKey, accountId) {
    if (typeof accountId === "string") return ipcRenderer.invoke("set-browser-key", rawKey, accountId);
    return ipcRenderer.invoke("set-browser-key", rawKey);
  },
  beginPrivateSession() {
    return ipcRenderer.invoke("begin-private-session");
  },
  writeBrowserState(json) {
    return ipcRenderer.invoke("write-browser-state", json);
  },
  saveMessageFile(id, bytes) {
    return ipcRenderer.invoke("save-message-file", id, bytes);
  },
  readMessageFile(id) {
    return ipcRenderer.invoke("read-message-file", id);
  },
  deleteMessageFile(id) {
    return ipcRenderer.invoke("delete-message-file", id);
  },
  listSealFiles() {
    return ipcRenderer.invoke("list-seal-files");
  },
  readSealFile(rel) {
    return ipcRenderer.invoke("read-seal-file", rel);
  },
  clearSeal(accountId) {
    return ipcRenderer.invoke("clear-seal", accountId);
  },
  writeSealFile(accountId, rel, bytes) {
    return ipcRenderer.invoke("write-seal-file", accountId, rel, bytes);
  },
  sealBrowser(json, options) {
    return ipcRenderer.invoke("seal-browser", json, options && typeof options === "object" ? options : {});
  },
  wipeBrowser() {
    return ipcRenderer.invoke("wipe-browser");
  },
  relaunchApp() {
    return ipcRenderer.invoke("relaunch-app");
  },
  onFlushState(callback) {
    if (typeof callback !== "function") return () => {};
    const listener = () => callback();
    ipcRenderer.on("flush-sealed-state", listener);
    return () => ipcRenderer.removeListener("flush-sealed-state", listener);
  },
  flushStateDone(json) {
    ipcRenderer.send("sealed-state-flush", typeof json === "string" ? json : "");
  },
  onNotice(callback) {
    if (typeof callback !== "function") return () => {};
    const listener = (_event, text) => {
      if (typeof text === "string") callback(text);
    };
    ipcRenderer.on("app-notice", listener);
    return () => ipcRenderer.removeListener("app-notice", listener);
  },
  forgetSite(pageUrl) {
    return ipcRenderer.invoke("forget-site", pageUrl);
  },
  setSitePermissions(list) {
    return ipcRenderer.invoke("set-site-permissions", Array.isArray(list) ? list : []);
  },
  clearSitePermissions(pageUrl) {
    return ipcRenderer.invoke("clear-site-permissions", pageUrl);
  },
  onSitePermission(callback) {
    if (typeof callback !== "function") return () => {};
    const listener = (_event, item) => callback(item);
    ipcRenderer.on("site-permission", listener);
    return () => ipcRenderer.removeListener("site-permission", listener);
  },
  toggleFullScreen() {
    return ipcRenderer.invoke("toggle-full-screen");
  },
  listShareSources() {
    return ipcRenderer.invoke("list-share-sources");
  },
  chooseShareSource(id, audio) {
    return ipcRenderer.invoke("choose-share-source", id, audio === true);
  },
  onMediaAction(callback) {
    if (typeof callback !== "function") return () => {};
    const listener = (_event, payload) => callback(payload);
    ipcRenderer.on("browser-media-action", listener);
    return () => ipcRenderer.removeListener("browser-media-action", listener);
  },
  onOpenTab(callback) {
    if (typeof callback !== "function") return;
    ipcRenderer.on("browser-open-tab", (_event, url) => {
      if (typeof url === "string") callback(url);
    });
  },
});
