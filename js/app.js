import {
  CHUNK_SIZE,
  ITERATIONS,
  asBytes,
  chunkAad,
  cleanAlbum,
  cleanMeta,
  decryptBytes,
  decryptJson,
  deriveKey,
  deriveRawKey,
  encryptBytes,
  importAesKey,
  encryptJson,
  keyUnlocks,
  packIvs,
  unpackIvs,
  verifierPlaintext,
} from "./crypto.js";
import {
  askPersistentStorage,
  clashIds,
  commitVault,
  deleteGeneration,
  deleteItemFiles,
  deleteItemRecord,
  garbageCollect,
  listItems,
  listVaultMetas,
  putItem,
  readChunk,
  setVaultMeta,
  storageStatus,
  useAccount,
  wipeAccount,
  wipeAll,
  writeChunk,
} from "./db.js";
import { importBackupBody, readBackupHeader, writeBackupFile } from "./backup.js";
import {
  applyNoteMark,
  noteBodyStored,
  noteMarkState,
  notePlain,
  sanitizeNoteHtml,
  setNoteBody,
  syncNotePlaceholder,
} from "./note-format.js";
import {
  clearLegacyBrowserStorage,
  closeBrowser,
  exportBrowserState,
  importBrowserState,
  legacyBrowserState,
  reopenBrowser,
  setBrowserPersist,
  suspendBrowser,
  wireBrowser,
} from "./browser.js";
import { exportMessagesState, openMailbox, stopMessages, wireMessages } from "./messages.js";

const $ = (id) => document.getElementById(id);

const gate = $("gate");
const setup = $("setup");
const unlock = $("unlock");
const library = $("library");
const desk = $("desk");
const viewer = $("viewer");
const modal = $("modal");
const busy = $("busy");
const toasts = $("toasts");
const grid = $("grid");
const fileInput = $("file-input");

const SETTINGS_KEY = "hush.settings";
const AGE_KEY = "hush.ok";
const NOTES_KEY = "notes.pages";

const state = {
  session: 0,
  critical: false,
  mediaKey: null,
  meta: null,
  hasNotebook: false,
  items: new Map(),
  filter: "all",
  album: "",
  query: "",
  viewerId: null,
  viewZoom: 1,
  viewPanX: 0,
  viewPanY: 0,
  viewRotate: 0,
  slideshow: false,
  slideTimer: 0,
  viewerUrl: null,
  viewerBlob: null,
  ready: false,
  viewToken: 0,
  modalResolve: null,
  idleTimer: 0,
  chain: Promise.resolve(),
};

const settings = loadSettings();

function loadSettings() {
  try {
    const parsed = JSON.parse(localStorage.getItem(SETTINGS_KEY) || "{}");
    return {
      autoLockMin: Number.isFinite(Number(parsed.autoLockMin)) ? Number(parsed.autoLockMin) : 10,
      lockOnHide: !!parsed.lockOnHide,
      discreet: !!parsed.discreet,
    };
  } catch {
    return { autoLockMin: 10, lockOnHide: false, discreet: false };
  }
}

function saveSettings() {
  localStorage.setItem(SETTINGS_KEY, JSON.stringify(settings));
  paintLockChrome();
  armIdle();
}

function show(screen) {
  $("boot").hidden = true;
  $("fatal").hidden = true;
  const leaveLibrary = screen !== library && !library.hidden;
  closeSignIn();
  for (const node of [gate, setup, unlock, library, desk]) node.hidden = node !== screen;
  if (leaveLibrary) {
    $("settings").hidden = true;
    closeViewer();
    suspendBrowser();
  }
  paintLockChrome();
  syncMenu();
}

function paintLockChrome() {
  document.title = "Notes";
}

function closeSignIn() {
  setup.classList.remove("overlay");
  unlock.classList.remove("overlay");
  setup.hidden = true;
  unlock.hidden = true;
}

function openSignIn() {
  if (state.critical) return;
  if (state.mediaKey) {
    show(library);
    return;
  }
  const panel = state.hasNotebook ? unlock : setup;
  if (panel === setup) $("setup-back").hidden = true;
  panel.classList.add("overlay");
  panel.hidden = false;
  const field = state.hasNotebook ? $("unlock-password") : $("setup-password");
  field.focus();
}

function syncMenu() {
  window.hushDesktop?.setMenuMode?.(state.mediaKey ? "signed-in" : "signed-out");
}

let notes = [];
let folders = [];
let noteFolder = "";
let noteId = "";
let noteQuery = "";
let noteSaveTimer = 0;
let sealTimer = 0;
let browserWarning = "";

function blankNote() {
  return { id: crypto.randomUUID(), title: "", body: "", updated: Date.now() };
}

function blankWelcome() {
  return blankNote();
}

function noteIsPlaceholder(note) {
  const title = String(note?.title || "");
  const body = String(note?.body || "");
  return (!title || title === "Welcome") && (!body || body === "Write something here.");
}

function readLegacyNotes() {
  try {
    const parsed = JSON.parse(localStorage.getItem(NOTES_KEY) || "[]");
    if (Array.isArray(parsed)) return parsed.filter((note) => note && typeof note.id === "string");
  } catch {
    /* The encrypted copy is the one that counts. */
  }
  return [];
}

function captureNoteFields() {
  const current = notes.find((note) => note.id === noteId);
  const title = $("note-title");
  const body = $("note-body");
  if (!current || !title || !body) return;
  const stored = noteBodyStored(body);
  if (current.title === title.value && current.body === stored) return;
  current.title = title.value;
  current.body = stored;
  current.updated = Date.now();
}

function clearLegacyAppStorage() {
  localStorage.removeItem(NOTES_KEY);
  clearLegacyBrowserStorage();
}

function sealedPayload() {
  captureNoteFields();
  return JSON.stringify({ notes, folders, browser: exportBrowserState(), messages: exportMessagesState() });
}

function scheduleSealedSave() {
  if (!state.mediaKey || !window.hushDesktop?.writeBrowserState) return;
  clearTimeout(sealTimer);
  sealTimer = window.setTimeout(() => {
    void saveSealedNow();
  }, 250);
}

async function saveSealedNow(capture = true) {
  if (!state.mediaKey || !window.hushDesktop?.writeBrowserState) return;
  clearTimeout(sealTimer);
  clearTimeout(noteSaveTimer);
  if (capture) captureNoteFields();
  await window.hushDesktop.writeBrowserState(JSON.stringify({ notes, folders, browser: exportBrowserState(), messages: exportMessagesState() }));
}

function writeNotes() {
  scheduleSealedSave();
}

async function applySealedState(rawText) {
  let data = null;
  if (rawText) {
    try {
      data = JSON.parse(rawText);
    } catch {
      data = null;
    }
  }
  const legacyNotes = readLegacyNotes();
  const legacyBrowser = legacyBrowserState();
  folders = cleanFolders(data?.folders);
  const knownFolders = new Set(folders.map((folder) => folder.id));
  const sealedNotes = Array.isArray(data?.notes) ? data.notes.filter((note) => note && typeof note.id === "string") : [];
  for (const note of sealedNotes) {
    if (!knownFolders.has(note.folder)) note.folder = "";
  }
  for (const note of sealedNotes) {
    if (!noteIsPlaceholder(note)) continue;
    if (note.title === "Welcome") note.title = "";
    if (note.body === "Write something here.") note.body = "";
  }
  const draft = notes.some((note) => !noteIsPlaceholder(note));
  if (sealedNotes.length) notes = sealedNotes;
  else if (!rawText && legacyNotes.length) notes = legacyNotes;
  else if (!draft) notes = [blankWelcome()];
  noteId = notes[0] ? notes[0].id : "";
  importBrowserState(rawText ? data?.browser || {} : legacyBrowser);
  await openMailbox(data?.messages || null);
  const hadLegacy = Boolean(
    legacyNotes.length
    || legacyBrowser.bookmarks.length
    || legacyBrowser.history.length
    || localStorage.getItem(NOTES_KEY) !== null
    || localStorage.getItem("hush.rememberHistory") !== null
    || localStorage.getItem("hush.blockContent") !== null
  );
  clearLegacyAppStorage();
  if (!rawText && hadLegacy) await saveSealedNow(false);
  renderNotes();
}

function ensureBrowser() {
  wireBrowser(toastMessage, addBrowserPhoto, () => Boolean(state.ready && state.mediaKey));
}

async function openBrowserWithKey(raw, accountId) {
  if (!window.hushDesktop?.beginPrivateSession) return;
  await window.hushDesktop.setBrowserKey(raw, accountId && accountId !== "vault" ? accountId : "");
  const opened = await window.hushDesktop.beginPrivateSession();
  if (opened?.already) {
    await window.hushDesktop.sealBrowser(sealedPayload(), { relaunch: false, keepPlain: true });
    return;
  }
  await applySealedState(opened?.state || "");
  ensureBrowser();
}

function noteLabel(note) {
  const title = String(note.title || "").trim();
  if (title) return title;
  const line = notePlain(note.body).trim().split("\n")[0];
  return line ? line.slice(0, 48) : "New note";
}

function notePreview(note) {
  const title = String(note.title || "").trim();
  const line = notePlain(note.body)
    .split("\n")
    .map((part) => part.trim())
    .find((part) => part && part !== title);
  return line ? line.slice(0, 90) : "No text yet";
}

function noteWhen(at) {
  const date = new Date(at || Date.now());
  const now = new Date();
  if (date.toDateString() === now.toDateString()) {
    return date.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
  }
  const yesterday = new Date(now);
  yesterday.setDate(now.getDate() - 1);
  if (date.toDateString() === yesterday.toDateString()) return "Yesterday";
  const options = { month: "short", day: "numeric" };
  if (date.getFullYear() !== now.getFullYear()) options.year = "numeric";
  return date.toLocaleDateString([], options);
}

function noteStats(text) {
  const words = String(text || "").trim().split(/\s+/).filter(Boolean).length;
  return words === 1 ? "1 word" : `${words} words`;
}

function cleanFolders(value) {
  if (!Array.isArray(value)) return [];
  const out = [];
  const seen = new Set();
  for (const item of value) {
    if (!item || typeof item.id !== "string" || !/^[0-9a-f-]{36}$/i.test(item.id) || seen.has(item.id)) continue;
    const name = String(item.name || "").replace(/[\u0000-\u001f]/g, "").trim().slice(0, 40);
    if (!name) continue;
    seen.add(item.id);
    out.push({ id: item.id, name });
    if (out.length >= 30) break;
  }
  return out;
}

function orderedNotes() {
  const query = noteQuery.trim().toLowerCase();
  return [...notes]
    .filter((note) => !noteFolder || note.folder === noteFolder)
    .filter((note) => !query || `${note.title || ""}\n${notePlain(note.body)}`.toLowerCase().includes(query))
    .sort((a, b) => {
      const pin = Number(Boolean(b.pin)) - Number(Boolean(a.pin));
      if (pin) return pin;
      return (b.updated || 0) - (a.updated || 0);
    });
}

function renderNoteFolders() {
  const host = $("note-folders");
  if (!host) return;
  host.replaceChildren();
  const all = document.createElement("button");
  all.type = "button";
  all.className = "note-folder-tab";
  all.classList.toggle("on", !noteFolder);
  all.textContent = "All";
  all.addEventListener("click", () => {
    noteFolder = "";
    renderNotes();
  });
  host.append(all);
  for (const folder of folders) {
    const row = document.createElement("div");
    row.className = "note-folder-row";
    const button = document.createElement("button");
    button.type = "button";
    button.className = "note-folder-tab";
    button.classList.toggle("on", noteFolder === folder.id);
    button.textContent = folder.name;
    button.addEventListener("click", () => {
      noteFolder = folder.id;
      renderNotes();
    });
    const remove = document.createElement("button");
    remove.type = "button";
    remove.className = "note-folder-x";
    remove.setAttribute("aria-label", "Remove folder");
    remove.textContent = "×";
    remove.addEventListener("click", () => {
      void removeFolder(folder.id);
    });
    row.append(button, remove);
    host.append(row);
  }
  const add = document.createElement("button");
  add.type = "button";
  add.className = "note-folder-tab";
  add.textContent = "New folder";
  add.addEventListener("click", () => {
    void createFolder();
  });
  host.append(add);
}

