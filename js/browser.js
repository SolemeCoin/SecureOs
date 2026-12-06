const $ = (id) => document.getElementById(id);

const MAX_TABS = 20;
const TAB_TOKEN = crypto.randomUUID();
const LINK_HOOK = `(() => {
  if (window.__hushTabHook) return;
  window.__hushTabHook = true;
  const open = (href) => {
    try {
      const url = new URL(href, location.href);
      if (url.protocol !== "http:" && url.protocol !== "https:") return;
      console.log("hush-new-tab:${TAB_TOKEN}:" + url.href);
    } catch {
      /* ignore bad links */
    }
  };
  const linkFrom = (event) => event.target && event.target.closest && event.target.closest("a[href]");
  document.addEventListener("click", (event) => {
    const link = linkFrom(event);
    if (!link || event.button !== 0) return;
    if (!(event.ctrlKey || event.metaKey)) return;
    event.preventDefault();
    event.stopPropagation();
    open(link.href);
  }, true);
  document.addEventListener("auxclick", (event) => {
    const link = linkFrom(event);
    if (!link || event.button !== 1) return;
    event.preventDefault();
    open(link.href);
  }, true);
})();`;

const tabs = [];
const closed = [];
let activeId = 0;
let nextId = 1;
let wired = false;
let wireTries = 0;
let toast = () => {};
let deliverImage = () => {};
let canSaveFile = () => true;
let suggestIndex = -1;
let suggestItems = [];
let panelName = "bookmarks";
let progressTimer = 0;
let dragTabId = 0;
const downloads = [];
const browserData = {
  bookmarks: [],
  history: [],
  rememberHistory: true,
  blockContent: true,
  permissions: [],
};
let persistBrowser = () => {};

