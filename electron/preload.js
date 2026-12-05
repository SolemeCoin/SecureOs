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
  forgetSite(pageUrl) {
    return ipcRenderer.invoke("forget-site", pageUrl);
  },
  toggleFullScreen() {
    return ipcRenderer.invoke("toggle-full-screen");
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