function renderNotes() {
  renderNoteFolders();
  const list = $("note-list");
  list.replaceChildren();
  const ordered = orderedNotes();
  if (!ordered.length) {
    const empty = document.createElement("p");
    empty.className = "note-empty";
    empty.textContent = noteQuery.trim() ? "No notes match." : noteFolder ? "No notes in this folder." : "No notes yet.";
    list.append(empty);
  }
  for (const note of ordered) {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "note-item";
    button.classList.toggle("on", note.id === noteId);
    button.classList.toggle("is-pinned", Boolean(note.pin));
    const title = document.createElement("strong");
    title.textContent = noteLabel(note);
    const preview = document.createElement("span");
    preview.className = "note-preview";
    preview.textContent = notePreview(note);
    const when = document.createElement("small");
    when.textContent = noteWhen(note.updated);
    button.append(title, preview, when);
    button.addEventListener("click", () => selectNote(note.id));
    list.append(button);
  }
  const current = notes.find((note) => note.id === noteId);
  const title = $("note-title");
  const body = $("note-body");
  if (title && document.activeElement !== title) title.value = current ? current.title : "";
  if (body && document.activeElement !== body) setNoteBody(body, current ? current.body : "");
  const pin = $("note-pin");
  if (pin) {
    pin.classList.toggle("on", Boolean(current?.pin));
    pin.setAttribute("aria-pressed", current?.pin ? "true" : "false");
    pin.setAttribute("aria-label", current?.pin ? "Unpin" : "Pin");
  }
  const count = $("note-count");
  if (count) count.textContent = noteStats(body ? body.innerText : notePlain(current?.body || ""));
  const folderPick = $("note-folder");
  if (folderPick && document.activeElement !== folderPick) {
    folderPick.replaceChildren();
    const none = document.createElement("option");
    none.value = "";
    none.textContent = "No folder";
    folderPick.append(none);
    for (const folder of folders) {
      const option = document.createElement("option");
      option.value = folder.id;
      option.textContent = folder.name;
      folderPick.append(option);
    }
    const chosen = current?.folder && folders.some((folder) => folder.id === current.folder) ? current.folder : "";
    folderPick.value = chosen;
  }
  const when = $("note-when");
  if (when) when.textContent = current ? noteWhen(current.updated) : "";
}

function selectNote(id) {
  if (id === noteId) return;
  captureNoteFields();
  noteId = id;
  renderNotes();
  $("note-body")?.focus();
}

function createNote() {
  captureNoteFields();
  noteQuery = "";
  const search = $("note-search");
  if (search) search.value = "";
  const note = blankNote();
  if (noteFolder) note.folder = noteFolder;
  notes.unshift(note);
  noteId = note.id;
  writeNotes();
  show(desk);
  renderNotes();
  $("note-title").focus();
}

function duplicateNote() {
  captureNoteFields();
  noteQuery = "";
  const search = $("note-search");
  if (search) search.value = "";
  const current = notes.find((note) => note.id === noteId);
  if (!current) return;
  const title = String(current.title || "").trim();
  const copy = {
    id: crypto.randomUUID(),
    title: title ? `${title} copy` : "Copy",
    body: current.body || "",
    pin: false,
    folder: current.folder || "",
    updated: Date.now(),
  };
  notes.unshift(copy);
  noteId = copy.id;
  writeNotes();
  show(desk);
  renderNotes();
  $("note-title").focus();
}

async function createFolder() {
  const values = await prompt({
    title: "New folder",
    confirmText: "Create",
    fields: [{ key: "name", label: "Name", required: true }],
    validate(values) {
      return String(values.name || "").trim() ? "" : "Enter a name.";
    },
  });
  if (!values) return;
  const name = String(values.name || "").replace(/[\u0000-\u001f]/g, "").trim().slice(0, 40);
  if (!name) return;
  if (folders.length >= 30) {
    toastMessage("There are already 30 folders.");
    return;
  }
  const folder = { id: crypto.randomUUID(), name };
  folders.push(folder);
  noteFolder = folder.id;
  const current = notes.find((note) => note.id === noteId);
  if (current) {
    captureNoteFields();
    current.folder = folder.id;
  }
  writeNotes();
  renderNotes();
}

async function removeFolder(id) {
  const folder = folders.find((item) => item.id === id);
  if (!folder) return;
  const values = await prompt({
    title: "Remove folder?",
    body: "Notes in it stay in the list.",
    confirmText: "Remove",
    danger: true,
  });
  if (!values) return;
  folders = folders.filter((item) => item.id !== id);
  for (const note of notes) {
    if (note.folder === id) note.folder = "";
  }
  if (noteFolder === id) noteFolder = "";
  writeNotes();
  renderNotes();
}

function toggleNotePin() {
  const current = notes.find((note) => note.id === noteId);
  if (!current) return;
  captureNoteFields();
  current.pin = !current.pin;
  writeNotes();
  renderNotes();
}

function paintNoteMarks() {
  const state = noteMarkState();
  for (const button of document.querySelectorAll("#note-tools [data-mark]")) {
    button.classList.toggle("on", Boolean(state[button.dataset.mark]));
  }
}

async function deleteCurrentNote() {
  if (!noteId) return;
  const values = await prompt({
    title: "Delete this note?",
    body: "This note is removed from this computer.",
    confirmText: "Delete",
    danger: true,
  });
  if (!values) return;
  notes = notes.filter((note) => note.id !== noteId);
  if (!notes.length) notes = [blankNote()];
  noteId = notes[0].id;
  writeNotes();
  show(desk);
  renderNotes();
}

function rememberNote() {
  captureNoteFields();
  writeNotes();
  renderNotes();
}

function queueNoteSave() {
  clearTimeout(noteSaveTimer);
  noteSaveTimer = window.setTimeout(rememberNote, 180);
}

function openNotes() {
  if (!notes.length) {
    notes = [blankWelcome()];
    noteId = notes[0].id;
  }
  show(desk);
  renderNotes();
}

function dismissToast(item) {
  if (!item || item.dataset.closing === "1") return;
  item.dataset.closing = "1";
  clearTimeout(Number(item.dataset.timer) || 0);
  item.classList.add("is-out");
  window.setTimeout(() => item.remove(), 180);
}

function toastMessage(text) {
  const message = String(text || "").replace(/\s+/g, " ").trim();
  if (!message || !toasts) return;
  const item = document.createElement("div");
  item.className = "toast";
  item.setAttribute("role", "status");
  const body = document.createElement("span");
  body.textContent = message;
  const close = document.createElement("button");
  close.type = "button";
  close.className = "toast-x";
  close.setAttribute("aria-label", "Dismiss");
  close.textContent = "×";
  close.addEventListener("click", () => dismissToast(item));
  item.append(body, close);
  toasts.append(item);
  while (toasts.children.length > 3) dismissToast(toasts.firstElementChild);
  item.dataset.timer = String(window.setTimeout(() => dismissToast(item), 2800));
}

function setBusy(title, detail, ratio) {
  busy.hidden = false;
  $("busy-title").textContent = title;
  $("busy-detail").textContent = detail || "";
  const bar = $("busy-bar");
  if (ratio == null) {
    bar.hidden = true;
  } else {
    bar.hidden = false;
    bar.value = Math.max(0, Math.min(1, ratio));
  }
}

function clearBusy() {
  busy.classList.remove("is-solid");
  busy.hidden = true;
}

function concealPrivateScreens() {
  void stopMessages();
  document.body.classList.add("is-locking");
  closeViewer();
  closeBrowser();
  $("settings").hidden = true;
  closeSignIn();
  gate.hidden = true;
  setup.hidden = true;
  unlock.hidden = true;
  library.hidden = true;
  desk.hidden = false;
  $("boot").hidden = true;
  $("fatal").hidden = true;
  paintLockChrome();
  window.hushDesktop?.setMenuMode?.("signed-out");
}

function showNoteWait() {
  const bar = $("note-wait");
  if (!bar) return;
  bar.hidden = false;
  bar.classList.remove("is-on");
  void bar.offsetWidth;
  bar.classList.add("is-on");
}

function hideNoteWait() {
  const bar = $("note-wait");
  if (!bar) return;
  bar.classList.remove("is-on");
  bar.hidden = true;
}

function enqueue(task) {
  const run = state.chain.then(task, task);
  state.chain = run.then(
    () => {},
    () => {}
  );
  return run;
}

function formatBytes(bytes) {
  const n = Number(bytes) || 0;
  if (n < 1024) return `${n} B`;
  const units = ["KB", "MB", "GB", "TB"];
  let value = n / 1024;
  let index = 0;
  while (value >= 1024 && index < units.length - 1) {
    value /= 1024;
    index += 1;
  }
  const digits = value >= 10 || index === 0 ? 0 : 1;
  return `${value.toFixed(digits)} ${units[index]}`;
}

function formatDuration(seconds) {
  if (!Number.isFinite(seconds)) return "";
  const total = Math.round(seconds);
  const minutes = Math.floor(total / 60);
  const remain = total % 60;
  return `${minutes}:${String(remain).padStart(2, "0")}`;
}

function guessType(name) {
  const ext = (name.split(".").pop() || "").toLowerCase();
  const map = {
    jpg: "image/jpeg",
    jpeg: "image/jpeg",
    png: "image/png",
    gif: "image/gif",
    webp: "image/webp",
    bmp: "image/bmp",
    avif: "image/avif",
    heic: "image/heic",
    mp4: "video/mp4",
    m4v: "video/mp4",
    webm: "video/webm",
    mov: "video/quicktime",
    mkv: "video/x-matroska",
    avi: "video/x-msvideo",
  };
  return map[ext] || "";
}

function kindFromType(type, name) {
  const value = type || guessType(name);
  if (value.startsWith("video/")) return "video";
  if (value.startsWith("image/")) return "image";
  return "";
}

function ask(options) {
  return new Promise((resolve) => {
    $("modal-title").textContent = options.title;
    $("modal-body").textContent = options.body || "";
    $("modal-body").hidden = !options.body;
    $("modal-error").textContent = "";
    const fields = $("modal-fields");
    fields.replaceChildren();
    for (const field of options.fields || []) {
      const label = document.createElement("label");
      label.textContent = field.label;
      const input = document.createElement("input");
      input.type = field.type || "text";
      input.autocomplete = field.autocomplete || "off";
      input.spellcheck = false;
      input.required = !!field.required;
      input.dataset.key = field.key;
      if (field.minLength) input.minLength = field.minLength;
      label.append(input);
      fields.append(label);
    }
    const ok = $("modal-ok");
    ok.textContent = options.confirmText || "Continue";
    ok.classList.toggle("danger", !!options.danger);
    modal.hidden = false;
    const first = fields.querySelector("input") || ok;
    first.focus();
    state.modalResolve = (value) => {
      state.modalResolve = null;
      fields.replaceChildren();
      modal.hidden = true;
      resolve(value);
    };
  });
}

function closeModal(value) {
  if (!state.modalResolve) return;
  state.modalResolve(value);
}

function submitModal(event) {
  event.preventDefault();
  if (!state.modalResolve) return;
  const values = {};
  for (const input of $("modal-fields").querySelectorAll("input")) {
    values[input.dataset.key] = input.value;
  }
  const validator = submitModal.validate;
  if (validator) {
    const message = validator(values);
    if (message) {
      $("modal-error").textContent = message;
      return;
    }
  }
  closeModal(values);
}