function readStoredList(key) {
  try {
    const parsed = JSON.parse(localStorage.getItem(key) || "[]");
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function loadList(key) {
  if (key === "hush.bookmarks") return browserData.bookmarks;
  if (key === "hush.history") return browserData.history;
  return [];
}

function saveList(key, items) {
  const next = items.slice(0, 400);
  if (key === "hush.bookmarks") browserData.bookmarks = next;
  else if (key === "hush.history") browserData.history = next;
  persistBrowser();
}

function loadBookmarks() {
  return loadList("hush.bookmarks");
}

function loadHistory() {
  return loadList("hush.history");
}

function rememberHistory() {
  return browserData.rememberHistory !== false;
}

export function setBrowserPersist(save) {
  persistBrowser = typeof save === "function" ? save : () => {};
}

function cleanPermissions(value) {
  if (!Array.isArray(value)) return [];
  const out = [];
  const seen = new Set();
  for (const item of value) {
    let origin = "";
    try {
      const url = new URL(String(item?.origin || ""));
      if (url.protocol === "https:" || url.protocol === "http:") origin = url.origin;
    } catch {
      origin = "";
    }
    const permission = typeof item?.permission === "string" ? item.permission : "";
    const key = `${origin}\n${permission}`;
    if (!origin || !permission || seen.has(key)) continue;
    seen.add(key);
    out.push({ origin, permission, allow: item.allow === true });
    if (out.length >= 400) break;
  }
  return out;
}

export function exportBrowserState() {
  return {
    bookmarks: browserData.bookmarks,
    history: browserData.history,
    rememberHistory: browserData.rememberHistory !== false,
    blockContent: browserData.blockContent !== false,
    permissions: cleanPermissions(browserData.permissions),
  };
}

export function legacyBrowserState() {
  return {
    bookmarks: readStoredList("hush.bookmarks"),
    history: readStoredList("hush.history"),
    rememberHistory: localStorage.getItem("hush.rememberHistory") !== "0",
    blockContent: localStorage.getItem("hush.blockContent") !== "0",
  };
}

export function clearLegacyBrowserStorage() {
  localStorage.removeItem("hush.bookmarks");
  localStorage.removeItem("hush.history");
  localStorage.removeItem("hush.rememberHistory");
  localStorage.removeItem("hush.blockContent");
}

export function importBrowserState(data) {
  browserData.bookmarks = Array.isArray(data?.bookmarks) ? data.bookmarks.slice(0, 400) : [];
  browserData.history = Array.isArray(data?.history) ? data.history.slice(0, 400) : [];
  browserData.rememberHistory = data?.rememberHistory !== false;
  browserData.blockContent = data?.blockContent !== false;
  browserData.permissions = cleanPermissions(data?.permissions);
  void window.hushDesktop?.setSitePermissions?.(browserData.permissions);
  if (!$("bookmark-bar")) return;
  renderBookmarkBar();
  renderBookmarkTiles();
  if (wired) void applyContentBlocker();
  if (wired && !$("browser-panel").hidden) renderPanel();
}

function hidePopups() {
  for (const id of ["browser-menu", "tab-menu", "browser-suggest", "browser-panel", "photo-picker"]) {
    const node = $(id);
    if (node) node.hidden = true;
  }
}

function selectedPickerUrls() {
  return [...document.querySelectorAll("#photo-pick-grid input:checked")].map((box) => box.value).filter(Boolean);
}

function paintPickerCount() {
  const boxes = [...document.querySelectorAll("#photo-pick-grid input")];
  const chosen = boxes.filter((box) => box.checked).length;
  $("photo-pick-count").textContent = boxes.length ? `${chosen} of ${boxes.length} selected` : "";
}

async function openPhotoPicker() {
  const tab = active();
  if (!tab || !tab.ready) {
    toast("Open a page first.");
    return;
  }
  let found = [];
  try {
    found = await tab.frame.executeJavaScript(`(() => {
      const seen = new Set();
      const rows = [];
      const images = [...document.images];
      if (document.contentType && document.contentType.startsWith("image/") && location.href) images.unshift({ currentSrc: location.href, naturalWidth: 1000, naturalHeight: 1000, alt: document.title, getBoundingClientRect: () => ({ width: 1000, height: 1000 }) });
      for (const img of images) {
        const src = img.currentSrc || img.src || "";
        if (!/^https?:/i.test(src) || seen.has(src)) continue;
        const box = img.getBoundingClientRect ? img.getBoundingClientRect() : { width: 0, height: 0 };
        const width = Math.max(img.naturalWidth || 0, box.width || 0);
        const height = Math.max(img.naturalHeight || 0, box.height || 0);
        if (width < 120 || height < 120) continue;
        seen.add(src);
        rows.push({ src, alt: String(img.alt || "").slice(0, 80) });
        if (rows.length >= 60) break;
      }
      return rows;
    })()`);
  } catch {
    toast("Could not read files on this page.");
    return;
  }
  if (!Array.isArray(found) || !found.length) {
    toast("No files found on this page.");
    return;
  }
  const grid = $("photo-pick-grid");
  grid.replaceChildren();
  for (const photo of found) {
    const tile = document.createElement("label");
    tile.className = "photo-tile on";
    const box = document.createElement("input");
    box.type = "checkbox";
    box.checked = true;
    box.value = photo.src;
    const img = document.createElement("img");
    img.alt = photo.alt || "";
    img.draggable = false;
    img.src = photo.src;
    box.addEventListener("change", () => {
      tile.classList.toggle("on", box.checked);
      paintPickerCount();
    });
    tile.append(box, img);
    grid.append(tile);
  }
  paintPickerCount();
  $("photo-picker").hidden = false;
}

function recordVisit(tab) {
  if (!rememberHistory() || !tab.url || tab.url === "about:blank") return;
  const items = loadHistory().filter((item) => item.url !== tab.url);
  items.unshift({ url: tab.url, title: labelFor(tab), visited: Date.now() });
  saveList("hush.history", items);
}

function patchHistoryTitle(tab) {
  if (!tab.url || !tab.title) return;
  const items = loadHistory();
  const found = items.find((item) => item.url === tab.url);
  if (!found || found.title === tab.title) return;
  found.title = tab.title;
  saveList("hush.history", items);
}

function isBookmarked(url) {
  return loadBookmarks().some((item) => item.url === url);
}

function toggleBookmark() {
  const tab = active();
  if (!tab || !safeHttp(tab.url)) {
    toast("Open a page before bookmarking it.");
    return;
  }
  let items = loadBookmarks();
  if (isBookmarked(tab.url)) items = items.filter((item) => item.url !== tab.url);
  else items.unshift({ url: tab.url, title: labelFor(tab), added: Date.now() });
  saveList("hush.bookmarks", items);
  updateChrome();
  renderBookmarkBar();
  renderBookmarkTiles();
  if (!$("browser-panel").hidden && panelName === "bookmarks") renderPanel();
}

function renderBookmarkBar() {
  const bar = $("bookmark-bar");
  const items = loadBookmarks();
  bar.replaceChildren();
  bar.hidden = items.length === 0;
  for (const item of items) {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "bookmark-chip";
    button.textContent = item.title || item.url;
    button.title = item.url;
    button.addEventListener("click", () => navigate(active(), item.url));
    button.addEventListener("auxclick", (event) => {
      if (event.button !== 1) return;
      event.preventDefault();
      createTab(item.url, false);
    });
    bar.append(button);
  }
}

function renderBookmarkTiles() {
  const host = $("bookmark-tiles");
  if (!host) return;
  host.replaceChildren();
  for (const item of loadBookmarks().slice(0, 8)) {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "bookmark-tile";
    let site = item.url;
    try { site = new URL(item.url).hostname.replace(/^www\./, ""); } catch { /* keep the address */ }
    const mark = document.createElement("span");
    mark.className = "tile-mark";
    mark.textContent = (item.title || site || "?").trim().slice(0, 1).toUpperCase();
    const text = document.createElement("span");
    text.className = "tile-copy";
    const title = document.createElement("strong");
    title.textContent = item.title || site;
    const detail = document.createElement("small");
    detail.textContent = site;
    text.append(title, detail);
    button.append(mark, text);
    button.addEventListener("click", () => navigate(active(), item.url));
    host.append(button);
  }
}

function hideSuggest() {
  $("browser-suggest").hidden = true;
  suggestItems = [];
  suggestIndex = -1;
}

function paintSuggest() {
  const box = $("browser-suggest");
  box.replaceChildren();
  if (!suggestItems.length) {
    box.hidden = true;
    return;
  }
  suggestItems.forEach((item, index) => {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "suggest-row";
    button.classList.toggle("on", index === suggestIndex);
    const kind = document.createElement("span");
    kind.textContent = item.kind;
    const title = document.createElement("strong");
    title.textContent = item.title || item.url;
    const url = document.createElement("small");
    url.textContent = item.url;
    button.append(kind, title, url);
    button.addEventListener("mousedown", (event) => {
      event.preventDefault();
      chooseSuggestion(item);
    });
    box.append(button);
  });
  box.hidden = false;
}

function updateSuggest() {
  const query = $("browser-url").value.trim().toLowerCase();
  if (!query) {
    hideSuggest();
    return;
  }
  const rows = [];
  for (const item of loadBookmarks()) {
    if (`${item.title} ${item.url}`.toLowerCase().includes(query)) rows.push({ ...item, kind: "Bookmark" });
  }
  for (const item of loadHistory()) {
    if (rows.some((row) => row.url === item.url)) continue;
    if (`${item.title} ${item.url}`.toLowerCase().includes(query)) rows.push({ ...item, kind: "History" });
    if (rows.length >= 8) break;
  }
  suggestItems = rows.slice(0, 8);
  suggestIndex = -1;
  paintSuggest();
}

function chooseSuggestion(item) {
  hideSuggest();
  $("browser-url").value = item.url;
  const tab = active();
  if (!tab) createTab(item.url, false);
  else navigate(tab, item.url);
}

function startProgress() {
  const bar = $("browser-progress");
  bar.hidden = false;
  bar.style.width = "14%";
  clearInterval(progressTimer);
  progressTimer = window.setInterval(() => {
    const current = Number.parseFloat(bar.style.width) || 14;
    if (current < 86) bar.style.width = `${current + 7}%`;
  }, 380);
}

function finishProgress() {
  clearInterval(progressTimer);
  const bar = $("browser-progress");
  bar.style.width = "100%";
  window.setTimeout(() => {
    bar.hidden = true;
    bar.style.width = "0";
  }, 220);
}

function openMenu(menu, x, y, actions) {
  menu.replaceChildren();
  for (const action of actions) {
    const button = document.createElement("button");
    button.type = "button";
    button.textContent = action[0];
    button.addEventListener("click", () => {
      menu.hidden = true;
      action[1]();
    });
    menu.append(button);
  }
  menu.hidden = false;
  const width = 220;
  menu.style.left = `${Math.max(8, Math.min(x, window.innerWidth - width - 8))}px`;
  menu.style.top = `${Math.max(8, Math.min(y, window.innerHeight - actions.length * 40 - 8))}px`;
}

function contentBlocking() {
  return browserData.blockContent !== false;
}

function applyContentBlocker() {
  return window.hushDesktop.setContentBlocker?.(contentBlocking());
}

function toggleContentBlocker() {
  browserData.blockContent = !contentBlocking();
  void applyContentBlocker();
  persistBrowser();
  toast(contentBlocking() ? "Ads and trackers are blocked." : "Ads and trackers are allowed.");
}

async function forgetCurrentSite() {
  const tab = active();
  const url = safeHttp(tab?.url);
  if (!url) {
    toast("Open a page first.");
    return;
  }
  const cleared = await window.hushDesktop.forgetSite?.(url);
  let origin = "";
  try {
    origin = new URL(url).origin;
  } catch {
    origin = "";
  }
  if (origin) {
    browserData.permissions = browserData.permissions.filter((item) => item.origin !== origin);
    persistBrowser();
    await window.hushDesktop.clearSitePermissions?.(url);
  }
  if (!cleared) {
    toast("Could not clear data for this site.");
    return;
  }
  toast("Site data cleared.");
  try {
    tab.frame.reload();
  } catch {
    /* The guest page is not attached yet. */
  }
}

const MEDIA_SCRIPT = {
  pip: `(() => {
    const videos = [...document.querySelectorAll("video")];
    const video = videos.find((item) => !item.paused && item.readyState >= 2) || videos[0];
    if (!video) return "none";
    if (document.pictureInPictureElement) return document.exitPictureInPicture().then(() => "exit", () => "fail");
    if (!document.pictureInPictureEnabled || video.disablePictureInPicture) return "fail";
    return video.requestPictureInPicture().then(() => "enter", () => "fail");
  })()`,
  fullscreen: `(() => {
    if (document.fullscreenElement) return document.exitFullscreen().then(() => "exit", () => "fail");
    const videos = [...document.querySelectorAll("video")];
    const video = videos.find((item) => !item.paused && item.readyState >= 2) || videos[0];
    const target = video || document.documentElement;
    return target.requestFullscreen().then(() => "enter", () => "fail");
  })()`,
};

async function runMediaAction(action, tab = active()) {
  if (!tab?.frame || typeof tab.frame.executeJavaScript !== "function") {
    if (action === "fullscreen") await window.hushDesktop.toggleFullScreen?.();
    return;
  }
  let result = "fail";
  try {
    result = await tab.frame.executeJavaScript(MEDIA_SCRIPT[action], true);
  } catch {
    result = "fail";
  }
  if (action === "pip" && (result === "none" || result === "fail")) toast("No video on this page can use picture in picture.");
  if (action === "fullscreen" && result === "fail") await window.hushDesktop.toggleFullScreen?.();
}

function openBrowserMenu(x, y) {
  openMenu($("browser-menu"), x, y, [
    ["Bookmarks", () => openPanel("bookmarks")],
    ["History", () => openPanel("history")],
    ["Downloads", () => openPanel("downloads")],
    ["Full screen", () => void runMediaAction("fullscreen")],
    ["Picture in picture", () => void runMediaAction("pip")],
    ["Forget this site", () => void forgetCurrentSite()],
    [contentBlocking() ? "Allow ads and trackers" : "Block ads and trackers", toggleContentBlocker],
    ["Zoom in", () => setZoom((active()?.zoom || 1) + 0.1)],
    ["Zoom out", () => setZoom((active()?.zoom || 1) - 0.1)],
    ["Reset zoom", () => setZoom(1)],
    ["Clear history", clearHistory],
  ]);
}

function openTabMenu(tab, x, y) {
  openMenu($("tab-menu"), x, y, [
    ["Close", () => closeTab(tab.id)],
    ["Close other tabs", () => closeOthers(tab.id)],
    ["Close tabs to the right", () => closeRight(tab.id)],
    ["Duplicate", () => { if (tab.url) createTab(tab.url, false); }],
    [tab.pinned ? "Unpin" : "Pin", () => setPinned(tab.id, !tab.pinned)],
    [tab.muted ? "Unmute" : "Mute", () => setMuted(tab)],
    ["Copy address", () => copyAddress(tab.url)],
  ]);
}

function closeOthers(id) {
  for (const tab of [...tabs]) {
    if (tab.id !== id) closeTab(tab.id);
  }
}

function closeRight(id) {
  const index = tabs.findIndex((tab) => tab.id === id);
  if (index < 0) return;
  while (tabs.length > index + 1) closeTab(tabs[tabs.length - 1].id);
}

function setPinned(id, pinned) {
  const index = tabs.findIndex((tab) => tab.id === id);
  if (index < 0) return;
  const [tab] = tabs.splice(index, 1);
  tab.pinned = pinned;
  if (pinned) tabs.unshift(tab);
  else {
    const spot = tabs.findIndex((item) => !item.pinned);
    if (spot < 0) tabs.push(tab);
    else tabs.splice(spot, 0, tab);
  }
  renderTabs();
}

function setMuted(tab) {
  tab.muted = !tab.muted;
  try {
    tab.frame.setAudioMuted(tab.muted);
  } catch {
    /* The guest page is not attached yet. */
  }
  renderTabs();
}

async function copyAddress(url) {
  if (!url || url === "about:blank") return;
  try {
    await navigator.clipboard.writeText(url);
    toast("Address copied.");
  } catch {
    toast("Could not copy that address.");
  }
}

function clearHistory() {
  saveList("hush.history", []);
  if (panelName === "history") renderPanel();
  toast("History cleared from this computer.");
}

function openPanel(name) {
  panelName = name;
  $("browser-panel").hidden = false;
  $("browser-menu").hidden = true;
  renderPanel();
}

function renderPanel() {
  for (const button of document.querySelectorAll(".panel-switch button")) {
    button.classList.toggle("on", button.dataset.panel === panelName);
  }
  const body = $("panel-body");
  body.replaceChildren();
  if (panelName === "bookmarks") renderSavedRows(body, loadBookmarks(), "No bookmarks yet.", removeBookmark);
  else if (panelName === "history") {
    const memory = document.createElement("label");
    memory.className = "check";
    const box = document.createElement("input");
    box.type = "checkbox";
    box.checked = rememberHistory();
    box.addEventListener("change", () => {
      browserData.rememberHistory = box.checked;
      persistBrowser();
    });
    const text = document.createElement("span");
    text.textContent = "Remember pages on this computer";
    memory.append(box, text);
    body.append(memory);
    renderSavedRows(body, loadHistory(), "No history yet.", null);
    const clear = document.createElement("button");
    clear.type = "button";
    clear.className = "panel-action";
    clear.textContent = "Clear history";
    clear.addEventListener("click", clearHistory);
    body.append(clear);
  } else renderDownloads(body);
}

function renderSavedRows(body, items, empty, remove) {
  if (!items.length) {
    const note = document.createElement("p");
    note.textContent = empty;
    body.append(note);
    return;
  }
  for (const item of items) {
    const row = document.createElement("div");
    row.className = "panel-row";
    const open = document.createElement("button");
    open.type = "button";
    open.className = "panel-row";
    const title = document.createElement("strong");
    title.textContent = item.title || item.url;
    const url = document.createElement("small");
    url.textContent = item.url;
    open.append(title, url);
    open.addEventListener("click", () => navigate(active(), item.url));
    row.append(open);
    if (remove) {
      const drop = document.createElement("button");
      drop.type = "button";
      drop.className = "text-button";
      drop.textContent = "Remove";
      drop.addEventListener("click", () => remove(item.url));
      row.append(drop);
    }
    body.append(row);
  }
}

function removeBookmark(url) {
  saveList("hush.bookmarks", loadBookmarks().filter((item) => item.url !== url));
  updateChrome();
  renderBookmarkBar();
  renderBookmarkTiles();
  renderPanel();
}

function renderDownloads(body) {
  if (!downloads.length) {
    const note = document.createElement("p");
    note.textContent = "Downloads stay in this app and are encrypted when you lock or quit.";
    body.append(note);
    return;
  }
  for (const item of downloads) {
    const row = document.createElement("div");
    row.className = "panel-row";
    const title = document.createElement("strong");
    title.textContent = item.filename || "Download";
    const detail = document.createElement("small");
    detail.textContent = item.state === "completed" ? "Finished" : item.state === "progress" ? "Downloading" : item.state;
    row.append(title, detail);
    if (item.state === "completed" && item.savePath && window.hushDesktop?.openDownload) {
      const actions = document.createElement("div");
      actions.className = "panel-actions";
      const open = document.createElement("button");
      open.type = "button";
      open.className = "ghost";
      open.textContent = "Open";
      open.addEventListener("click", () => window.hushDesktop.openDownload(item.savePath));
      const show = document.createElement("button");
      show.type = "button";
      show.className = "ghost";
      show.textContent = "Show";
      show.addEventListener("click", () => window.hushDesktop.showDownload(item.savePath));
      const save = document.createElement("button");
      save.type = "button";
      save.className = "ghost";
      save.textContent = "Save file";
      save.addEventListener("click", () => {
        window.hushDesktop.readDownloadImage(item.savePath).then(
          (image) => deliverImage(image),
          () => toast("Could not save that file.")
        );
      });
      actions.append(open, show, save);
      row.append(actions);
    }
    body.append(row);
  }
}

function paintDownloadMeter() {
  const meter = $("download-meter");
  if (!meter) return;
  const activeDownloads = downloads.filter((item) => item.state === "progress");
  if (!activeDownloads.length) {
    meter.hidden = true;
    return;
  }
  const item = activeDownloads[0];
  const total = Number(item.total) || 0;
  const received = Number(item.received) || 0;
  const ratio = total > 0 ? Math.min(1, received / total) : 0;
  const name = activeDownloads.length > 1 ? `${activeDownloads.length} downloads` : (item.filename || "Download");
  $("download-meter-label").textContent = total ? `${name} · ${Math.round(ratio * 100)}%` : name;
  $("download-meter-fill").style.width = total ? `${Math.round(ratio * 100)}%` : "35%";
  meter.hidden = false;
}

function upsertDownload(item) {
  const index = downloads.findIndex((row) => row.id === item.id);
  if (index >= 0) downloads[index] = { ...downloads[index], ...item };
  else downloads.unshift(item);
  paintDownloadMeter();
  if (!$("browser-panel").hidden && panelName === "downloads") renderPanel();
}

function safeHttp(value) {
  try {
    const url = new URL(value);
    if (url.protocol !== "http:" && url.protocol !== "https:") return "";
    return url.href;
  } catch {
    return "";
  }
}

function normalizeUrl(raw) {
  const text = raw.trim();
  if (!text) return "";
  const candidate = /^[a-z][a-z0-9+.-]*:/i.test(text)
    ? text
    : text.includes(" ") || !text.includes(".")
      ? ""
      : `https://${text}`;
  if (!candidate) return `https://www.google.com/search?q=${encodeURIComponent(text)}`;
  return safeHttp(candidate);
}

function active() {
  return tabs.find((tab) => tab.id === activeId) || null;
}

function labelFor(tab) {
  if (tab.title) return tab.title;
  try {
    if (tab.url && tab.url !== "about:blank") return new URL(tab.url).hostname;
  } catch {
    /* keep the fallback */
  }
  return "New tab";
}

function showLibraryMode() {
  const libraryView = $("library-view");
  const browserView = $("browser-view");
  if (libraryView) libraryView.hidden = false;
  if (browserView) browserView.hidden = true;
  const messagesView = $("messages-view");
  if (messagesView) messagesView.hidden = true;
  $("mode-library")?.classList.add("on");
  $("mode-browser")?.classList.remove("on");
  $("mode-messages")?.classList.remove("on");
  $("library")?.classList.remove("in-browser");
  $("library")?.classList.remove("in-messages");
  hidePopups();
}

function showBrowserMode() {
  $("library-view").hidden = true;
  $("browser-view").hidden = false;
  const messagesView = $("messages-view");
  if (messagesView) messagesView.hidden = true;
  $("mode-library").classList.remove("on");
  $("mode-messages")?.classList.remove("on");
  $("mode-browser").classList.add("on");
  $("library").classList.remove("in-messages");
  $("library").classList.add("in-browser");
  updateChrome();
  const tab = active();
  if (!tab || !tab.url || tab.url === "about:blank") $("browser-url").focus();
}

function updateChrome() {
  const tab = active();
  const input = $("browser-url");
  if (tab && document.activeElement !== input) {
    input.value = tab.url && tab.url !== "about:blank" ? tab.url : "";
  }
  let canBack = false;
  let canForward = false;
  try {
    canBack = !!(tab && tab.frame.canGoBack());
    canForward = !!(tab && tab.frame.canGoForward());
  } catch {
    /* The guest page is not attached yet. */
  }
  $("browser-back").disabled = !canBack;
  $("browser-forward").disabled = !canForward;
  const reload = $("browser-reload");
  reload.classList.toggle("is-stop", Boolean(tab && tab.loading));
  reload.title = tab && tab.loading ? "Stop" : "Reload";
  reload.setAttribute("aria-label", tab && tab.loading ? "Stop" : "Reload");
  const secure = $("browser-secure");
  const pageUrl = tab && tab.url && tab.url !== "about:blank" ? tab.url : "";
  secure.hidden = !pageUrl;
  if (pageUrl) {
    const https = pageUrl.startsWith("https:");
    secure.textContent = https ? "Secure" : "Not secure";
    secure.classList.toggle("bad", !https);
  }
  const star = $("browser-star");
  const marked = pageUrl && isBookmarked(pageUrl);
  star.textContent = marked ? "★" : "☆";
  star.classList.toggle("on", marked);
  const pageType = String(tab && tab.contentType || "");
  $("browser-save").classList.toggle("on", pageType.startsWith("image/") || pageType.startsWith("video/"));
  const blank = !tab || !tab.url || tab.url === "about:blank";
  $("browser-hint").hidden = !blank;
  for (const frame of document.querySelectorAll(".browser-frame")) {
    frame.classList.toggle("active", tab && frame === tab.frame);
  }
}

function renderTabs() {
  const list = $("tab-list");
  list.replaceChildren();
  for (const tab of tabs) {
    const item = document.createElement("div");
    item.className = "tab";
    item.classList.toggle("active", tab.id === activeId);
    item.classList.toggle("loading", tab.loading);
    item.classList.toggle("pinned", tab.pinned);
    item.classList.toggle("muted", tab.muted);
    item.dataset.id = String(tab.id);
    item.draggable = true;
    item.role = "tab";
    item.tabIndex = 0;
    item.setAttribute("aria-selected", tab.id === activeId ? "true" : "false");
    item.title = labelFor(tab);
    if (tab.favicon) {
      const icon = document.createElement("img");
      icon.className = "tab-icon";
      icon.alt = "";
      icon.src = tab.favicon;
      item.append(icon);
    }
    const title = document.createElement("span");
    title.className = "tab-title";
    title.textContent = labelFor(tab);
    const close = document.createElement("button");
    close.type = "button";
    close.className = "tab-close";
    close.dataset.close = String(tab.id);
    close.setAttribute("aria-label", `Close ${labelFor(tab)}`);
    close.textContent = "×";
    item.append(title, close);
    item.addEventListener("dragstart", (event) => {
      if (event.target.closest(".tab-close")) {
        event.preventDefault();
        return;
      }
      dragTabId = tab.id;
      item.classList.add("dragging");
      event.dataTransfer.effectAllowed = "move";
      event.dataTransfer.setData("text/plain", String(tab.id));
    });
    item.addEventListener("dragend", () => {
      dragTabId = 0;
      item.classList.remove("dragging");
      for (const node of document.querySelectorAll(".tab.drag-over")) node.classList.remove("drag-over");
    });
    item.addEventListener("dragover", (event) => {
      event.preventDefault();
      event.dataTransfer.dropEffect = "move";
      item.classList.add("drag-over");
    });
    item.addEventListener("dragleave", () => item.classList.remove("drag-over"));
    item.addEventListener("drop", (event) => {
      event.preventDefault();
      item.classList.remove("drag-over");
      reorderTabs(dragTabId, tab.id);
    });
    item.addEventListener("auxclick", (event) => {
      if (event.button !== 1) return;
      event.preventDefault();
      closeTab(tab.id);
    });
    item.addEventListener("contextmenu", (event) => {
      event.preventDefault();
      openTabMenu(tab, event.clientX, event.clientY);
    });
    list.append(item);
  }
  const current = list.querySelector(".tab.active");
  current?.scrollIntoView({ inline: "nearest", block: "nearest" });
}

function reorderTabs(fromId, toId) {
  if (!fromId || fromId === toId) return;
  const from = tabs.findIndex((tab) => tab.id === fromId);
  const to = tabs.findIndex((tab) => tab.id === toId);
  if (from < 0 || to < 0) return;
  const [moved] = tabs.splice(from, 1);
  const target = tabs.find((tab) => tab.id === toId);
  if (target) moved.pinned = target.pinned;
  const insertAt = tabs.findIndex((tab) => tab.id === toId);
  tabs.splice(insertAt, 0, moved);
  const pinned = tabs.filter((tab) => tab.pinned);
  const rest = tabs.filter((tab) => !tab.pinned);
  tabs.splice(0, tabs.length, ...pinned, ...rest);
  renderTabs();
}

function selectTab(id) {
  if (!tabs.some((tab) => tab.id === id)) return;
  activeId = id;
  renderTabs();
  updateChrome();
}

function bindFrame(tab) {
  const { frame } = tab;
  frame.addEventListener("dom-ready", () => {
    tab.ready = true;
    frame.executeJavaScript(LINK_HOOK).catch(() => {});
    if (typeof frame.setZoomFactor === "function") frame.setZoomFactor(tab.zoom);
    if (tab.pending) {
      const next = tab.pending;
      tab.pending = "";
      frame.loadURL(next);
    }
  });
  frame.addEventListener("did-start-loading", () => {
    tab.loading = true;
    tab.contentType = "";
    if (tab.id === activeId) startProgress();
    renderTabs();
    updateChrome();
  });
  frame.addEventListener("did-stop-loading", () => {
    tab.loading = false;
    if (tab.id === activeId) finishProgress();
    frame.executeJavaScript("document.contentType").then(
      (type) => {
        tab.contentType = typeof type === "string" ? type : "";
        if (tab.id === activeId) updateChrome();
      },
      () => {}
    );
    renderTabs();
    updateChrome();
  });
  const remember = (url) => {
    if (!url) return;
    tab.url = url;
    if (url === "about:blank") tab.title = "";
    renderTabs();
    updateChrome();
  };
  frame.addEventListener("did-navigate", (event) => {
    remember(event.url);
    recordVisit(tab);
  });
  frame.addEventListener("did-navigate-in-page", (event) => remember(event.url));
  frame.addEventListener("page-title-updated", (event) => {
    tab.title = event.title || "";
    patchHistoryTitle(tab);
    renderTabs();
    updateChrome();
  });
  frame.addEventListener("update-target-url", (event) => {
    if (tab.id !== activeId) return;
    const status = $("browser-status");
    status.textContent = event.url || "";
    status.hidden = !event.url;
  });
  frame.addEventListener("page-favicon-updated", (event) => {
    const icon = (event.favicons || []).find((item) => /^https?:/i.test(item));
    tab.favicon = icon || "";
    renderTabs();
  });
  frame.addEventListener("did-fail-load", (event) => {
    tab.loading = false;
    renderTabs();
    updateChrome();
    if (event.errorCode === -3 || tab.id !== activeId) return;
    toast("That page did not load.");
  });
  frame.addEventListener("console-message", (event) => {
    const message = event.message || "";
    const prefix = `hush-new-tab:${TAB_TOKEN}:`;
    if (!message.startsWith(prefix)) return;
    const url = safeHttp(message.slice(prefix.length));
    if (url) createTab(url, false);
  });
  frame.addEventListener("found-in-page", (event) => {
    if (tab.id !== activeId) return;
    const result = event.result || {};
    const matches = Number(result.matches) || 0;
    const ordinal = Number(result.activeMatchOrdinal) || 0;
    $("find-count").textContent = matches ? `${ordinal} of ${matches}` : "No matches";
  });
}

function navigate(tab, url) {
  const destination = safeHttp(url);
  if (!tab || !destination) return;
  if (tab.ready) tab.frame.loadURL(destination);
  else tab.pending = destination;
}

function createTab(url, focusAddress = true) {
  if (tabs.length >= MAX_TABS) {
    toast(`Close a tab first. ${MAX_TABS} are already open.`);
    return null;
  }
  const id = nextId;
  nextId += 1;
  const frame = document.createElement("webview");
  const destination = safeHttp(url);
  frame.className = "browser-frame";
  frame.setAttribute("partition", "persist:hush-browser");
  frame.setAttribute("allowpopups", "true");
  frame.allowpopups = true;
  frame.setAttribute("webpreferences", "contextIsolation=yes,nodeIntegration=no,sandbox=no");
  frame.setAttribute("src", destination || "about:blank");
  const tab = {
    id,
    frame,
    title: "",
    url: destination || "",
    loading: Boolean(destination),
    favicon: "",
    zoom: active()?.zoom || 1,
    ready: false,
    pending: "",
    pinned: false,
    muted: false,
    contentType: "",
  };
  bindFrame(tab);
  $("browser-stack").append(frame);
  tabs.push(tab);
  selectTab(id);
  if (focusAddress && !$("browser-view").hidden && !destination) {
    $("browser-url").focus();
    $("browser-url").select();
  }
  return tab;
}

function closeTab(id) {
  const index = tabs.findIndex((tab) => tab.id === id);
  if (index < 0) return;
  const tab = tabs[index];
  if (tab.url && tab.url !== "about:blank") closed.push(tab.url);
  if (closed.length > 10) closed.shift();
  try {
    tab.frame.stopFindInPage("clearSelection");
  } catch {
    /* find was not running */
  }
  tab.frame.remove();
  tabs.splice(index, 1);
  if (!tabs.length) {
    createTab("", false);
    return;
  }
  selectTab(tabs[Math.min(index, tabs.length - 1)].id);
}

function cycle(delta) {
  if (tabs.length < 2) return;
  const index = tabs.findIndex((tab) => tab.id === activeId);
  const next = tabs[(index + delta + tabs.length) % tabs.length];
  selectTab(next.id);
}

function reloadOrStop() {
  const tab = active();
  if (!tab) return;
  if (tab.loading) tab.frame.stop();
  else tab.frame.reload();
}

function goHome() {
  const tab = active();
  if (!tab) return;
  tab.url = "";
  tab.title = "";
  tab.favicon = "";
  try {
    tab.frame.loadURL("about:blank");
  } catch {
    tab.frame.setAttribute("src", "about:blank");
  }
  updateChrome();
  renderBookmarkTiles();
}

function go(delta) {
  const tab = active();
  if (!tab) return;
  try {
    if (delta < 0 && tab.frame.canGoBack()) tab.frame.goBack();
    if (delta > 0 && tab.frame.canGoForward()) tab.frame.goForward();
  } catch {
    /* The guest page is not attached yet. */
  }
}

function setZoom(next) {
  const tab = active();
  if (!tab || typeof tab.frame.setZoomFactor !== "function") return;
  tab.zoom = Math.min(2, Math.max(0.5, Math.round(next * 10) / 10));
  tab.frame.setZoomFactor(tab.zoom);
}

function openFind() {
  if ($("browser-view").hidden) return;
  $("find-bar").hidden = false;
  $("find-text").focus();
  $("find-text").select();
}

function closeFind() {
  $("find-bar").hidden = true;
  $("find-count").textContent = "";
  const tab = active();
  if (!tab) return;
  try {
    tab.frame.stopFindInPage("clearSelection");
  } catch {
    /* find was not running */
  }
}

function runFind(forward) {
  const tab = active();
  const text = $("find-text").value;
  if (!tab || !text || typeof tab.frame.findInPage !== "function") return;
  tab.frame.findInPage(text, { forward, findNext: true });
}

function browserIsOpen() {
  return !$("browser-view").hidden;
}

function handleShortcut(name) {
  if (name === "full-screen") {
    if (browserIsOpen()) void runMediaAction("fullscreen");
    else void window.hushDesktop.toggleFullScreen?.();
    return;
  }
  if (name === "new-tab") {
    showBrowserMode();
    createTab("");
    return;
  }
  if (name === "reopen-tab") {
    const url = closed.pop();
    if (!url) return;
    showBrowserMode();
    createTab(url, false);
    return;
  }
  if (name === "history") {
    showBrowserMode();
    openPanel("history");
    return;
  }
  if (name === "downloads") {
    showBrowserMode();
    openPanel("downloads");
    return;
  }
  if (name === "bookmark") {
    if (browserIsOpen()) toggleBookmark();
    return;
  }
  if (!browserIsOpen()) return;
  if (name === "close-tab") closeTab(activeId);
  else if (name === "next-tab") cycle(1);
  else if (name === "prev-tab") cycle(-1);
  else if (name === "focus-address") {
    $("browser-url").focus();
    $("browser-url").select();
  } else if (name === "find") openFind();
  else if (name === "reload") reloadOrStop();
  else if (name === "back") go(-1);
  else if (name === "forward") go(1);
  else if (name === "zoom-in") setZoom((active()?.zoom || 1) + 0.1);
  else if (name === "zoom-out") setZoom((active()?.zoom || 1) - 0.1);
  else if (name === "zoom-reset") setZoom(1);
  else if (/^tab-[1-9]$/.test(name)) {
    const index = Number(name.slice(4)) - 1;
    if (tabs[index]) selectTab(tabs[index].id);
  }
}

function dropTabs() {
  closeFind();
  hidePopups();
  finishProgress();
  closed.length = 0;
  while (tabs.length) {
    const tab = tabs.pop();
    tab.frame.style.display = "none";
    tab.frame.remove();
  }
  activeId = 0;
  const browserView = $("browser-view");
  if (browserView) browserView.hidden = true;
}

export function suspendBrowser() {
  dropTabs();
  if (wired) createTab("", false);
  showLibraryMode();
}

export function closeBrowser() {
  dropTabs();
}

export function reopenBrowser() {
  if (wired && !tabs.length) createTab("", false);
}

async function saveRemoteVideo(tab, url) {
  if (!canSaveFile()) {
    toast("Unlock Notes before saving a file.");
    return;
  }
  const destination = safeHttp(url);
  if (!tab?.frame || typeof tab.frame.downloadURL !== "function" || typeof tab.frame.getWebContentsId !== "function" || !destination) {
    toast("That video cannot be saved.");
    return;
  }
  const contentsId = tab.frame.getWebContentsId();
  const armed = await window.hushDesktop.expectLibraryDownload?.(contentsId);
  if (!armed) {
    toast("That video cannot be saved.");
    return;
  }
  try {
    tab.frame.downloadURL(destination);
  } catch {
    await window.hushDesktop.cancelLibraryDownload?.(contentsId);
    toast("That video cannot be saved.");
  }
}

function savePageFile() {
  const tab = active();
  const type = String(tab && tab.contentType || "");
  if (type.startsWith("video/") && safeHttp(tab?.url)) {
    void saveRemoteVideo(tab, tab.url);
    return;
  }
  const pageIsImage = type.startsWith("image/");
  if (!pageIsImage || !safeHttp(tab.url)) {
    toast("Right-click a picture and choose Save image, or right-click a video and choose Save video.");
    return;
  }
  deliverImage({ url: tab.url, pageUrl: tab.url });
}

export function wireBrowser(notify, addImage, allowSave) {
  if (wired || window.hushDesktop?.isDesktop !== true) return;
  const probe = document.createElement("webview");
  if (typeof probe.loadURL !== "function") {
    if (wireTries < 50) {
      wireTries += 1;
      window.setTimeout(() => wireBrowser(notify, addImage, allowSave), 100);
    }
    return;
  }
  wired = true;
  toast = notify;
  window.hushDesktop.onSitePermission?.((item) => {
    const [next] = cleanPermissions([item]);
    if (!next) return;
    browserData.permissions = browserData.permissions.filter(
      (row) => !(row.origin === next.origin && row.permission === next.permission)
    );
    browserData.permissions.push(next);
    persistBrowser();
  });
  if (typeof addImage === "function") deliverImage = addImage;
  if (typeof allowSave === "function") canSaveFile = allowSave;

  $("mode-library").hidden = false;
  $("mode-browser").hidden = false;
  $("mode-library").addEventListener("click", showLibraryMode);
  $("mode-browser").addEventListener("click", showBrowserMode);
  $("tab-new").addEventListener("click", () => {
    showBrowserMode();
    createTab("");
  });
  $("tab-list").addEventListener("click", (event) => {
    const close = event.target.closest("[data-close]");
    if (close) {
      event.stopPropagation();
      closeTab(Number(close.dataset.close));
      return;
    }
    const tab = event.target.closest(".tab");
    if (tab) selectTab(Number(tab.dataset.id));
  });
  $("browser-form").addEventListener("submit", (event) => {
    event.preventDefault();
    if (!$("browser-suggest").hidden && suggestItems[suggestIndex]) {
      chooseSuggestion(suggestItems[suggestIndex]);
      return;
    }
    hideSuggest();
    const destination = normalizeUrl($("browser-url").value);
    if (!destination) {
      toast("Enter a web address.");
      return;
    }
    $("browser-url").value = destination;
    const tab = active();
    if (!tab) createTab(destination, false);
    else navigate(tab, destination);
  });
  $("browser-back").addEventListener("click", () => go(-1));
  $("browser-forward").addEventListener("click", () => go(1));
  $("browser-reload").addEventListener("click", reloadOrStop);
  $("browser-home").addEventListener("click", goHome);
  $("browser-star").addEventListener("click", toggleBookmark);
  $("browser-save").addEventListener("click", savePageFile);
  $("newtab-go")?.addEventListener("click", () => {
    const input = $("browser-url");
    input.focus();
    input.select();
  });
  $("browser-pick").addEventListener("click", () => void openPhotoPicker());
  $("photo-pick-close").addEventListener("click", () => {
    $("photo-picker").hidden = true;
  });
  $("photo-pick-all").addEventListener("click", () => {
    const boxes = [...document.querySelectorAll("#photo-pick-grid input")];
    const check = boxes.some((box) => !box.checked);
    for (const box of boxes) {
      box.checked = check;
      box.closest(".photo-tile")?.classList.toggle("on", check);
    }
    paintPickerCount();
  });
  $("photo-pick-add").addEventListener("click", async () => {
    const urls = selectedPickerUrls();
    if (!urls.length) {
      toast("Select at least one file.");
      return;
    }
    const pageUrl = active()?.url || "";
    $("photo-picker").hidden = true;
    for (const url of urls) {
      await deliverImage({ url, pageUrl });
    }
  });
  $("panel-close").addEventListener("click", () => {
    $("browser-panel").hidden = true;
  });
  window.hushDesktop.onSaveImage?.((payload) => deliverImage(payload));
  window.hushDesktop.onSaveMedia?.((payload) => {
    const tab = tabs.find((item) => item.frame.getWebContentsId?.() === payload?.contentsId) || active();
    void saveRemoteVideo(tab, payload?.url);
  });
  window.hushDesktop.onMediaAction?.((payload) => {
    const tab = tabs.find((item) => item.frame.getWebContentsId?.() === payload?.contentsId) || active();
    if (payload?.action === "pip" || payload?.action === "fullscreen") void runMediaAction(payload.action, tab);
  });
  void applyContentBlocker();
  $("browser-url").addEventListener("input", updateSuggest);
  $("browser-url").addEventListener("keydown", (event) => {
    if ($("browser-suggest").hidden) return;
    if (event.key === "ArrowDown") {
      event.preventDefault();
      suggestIndex = Math.min(suggestItems.length - 1, suggestIndex + 1);
      paintSuggest();
    } else if (event.key === "ArrowUp") {
      event.preventDefault();
      suggestIndex = Math.max(-1, suggestIndex - 1);
      paintSuggest();
    }
  });
  $("browser-menu-button").addEventListener("click", (event) => {
    event.stopPropagation();
    if (!$("browser-menu").hidden) {
      $("browser-menu").hidden = true;
      return;
    }
    const rect = event.currentTarget.getBoundingClientRect();
    openBrowserMenu(rect.right - 220, rect.bottom + 8);
  });
  document.querySelector(".panel-switch").addEventListener("click", (event) => {
    const button = event.target.closest("[data-panel]");
    if (button) openPanel(button.dataset.panel);
  });
  document.addEventListener("mousedown", (event) => {
    if (!$("browser-menu").hidden && !event.target.closest("#browser-menu") && event.target !== $("browser-menu-button")) {
      $("browser-menu").hidden = true;
    }
    if (!$("tab-menu").hidden && !event.target.closest("#tab-menu")) $("tab-menu").hidden = true;
  });
  window.hushDesktop.onDownload?.((item) => upsertDownload(item));
  $("find-bar").addEventListener("submit", (event) => {
    event.preventDefault();
    runFind(true);
  });
  $("find-next").addEventListener("click", () => runFind(true));
  $("find-prev").addEventListener("click", () => runFind(false));
  $("find-close").addEventListener("click", closeFind);
  $("find-text").addEventListener("keydown", (event) => {
    if (event.key === "Enter" && event.shiftKey) {
      event.preventDefault();
      runFind(false);
    }
  });

  document.addEventListener(
    "keydown",
    (event) => {
      if (event.key !== "Escape") return;
      if (!$("browser-menu").hidden || !$("tab-menu").hidden || !$("browser-suggest").hidden) {
        event.stopPropagation();
        hidePopups();
        return;
      }
      if (!$("browser-panel").hidden) {
        event.stopPropagation();
        $("browser-panel").hidden = true;
        return;
      }
      if (!$("find-bar").hidden) {
        event.stopPropagation();
        closeFind();
        return;
      }
      if (browserIsOpen() && document.activeElement === $("browser-url")) {
        event.stopPropagation();
        $("browser-url").value = active()?.url && active().url !== "about:blank" ? active().url : "";
        $("browser-url").blur();
      }
    },
    true
  );

  window.hushDesktop.onShortcut?.(handleShortcut);
  window.hushDesktop.onOpenTab?.((url) => {
    const destination = safeHttp(url);
    if (!destination) return;
    showBrowserMode();
    createTab(destination, false);
  });

  createTab("", false);
  renderBookmarkBar();
  renderBookmarkTiles();
  void applyContentBlocker();
}