async function prompt(options) {
  submitModal.validate = options.validate || null;
  const values = await ask(options);
  submitModal.validate = null;
  return values;
}

function visibleItems() {
  const query = state.query.trim().toLowerCase();
  const rows = [...state.items.values()].filter((entry) => entry.meta || entry.damaged);
  rows.sort((a, b) => {
    const af = a.meta?.favorite ? 1 : 0;
    const bf = b.meta?.favorite ? 1 : 0;
    if (af !== bf) return bf - af;
    return (b.meta?.added || 0) - (a.meta?.added || 0);
  });
  return rows.filter((entry) => {
    if (entry.damaged) return state.filter === "all" && !query && !state.album;
    if (state.album && entry.meta.album !== state.album) return false;
    if (state.filter === "image" && entry.meta.kind !== "image") return false;
    if (state.filter === "video" && entry.meta.kind !== "video") return false;
    if (state.filter === "favorite" && !entry.meta.favorite) return false;
    if (!query) return true;
    return entry.meta.name.toLowerCase().includes(query);
  });
}

function renderLibrary() {
  const items = visibleItems();
  const all = [...state.items.values()];
  const bytes = all.reduce((sum, entry) => sum + (entry.meta?.size || 0), 0);
  $("stat-count").textContent = `${all.length} ${all.length === 1 ? "file" : "files"}`;
  $("stat-size").textContent = formatBytes(bytes);
  grid.replaceChildren();
  $("empty").hidden = all.length !== 0;
  $("no-match").hidden = all.length === 0 || items.length !== 0;
  $("no-match").textContent = state.album && !query
    ? "Nothing in this album yet."
    : "Nothing matches this search.";
  renderAlbumBar();

  for (const entry of items) {
    const card = document.createElement("article");
    card.className = "card";
    card.dataset.id = entry.rec.id;
    card.tabIndex = 0;
    if (entry.damaged) {
      card.classList.add("damaged");
      const label = document.createElement("p");
      label.textContent = "Damaged file";
      card.append(label);
      grid.append(card);
      continue;
    }
    if (entry.thumbUrl) {
      const img = document.createElement("img");
      img.src = entry.thumbUrl;
      img.alt = "";
      card.append(img);
    } else {
      const placeholder = document.createElement("div");
      placeholder.className = "placeholder";
      placeholder.textContent = entry.meta.kind === "video" ? "Video" : "Photo";
      card.append(placeholder);
    }
    const fav = document.createElement("button");
    fav.type = "button";
    fav.className = "fav";
    fav.dataset.fav = "1";
    fav.setAttribute("aria-label", entry.meta.favorite ? "Remove favorite" : "Favorite");
    fav.textContent = entry.meta.favorite ? "♥" : "♡";
    fav.classList.toggle("on", entry.meta.favorite);
    card.append(fav);
    const caption = document.createElement("div");
    caption.className = "caption";
    const name = document.createElement("span");
    name.textContent = entry.meta.name;
    caption.append(name);
    if (entry.meta.album) {
      const album = document.createElement("span");
      album.className = "album-name";
      album.textContent = entry.meta.album;
      caption.append(album);
    }
    if (entry.meta.kind === "video") {
      const badge = document.createElement("em");
      badge.textContent = entry.meta.duration ? formatDuration(entry.meta.duration) : "Video";
      card.append(badge);
    }
    card.append(caption);
    grid.append(card);
  }
  for (const button of $("filters").querySelectorAll("button")) {
    button.classList.toggle("on", button.dataset.filter === state.filter);
  }
}

async function hydrate() {
  const session = state.session;
  const key = state.mediaKey;
  const records = await listItems();
  if (session !== state.session) return;
  state.items = new Map();
  const entries = new Array(records.length);
  let done = 0;
  await eachLane(records.length, async (index) => {
    if (session !== state.session) return false;
    const rec = records[index];
    const entry = { rec, meta: null, thumbUrl: null, damaged: false };
    try {
      entry.meta = cleanMeta(await decryptJson(key, rec.metaIv, rec.metaCt));
      if (rec.thumbCt && rec.thumbIv) {
        const thumb = await decryptBytes(key, rec.thumbIv, rec.thumbCt);
        entry.thumbUrl = URL.createObjectURL(new Blob([thumb], { type: "image/jpeg" }));
      }
    } catch {
      entry.damaged = true;
    }
    if (session !== state.session) {
      revokeEntry(entry);
      return false;
    }
    entries[index] = entry;
    done += 1;
    setBusy("Opening", records.length ? `${done} of ${records.length}` : "", records.length ? done / records.length : null);
    return true;
  });
  if (session !== state.session) {
    for (const entry of entries) if (entry) revokeEntry(entry);
    return;
  }
  for (const entry of entries) {
    if (entry) state.items.set(entry.rec.id, entry);
  }
  const gens = new Map(records.map((rec) => [rec.id, rec.gen]));
  await garbageCollect(gens);
}

function revokeEntry(entry) {
  if (entry?.thumbUrl) URL.revokeObjectURL(entry.thumbUrl);
}

async function lockVault(silent, hidden) {
  if (state.critical) {
    if (!silent) toastMessage("Wait until the current encryption step finishes.");
    return;
  }
  if (!state.mediaKey) {
    openNotes();
    return;
  }
  state.critical = true;
  clearTimeout(state.idleTimer);
  concealPrivateScreens();
  if (!notes.length) {
    notes = [blankWelcome()];
    noteId = notes[0].id;
  }
  renderNotes();
  if (hidden !== true) showNoteWait();
  try {
    await window.hushDesktop?.closePopups?.();
    const sealed = await window.hushDesktop?.sealBrowser?.(sealedPayload(), { hidden: hidden === true });
    if (sealed === false) throw new Error("Could not encrypt browser data.");
  } catch {
    state.critical = false;
    document.body.classList.remove("is-locking");
    hideNoteWait();
    clearBusy();
    if (!silent) toastMessage("Could not encrypt browser data. Still signed in.");
    show(library);
    ensureBrowser();
    reopenBrowser();
    void openMailbox(exportMessagesState());
    armIdle();
  }
}

function armIdle() {
  clearTimeout(state.idleTimer);
  if (!state.mediaKey || settings.autoLockMin <= 0) return;
  state.idleTimer = window.setTimeout(() => lockVault(true), settings.autoLockMin * 60 * 1000);
}

function bumpIdle() {
  if (state.mediaKey) armIdle();
}

function newNotebookId() {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  let text = "";
  for (const byte of bytes) text += byte.toString(16).padStart(2, "0");
  return text;
}

async function passwordOpensExisting(password) {
  const metas = await listVaultMetas();
  for (const meta of metas) {
    if (!meta.salt) continue;
    const raw = await deriveRawKey(password, meta.salt, meta.iterations);
    const key = await importAesKey(raw);
    const ok = await keyUnlocks(key, meta);
    raw.fill(0);
    if (ok) return true;
  }
  return false;
}

async function createVault(password) {
  if (await passwordOpensExisting(password)) {
    throw new Error("Choose a different password.");
  }
  const existing = await listVaultMetas();
  const slot = existing.length ? newNotebookId() : "vault";
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const raw = await deriveRawKey(password, salt, ITERATIONS);
  const key = await importAesKey(raw);
  const sealed = await encryptBytes(key, verifierPlaintext());
  const meta = {
    v: 1,
    iterations: ITERATIONS,
    salt,
    verifierIv: sealed.iv,
    verifierCt: sealed.ct,
    created: Date.now(),
    id: slot,
  };
  if (!existing.length) await wipeAll();
  useAccount(slot);
  await setVaultMeta(meta);
  await askPersistentStorage();
  state.meta = meta;
  state.hasNotebook = true;
  state.mediaKey = key;
  state.ready = true;
  state.items = new Map();
  try {
    await openBrowserWithKey(raw, slot);
  } catch {
    browserWarning = "Saved browser data could not be opened. Files are still available.";
  } finally {
    raw.fill(0);
  }
  show(library);
  renderLibrary();
  armIdle();
  if (browserWarning) {
    toastMessage(browserWarning);
    browserWarning = "";
  }
}

async function unlockVault(password) {
  setBusy("Signing in", "", null);
  const metas = await listVaultMetas();
  let matched = null;
  let raw = null;
  let key = null;
  for (const meta of metas) {
    if (!meta.salt) continue;
    const attempt = await deriveRawKey(password, meta.salt, meta.iterations);
    const attemptKey = await importAesKey(attempt);
    if (await keyUnlocks(attemptKey, meta)) {
      matched = meta;
      raw = attempt;
      key = attemptKey;
      break;
    }
    attempt.fill(0);
  }
  if (!matched) {
    clearBusy();
    return "bad";
  }
  useAccount(matched.id);
  state.meta = matched;
  state.hasNotebook = true;
  state.mediaKey = key;
  try {
    await openBrowserWithKey(raw, matched.id);
  } catch {
    browserWarning = "Saved browser data could not be opened. Files are still available.";
  } finally {
    raw.fill(0);
  }
  state.ready = false;
  state.session += 1;
  await askPersistentStorage();
  try {
    await hydrate();
  } catch (error) {
    state.mediaKey = null;
    state.ready = false;
    for (const entry of state.items.values()) revokeEntry(entry);
    state.items.clear();
    clearBusy();
    if (window.hushDesktop?.sealBrowser) {
      await window.hushDesktop.sealBrowser(sealedPayload(), {}).catch(() => {});
    }
    throw error;
  }
  if (state.mediaKey !== key) {
    clearBusy();
    return "locked";
  }
  state.ready = true;
  clearBusy();
  show(library);
  renderLibrary();
  armIdle();
  scheduleHashBackfill(state.session, key);
  if (browserWarning) {
    toastMessage(browserWarning);
    browserWarning = "";
  }
  return "ok";
}

function drawThumb(source, maxEdge) {
  const width = source.videoWidth || source.naturalWidth || source.width;
  const height = source.videoHeight || source.naturalHeight || source.height;
  if (!width || !height) return null;
  const scale = Math.min(1, maxEdge / Math.max(width, height));
  const canvas = document.createElement("canvas");
  canvas.width = Math.max(1, Math.round(width * scale));
  canvas.height = Math.max(1, Math.round(height * scale));
  const ctx = canvas.getContext("2d", { alpha: false });
  if (!ctx) return null;
  ctx.drawImage(source, 0, 0, canvas.width, canvas.height);
  return new Promise((resolve) => {
    canvas.toBlob((blob) => resolve(blob), "image/jpeg", 0.72);
  });
}

function capturePreview(file) {
  const type = file.type || guessType(file.name);
  const url = URL.createObjectURL(file);
  return new Promise((resolve) => {
    let settled = false;
    let video = null;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      URL.revokeObjectURL(url);
      if (video) video.remove();
      resolve(result);
    };
    const timer = window.setTimeout(() => finish({ blob: null, duration: null }), 8000);
    if (type.startsWith("image/")) {
      const img = new Image();
      img.onload = async () => finish({ blob: await drawThumb(img, 480), duration: null });
      img.onerror = () => finish({ blob: null, duration: null });
      img.src = url;
      return;
    }
    if (type.startsWith("video/")) {
      video = document.createElement("video");
      video.preload = "auto";
      video.muted = true;
      video.playsInline = true;
      video.style.cssText = "position:fixed;width:1px;height:1px;left:-9999px;opacity:0";
      document.body.append(video);
      video.onerror = () => finish({ blob: null, duration: null });
      video.onloadeddata = () => {
        const duration = Number.isFinite(video.duration) ? video.duration : null;
        const target = Math.min(1, (duration || 1) * 0.1);
        const take = async () => finish({ blob: await drawThumb(video, 480), duration });
        if (target === 0) {
          void take();
          return;
        }
        video.addEventListener("seeked", () => void take(), { once: true });
        try {
          video.currentTime = target;
        } catch {
          finish({ blob: null, duration });
        }
      };
      video.src = url;
      return;
    }
    finish({ blob: null, duration: null });
  });
}

const FILE_LANES = 4;

async function eachLane(count, worker) {
  let cursor = 0;
  let stop = false;
  let failure = null;
  const lane = async () => {
    while (!stop && !failure) {
      const index = cursor;
      cursor += 1;
      if (index >= count) return;
      try {
        const keep = await worker(index);
        if (keep === false) stop = true;
      } catch (error) {
        failure = error;
        stop = true;
      }
    }
  };
  const width = Math.min(FILE_LANES, count);
  await Promise.all(Array.from({ length: width }, () => lane()));
  if (failure) throw failure;
}

function boundAad(rec, index) {
  return rec && rec.bound ? chunkAad(index) : undefined;
}

async function encryptFile(file, session, key, onProgress) {
  const id = crypto.randomUUID();
  const gen = 1;
  const chunkCount = Math.ceil(file.size / CHUNK_SIZE);
  const ivs = new Array(chunkCount);
  const lens = new Array(chunkCount);
  let finished = 0;
  try {
    await eachLane(chunkCount, async (index) => {
      if (session !== state.session) return false;
      const start = index * CHUNK_SIZE;
      const slice = file.slice(start, Math.min(file.size, start + CHUNK_SIZE));
      const plain = new Uint8Array(await slice.arrayBuffer());
      const sealed = await encryptBytes(key, plain, chunkAad(index));
      await writeChunk(id, gen, index, sealed.ct);
      ivs[index] = sealed.iv;
      lens[index] = sealed.ct.byteLength;
      finished += 1;
      onProgress(finished / chunkCount);
      return session === state.session;
    });
    if (session !== state.session) {
      await deleteItemFiles(id);
      return null;
    }
    return { id, gen, chunkCount, ivs, lens };
  } catch (error) {
    await deleteItemFiles(id);
    throw error;
  }
}

async function digestBytes(bytes) {
  return new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
}

async function combineDigests(digests, size) {
  const sizeBytes = new Uint8Array(8);
  new DataView(sizeBytes.buffer).setBigUint64(0, BigInt(size), true);
  let total = 8;
  for (const digest of digests) total += digest.length;
  const all = new Uint8Array(total);
  all.set(sizeBytes, 0);
  let offset = 8;
  for (const digest of digests) {
    all.set(digest, offset);
    offset += digest.length;
  }
  const finalDigest = await digestBytes(all);
  return [...finalDigest].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

async function fingerprintParts(parts) {
  const slice = 1024 * 1024;
  const digests = [];
  let pending = new Uint8Array(0);
  let size = 0;
  const take = async (bytes) => {
    const data = asBytes(bytes);
    size += data.byteLength;
    let block = data;
    if (pending.byteLength) {
      const merged = new Uint8Array(pending.byteLength + data.byteLength);
      merged.set(pending, 0);
      merged.set(data, pending.byteLength);
      block = merged;
      pending = new Uint8Array(0);
    }
    let offset = 0;
    while (block.byteLength - offset >= slice) {
      digests.push(await digestBytes(block.subarray(offset, offset + slice)));
      offset += slice;
    }
    if (offset < block.byteLength) pending = block.slice(offset);
  };
  for (const part of parts) await take(part);
  if (pending.byteLength) digests.push(await digestBytes(pending));
  return combineDigests(digests, size);
}

async function fingerprintFile(file) {
  const digests = [];
  const count = Math.max(1, Math.ceil(file.size / CHUNK_SIZE));
  for (let index = 0; index < count; index += 1) {
    const slice = file.slice(index * CHUNK_SIZE, Math.min(file.size, (index + 1) * CHUNK_SIZE));
    digests.push(await digestBytes(new Uint8Array(await slice.arrayBuffer())));
  }
  return combineDigests(digests, file.size);
}

function knownHashes() {
  const hashes = new Set();
  for (const entry of state.items.values()) {
    if (entry.meta?.hash) hashes.add(entry.meta.hash);
  }
  return hashes;
}

async function writeMeta(entry, meta, session, key) {
  const sealed = await encryptJson(key, meta);
  if (session !== state.session || state.mediaKey !== key) return false;
  const rec = { ...entry.rec, metaIv: sealed.iv, metaCt: sealed.ct };
  await putItem(rec);
  if (session !== state.session || state.mediaKey !== key) return false;
  entry.rec = rec;
  entry.meta = cleanMeta(meta);
  return true;
}

async function fingerprintEntry(entry, key, session) {
  const parts = new Array(entry.rec.chunkCount);
  const ivs = unpackIvs(entry.rec.chunkIvs, entry.rec.chunkCount);
  let stopped = false;
  await eachLane(entry.rec.chunkCount, async (index) => {
    if (stopped || session !== state.session || state.mediaKey !== key) {
      stopped = true;
      return false;
    }
    const ciphertext = await readChunk(entry.rec.id, entry.rec.gen, index);
    parts[index] = await decryptBytes(key, ivs[index], ciphertext, boundAad(entry.rec, index));
    return session === state.session && state.mediaKey === key;
  });
  if (stopped || session !== state.session || state.mediaKey !== key) return "";
  return fingerprintParts(parts);
}

function scheduleHashBackfill(session, key) {
  const pending = [...state.items.values()].filter(
    (entry) => entry.meta && !entry.meta.hash && entry.meta.size > 0 && entry.meta.size <= 80 * 1024 * 1024
  );
  void (async () => {
    for (const entry of pending) {
      if (session !== state.session || state.mediaKey !== key) return;
      if (entry.meta?.hash) continue;
      await new Promise((resolve) => window.setTimeout(resolve, 50));
      try {
        const hash = await fingerprintEntry(entry, key, session);
        if (!hash || session !== state.session) return;
        await writeMeta(entry, { ...entry.meta, hash }, session, key);
      } catch {
        /* This file can be checked again the next time it is opened. */
      }
    }
  })();
}

function albumNames() {
  const names = new Set();
  for (const entry of state.items.values()) {
    if (entry.meta?.album) names.add(entry.meta.album);
  }
  if (state.album) names.add(state.album);
  return [...names].sort((a, b) => a.localeCompare(b));
}

function renderAlbumBar() {
  const bar = $("album-bar");
  if (!bar) return;
  bar.replaceChildren();
  const all = document.createElement("button");
  all.type = "button";
  all.textContent = "All albums";
  all.classList.toggle("on", !state.album);
  all.addEventListener("click", () => {
    state.album = "";
    renderLibrary();
  });
  bar.append(all);
  for (const name of albumNames()) {
    const button = document.createElement("button");
    button.type = "button";
    button.textContent = name;
    button.classList.toggle("on", state.album === name);
    button.addEventListener("click", () => {
      state.album = name;
      renderLibrary();
    });
    bar.append(button);
  }
  const create = document.createElement("button");
  create.type = "button";
  create.textContent = "New album";
  create.addEventListener("click", () => void createAlbum());
  bar.append(create);
  if (state.album) {
    const remove = document.createElement("button");
    remove.type = "button";
    remove.textContent = "Remove album";
    remove.addEventListener("click", () => void clearAlbum(state.album));
    bar.append(remove);
  }
}

async function createAlbum() {
  const values = await prompt({
    title: "New album",
    body: "New files you add are filed in the album that is selected.",
    fields: [{ key: "name", label: "Album name" }],
    confirmText: "Create",
    validate: (values) => (cleanAlbum(values.name) ? "" : "Enter an album name."),
  });
  if (!values) return;
  state.album = cleanAlbum(values.name);
  renderLibrary();
}

async function clearAlbum(name) {
  const yes = await prompt({
    title: `Remove “${name}”?`,
    body: "The files stay in Notes. They just leave this album.",
    confirmText: "Remove album",
  });
  if (!yes) return;
  const session = state.session;
  const key = state.mediaKey;
  await enqueue(async () => {
    for (const entry of [...state.items.values()]) {
      if (session !== state.session || !entry.meta || entry.meta.album !== name) continue;
      await writeMeta(entry, { ...entry.meta, album: "" }, session, key);
    }
    if (state.album === name) state.album = "";
    renderLibrary();
    paintViewerAlbum();
  });
}

async function setAlbum(id, album) {
  const entry = state.items.get(id);
  if (!entry?.meta || state.critical) return;
  const session = state.session;
  const key = state.mediaKey;
  await enqueue(async () => {
    if (session !== state.session) return;
    await writeMeta(entry, { ...entry.meta, album: cleanAlbum(album) }, session, key);
    renderLibrary();
    if (state.viewerId === id) paintViewerAlbum();
  });
}

function paintViewerAlbum() {
  const select = $("viewer-album");
  const entry = state.items.get(state.viewerId);
  if (!select) return;
  const names = albumNames();
  const current = entry?.meta?.album || "";
  select.replaceChildren();
  const none = document.createElement("option");
  none.value = "";
  none.textContent = "No album";
  select.append(none);
  for (const name of names) {
    const option = document.createElement("option");
    option.value = name;
    option.textContent = name;
    select.append(option);
  }
  const fresh = document.createElement("option");
  fresh.value = "__new__";
  fresh.textContent = "New album…";
  select.append(fresh);
  select.value = names.includes(current) || current === "" ? current : "";
}

function resetViewTransform() {
  state.viewZoom = 1;
  state.viewPanX = 0;
  state.viewPanY = 0;
  state.viewRotate = 0;
  paintViewTransform();
}

function paintViewTransform() {
  const img = $("viewer-img");
  if (!img) return;
  const zoomed = state.viewZoom > 1.01;
  const turned = state.viewRotate % 360 !== 0;
  img.classList.toggle("zoomed", zoomed);
  img.style.transform = zoomed || turned
    ? `translate(${state.viewPanX}px, ${state.viewPanY}px) scale(${state.viewZoom}) rotate(${state.viewRotate}deg)`
    : "";
  const label = $("viewer-zoom-label");
  if (label) label.textContent = `${Math.round(state.viewZoom * 100)}%`;
}

function paintFavorite(on) {
  const button = $("viewer-fav");
  if (!button) return;
  button.textContent = on ? "★" : "☆";
  button.classList.toggle("on", on);
  button.title = on ? "Favorited" : "Favorite";
  button.setAttribute("aria-label", button.title);
}

function paintSlideshowButton() {
  const button = $("viewer-slideshow");
  if (!button) return;
  button.textContent = state.slideshow ? "❚❚" : "▶";
  button.title = state.slideshow ? "Pause" : "Play";
  button.setAttribute("aria-label", button.title);
  button.classList.toggle("on", state.slideshow);
}

function stopSlideshow() {
  state.slideshow = false;
  clearTimeout(state.slideTimer);
  paintSlideshowButton();
}

function scheduleSlide() {
  clearTimeout(state.slideTimer);
  if (!state.slideshow || viewer.hidden) return;
  const entry = state.items.get(state.viewerId);
  if (!entry || entry.meta?.kind === "video") return;
  state.slideTimer = window.setTimeout(() => stepViewer(1), 4000);
}

function toggleSlideshow() {
  if (viewer.hidden) return;
  if (state.slideshow) {
    stopSlideshow();
    return;
  }
  state.slideshow = true;
  paintSlideshowButton();
  scheduleSlide();
}

function setZoom(next) {
  state.viewZoom = Math.min(5, Math.max(1, next));
  if (state.viewZoom === 1) {
    state.viewPanX = 0;
    state.viewPanY = 0;
  }
  paintViewTransform();
}

async function lockAndHide() {
  if (state.critical) {
    toastMessage("Wait until the current encryption step finishes.");
    return;
  }
  if (state.mediaKey) {
    await lockVault(true, true);
    return;
  }
  window.hushDesktop?.coverWindow?.();
}

function videoFileName(filename, type) {
  const ext = {
    "video/mp4": ".mp4",
    "video/webm": ".webm",
    "video/quicktime": ".mov",
    "video/x-matroska": ".mkv",
    "video/x-msvideo": ".avi",
  }[type] || ".mp4";
  const base = String(filename || "video").replace(/[^\w.-]+/g, "_").replace(/^\.+/, "").slice(0, 80) || "video";
  if (/\.(mp4|m4v|webm|mov|mkv|avi)$/i.test(base)) return base;
  return `${base}${ext}`;
}

function fileFromImport(info) {
  const size = Number(info.size) || 0;
  return {
    name: videoFileName(info.filename, info.type),
    size,
    type: info.type || "video/mp4",
    slice(start, end) {
      const from = Number(start) || 0;
      const to = end == null ? size : Number(end);
      return {
        async arrayBuffer() {
          const chunk = await window.hushDesktop.readImportRange(info.savePath, from, to);
          if (!chunk) throw new Error("Could not read that video.");
          const view = new Uint8Array(chunk);
          return view.buffer.slice(view.byteOffset, view.byteOffset + view.byteLength);
        },
      };
    },
  };
}

async function importLibraryDownload(payload) {
  if (!payload || payload.state === "progress") {
    if (payload?.state === "progress") {
      const total = Number(payload.total) || 0;
      const received = Number(payload.received) || 0;
      setBusy("Saving video", payload.filename || "Video", total ? received / total : 0);
    }
    return;
  }
  if (payload.state !== "completed") {
    clearBusy();
    toastMessage(payload.error || "Could not save that video.");
    return;
  }
  try {
    if (!state.ready || !state.mediaKey) {
      clearBusy();
      toastMessage("Unlock Notes before saving a file.");
      return;
    }
    await addFiles([fileFromImport(payload)]);
  } catch (error) {
    clearBusy();
    toastMessage(error.message || "Could not save that video.");
  } finally {
    if (payload.savePath) await window.hushDesktop.releaseImport?.(payload.savePath);
  }
}

async function addBrowserPhoto(payload) {
  if (!payload) return;
  if (payload.error) {
    toastMessage(payload.error);
    return;
  }
  if (!state.ready || !state.mediaKey) {
    toastMessage("Unlock Notes before saving a file.");
    return;
  }
  try {
    let image = payload;
    if (payload.url && !payload.bytes) {
      setBusy("Adding", "Downloading file…", 0);
      image = await window.hushDesktop.captureBrowserImage({
        url: payload.url,
        pageUrl: payload.pageUrl || "",
      });
      clearBusy();
    }
    if (!image || image.error || !image.bytes) {
      toastMessage(image?.error || "Could not save that file.");
      return;
    }
    const file = new File([image.bytes], image.name || "file.jpg", { type: image.type || "image/jpeg" });
    await addFiles([file]);
  } catch (error) {
    clearBusy();
    toastMessage(error.message || "Could not save that file.");
  }
}

async function saveChatMedia(item) {
  if (!state.ready || !state.mediaKey || state.critical) {
    toastMessage("Wait until the notebook is open.");
    return;
  }
  if (!item || (item.media !== "image" && item.media !== "video") || !item.fileId) return;
  const raw = await window.hushDesktop?.readMessageFile(item.fileId);
  const bytes = raw instanceof Uint8Array ? raw : raw ? new Uint8Array(raw) : null;
  if (!bytes?.byteLength) {
    toastMessage("That file is not on this computer.");
    return;
  }
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  const name = item.name || (item.media === "video" ? "video" : "photo");
  const type = item.mime || (item.media === "video" ? "video/mp4" : "image/jpeg");
  await addFiles([new File([copy], name, { type })]);
}

async function addFiles(files) {
  const list = [...files].filter((file) => file.size > 0 && !file.name.startsWith("."));
  if (!state.ready || !state.mediaKey) return;
  if (!list.length) {
    toastMessage("Choose a file.");
    return;
  }
  const session = state.session;
  const key = state.mediaKey;
  await enqueue(async () => {
    if (session !== state.session || state.mediaKey !== key) return;
    let added = 0;
    let skipped = 0;
    let duplicates = 0;
    const seen = knownHashes();
    try {
      for (let i = 0; i < list.length; i += 1) {
        const file = list[i];
        const type = file.type || guessType(file.name);
        const kind = kindFromType(type, file.name);
        if (!kind) {
          skipped += 1;
          continue;
        }
        setBusy("Checking", `${file.name} · ${i + 1} of ${list.length}`, 0);
        const hash = await fingerprintFile(file);
        if (session !== state.session || state.mediaKey !== key) {
          clearBusy();
          return;
        }
        if (seen.has(hash)) {
          duplicates += 1;
          continue;
        }
        seen.add(hash);
        setBusy("Encrypting", `${file.name} · ${i + 1} of ${list.length}`, 0);
        const preview = file instanceof Blob ? await capturePreview(file) : { blob: null, duration: null };
        const stored = await encryptFile(file, session, key, (ratio) => {
          setBusy("Encrypting", `${file.name} · ${i + 1} of ${list.length}`, ratio);
        });
        if (!stored || session !== state.session) {
          clearBusy();
          return;
        }
        const meta = {
          name: file.name,
          type: type || (kind === "video" ? "video/mp4" : "image/jpeg"),
          size: file.size,
          added: Date.now(),
          favorite: false,
          duration: preview.duration,
          kind,
          album: state.album,
          hash,
        };
        const sealedMeta = await encryptJson(key, meta);
        let thumbIv = null;
        let thumbCt = null;
        let thumbUrl = null;
        if (preview.blob) {
          const thumbBytes = new Uint8Array(await preview.blob.arrayBuffer());
          const sealedThumb = await encryptBytes(key, thumbBytes);
          thumbIv = sealedThumb.iv;
          thumbCt = sealedThumb.ct;
          thumbUrl = URL.createObjectURL(new Blob([thumbBytes], { type: "image/jpeg" }));
        }
        if (session !== state.session) {
          if (thumbUrl) URL.revokeObjectURL(thumbUrl);
          await deleteItemFiles(stored.id);
          clearBusy();
          return;
        }
        const rec = {
          id: stored.id,
          gen: stored.gen,
          chunkCount: stored.chunkCount,
          chunkSize: CHUNK_SIZE,
          chunkLens: stored.lens,
          chunkIvs: packIvs(stored.ivs),
          bound: 1,
          metaIv: sealedMeta.iv,
          metaCt: sealedMeta.ct,
          thumbIv,
          thumbCt,
        };
        await putItem(rec);
        state.items.set(rec.id, { rec, meta: cleanMeta(meta), thumbUrl, damaged: false });
        added += 1;
        renderLibrary();
      }
      clearBusy();
      const notes = [];
      if (added === 1) notes.push("Encrypted and saved on this device.");
      else if (added) notes.push(`Encrypted ${added} files.`);
      if (duplicates === 1) notes.push("Skipped 1 already saved.");
      else if (duplicates) notes.push(`Skipped ${duplicates} already saved.`);
      if (skipped) notes.push(`Skipped ${skipped} unsupported files.`);
      toastMessage(notes.join(" ") || "That file type cannot be added.");
    } catch (error) {
      clearBusy();
      toastMessage(error.message || "Could not encrypt that file.");
    }
  });
}

async function collectDropped(dataTransfer) {
  const items = [...(dataTransfer.items || [])];
  if (!items.length || !items[0].webkitGetAsEntry) return [...dataTransfer.files];
  const files = [];
  const walk = (entry) =>
    new Promise((resolve) => {
      if (entry.isFile) {
        entry.file(
          (file) => resolve([file]),
          () => resolve([])
        );
        return;
      }
      if (!entry.isDirectory) {
        resolve([]);
        return;
      }
      const reader = entry.createReader();
      const all = [];
      const readBatch = () => {
        reader.readEntries(
          async (entries) => {
            if (!entries.length) {
              resolve(all);
              return;
            }
            for (const child of entries) all.push(...(await walk(child)));
            readBatch();
          },
          () => resolve(all)
        );
      };
      readBatch();
    });
  for (const item of items) {
    const entry = item.webkitGetAsEntry?.();
    if (entry) files.push(...(await walk(entry)));
    else if (item.kind === "file") {
      const file = item.getAsFile();
      if (file) files.push(file);
    }
    if (files.length > 400) break;
  }
  return files.slice(0, 400);
}

async function openViewer(id) {
  const entry = state.items.get(id);
  if (!entry) return;
  if (entry.damaged) {
    const yes = await prompt({
      title: "Remove damaged file?",
      body: "This file can no longer be decrypted. Removing it deletes the encrypted copy from this app.",
      confirmText: "Remove",
      danger: true,
    });
    if (yes) await removeItem(id);
    return;
  }
  if (!state.ready || state.critical) {
    toastMessage("Wait until the current encryption step finishes.");
    return;
  }
  if (entry.meta.size > 1.5 * 1024 * 1024 * 1024) {
    const yes = await prompt({
      title: "Play this large video?",
      body: "Playing decrypts the whole file into memory. A very large video can make this tab run out of memory.",
      confirmText: "Play",
    });
    if (!yes) return;
  }
  const token = ++state.viewToken;
  const session = state.session;
  const key = state.mediaKey;
  const gen = entry.rec.gen;
  state.viewerId = id;
  await enqueue(async () => {
    if (token !== state.viewToken || session !== state.session) return;
    setBusy("Decrypting", entry.meta.name, 0);
    try {
      const parts = new Array(entry.rec.chunkCount);
      const ivs = unpackIvs(entry.rec.chunkIvs, entry.rec.chunkCount);
      let finished = 0;
      let stopped = false;
      await eachLane(entry.rec.chunkCount, async (index) => {
        if (stopped || token !== state.viewToken || session !== state.session) {
          stopped = true;
          return false;
        }
        const ct = await readChunk(entry.rec.id, gen, index);
        parts[index] = await decryptBytes(key, ivs[index], ct, boundAad(entry.rec, index));
        finished += 1;
        setBusy("Decrypting", entry.meta.name, finished / entry.rec.chunkCount);
        return token === state.viewToken && session === state.session;
      });
      if (stopped || token !== state.viewToken || session !== state.session) return;
      if (state.viewerUrl) URL.revokeObjectURL(state.viewerUrl);
      const blob = new Blob(parts, { type: entry.meta.type || "application/octet-stream" });
      state.viewerBlob = blob;
      state.viewerUrl = URL.createObjectURL(blob);
      $("viewer-title").textContent = entry.meta.name;
      $("viewer-meta").textContent = `${formatBytes(entry.meta.size)} · ${new Date(entry.meta.added).toLocaleString()}${entry.meta.album ? ` · ${entry.meta.album}` : ""}`;
      paintFavorite(entry.meta.favorite);
      resetViewTransform();
      paintViewerAlbum();
      const still = entry.meta.kind !== "video";
      $("viewer-zoom-in").disabled = !still;
      $("viewer-zoom-out").disabled = !still;
      $("viewer-zoom-reset").disabled = !still;
      $("viewer-rotate").disabled = !still;
      viewer.classList.toggle("is-video", !still);
      const img = $("viewer-img");
      const video = $("viewer-video");
      $("viewer-unsupported").hidden = true;
      if (entry.meta.kind === "video") {
        img.hidden = true;
        img.removeAttribute("src");
        video.hidden = false;
        video.src = state.viewerUrl;
      } else {
        video.hidden = true;
        video.removeAttribute("src");
        video.load();
        img.hidden = false;
        img.src = state.viewerUrl;
      }
      viewer.hidden = false;
      positionViewer();
      if (!entry.meta.hash) {
        try {
          const hash = await fingerprintParts(parts);
          if (token === state.viewToken && session === state.session && hash) {
            await writeMeta(entry, { ...entry.meta, hash }, session, key);
          }
        } catch {
          /* Duplicate checking can happen the next time this file is opened. */
        }
      }
      scheduleSlide();
    } catch {
      if (token === state.viewToken) toastMessage("Could not decrypt this file. It may be damaged.");
    } finally {
      if (token === state.viewToken) clearBusy();
    }
  });
}

function renderViewerStrip(items) {
  const host = $("viewer-strip");
  if (!host) return;
  host.replaceChildren();
  host.hidden = items.length < 2;
  for (const entry of items) {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "strip-item";
    button.classList.toggle("on", entry.rec.id === state.viewerId);
    button.title = entry.meta?.name || "";
    if (entry.thumbUrl) {
      const img = document.createElement("img");
      img.alt = "";
      img.src = entry.thumbUrl;
      button.append(img);
    } else {
      button.textContent = entry.meta?.kind === "video" ? "Video" : "File";
    }
    button.addEventListener("click", () => void openViewer(entry.rec.id));
    host.append(button);
  }
  host.querySelector(".strip-item.on")?.scrollIntoView({ inline: "center", block: "nearest" });
}

let viewerIdleTimer = 0;

function wakeViewer() {
  viewer.classList.remove("quiet");
  clearTimeout(viewerIdleTimer);
  if (viewer.hidden || viewer.classList.contains("is-video")) return;
  viewerIdleTimer = window.setTimeout(() => {
    if (!viewer.hidden && !viewer.classList.contains("is-video")) viewer.classList.add("quiet");
  }, 2400);
}

function positionViewer() {
  const items = visibleItems().filter((entry) => !entry.damaged);
  const index = items.findIndex((entry) => entry.rec.id === state.viewerId);
  $("viewer-prev").disabled = index <= 0;
  $("viewer-next").disabled = index < 0 || index >= items.length - 1;
  const count = $("viewer-count");
  if (count) count.textContent = index >= 0 ? `${index + 1} / ${items.length}` : "";
  renderViewerStrip(items);
  wakeViewer();
}

function closeViewer() {
  state.viewToken += 1;
  state.viewerId = null;
  stopSlideshow();
  resetViewTransform();
  if (document.fullscreenElement === viewer) document.exitFullscreen().catch(() => {});
  viewer.classList.remove("quiet", "is-video");
  clearTimeout(viewerIdleTimer);
  viewer.hidden = true;
  const video = $("viewer-video");
  video.pause();
  video.removeAttribute("src");
  video.load();
  $("viewer-img").removeAttribute("src");
  if (state.viewerUrl) URL.revokeObjectURL(state.viewerUrl);
  state.viewerUrl = null;
  state.viewerBlob = null;
}

function stepViewer(delta) {
  clearTimeout(state.slideTimer);
  const items = visibleItems().filter((entry) => !entry.damaged);
  const index = items.findIndex((entry) => entry.rec.id === state.viewerId);
  const next = items[index + delta];
  if (next) void openViewer(next.rec.id);
  else stopSlideshow();
}

async function toggleFavorite(id) {
  const entry = state.items.get(id);
  if (!entry?.meta || state.critical) return;
  const session = state.session;
  await enqueue(async () => {
    if (session !== state.session) return;
    const meta = { ...entry.meta, favorite: !entry.meta.favorite };
    await writeMeta(entry, meta, session, state.mediaKey);
    renderLibrary();
    if (state.viewerId === id) paintFavorite(entry.meta.favorite);
  });
}

async function removeItem(id) {
  const entry = state.items.get(id);
  if (!entry) return;
  const session = state.session;
  await enqueue(async () => {
    if (session !== state.session) return;
    await deleteItemRecord(id);
    await deleteItemFiles(id);
    revokeEntry(entry);
    state.items.delete(id);
    if (state.viewerId === id) closeViewer();
    renderLibrary();
  });
}

async function saveCopy() {
  const entry = state.items.get(state.viewerId);
  const blob = state.viewerBlob;
  if (!entry || !blob) return;
  if (window.showSaveFilePicker) {
    try {
      const handle = await window.showSaveFilePicker({
        suggestedName: entry.meta.name,
      });
      const writable = await handle.createWritable();
      await writable.write(blob);
      await writable.close();
      toastMessage("Saved a decrypted copy.");
      return;
    } catch (error) {
      if (error && error.name === "AbortError") return;
    }
  }
  const link = document.createElement("a");
  link.href = state.viewerUrl;
  link.download = entry.meta.name;
  link.click();
}

async function changePassword() {
  const values = await prompt({
    title: "Change password",
    body: "Every file is decrypted and encrypted again. Keep this tab open until it finishes.",
    confirmText: "Re-encrypt",
    fields: [
      { key: "current", label: "Current password", type: "password", autocomplete: "current-password", required: true },
      { key: "next", label: "New password", type: "password", autocomplete: "new-password", required: true, minLength: 10 },
      { key: "confirm", label: "Repeat new password", type: "password", autocomplete: "new-password", required: true, minLength: 10 },
    ],
    validate(values) {
      if (values.next.length < 10) return "Use at least 10 characters.";
      if (values.next !== values.confirm) return "Those new passwords do not match.";
      return "";
    },
  });
  if (!values) return;
  const session = state.session;
  await enqueue(async () => {
    if (session !== state.session) return;
    state.critical = true;
    try {
      setBusy("Checking password", "", null);
      const oldRaw = await deriveRawKey(values.current, state.meta.salt, state.meta.iterations);
      const salt = crypto.getRandomValues(new Uint8Array(16));
      const newRaw = await deriveRawKey(values.next, salt, ITERATIONS);
      try {
      const oldKey = await importAesKey(oldRaw);
      if (!(await keyUnlocks(oldKey, state.meta))) {
        toastMessage("Wrong password.");
        return;
      }
      const newKey = await importAesKey(newRaw);
      const sealedVerifier = await encryptBytes(newKey, verifierPlaintext());
      const records = await listItems();
      const nextRecords = [];
      for (let r = 0; r < records.length; r += 1) {
        const rec = records[r];
        const nextGen = rec.gen + 1;
        const ivs = unpackIvs(rec.chunkIvs, rec.chunkCount);
        const nextIvs = new Array(rec.chunkCount);
        const nextLens = new Array(rec.chunkCount);
        let finished = 0;
        await eachLane(rec.chunkCount, async (index) => {
          if (session !== state.session) return false;
          const ct = await readChunk(rec.id, rec.gen, index);
          const plain = await decryptBytes(oldKey, ivs[index], ct, boundAad(rec, index));
          const sealed = await encryptBytes(newKey, plain, chunkAad(index));
          await writeChunk(rec.id, nextGen, index, sealed.ct);
          nextIvs[index] = sealed.iv;
          nextLens[index] = sealed.ct.byteLength;
          finished += 1;
          setBusy("Re-encrypting", `File ${r + 1} of ${records.length}`, finished / rec.chunkCount);
          return session === state.session;
        });
        if (session !== state.session) return;
        const meta = cleanMeta(await decryptJson(oldKey, rec.metaIv, rec.metaCt));
        const sealedMeta = await encryptJson(newKey, meta);
        let thumbIv = null;
        let thumbCt = null;
        if (rec.thumbCt && rec.thumbIv) {
          const thumb = await decryptBytes(oldKey, rec.thumbIv, rec.thumbCt);
          const sealedThumb = await encryptBytes(newKey, thumb);
          thumbIv = sealedThumb.iv;
          thumbCt = sealedThumb.ct;
        }
        nextRecords.push({
          ...rec,
          bound: 1,
          gen: nextGen,
          chunkLens: nextLens,
          chunkIvs: packIvs(nextIvs),
          metaIv: sealedMeta.iv,
          metaCt: sealedMeta.ct,
          thumbIv,
          thumbCt,
        });
      }
      const meta = {
        v: 1,
        iterations: ITERATIONS,
        salt,
        verifierIv: sealedVerifier.iv,
        verifierCt: sealedVerifier.ct,
        created: state.meta.created || Date.now(),
        id: state.meta.id || "vault",
      };
      let browserResealed = false;
      if (window.hushDesktop?.sealBrowser) {
        await window.hushDesktop.setBrowserKey(newRaw);
        closeBrowser();
        await window.hushDesktop.closePopups?.();
        try {
          await window.hushDesktop.sealBrowser(sealedPayload(), { relaunch: false, keepPlain: true });
          browserResealed = true;
        } catch (error) {
          await window.hushDesktop.setBrowserKey(oldRaw);
          reopenBrowser();
          throw error;
        }
      }
      try {
        await commitVault(meta, nextRecords);
      } catch (error) {
        if (browserResealed && window.hushDesktop?.sealBrowser) {
          await window.hushDesktop.setBrowserKey(oldRaw);
          await window.hushDesktop.sealBrowser(sealedPayload(), { relaunch: false, keepPlain: true }).catch(() => {});
        }
        reopenBrowser();
        throw error;
      }
      for (let i = 0; i < records.length; i += 1) {
        await deleteGeneration(records[i].id, records[i].gen);
        const entry = state.items.get(records[i].id);
        if (entry) entry.rec = nextRecords[i];
      }
      state.meta = meta;
      state.mediaKey = newKey;
      reopenBrowser();
      toastMessage("Password changed. The files were re-encrypted.");
      } finally {
        oldRaw.fill(0);
        newRaw.fill(0);
      }
    } catch (error) {
      toastMessage(error.message || "Could not change the password. The old password still works.");
    } finally {
      state.critical = false;
      clearBusy();
      armIdle();
    }
  });
}

async function exportBackup() {
  const values = await prompt({
    title: "Export encrypted backup",
    body: "The backup stays encrypted. It includes notes, messages, and the browser, along with the files. Anyone who gets the file still needs this password.",
    confirmText: "Choose save location",
    fields: [
      { key: "password", label: "Password", type: "password", autocomplete: "current-password", required: true },
    ],
  });
  if (!values) return;
  if (!window.showSaveFilePicker) {
    toastMessage("Export needs Chrome or Edge so it can save a large file.");
    return;
  }
  const session = state.session;
  await enqueue(async () => {
    if (session !== state.session) return;
    state.critical = true;
    let writable = null;
    try {
      setBusy("Checking password", "", null);
      const key = await deriveKey(values.password, state.meta.salt, state.meta.iterations);
      if (!(await keyUnlocks(key, state.meta))) {
        toastMessage("Wrong password.");
        return;
      }
      const date = new Date().toISOString().slice(0, 10);
      const handle = await window.showSaveFilePicker({
        suggestedName: `hush-backup-${date}.hush`,
        types: [
          {
            description: "Notes backup",
            accept: { "application/octet-stream": [".hush"] },
          },
        ],
      });
      writable = await handle.createWritable();
      setBusy("Exporting backup", "The copy stays encrypted.", 0);
      if (window.hushDesktop?.sealBrowser) {
        closeBrowser();
        await window.hushDesktop.closePopups?.();
        await window.hushDesktop.sealBrowser(sealedPayload(), { relaunch: false, keepPlain: true });
        reopenBrowser();
      }
      const seal = window.hushDesktop?.listSealFiles ? await window.hushDesktop.listSealFiles() : [];
      await writeBackupFile(writable, state.meta, (ratio) => {
        setBusy("Exporting backup", "The copy stays encrypted.", ratio);
      }, {
        seal: Array.isArray(seal) ? seal : [],
        readSeal: (rel) => window.hushDesktop.readSealFile(rel),
      });
      await writable.close();
      writable = null;
      toastMessage("Encrypted backup saved.");
    } catch (error) {
      if (writable) {
        try {
          await writable.abort();
        } catch {
          /* ignore */
        }
      }
      if (!error || error.name !== "AbortError") {
        toastMessage(error.message || "Export failed.");
      }
    } finally {
      state.critical = false;
      clearBusy();
    }
  });
}

async function importBackup(replace) {
  if (!window.showOpenFilePicker) {
    toastMessage("Import needs Chrome or Edge.");
    return;
  }
  if (replace) {
    const values = await prompt({
      title: "Replace these files?",
      body: "Importing replaces the files opened with this password. A backup from this version also replaces notes, messages, and the browser. Files are not merged.",
      confirmText: "Replace",
      danger: true,
      fields: [{ key: "word", label: "Type REPLACE", required: true, autocomplete: "off" }],
      validate(values) {
        return values.word === "REPLACE" ? "" : "Type REPLACE to confirm.";
      },
    });
    if (!values) return;
  }
  let fileHandle;
  try {
    [fileHandle] = await window.showOpenFilePicker({
      types: [
        {
          description: "Notes backup",
          accept: { "application/octet-stream": [".hush"] },
        },
      ],
    });
  } catch (error) {
    if (!error || error.name !== "AbortError") toastMessage("Could not open that file.");
    return;
  }
  const file = await fileHandle.getFile();
  await enqueue(async () => {
    state.critical = true;
    state.ready = false;
    try {
      setBusy("Reading backup", "", null);
      const parsed = await readBackupHeader(file);
      if (state.mediaKey && window.hushDesktop?.sealBrowser) {
        closeBrowser();
        await window.hushDesktop.closePopups?.();
        await window.hushDesktop.sealBrowser(sealedPayload(), { relaunch: false });
      }
      const existing = await listVaultMetas();
      let slot = state.meta?.id || "vault";
      if (state.mediaKey) {
        useAccount(slot);
        await wipeAccount();
      } else if (!existing.length) {
        slot = "vault";
        await wipeAll();
        useAccount(slot);
      } else {
        slot = newNotebookId();
        useAccount(slot);
      }
      state.mediaKey = null;
      for (const entry of state.items.values()) revokeEntry(entry);
      state.items.clear();
      closeViewer();
      setBusy("Importing backup", "Files stay encrypted.", 0);
      const rename = await clashIds(parsed.header.items.map((item) => item.id));
      const loaded = await importBackupBody(file, parsed, (ratio) => {
        setBusy("Importing backup", "Files stay encrypted.", ratio);
      }, rename);
      loaded.meta.id = slot;
      await commitVault(loaded.meta, loaded.records);
      if (parsed.version === 2 && Array.isArray(parsed.header.seal) && parsed.header.seal.length && window.hushDesktop?.writeSealFile) {
        await window.hushDesktop.clearSeal(slot);
        let sealOffset = loaded.offset;
        for (const part of parsed.header.seal) {
          const bytes = new Uint8Array(await file.slice(sealOffset, sealOffset + part.len).arrayBuffer());
          sealOffset += part.len;
          const wrote = await window.hushDesktop.writeSealFile(slot, part.rel, bytes);
          if (!wrote) throw new Error("Could not restore the saved browser.");
        }
      }
      state.meta = loaded.meta;
      state.hasNotebook = true;
      clearBusy();
      if (window.hushDesktop?.relaunchApp) {
        await window.hushDesktop.relaunchApp();
        return;
      }
      openNotes();
      toastMessage("Backup imported.");
    } catch (error) {
      clearBusy();
      toastMessage(error.message || "Import failed.");
      const metas = await listVaultMetas().catch(() => []);
      state.hasNotebook = metas.some((meta) => meta && meta.salt);
      state.meta = null;
      state.mediaKey = null;
      useAccount("vault");
      openNotes();
    } finally {
      state.critical = false;
    }
  });
}

async function destroyLibrary() {
  const values = await prompt({
    title: "Erase this notebook?",
    body: "This permanently deletes the encrypted files and saved browser data opened with this password. A backup file on disk is not deleted.",
    confirmText: "Erase",
    danger: true,
    fields: [
      { key: "password", label: "Password", type: "password", autocomplete: "current-password", required: true },
      { key: "word", label: "Type DELETE", required: true },
    ],
    validate(values) {
      return values.word === "DELETE" ? "" : "Type DELETE to confirm.";
    },
  });
  if (!values) return;
  await enqueue(async () => {
    setBusy("Checking password", "", null);
    const key = await deriveKey(values.password, state.meta.salt, state.meta.iterations);
    if (!(await keyUnlocks(key, state.meta))) {
      clearBusy();
      toastMessage("Wrong password.");
      return;
    }
    state.critical = true;
    state.ready = false;
    try {
      setBusy("Erasing", "", null);
      useAccount(state.meta?.id || "vault");
      await wipeAccount();
      if (window.hushDesktop?.wipeBrowser) {
        await window.hushDesktop.wipeBrowser();
        return;
      }
      const metas = await listVaultMetas();
      state.hasNotebook = metas.some((meta) => meta && meta.salt);
      state.meta = null;
      state.mediaKey = null;
      useAccount("vault");
      state.session += 1;
      for (const entry of state.items.values()) revokeEntry(entry);
      state.items.clear();
      closeViewer();
      openNotes();
      toastMessage("Files removed from this app.");
    } catch (error) {
      toastMessage(error.message || "Could not erase everything.");
    } finally {
      state.critical = false;
      clearBusy();
    }
  });
}

async function refreshStorageNote() {
  const status = await storageStatus();
  const note = $("storage-note");
  if (!status.estimate) {
    note.textContent = "Storage details are unavailable.";
    return;
  }
  const used = formatBytes(status.estimate.usage || 0);
  const quota = formatBytes(status.estimate.quota || 0);
  note.textContent = status.persisted
    ? `These files are set aside so they are less likely to be cleared. About ${used} of ${quota} is in use.`
    : `About ${used} of ${quota} is in use. Export a backup. Files can be cleared when disk space is low.`;
}

function openSettings() {
  $("set-idle").value = String(settings.autoLockMin);
  $("set-hide").checked = settings.lockOnHide;
  $("settings").hidden = false;
  void refreshStorageNote();
}

function wire() {
  $("gate-yes").addEventListener("click", () => {
    localStorage.setItem(AGE_KEY, "1");
    gate.hidden = true;
    boot();
  });
  $("gate-no").addEventListener("click", () => {
    location.href = "about:blank";
  });

  $("setup-form").addEventListener("submit", async (event) => {
    event.preventDefault();
    const password = $("setup-password").value;
    const confirm = $("setup-confirm").value;
    const error = $("setup-error");
    error.textContent = "";
    if (password.length < 10) {
      error.textContent = "Use at least 10 characters. A long passphrase is stronger than a short complex password.";
      return;
    }
    if (password !== confirm) {
      error.textContent = "Those passwords do not match.";
      return;
    }
    if (!$("setup-ack").checked) {
      error.textContent = "Confirm that you understand a lost password cannot be recovered.";
      return;
    }
    const button = $("setup-submit");
    button.disabled = true;
    try {
      setBusy("Creating", "Deriving the encryption key.", null);
      await createVault(password);
      $("setup-form").reset();
      clearBusy();
    } catch (err) {
      clearBusy();
      error.textContent = err.message || "Could not create the notebook.";
    } finally {
      button.disabled = false;
    }
  });

  $("setup-import").addEventListener("click", () => importBackup(false));
  $("setup-back").addEventListener("click", () => {
    $("setup-form").reset();
    $("setup-error").textContent = "";
    setup.hidden = true;
    setup.classList.remove("overlay");
    openSignIn();
  });
  $("unlock-new").addEventListener("click", () => {
    $("unlock-password").value = "";
    $("unlock-error").textContent = "";
    unlock.hidden = true;
    unlock.classList.remove("overlay");
    $("setup-form").reset();
    $("setup-error").textContent = "";
    $("setup-back").hidden = false;
    setup.classList.add("overlay");
    setup.hidden = false;
    $("setup-password").focus();
  });

  $("unlock-form").addEventListener("submit", async (event) => {
    event.preventDefault();
    const error = $("unlock-error");
    error.textContent = "";
    const password = $("unlock-password").value;
    const button = $("unlock-submit");
    button.disabled = true;
    try {
      const result = await unlockVault(password);
      if (result === "ok") $("unlock-password").value = "";
      else if (result === "bad") error.textContent = "Wrong password.";
    } catch (err) {
      clearBusy();
      state.mediaKey = null;
      state.ready = false;
      for (const entry of state.items.values()) revokeEntry(entry);
      state.items.clear();
      error.textContent = err.message || "Could not open Notes.";
    } finally {
      button.disabled = false;
    }
  });

  $("add-button").addEventListener("click", () => fileInput.click());
  fileInput.addEventListener("change", () => {
    const files = [...fileInput.files];
    fileInput.value = "";
    if (files.length) void addFiles(files);
  });

  $("lock-button").addEventListener("click", () => lockVault(false));
  $("settings-button").addEventListener("click", openSettings);
  $("settings-close").addEventListener("click", () => {
    $("settings").hidden = true;
  });
  $("settings-form").addEventListener("submit", (event) => event.preventDefault());

  $("set-idle").addEventListener("change", () => {
    settings.autoLockMin = Number($("set-idle").value);
    saveSettings();
  });
  $("set-hide").addEventListener("change", () => {
    settings.lockOnHide = $("set-hide").checked;
    saveSettings();
  });
  $("change-password").addEventListener("click", () => changePassword());
  $("export-backup").addEventListener("click", () => exportBackup());
  $("import-backup").addEventListener("click", () => importBackup(true));
  $("destroy-library").addEventListener("click", () => destroyLibrary());

  $("search").addEventListener("input", () => {
    state.query = $("search").value;
    renderLibrary();
    bumpIdle();
  });
  for (const button of $("filters").querySelectorAll("button")) {
    button.addEventListener("click", () => {
      state.filter = button.dataset.filter;
      renderLibrary();
    });
  }

  grid.addEventListener("click", (event) => {
    const fav = event.target.closest("[data-fav]");
    const card = event.target.closest("[data-id]");
    if (!card) return;
    if (fav) {
      event.stopPropagation();
      void toggleFavorite(card.dataset.id);
      return;
    }
    void openViewer(card.dataset.id);
  });
  grid.addEventListener("keydown", (event) => {
    if (event.key !== "Enter" && event.key !== " ") return;
    const card = event.target.closest("[data-id]");
    if (!card || event.target.closest("[data-fav]")) return;
    event.preventDefault();
    void openViewer(card.dataset.id);
  });

  viewer.addEventListener("mousemove", wakeViewer);
  $("viewer-close").addEventListener("click", closeViewer);
  $("viewer-prev").addEventListener("click", () => stepViewer(-1));
  $("viewer-next").addEventListener("click", () => stepViewer(1));
  $("viewer-fav").addEventListener("click", () => {
    if (state.viewerId) void toggleFavorite(state.viewerId);
  });
  $("viewer-delete").addEventListener("click", async () => {
    if (!state.viewerId) return;
    const yes = await prompt({
      title: "Delete this file?",
      body: "The encrypted copy is removed from this app. This does not affect a backup you already exported.",
      confirmText: "Delete",
      danger: true,
    });
    if (yes) await removeItem(state.viewerId);
  });
  $("viewer-save").addEventListener("click", () => saveCopy());
  $("viewer-zoom-in").addEventListener("click", () => setZoom(state.viewZoom + 0.5));
  $("viewer-zoom-out").addEventListener("click", () => setZoom(state.viewZoom - 0.5));
  $("viewer-zoom-reset").addEventListener("click", resetViewTransform);
  $("viewer-rotate").addEventListener("click", () => {
    if ($("viewer-img").hidden) return;
    state.viewRotate = (state.viewRotate + 90) % 360;
    paintViewTransform();
  });
  $("viewer-slideshow").addEventListener("click", toggleSlideshow);
  $("viewer-full").addEventListener("click", () => {
    if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
    else viewer.requestFullscreen().catch(() => toastMessage("Full screen is not available."));
  });
  $("viewer-album").addEventListener("change", async () => {
    if (!state.viewerId) return;
    const value = $("viewer-album").value;
    if (value !== "__new__") {
      await setAlbum(state.viewerId, value);
      return;
    }
    const values = await prompt({
      title: "New album",
      fields: [{ key: "name", label: "Album name" }],
      confirmText: "Save",
      validate: (input) => (cleanAlbum(input.name) ? "" : "Enter an album name."),
    });
    paintViewerAlbum();
    if (!values) return;
    const name = cleanAlbum(values.name);
    state.album = state.album || "";
    await setAlbum(state.viewerId, name);
  });
  $("viewer-img").addEventListener("dblclick", () => {
    if ($("viewer-img").hidden) return;
    if (state.viewZoom > 1) resetViewTransform();
    else setZoom(2);
  });
  const frame = viewer.querySelector(".frame");
  frame.addEventListener("wheel", (event) => {
    if ($("viewer-img").hidden) return;
    event.preventDefault();
    setZoom(state.viewZoom + (event.deltaY < 0 ? 0.25 : -0.25));
  }, { passive: false });
  let pan = null;
  frame.addEventListener("pointerdown", (event) => {
    if (state.viewZoom <= 1 || event.button !== 0 || $("viewer-img").hidden) return;
    pan = { x: event.clientX, y: event.clientY, px: state.viewPanX, py: state.viewPanY };
    frame.setPointerCapture(event.pointerId);
  });
  frame.addEventListener("pointermove", (event) => {
    if (!pan) return;
    state.viewPanX = pan.px + event.clientX - pan.x;
    state.viewPanY = pan.py + event.clientY - pan.y;
    paintViewTransform();
  });
  let viewerPointer = null;
  frame.addEventListener("pointerup", (event) => {
    const dragged = viewerPointer && (Math.abs(event.clientX - viewerPointer.x) > 4 || Math.abs(event.clientY - viewerPointer.y) > 4);
    pan = null;
    viewerPointer = null;
    if (!dragged && event.target === frame) closeViewer();
  });
  frame.addEventListener("pointercancel", () => {
    pan = null;
    viewerPointer = null;
  });
  frame.addEventListener("pointerdown", (event) => {
    viewerPointer = { x: event.clientX, y: event.clientY };
  });
  $("viewer-video").addEventListener("ended", () => {
    if (state.slideshow) stepViewer(1);
  });
  $("viewer-video").addEventListener("timeupdate", bumpIdle);
  $("viewer-video").addEventListener("error", () => {
    const video = $("viewer-video");
    if (viewer.hidden || !video.getAttribute("src")) return;
    $("viewer-unsupported").hidden = false;
    $("viewer-unsupported").textContent =
      "This video is stored, but this app cannot play it. Save a copy and open it in a player that supports the format.";
  });

  $("modal-form").addEventListener("submit", submitModal);
  $("modal-cancel").addEventListener("click", () => closeModal(null));

  document.addEventListener("keydown", (event) => {
    if (event.key === "Escape") {
      if (unlock.classList.contains("overlay") && !unlock.hidden) {
        closeSignIn();
        return;
      }
      if (setup.classList.contains("overlay") && !setup.hidden) {
        closeSignIn();
        return;
      }
      if (!modal.hidden) {
        closeModal(null);
        return;
      }
      if (!$("settings").hidden) {
        $("settings").hidden = true;
        return;
      }
      if (!viewer.hidden) {
        closeViewer();
        return;
      }
      if (state.mediaKey) lockVault(false);
      return;
    }
    if (event.target.matches("input, textarea, select")) return;
    if ((event.key === "l" || event.key === "L") && event.shiftKey && (event.ctrlKey || event.metaKey) && !event.altKey) {
      event.preventDefault();
      lockAndHide();
      return;
    }
    if ((event.key === "l" || event.key === "L") && !event.ctrlKey && !event.metaKey && !event.altKey && state.mediaKey && viewer.hidden && $("settings").hidden) {
      lockVault(false);
    }
    if (!viewer.hidden && event.key === "ArrowRight") stepViewer(1);
    if (!viewer.hidden && event.key === "ArrowLeft") stepViewer(-1);
    if (!viewer.hidden && !event.ctrlKey && !event.metaKey && !event.altKey && !event.target.closest("button, select")) {
      if (event.key === "+" || event.key === "=") {
        event.preventDefault();
        setZoom(state.viewZoom + 0.5);
      } else if (event.key === "-" || event.key === "_") {
        event.preventDefault();
        setZoom(state.viewZoom - 0.5);
      } else if (event.key === "0") {
        event.preventDefault();
        resetViewTransform();
      } else if ((event.key === "r" || event.key === "R") && !$("viewer-img").hidden) {
        state.viewRotate = (state.viewRotate + 90) % 360;
        paintViewTransform();
      } else if (event.key === "f" || event.key === "F") {
        if (state.viewerId) void toggleFavorite(state.viewerId);
      } else if (event.key === " ") {
        event.preventDefault();
        toggleSlideshow();
      }
    }
    if (event.key === "/" && state.mediaKey) {
      event.preventDefault();
      $("search").focus();
    }
  });

  for (const type of ["pointerdown", "keydown", "mousemove"]) {
    document.addEventListener(type, bumpIdle, { passive: true });
  }
  document.addEventListener("visibilitychange", () => {
    if (document.hidden && settings.lockOnHide) void lockVault(true, true);
  });

  const dragCarriesFiles = (event) => {
    const types = event.dataTransfer && event.dataTransfer.types;
    if (!types) return false;
    for (const type of types) {
      if (String(type).toLowerCase() === "files") return true;
    }
    return false;
  };
  const clearDragOverlay = () => document.body.classList.remove("is-dragging");
  const showFileDrop = (event) => {
    if (!state.mediaKey || !dragCarriesFiles(event)) return;
    event.preventDefault();
    document.body.classList.add("is-dragging");
  };
  window.addEventListener("dragenter", showFileDrop);
  window.addEventListener("dragover", showFileDrop);
  window.addEventListener("dragleave", (event) => {
    const next = event.relatedTarget;
    if (next && document.documentElement.contains(next)) return;
    clearDragOverlay();
  });
  window.addEventListener("dragend", clearDragOverlay);
  window.addEventListener("blur", clearDragOverlay);
  window.addEventListener("drop", (event) => {
    event.preventDefault();
    clearDragOverlay();
    const browserOpen = $("browser-view") && !$("browser-view").hidden;
    if (!state.mediaKey || !event.dataTransfer || browserOpen) return;
    void collectDropped(event.dataTransfer).then((files) => {
      if (files.length >= 400) toastMessage("Only the first 400 files were taken.");
      if (files.length) void addFiles(files);
    });
  });

  setBrowserPersist(() => scheduleSealedSave());
  wireMessages(toastMessage, () => scheduleSealedSave(), prompt, saveChatMedia);
  $("note-folder")?.addEventListener("change", () => {
    const current = notes.find((note) => note.id === noteId);
    if (!current) return;
    captureNoteFields();
    current.folder = $("note-folder").value;
    writeNotes();
    renderNotes();
  });
  window.hushDesktop?.onFlushState?.(() => {
    window.hushDesktop.flushStateDone(state.mediaKey ? sealedPayload() : "");
  });
  window.hushDesktop?.onNotice?.((text) => toastMessage(text));
  window.hushDesktop?.onLibraryDownload?.((payload) => void importLibraryDownload(payload));
  $("note-brand")?.addEventListener("dblclick", () => {
    if (!state.mediaKey && !state.critical) openSignIn();
  });
  $("note-new").addEventListener("click", createNote);
  $("note-search")?.addEventListener("input", (event) => {
    noteQuery = event.target.value || "";
    renderNotes();
  });
  $("note-pin")?.addEventListener("click", toggleNotePin);
  $("note-copy")?.addEventListener("click", duplicateNote);
  $("note-delete")?.addEventListener("click", () => {
    void deleteCurrentNote();
  });
  $("note-tools")?.addEventListener("mousedown", (event) => {
    if (!event.target.closest("[data-mark]")) return;
    const body = $("note-body");
    const sel = document.getSelection();
    if (body && (document.activeElement === body || (sel?.anchorNode && body.contains(sel.anchorNode)))) {
      event.preventDefault();
    }
  });
  $("note-tools")?.addEventListener("click", (event) => {
    const button = event.target.closest("[data-mark]");
    if (!button) return;
    applyNoteMark(button.dataset.mark);
    queueNoteSave();
    paintNoteMarks();
  });
  $("note-title").addEventListener("input", queueNoteSave);
  $("note-body").addEventListener("input", () => {
    syncNotePlaceholder($("note-body"));
    queueNoteSave();
  });
  $("note-body").addEventListener("paste", (event) => {
    const html = event.clipboardData?.getData("text/html");
    const text = event.clipboardData?.getData("text/plain") || "";
    if (!html && !text) return;
    event.preventDefault();
    const plain = text.split("\n").map((line) => `<div>${line ? line.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;") : "<br>"}</div>`).join("");
    document.execCommand("insertHTML", false, html ? sanitizeNoteHtml(html) : plain);
    syncNotePlaceholder($("note-body"));
    queueNoteSave();
  });
  $("note-body").addEventListener("change", (event) => {
    const box = event.target;
    if (box?.type !== "checkbox") return;
    if (box.checked) box.setAttribute("checked", "");
    else box.removeAttribute("checked");
    queueNoteSave();
  });
  document.addEventListener("selectionchange", paintNoteMarks);
  window.hushDesktop?.onMenu?.((command) => {
    if (command === "new-note") createNote();
    else if (command === "delete-note") deleteCurrentNote();
    else if (command === "sign-in") openSignIn();
    else if (command === "lock") lockVault(false);
    else if (command === "show-notes") openNotes();
    else if (command === "show-files" && state.mediaKey && !state.critical) show(library);
    else if (command === "show-messages" && state.mediaKey && !state.critical && !$("mode-messages").hidden) {
      show(library);
      $("mode-messages").click();
    } else if (command === "show-browser" && state.mediaKey && !state.critical && !$("mode-browser").hidden) {
      show(library);
      $("mode-browser").click();
    } else if (command === "about") {
      toastMessage(
        state.mediaKey && !state.critical
          ? "Notes keeps what you write on this computer. It is encrypted when you lock or quit. Copyright 2026 SolemeCoin. All rights reserved."
          : "Notes keeps what you write on this computer. Copyright 2026 SolemeCoin. All rights reserved."
      );
    }
  });
  window.hushDesktop?.onShortcut?.((name) => {
    if (name === "lock-hide") lockAndHide();
  });
  if (window.hushDesktop?.onDownload) {
    window.hushDesktop.onDownload((item) => {
      if (!state.mediaKey || !item || item.state !== "completed") return;
      toastMessage(`Downloaded ${item.filename}. It stays in this app and is encrypted when you lock or quit.`);
    });
  }
}

async function boot() {
  if (!window.crypto?.subtle || !window.isSecureContext) {
    showBootError("Open Notes from start.bat. Encryption does not run from a file you double-click.");
    return;
  }
  if (!navigator.storage?.getDirectory) {
    showBootError("Use a current version of the desktop app. Encrypted files are stored in this app's private storage.");
    return;
  }
  if (location.protocol !== "hush:" && location.hostname !== "127.0.0.1") {
    $("origin-note").hidden = false;
  }
  let metas = [];
  try {
    metas = await listVaultMetas();
  } catch (error) {
    showBootError(error.message || "Local storage is blocked. Avoid private windows; they drop these files when closed.");
    return;
  }
  state.meta = null;
  state.hasNotebook = metas.some((meta) => meta && meta.salt);
  openNotes();
  if (metas.length && !state.hasNotebook) {
    $("unlock-error").textContent = "These files are damaged.";
  }
}

function showBootError(text) {
  $("boot").hidden = true;
  gate.hidden = true;
  setup.hidden = true;
  unlock.hidden = true;
  library.hidden = true;
  $("fatal").hidden = false;
  $("fatal-text").textContent = text;
}

wire();
localStorage.setItem(AGE_KEY, "1");
void boot();
