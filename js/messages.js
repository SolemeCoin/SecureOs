const APP_ID = "notes.desk.messages";
const KEY_RE = /^[0-9A-Za-z]{22}$/;
const GROUP_RE = /^grp_[0-9a-f]{32}$/;
const MAX_TEXT = 4000;
const MAX_THREAD = 300;
const MAX_CONTACTS = 50;
const MAX_GROUPS = 20;
const MIN_VANISH = 60 * 1000;
const MAX_VANISH = 365 * 24 * 60 * 60 * 1000;
const MAX_IMAGE = 15 * 1024 * 1024;
const MAX_AUDIO = 8 * 1024 * 1024;
const MAX_VIDEO = 48 * 1024 * 1024;
const MAX_VOICE_MS = 3 * 60 * 1000;

const $ = (id) => document.getElementById(id);

let toast = () => {};
let saveChatFile = null;
let persist = () => {};
let confirmReset = null;
let wired = false;
let secret = "";
let selfId = "";
let identity = null;
let contacts = [];
let groups = [];
let threads = {};
let activeUser = "";
let online = new Set();
let rooms = [];
let generation = 0;
let networkProblem = false;
let keyError = "";
let labels = {};
let vanish = {};
let sweepTimer = 0;
let netTask = Promise.resolve();
let sendChain = Promise.resolve();
let recorder = null;
let recordStream = null;
let recordTimer = 0;
const fileUrls = new Map();
const fileLoads = new Map();
const handedAt = new Map();
let callWith = "";
let callPhase = "";
let callStarted = 0;
let callClock = 0;
let localStream = null;
let screenStream = null;
let screenFrom = "";
const remoteScreens = new Map();
let focusedScreen = "";
let stageOpen = false;
let stageHeld = false;
const callMembers = new Set();
const callAudios = new Map();
let levelCtx = null;
let levelTimer = 0;
const levelNodes = new Map();
const speaking = new Set();
const endedTracks = new WeakSet();
let callMuted = false;
let voiceShared = false;

function enqueueNet(task) {
  const run = netTask.then(task, task);
  netTask = run.then(() => {}, () => {});
  return run;
}

function cleanName(value) {
  return String(value || "").replace(/\s+/g, " ").trim().slice(0, 40);
}

function cleanContact(contact) {
  if (!contact || !KEY_RE.test(contact.userId)) return null;
  return { userId: contact.userId, name: cleanName(contact.name), added: Number(contact.added) || Date.now() };
}

function cleanMediaKind(value) {
  return value === "image" || value === "video" || value === "audio" ? value : "";
}

function mediaLimit(kind) {
  if (kind === "image") return MAX_IMAGE;
  if (kind === "audio") return MAX_AUDIO;
  return MAX_VIDEO;
}

function allowedMime(kind, mime) {
  const value = String(mime || "").toLowerCase().split(";")[0].trim();
  if (kind === "image" && /^image\/(jpeg|png|gif|webp|bmp|avif)$/.test(value)) return value;
  if (kind === "audio" && /^audio\/(webm|ogg|mp4|mpeg|wav|aac|x-m4a)$/.test(value)) return value;
  if (kind === "video" && /^video\/(mp4|webm|ogg|quicktime|x-matroska)$/.test(value)) return value;
  return "";
}

function safeFileId(value) {
  const id = String(value || "");
  return /^[0-9A-Za-z-]{8,80}$/.test(id) ? id : crypto.randomUUID();
}

function cleanMessage(item) {
  if (!item || typeof item.id !== "string") return null;
  const text = typeof item.text === "string" ? item.text.slice(0, MAX_TEXT) : "";
  const media = cleanMediaKind(item.media);
  const fileId = typeof item.fileId === "string" && /^[0-9A-Za-z-]{8,80}$/.test(item.fileId) ? item.fileId : "";
  if (!text.trim() && !(media && fileId)) return null;
  let from = "them";
  if (item.from === "me") from = "me";
  else if (KEY_RE.test(item.from)) from = item.from;
  const message = {
    id: item.id.slice(0, 80),
    text,
    at: Number(item.at) || Date.now(),
    from,
    status: item.status === "sent" || item.status === "waiting" ? item.status : "in",
  };
  const expireAt = Number(item.expireAt);
  if (Number.isFinite(expireAt) && expireAt > 0) message.expireAt = expireAt;
  if (media && fileId) {
    message.media = media;
    message.fileId = fileId;
    message.mime = allowedMime(media, item.mime) || (media === "audio" ? "audio/webm" : media === "video" ? "video/mp4" : "image/jpeg");
    message.name = String(item.name || "").replace(/[\r\n\0]/g, "").slice(0, 80);
    const size = Number(item.bytes);
    if (Number.isFinite(size) && size > 0) message.bytes = Math.min(Math.round(size), MAX_VIDEO);
  }
  return message;
}

function sanitizeThreads(value) {
  const next = {};
  if (!value || typeof value !== "object") return next;
  for (const [userId, list] of Object.entries(value)) {
    if ((!KEY_RE.test(userId) && !GROUP_RE.test(userId)) || !Array.isArray(list)) continue;
    const messages = list.map(cleanMessage).filter(Boolean).slice(-MAX_THREAD);
    if (messages.length) next[userId] = messages;
  }
  return next;
}

function isGroup(id) {
  return GROUP_RE.test(id);
}

function cleanGroup(item) {
  if (!item || !GROUP_RE.test(item.id)) return null;
  return { id: item.id, name: cleanName(item.name) || "Group", added: Number(item.added) || Date.now() };
}

function savedName(userId) {
  const group = groups.find((item) => item.id === userId);
  if (group) return group.name || "Group";
  const contact = contacts.find((item) => item.userId === userId);
  if (contact && contact.name) return contact.name;
  return labels[userId] || "";
}

function contactName(userId) {
  if (userId === "self" || (selfId && userId === selfId)) return "You";
  if (isGroup(userId)) return savedName(userId) || "Group";
  const contact = contacts.find((item) => item.userId === userId);
  if (contact && contact.name) return contact.name;
  return userId || "";
}

function setLabel(userId, name) {
  if (isGroup(userId)) {
    const group = groups.find((item) => item.id === userId);
    if (!group) return;
    const cleaned = cleanName(name) || "Group";
    if (group.name === cleaned) return;
    group.name = cleaned;
    remember();
    render();
    return;
  }
  if (!KEY_RE.test(userId)) return;
  const cleaned = cleanName(name);
  const contact = contacts.find((item) => item.userId === userId);
  const current = contact ? contact.name : (labels[userId] || "");
  if (current === cleaned) return;
  if (contact) contact.name = cleaned;
  else if (cleaned) labels[userId] = cleaned;
  else delete labels[userId];
  remember();
  render();
}

function sanitizeLabels(value) {
  const next = {};
  if (!value || typeof value !== "object") return next;
  for (const [userId, name] of Object.entries(value)) {
    if (!KEY_RE.test(userId)) continue;
    const cleaned = cleanName(name);
    if (cleaned) next[userId] = cleaned;
  }
  return next;
}

function avatarLetter(userId) {
  const source = contactName(userId) || userId || "?";
  return source.slice(0, 1).toUpperCase();
}

function avatarHue(userId) {
  let total = 0;
  for (const char of userId) total = (total + char.charCodeAt(0) * 17) % 360;
  return total;
}

function isContact(userId) {
  return contacts.some((item) => item.userId === userId);
}

export function exportMessagesState() {
  return { secret, contacts, groups, threads, labels, vanish };
}

function clampVanish(ms) {
  const value = Math.round(Number(ms));
  if (!Number.isFinite(value) || value <= 0) return 0;
  return Math.min(MAX_VANISH, Math.max(MIN_VANISH, value));
}

function sanitizeVanish(value) {
  const next = {};
  if (!value || typeof value !== "object") return next;
  for (const [userId, ms] of Object.entries(value)) {
    if (!KEY_RE.test(userId) && !GROUP_RE.test(userId)) continue;
    const cleaned = clampVanish(ms);
    if (cleaned) next[userId] = cleaned;
  }
  return next;
}

function splitVanish(ms) {
  if (!(ms > 0)) return { count: "", unit: "60" };
  if (ms % 86400000 === 0) return { count: String(ms / 86400000), unit: "86400" };
  if (ms % 3600000 === 0) return { count: String(ms / 3600000), unit: "3600" };
  return { count: String(Math.max(1, Math.round(ms / 60000))), unit: "60" };
}

function describeVanish(ms) {
  if (!ms) return "Messages stay until you clear them.";
  const split = splitVanish(ms);
  const unit = split.unit === "86400" ? "day" : split.unit === "3600" ? "hour" : "minute";
  return `Messages disappear after ${split.count} ${split.count === "1" ? unit : `${unit}s`}.`;
}

function sweepExpired() {
  const now = Date.now();
  let changed = false;
  for (const [userId, list] of Object.entries(threads)) {
    const ttl = vanish[userId] || 0;
    const kept = list.filter((item) => {
      const expireAt = item.expireAt || (ttl ? item.at + ttl : 0);
      return !expireAt || expireAt > now;
    });
    if (kept.length === list.length) continue;
    changed = true;
    discardListed(list.filter((item) => !kept.includes(item)));
    if (kept.length) threads[userId] = kept;
    else delete threads[userId];
  }
  if (!changed) return;
  remember();
  render();
}

function storeVanish(userId, ms, announce) {
  if (!KEY_RE.test(userId) && !GROUP_RE.test(userId)) return;
  const next = clampVanish(ms);
  const previous = vanish[userId] || 0;
  if (previous === next) return;
  if (next) vanish[userId] = next;
  else delete vanish[userId];
  if (threads[userId]) {
    for (const item of threads[userId]) {
      if (next) item.expireAt = item.at + next;
      else delete item.expireAt;
    }
  }
  remember();
  sweepExpired();
  render();
  if (announce) void sendCallNotice(userId, { kind: "vanish", ms: next });
}

function remember() {
  persist();
}

function showMessagesMode() {
  const libraryView = $("library-view");
  const browserView = $("browser-view");
  const messagesView = $("messages-view");
  if (libraryView) libraryView.hidden = true;
  if (browserView) browserView.hidden = true;
  if (messagesView) messagesView.hidden = false;
  $("mode-library")?.classList.remove("on");
  $("mode-browser")?.classList.remove("on");
  $("mode-messages")?.classList.add("on");
  $("library")?.classList.remove("in-browser");
  $("library")?.classList.add("in-messages");
  if (!selfId) void connect();
  render();
}

function people() {
  const ids = new Set([...contacts.map((item) => item.userId), ...groups.map((item) => item.id)]);
  for (const userId of Object.keys(threads)) ids.add(userId);
  return [...ids].sort((a, b) => {
    const aAt = threads[a]?.[threads[a].length - 1]?.at || 0;
    const bAt = threads[b]?.[threads[b].length - 1]?.at || 0;
    return bAt - aAt;
  });
}

function render() {
  const self = $("msg-self");
  if (self) self.textContent = selfId || (keyError ? "Key unavailable" : "Creating a key…");
  const list = $("msg-contacts");
  if (!list) return;
  list.replaceChildren();
  const ids = people();
  if (!ids.length) list.append(emptyNote("No chats yet", "Add someone’s key to start a conversation."));
  for (const userId of ids) {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "msg-person";
    button.classList.toggle("on", userId === activeUser);
    const avatar = document.createElement("span");
    avatar.className = "msg-avatar";
    avatar.classList.toggle("is-online", chatOnline(userId));
    avatar.textContent = avatarLetter(userId);
    avatar.style.background = `hsl(${avatarHue(userId)} 42% 32%)`;
    const name = document.createElement("strong");
    name.textContent = contactName(userId);
    if (name.textContent === userId) name.classList.add("is-key");
    const detail = document.createElement("small");
    const last = threads[userId]?.[threads[userId].length - 1];
    detail.textContent = last ? previewText(last) : (isGroup(userId) ? "Group" : (online.has(userId) ? "Online" : "Offline"));
    const time = document.createElement("time");
    if (last) {
      time.dateTime = new Date(last.at).toISOString();
      time.textContent = listWhen(last.at);
    }
    button.append(avatar, name, detail, time);
    button.addEventListener("click", () => {
      activeUser = userId;
      render();
      $("msg-body")?.focus();
    });
    list.append(button);
  }

  const rename = $("msg-rename");
  const renameInput = $("msg-rename-input");
  const keyline = $("msg-keyline");
  const avatar = $("msg-avatar");
  const presence = $("msg-presence");
  const log = $("msg-log");
  const remove = $("msg-remove");
  const saveContact = $("msg-save-contact");
  const compose = $("msg-compose");
  if (!activeUser) {
    if (rename) rename.hidden = true;
    if (keyline) keyline.textContent = "";
    if (avatar) avatar.hidden = true;
    if (presence) {
      presence.classList.remove("is-online");
      presence.textContent = keyError
        ? keyError
        : networkProblem
          ? "The introduction network is unavailable. Messages stay on this computer until it is back."
          : "Choose a conversation";
    }
    if (log) {
      log.replaceChildren();
      log.append(emptyNote("Private messages", "They stay on this computer until the other app is open."));
    }
    if (remove) remove.hidden = true;
    if (saveContact) saveContact.hidden = true;
    if ($("msg-clear")) $("msg-clear").hidden = true;
    if ($("msg-vanish")) $("msg-vanish").hidden = true;
    if (compose) compose.hidden = true;
    if ($("msg-call")) $("msg-call").hidden = true;
    paintCall();
    return;
  }
  if (rename) rename.hidden = false;
  if (renameInput && document.activeElement !== renameInput) renameInput.value = savedName(activeUser);
  if (keyline) keyline.textContent = activeUser;
  if (avatar) {
    avatar.hidden = false;
    avatar.textContent = avatarLetter(activeUser);
    avatar.classList.toggle("is-online", chatOnline(activeUser));
    avatar.style.background = `hsl(${avatarHue(activeUser)} 42% 32%)`;
  }
  if (presence) {
    const here = chatOnline(activeUser);
    presence.classList.toggle("is-online", here);
    if (isGroup(activeUser)) {
      const count = roomUsers(activeUser).length;
      presence.textContent = count ? `${count} online` : "Waiting for the group";
    } else {
      const where = here ? "Online" : "Offline";
      presence.textContent = isContact(activeUser) ? where : `${where}. Add them as a contact to reply.`;
    }
  }
  if (remove) {
    remove.hidden = !isContact(activeUser) && !isGroup(activeUser);
    remove.textContent = isGroup(activeUser) ? "Leave" : "Remove";
  }
  if (saveContact) saveContact.hidden = isContact(activeUser) || isGroup(activeUser);
  if ($("msg-clear")) $("msg-clear").hidden = false;
  fillVanish(activeUser);
  if (compose) compose.hidden = !isContact(activeUser) && !isGroup(activeUser);
  const callButton = $("msg-call");
  if (callButton) callButton.hidden = (!isContact(activeUser) && !isGroup(activeUser)) || (callWith === activeUser && Boolean(callPhase));
  paintCall();
  const voice = $("msg-voice");
  if (voice) {
    voice.classList.toggle("is-recording", Boolean(recorder));
    const voiceLabel = voice.querySelector("span");
    if (voiceLabel) voiceLabel.textContent = recorder ? "Send" : "Voice";
    voice.setAttribute("aria-label", recorder ? "Send voice message" : "Voice message");
  }
  if ($("msg-recording")) $("msg-recording").hidden = !recorder;
  if ($("msg-voice-cancel")) $("msg-voice-cancel").hidden = !recorder;
  if (!log) return;
  log.replaceChildren();
  const messages = threads[activeUser] || [];
  if (!messages.length) {
    log.append(emptyNote(
      "Nothing here yet",
      isGroup(activeUser)
        ? "Messages, voice, and screen sharing stay between the apps in this group."
        : isContact(activeUser)
          ? "Send a note, a photo, a video, or a voice message."
          : "This key wrote to you. Add it as a contact to reply."
    ));
  }
  const mediaNodes = [];
  let lastDay = "";
  messages.forEach((item, index) => {
    const day = new Date(item.at).toDateString();
    if (day !== lastDay) {
      const sep = document.createElement("div");
      sep.className = "msg-day";
      sep.textContent = dayLabel(item.at);
      log.append(sep);
      lastDay = day;
    }
    const next = messages[index + 1];
    const continued = next
      && next.from === item.from
      && next.at - item.at < 120000
      && new Date(next.at).toDateString() === day;
    const row = document.createElement("div");
    row.className = item.from === "me" ? "msg-bubble mine" : "msg-bubble";
    if (isGroup(activeUser) && item.from !== "me" && KEY_RE.test(item.from)) {
      const who = document.createElement("b");
      who.className = "msg-who";
      who.textContent = contactName(item.from);
      if (who.textContent === item.from) who.classList.add("is-key");
      row.append(who);
    }
    if (continued) row.classList.add("continued");
    const holder = appendMessageBody(row, item);
    const meta = document.createElement("small");
    const bits = [shortWhen(item.at)];
    if (item.from === "me" && item.status === "waiting") bits.push("Waiting");
    if (item.expireAt) bits.push(`until ${listWhen(item.expireAt)}`);
    meta.textContent = bits.join(" · ");
    row.append(meta);
    log.append(row);
    if (holder) mediaNodes.push({ holder, item });
  });
  for (const entry of mediaNodes) void mountFile(entry.holder, entry.item);
  log.scrollTop = log.scrollHeight;
}

function fillVanish(userId) {
  const form = $("msg-vanish");
  const count = $("msg-vanish-count");
  const unit = $("msg-vanish-unit");
  const state = $("msg-vanish-state");
  if (form) form.hidden = false;
  const ms = vanish[userId] || 0;
  const editing = document.activeElement === count || document.activeElement === unit;
  if (!editing) {
    const split = splitVanish(ms);
    if (count) count.value = split.count;
    if (unit) unit.value = split.unit;
  }
  if (state) state.textContent = describeVanish(ms);
}

function readVanishForm() {
  const count = Math.round(Number($("msg-vanish-count")?.value));
  const unit = Number($("msg-vanish-unit")?.value) || 60;
  if (!Number.isFinite(count) || count < 1) return 0;
  return clampVanish(count * unit * 1000);
}

function shortWhen(at) {
  return new Date(at).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
}

function listWhen(at) {
  const date = new Date(at);
  const now = new Date();
  if (date.toDateString() === now.toDateString()) return shortWhen(at);
  const yesterday = new Date(now);
  yesterday.setDate(now.getDate() - 1);
  if (date.toDateString() === yesterday.toDateString()) return "Yesterday";
  const options = { month: "short", day: "numeric" };
  if (date.getFullYear() !== now.getFullYear()) options.year = "numeric";
  return date.toLocaleDateString([], options);
}

function dayLabel(at) {
  const date = new Date(at);
  const now = new Date();
  if (date.toDateString() === now.toDateString()) return "Today";
  const yesterday = new Date(now);
  yesterday.setDate(now.getDate() - 1);
  if (date.toDateString() === yesterday.toDateString()) return "Yesterday";
  const options = { weekday: "short", month: "short", day: "numeric" };
  if (date.getFullYear() !== now.getFullYear()) options.year = "numeric";
  return date.toLocaleDateString([], options);
}

function emptyNote(title, body) {
  const wrap = document.createElement("div");
  wrap.className = "msg-empty";
  const heading = document.createElement("strong");
  heading.textContent = title;
  const copy = document.createElement("span");
  copy.textContent = body;
  wrap.append(heading, copy);
  return wrap;
}

function previewText(item) {
  if (item.text && item.text.trim()) return item.text;
  if (item.media === "audio") return "Voice message";
  if (item.media === "video") return "Video";
  if (item.media === "image") return "Photo";
  return "";
}

function appendMessageBody(row, item) {
  if (item.text && item.text.trim()) {
    const text = document.createElement("p");
    text.textContent = item.text;
    row.append(text);
  }
  if (!item.media || !item.fileId) return null;
  const holder = document.createElement("div");
  holder.className = "msg-file";
  if (item.media === "audio") {
    const label = document.createElement("p");
    label.textContent = "Voice message";
    holder.append(label);
  }
  row.append(holder);
  return holder;
}

function toBytes(value) {
  if (!value) return null;
  if (value instanceof Uint8Array) return value;
  if (value instanceof ArrayBuffer) return new Uint8Array(value);
  if (ArrayBuffer.isView(value)) return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
  return null;
}

function loadFileUrl(item) {
  const ready = fileUrls.get(item.fileId);
  if (ready) return Promise.resolve(ready);
  const pending = fileLoads.get(item.fileId);
  if (pending) return pending;
  const load = (async () => {
    const raw = toBytes(await window.hushDesktop?.readMessageFile(item.fileId));
    if (!raw || !raw.byteLength) return "";
    const copy = new Uint8Array(raw.byteLength);
    copy.set(raw);
    const url = URL.createObjectURL(new Blob([copy], { type: item.mime || "" }));
    fileUrls.set(item.fileId, url);
    return url;
  })();
  fileLoads.set(item.fileId, load);
  void load.finally(() => {
    if (fileLoads.get(item.fileId) === load) fileLoads.delete(item.fileId);
  });
  return load;
}

async function mountFile(holder, item) {
  const url = await loadFileUrl(item);
  if (!holder.isConnected) return;
  if (!url) {
    const missing = document.createElement("p");
    missing.textContent = "This file is not on this computer.";
    holder.append(missing);
    return;
  }
  let node;
  if (item.media === "image") {
    node = document.createElement("img");
    node.alt = "";
  } else if (item.media === "video") {
    node = document.createElement("video");
    node.controls = true;
    node.playsInline = true;
  } else {
    node = document.createElement("audio");
    node.controls = true;
  }
  node.src = url;
  holder.append(node);
  if (item.media !== "image" && item.media !== "video") return;
  const save = document.createElement("button");
  save.type = "button";
  save.className = "msg-save";
  save.textContent = "Save";
  save.addEventListener("click", (event) => {
    event.stopPropagation();
    if (typeof saveChatFile === "function") void saveChatFile(item);
  });
  holder.append(save);
}

function forgetFile(item) {
  if (!item || !item.fileId) return;
  const url = fileUrls.get(item.fileId);
  if (url) {
    URL.revokeObjectURL(url);
    fileUrls.delete(item.fileId);
  }
  fileLoads.delete(item.fileId);
  void window.hushDesktop?.deleteMessageFile(item.fileId);
}

function discardListed(list) {
  for (const item of list || []) forgetFile(item);
}

function trimThread(list) {
  if (list.length <= MAX_THREAD) return;
  discardListed(list.splice(0, list.length - MAX_THREAD));
}

function encodeFilePayload(meta, bytes) {
  const header = new TextEncoder().encode(JSON.stringify(meta));
  const out = new Uint8Array(4 + header.length + bytes.length);
  new DataView(out.buffer).setUint32(0, header.length);
  out.set(header, 4);
  out.set(bytes, 4 + header.length);
  return out;
}

function decodeFilePayload(raw) {
  const bytes = toBytes(raw);
  if (!bytes || bytes.length < 6) return null;
  const headerLength = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(0);
  if (headerLength < 2 || headerLength > 2048 || 4 + headerLength >= bytes.length) return null;
  let meta = null;
  try {
    meta = JSON.parse(new TextDecoder().decode(bytes.subarray(4, 4 + headerLength)));
  } catch {
    return null;
  }
  if (!meta || typeof meta !== "object") return null;
  return { meta, body: bytes.subarray(4 + headerLength) };
}

function kindFromFile(file) {
  const type = String(file.type || "").toLowerCase();
  if (type.startsWith("image/")) return "image";
  if (type.startsWith("video/")) return "video";
  const name = String(file.name || "").toLowerCase();
  if (/\.(jpe?g|png|gif|webp|bmp|avif)$/.test(name)) return "image";
  if (/\.(mp4|webm|mov|mkv|m4v|ogv)$/.test(name)) return "video";
  return "";
}

function mimeForFile(file, kind) {
  const known = allowedMime(kind, file.type);
  if (known) return known;
  const name = String(file.name || "").toLowerCase();
  if (kind === "image") {
    if (name.endsWith(".png")) return "image/png";
    if (name.endsWith(".gif")) return "image/gif";
    if (name.endsWith(".webp")) return "image/webp";
    if (name.endsWith(".avif")) return "image/avif";
    if (name.endsWith(".bmp")) return "image/bmp";
    return "image/jpeg";
  }
  if (name.endsWith(".webm")) return "video/webm";
  if (name.endsWith(".mov")) return "video/quicktime";
  if (name.endsWith(".mkv")) return "video/x-matroska";
  if (name.endsWith(".ogv")) return "video/ogg";
  return "video/mp4";
}

function createGroup() {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  const id = `grp_${[...bytes].map((byte) => byte.toString(16).padStart(2, "0")).join("")}`;
  if (groups.length >= MAX_GROUPS) {
    toast("Leave a group before creating another.");
    return;
  }
  groups.push({ id, name: "Group", added: Date.now() });
  activeUser = id;
  remember();
  render();
  void connect();
  navigator.clipboard.writeText(id).then(
    () => toast("Group key copied. Send it to the people who should join."),
    () => toast("Group created. The key is under the name.")
  );
}

function addContact(userId, name) {
  const key = String(userId || "").trim();
  if (isGroup(key)) {
    if (groups.some((item) => item.id === key)) {
      activeUser = key;
      render();
      return;
    }
    if (groups.length >= MAX_GROUPS) {
      toast("Leave a group before joining another.");
      return;
    }
    groups.push({ id: key, name: cleanName(name) || "Group", added: Date.now() });
    activeUser = key;
    remember();
    render();
    void connect();
    return;
  }
  if (!KEY_RE.test(key)) {
    toast("Paste a person's key, or a group key.");
    return;
  }
  if (key === selfId) {
    toast("That is your own key.");
    return;
  }
  if (isContact(key)) {
    toast("That key is already a contact.");
    activeUser = key;
    render();
    return;
  }
  if (contacts.length >= MAX_CONTACTS) {
    toast("Remove a contact before adding another.");
    return;
  }
  contacts.push({ userId: key, name: cleanName(name) || labels[key] || "", added: Date.now() });
  delete labels[key];
  activeUser = key;
  remember();
  render();
  void connect();
}

function removeActive() {
  if (!activeUser) return;
  if (callWith === activeUser) void finishCall("hangup");
  if (isGroup(activeUser)) groups = groups.filter((item) => item.id !== activeUser);
  contacts = contacts.filter((item) => item.userId !== activeUser);
  discardListed(threads[activeUser]);
  delete threads[activeUser];
  activeUser = "";
  remember();
  render();
  void connect();
}

function callClockText() {
  const seconds = Math.max(0, Math.floor((Date.now() - callStarted) / 1000));
  const minutes = Math.floor(seconds / 60);
  return `${minutes}:${String(seconds % 60).padStart(2, "0")}`;
}

function rosterIds() {
  const ids = [];
  if ((callPhase === "live" || callPhase === "outgoing") && selfId) ids.push(selfId);
  if (isGroup(callWith)) {
    for (const id of callMembers) if (id !== selfId) ids.push(id);
  } else if (KEY_RE.test(callWith)) ids.push(callWith);
  return ids;
}

function rememberMember(userId) {
  if (!KEY_RE.test(String(userId || "")) || userId === selfId) return false;
  if (callMembers.has(userId)) return false;
  callMembers.add(userId);
  return true;
}

function forgetLevel(userId) {
  const node = levelNodes.get(userId);
  if (node) {
    try { node.source.disconnect(); } catch { /* The meter is already stopped. */ }
  }
  levelNodes.delete(userId);
  speaking.delete(userId);
}

function clearLevels() {
  for (const id of [...levelNodes.keys()]) forgetLevel(id);
  if (levelTimer) {
    clearInterval(levelTimer);
    levelTimer = 0;
  }
}

function forgetMember(userId) {
  callMembers.delete(userId);
  forgetLevel(userId);
}

function clearMembers() {
  callMembers.clear();
  clearLevels();
}

function watchLevel(userId, stream) {
  if (!userId || !stream || !stream.getAudioTracks().some((track) => track.readyState === "live")) return;
  const existing = levelNodes.get(userId);
  if (existing && existing.stream === stream) return;
  forgetLevel(userId);
  try {
    if (!levelCtx) levelCtx = new AudioContext();
    if (levelCtx.state === "suspended") void levelCtx.resume();
    const source = levelCtx.createMediaStreamSource(stream);
    const analyser = levelCtx.createAnalyser();
    analyser.fftSize = 256;
    source.connect(analyser);
    levelNodes.set(userId, { source, analyser, stream });
  } catch {
    /* This stream has no readable audio. */
  }
  if (!levelTimer) levelTimer = window.setInterval(sampleSpeaking, 160);
}

function sampleSpeaking() {
  let changed = false;
  for (const [userId, node] of levelNodes) {
    const data = new Uint8Array(node.analyser.fftSize);
    node.analyser.getByteTimeDomainData(data);
    let sum = 0;
    for (let i = 0; i < data.length; i += 1) {
      const value = (data[i] - 128) / 128;
      sum += value * value;
    }
    const on = Math.sqrt(sum / data.length) > 0.045 && !(userId === selfId && callMuted);
    if (on !== speaking.has(userId)) {
      if (on) speaking.add(userId);
      else speaking.delete(userId);
      changed = true;
    }
  }
  if (changed) paintPeople();
}

function seatNote(userId) {
  const bits = [];
  if (userId === selfId && !localStream) bits.push("Listening");
  else if (userId === selfId && callMuted) bits.push("Muted");
  else if (speaking.has(userId)) bits.push("Speaking");
  if ((userId === selfId && screenStream) || remoteScreens.has(userId)) bits.push("Sharing");
  return bits.join(" · ");
}

function paintPeople() {
  const ids = rosterIds();
  const host = $("msg-call-people");
  const roster = $("msg-stage-roster");
  if (host) {
    host.hidden = !ids.length || (stageOpen && callPhase === "live");
    host.replaceChildren();
    if (!host.hidden) {
      for (const id of ids) host.append(peopleChip(id));
    }
  }
  if (roster) {
    roster.replaceChildren();
    for (const id of ids) roster.append(peopleSeat(id));
  }
}

function peopleChip(userId) {
  const chip = document.createElement("span");
  chip.className = "msg-pill";
  if (speaking.has(userId) && !(userId === selfId && callMuted)) chip.classList.add("is-speaking");
  const avatar = document.createElement("span");
  avatar.className = "msg-avatar";
  avatar.textContent = avatarLetter(userId);
  avatar.style.background = `hsl(${avatarHue(userId)} 42% 32%)`;
  const label = document.createElement("span");
  label.textContent = contactName(userId);
  if (label.textContent === userId) label.classList.add("is-key");
  chip.append(avatar, label);
  return chip;
}

function peopleSeat(userId) {
  const row = document.createElement("div");
  row.className = "msg-seat";
  if (speaking.has(userId) && !(userId === selfId && callMuted)) row.classList.add("is-speaking");
  const avatar = document.createElement("span");
  avatar.className = "msg-avatar";
  avatar.textContent = avatarLetter(userId);
  avatar.style.background = `hsl(${avatarHue(userId)} 42% 32%)`;
  const copy = document.createElement("div");
  const name = document.createElement("strong");
  name.textContent = contactName(userId);
  if (name.textContent === userId) name.classList.add("is-key");
  const sub = document.createElement("small");
  sub.textContent = seatNote(userId);
  copy.append(name, sub);
  row.append(avatar, copy);
  return row;
}

function watchStream() {
  if (focusedScreen === "self" && screenStream) return screenStream;
  if (focusedScreen && remoteScreens.has(focusedScreen)) return remoteScreens.get(focusedScreen);
  const first = remoteScreens.keys().next().value || "";
  if (first) {
    focusedScreen = first;
    return remoteScreens.get(first);
  }
  if (screenStream) {
    focusedScreen = "self";
    return screenStream;
  }
  focusedScreen = "";
  return null;
}

function paintScreen() {
  const stage = $("msg-stage");
  const video = $("msg-screen");
  const poster = $("msg-stage-poster");
  const caption = $("msg-stage-caption");
  const showStage = Boolean(callWith && callPhase === "live" && stageOpen);
  if (stage) stage.hidden = !showStage;
  const stream = showStage ? watchStream() : (focusedScreen === "self" ? screenStream : remoteScreens.get(focusedScreen) || null);
  const heard = focusedScreen && focusedScreen !== "self" ? remoteScreens.get(focusedScreen) : null;
  const screenAudio = $("msg-screen-audio");
  if (screenAudio) {
    if (heard) {
      if (screenAudio.srcObject !== heard) {
        screenAudio.srcObject = heard;
        void screenAudio.play().catch(() => {});
      }
    } else if (screenAudio.srcObject) screenAudio.srcObject = null;
  }
  if (video) {
    video.muted = true;
    if (showStage && stream) {
      if (video.srcObject !== stream) {
        video.srcObject = stream;
        void video.play().catch(() => {});
      }
    } else if (video.srcObject) video.srcObject = null;
  }
  if (poster) {
    poster.hidden = Boolean(stream);
    poster.textContent = screenStream ? "You are sharing your screen" : "Voice call";
  }
  if (caption) {
    caption.hidden = !stream;
    caption.textContent = !stream ? "" : focusedScreen === "self" ? "You are sharing" : `${contactName(focusedScreen)} is sharing`;
    caption.classList.toggle("is-key", Boolean(stream) && focusedScreen !== "self" && contactName(focusedScreen) === focusedScreen);
  }
  const selfBar = $("msg-self-share");
  const selfVideo = $("msg-self-screen");
  if (selfBar) selfBar.hidden = !showStage || !screenStream;
  if (selfVideo) {
    if (screenStream && showStage) {
      if (selfVideo.srcObject !== screenStream) {
        selfVideo.srcObject = screenStream;
        void selfVideo.play().catch(() => {});
      }
    } else if (selfVideo.srcObject) selfVideo.srcObject = null;
  }
  paintThumbs(showStage);
}

function paintThumbs(showStage) {
  const host = $("msg-stage-thumbs");
  if (!host) return;
  const ids = [];
  if (screenStream) ids.push("self");
  for (const id of remoteScreens.keys()) ids.push(id);
  host.hidden = !showStage || ids.length < 2;
  const sig = ids.join(",");
  if (host.dataset.sig === sig && host.childElementCount === ids.length) {
    for (const button of host.children) button.classList.toggle("on", button.dataset.user === focusedScreen);
    return;
  }
  host.dataset.sig = sig;
  host.replaceChildren();
  for (const id of ids) {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "msg-thumb";
    button.dataset.user = id;
    button.classList.toggle("on", id === focusedScreen);
    const thumb = document.createElement("video");
    thumb.autoplay = true;
    thumb.muted = true;
    thumb.playsInline = true;
    thumb.srcObject = id === "self" ? screenStream : remoteScreens.get(id);
    const label = document.createElement("span");
    label.textContent = contactName(id);
    if (label.textContent === id) label.classList.add("is-key");
    button.append(thumb, label);
    button.addEventListener("click", () => {
      focusedScreen = id;
      screenFrom = id === "self" ? "" : id;
      paintScreen();
    });
    host.append(button);
  }
}

function paintCall() {
  const bar = $("msg-callbar");
  if (!bar) return;
  bar.hidden = !(callWith && callPhase);
  const name = callWith ? contactName(callWith) : "";
  const status = $("msg-call-status");
  if (status) {
    if (callPhase === "incoming") status.textContent = isGroup(callWith) ? `Call in ${name}` : `${name} is calling`;
    else if (callPhase === "outgoing") status.textContent = `Calling ${name}…`;
    else if (callPhase === "live") {
      const others = rosterIds().filter((id) => id !== selfId);
      const who = isGroup(callWith) ? (others.length ? `${others.length + 1} in the call` : "Waiting for the group") : name;
      status.textContent = `${who} · ${callClockText()}${localStream ? "" : " · listening"}`;
    } else status.textContent = "";
  }
  const stageTitle = $("msg-stage-title");
  if (stageTitle && status) stageTitle.textContent = status.textContent;
  const accept = $("msg-call-accept");
  if (accept) {
    accept.hidden = callPhase !== "incoming";
    accept.textContent = isGroup(callWith) ? "Join" : "Answer";
  }
  const decline = $("msg-call-decline");
  if (decline) {
    decline.hidden = callPhase !== "incoming";
    decline.textContent = isGroup(callWith) ? "Not now" : "Decline";
  }
  if ($("msg-call-hangup")) $("msg-call-hangup").hidden = callPhase !== "outgoing" && callPhase !== "live";
  const mute = $("msg-call-mute");
  if (mute) {
    mute.hidden = callPhase !== "live" || !localStream;
    mute.textContent = callMuted ? "Unmute" : "Mute";
  }
  const share = $("msg-call-share");
  if (share) {
    share.hidden = callPhase !== "live";
    share.textContent = screenStream ? "Stop sharing" : "Share screen";
  }
  const watch = $("msg-call-watch");
  if (watch) {
    const canWatch = callPhase === "live" && (isGroup(callWith) || screenStream || remoteScreens.size);
    watch.hidden = !canWatch || stageOpen;
  }
  paintPeople();
  paintScreen();
  if (callPhase === "live" && !callClock) callClock = window.setInterval(paintCall, 1000);
  if (callPhase !== "live" && callClock) {
    clearInterval(callClock);
    callClock = 0;
  }
}

function dropStream(stream) {
  if (!stream) return;
  for (const entry of rooms) {
    try { entry.room.removeStream(stream); } catch { /* The room may already be gone. */ }
  }
  for (const track of stream.getTracks()) track.stop();
}

function stopLocalAudio() {
  const stream = localStream;
  const screen = screenStream;
  localStream = null;
  screenStream = null;
  callMuted = false;
  voiceShared = false;
  dropStream(stream);
  dropStream(screen);
  clearAllCallAudio();
  clearMembers();
  clearRemoteScreen();
  const audio = $("msg-call-audio");
  if (audio) audio.srcObject = null;
  const picker = $("msg-share");
  if (picker) picker.hidden = true;
}

async function finishCall(notice) {
  const userId = callWith;
  const phase = callPhase;
  const wireNotice = isGroup(userId) && notice === "hangup" ? "leave" : notice;
  callWith = "";
  callPhase = "";
  callStarted = 0;
  stopLocalAudio();
  paintCall();
  const callButton = $("msg-call");
  if (callButton) callButton.hidden = !activeUser || (!isContact(activeUser) && !isGroup(activeUser));
  if (!userId || !phase || !wireNotice) return;
  await sendCallNotice(userId, { kind: "call", phase: wireNotice });
}

async function openMicrophone() {
  if (!navigator.mediaDevices?.getUserMedia) return null;
  try {
    return await navigator.mediaDevices.getUserMedia({
      audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
      video: false,
    });
  } catch {
    return null;
  }
}

async function shareVoice(chatId) {
  if (!localStream) return true;
  if (voiceShared) return true;
  const ok = await shareStream(chatId, localStream, "voice");
  if (ok) voiceShared = true;
  return ok;
}

function attachCallAudio(userId, stream, metadata) {
  if (!KEY_RE.test(String(userId || ""))) return;
  const groupCall = isGroup(callWith);
  if (!groupCall && userId !== callWith) return;
  if (callPhase !== "live" && callPhase !== "outgoing") return;
  if (groupCall && callPhase !== "live") return;
  if (groupCall) rememberMember(userId);
  const kind = metadata && typeof metadata === "object" ? metadata.type : "";
  const hasVideo = stream.getVideoTracks().some((track) => track.readyState === "live");
  if (kind === "screen" || (hasVideo && kind !== "voice")) {
    showRemoteScreen(userId, stream);
    return;
  }
  if (kind && kind !== "voice") return;
  playCallAudio(userId, stream);
  watchLevel(userId, stream);
  if (callPhase !== "live") {
    callPhase = "live";
    callStarted = callStarted || Date.now();
    paintCall();
  } else paintPeople();
}

async function startCall() {
  if (!activeUser || (!isContact(activeUser) && !isGroup(activeUser))) return;
  if (recorder) {
    toast("Finish the voice message first.");
    return;
  }
  if (callWith && callWith !== activeUser) {
    toast("Hang up the current call first.");
    return;
  }
  if (callPhase === "live" || callPhase === "outgoing") return;
  if (isGroup(activeUser)) {
    callMembers.clear();
    localStream = await openMicrophone();
    if (localStream) watchLevel(selfId, localStream);
    callWith = activeUser;
    callPhase = "live";
    callStarted = Date.now();
    paintCall();
    if ($("msg-call")) $("msg-call").hidden = true;
    await sendCallNotice(activeUser, { kind: "call", phase: "join" });
    if (localStream) await shareVoice(activeUser);
    return;
  }
  if (!online.has(activeUser)) {
    toast("They need to be online for a voice chat.");
    return;
  }
  localStream = await openMicrophone();
  if (localStream) watchLevel(selfId, localStream);
  callWith = activeUser;
  callPhase = "outgoing";
  callStarted = 0;
  paintCall();
  if ($("msg-call")) $("msg-call").hidden = true;
  const sent = await sendCallNotice(activeUser, { kind: "call", phase: "invite" });
  if (!sent && callWith === activeUser && callPhase === "outgoing") {
    await finishCall("");
    toast("The call could not be started.");
  }
}

async function answerCall() {
  if (callPhase !== "incoming" || !callWith) return;
  const userId = callWith;
  const joining = isGroup(userId);
  localStream = await openMicrophone();
  if (localStream) watchLevel(selfId, localStream);
  callPhase = "live";
  callStarted = Date.now();
  paintCall();
  const sent = await sendCallNotice(userId, { kind: "call", phase: joining ? "join" : "accept" });
  const shared = await shareVoice(userId);
  if ((!sent || !shared) && callWith === userId && !joining) {
    await finishCall("hangup");
    toast("The call could not be connected.");
  }
}

function toggleCallMute() {
  if (!localStream) return;
  callMuted = !callMuted;
  for (const track of localStream.getAudioTracks()) track.enabled = !callMuted;
  paintCall();
}

function hideSharePicker() {
  const picker = $("msg-share");
  if (picker) picker.hidden = true;
}

async function stopScreenShare() {
  const stream = screenStream;
  const chatId = callWith;
  screenStream = null;
  if (focusedScreen === "self") focusedScreen = remoteScreens.keys().next().value || "";
  if (!remoteScreens.size) {
    stageOpen = false;
    stageHeld = false;
  }
  dropStream(stream);
  paintCall();
  if (stream && chatId) await sendCallNotice(chatId, { kind: "call", phase: "screen-stop" });
}

async function captureDisplay(withAudio) {
  try {
    return await navigator.mediaDevices.getDisplayMedia({
      video: {
        frameRate: { ideal: 60, max: 60 },
        width: { ideal: 1920, max: 1920 },
        height: { ideal: 1080, max: 1080 },
      },
      audio: Boolean(withAudio),
    });
  } catch {
    return null;
  }
}

async function beginShare(sourceId) {
  if (callPhase !== "live" || !callWith) return;
  if (!window.hushDesktop?.chooseShareSource || !navigator.mediaDevices?.getDisplayMedia) {
    toast("This computer cannot share a screen.");
    return;
  }
  const withAudio = Boolean($("msg-share-audio")?.checked);
  const chosen = await window.hushDesktop.chooseShareSource(sourceId, withAudio);
  if (!chosen) {
    toast("That screen could not be shared.");
    return;
  }
  let stream = await captureDisplay(withAudio);
  if (!stream && withAudio) {
    const again = await window.hushDesktop.chooseShareSource(sourceId, false);
    stream = again ? await captureDisplay(false) : null;
  }
  if (!stream || callPhase !== "live" || !callWith) {
    if (stream) dropStream(stream);
    toast("The screen was not shared.");
    return;
  }
  const trackTune = stream.getVideoTracks()[0];
  if (trackTune) {
    try { trackTune.contentHint = "motion"; } catch { /* Older runtimes ignore this. */ }
    try {
      await trackTune.applyConstraints({
        frameRate: { ideal: 60, max: 60 },
        width: { ideal: 1920, max: 1920 },
        height: { ideal: 1080, max: 1080 },
      });
    } catch { /* The capture keeps the rate the system allows. */ }
  }
  const shared = await shareStream(callWith, stream, "screen");
  if (!shared) {
    dropStream(stream);
    toast("The screen could not be shared.");
    return;
  }
  if (screenStream) dropStream(screenStream);
  screenStream = stream;
  stageHeld = false;
  stageOpen = true;
  focusedScreen = "self";
  const track = stream.getVideoTracks()[0];
  if (track) track.addEventListener("ended", () => {
    if (screenStream === stream) void stopScreenShare();
  });
  paintCall();
}

async function toggleScreenShare() {
  if (callPhase !== "live" || !callWith) return;
  if (screenStream) {
    await stopScreenShare();
    return;
  }
  if (!window.hushDesktop?.listShareSources) {
    toast("This computer cannot share a screen.");
    return;
  }
  const sources = await window.hushDesktop.listShareSources();
  const list = Array.isArray(sources) ? sources.filter((item) => item && /^(screen|window):[0-9:]+$/.test(item.id)) : [];
  const host = $("msg-share-list");
  const panel = $("msg-share");
  if (!list.length || !host || !panel) {
    toast("No screen is available to share.");
    return;
  }
  host.replaceChildren();
  for (const source of list) {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "msg-share-item";
    if (typeof source.image === "string" && source.image.startsWith("data:image/")) {
      const img = document.createElement("img");
      img.alt = "";
      img.src = source.image;
      button.append(img);
    }
    const label = document.createElement("span");
    label.textContent = String(source.name || "Screen").slice(0, 80);
    button.append(label);
    button.addEventListener("click", () => {
      hideSharePicker();
      void beginShare(source.id);
    });
    host.append(button);
  }
  panel.hidden = false;
}

async function handleCall(userId, payload, roomId) {
  const phase = payload?.phase;
  const group = isGroup(roomId) ? roomId : "";
  if (phase === "screen-stop") {
    const chatId = group || userId;
    if (callWith !== chatId) return;
    hideRemoteScreen(userId);
    return;
  }
  if (phase === "roster" && group && callWith === group) {
    const members = Array.isArray(payload.members) ? payload.members : [];
    for (const id of members) rememberMember(id);
    paintCall();
    return;
  }
  if (group) {
    if (phase === "join") {
      if (callWith && callWith !== group) return;
      const known = callMembers.has(userId);
      rememberMember(userId);
      if (callWith === group && callPhase === "live") {
        if (!known) {
          const members = [selfId, ...callMembers].filter((id) => KEY_RE.test(id));
          void sendCallTo(group, userId, { kind: "call", phase: "roster", members });
          if (localStream) await shareStreamTo(group, userId, localStream, "voice");
          if (screenStream) await shareStreamTo(group, userId, screenStream, "screen");
        }
        paintCall();
        return;
      }
      if (callPhase === "incoming" && callWith === group) {
        paintCall();
        return;
      }
      callWith = group;
      callPhase = "incoming";
      activeUser = group;
      toast(`Call in ${contactName(group)}.`);
      render();
      return;
    }
    if (phase === "leave" || phase === "hangup") {
      if (callWith !== group) return;
      forgetMember(userId);
      clearRemoteAudio(userId);
      hideRemoteScreen(userId);
      paintCall();
    }
    return;
  }
  if (phase !== "invite" && phase !== "accept" && phase !== "decline" && phase !== "hangup") return;
  if (!isContact(userId)) {
    if (phase === "invite") void sendControl(userId, { kind: "call", phase: "decline" });
    return;
  }
  if (phase === "invite") {
    if (callWith && callWith !== userId) {
      void sendControl(userId, { kind: "call", phase: "decline" });
      return;
    }
    if (callPhase === "live" || callPhase === "outgoing" || callPhase === "incoming") return;
    callWith = userId;
    callPhase = "incoming";
    activeUser = userId;
    toast(`${contactName(userId) || "Someone"} is calling.`);
    render();
    return;
  }
  if (userId !== callWith) return;
  if (phase === "accept" && callPhase === "outgoing") {
    callPhase = "live";
    callStarted = Date.now();
    paintCall();
    const shared = await shareVoice(userId);
    if (!shared && callWith === userId) {
      await finishCall("hangup");
      toast("The call could not be connected.");
    }
    return;
  }
  if (phase === "decline") {
    await finishCall("");
    toast("The call was declined.");
    return;
  }
  if (phase === "hangup") await finishCall("");
}

function receiveMail(userId, payload, roomId) {
  const threadId = isGroup(roomId) ? roomId : userId;
  if (!KEY_RE.test(userId) || userId === selfId || payload == null) return;
  if (isGroup(roomId) && !groups.some((item) => item.id === roomId)) return;
  if (typeof Blob !== "undefined" && payload instanceof Blob) {
    void payload.arrayBuffer().then((buffer) => acceptFile(threadId, new Uint8Array(buffer), isGroup(roomId) ? userId : ""));
    return;
  }
  if (toBytes(payload)) {
    void acceptFile(threadId, payload, isGroup(roomId) ? userId : "");
    return;
  }
  if (typeof payload !== "object") return;
  if (payload.kind === "file-ack") {
    markFileSent(threadId, payload.id);
    return;
  }
  if (payload.kind === "vanish") {
    storeVanish(threadId, payload.ms, false);
    return;
  }
  if (payload.kind === "call") {
    void handleCall(userId, payload, roomId);
    return;
  }
  if (payload.vanishMs != null) storeVanish(threadId, payload.vanishMs, false);
  acceptMessage(threadId, payload, isGroup(roomId) ? userId : "");
}

function deliveryRooms(userId) {
  const open = [];
  for (const entry of rooms) {
    let users = {};
    try {
      users = entry.room.getUsers() || {};
    } catch {
      users = {};
    }
    if (users[userId]) open.push(entry);
  }
  open.sort((a, b) => Number(b.id === userId) - Number(a.id === userId) || Number(b.id === selfId) - Number(a.id === selfId));
  return open;
}

async function sendMail(userId, payload, timeoutMs) {
  const targets = deliveryRooms(userId);
  if (!targets.length) return false;
  for (const entry of targets) {
    try {
      await entry.mail.send(payload, { target: userId, signal: AbortSignal.timeout(timeoutMs) });
      return true;
    } catch {
      /* This room can see them while another room cannot. */
    }
  }
  return false;
}

function roomUsers(roomId) {
  const entry = rooms.find((item) => item.id === roomId);
  if (!entry) return [];
  try {
    return Object.keys(entry.room.getUsers() || {}).filter((id) => id !== selfId && KEY_RE.test(id));
  } catch {
    return [];
  }
}

function chatOnline(id) {
  if (isGroup(id)) return roomUsers(id).length > 0;
  return online.has(id);
}

function chatEntries(chatId) {
  if (isGroup(chatId)) return rooms.filter((item) => item.id === chatId);
  return deliveryRooms(chatId);
}

function showRemoteScreen(userId, stream) {
  const fresh = !remoteScreens.has(userId);
  remoteScreens.set(userId, stream);
  const track = stream.getVideoTracks()[0];
  if (track && !endedTracks.has(track)) {
    endedTracks.add(track);
    track.addEventListener("ended", () => {
      if (remoteScreens.get(userId) === stream) hideRemoteScreen(userId);
    });
  }
  if (fresh) {
    stageHeld = false;
    stageOpen = true;
    if (!focusedScreen || focusedScreen === "self") focusedScreen = userId;
  }
  screenFrom = focusedScreen === "self" ? "" : focusedScreen;
  paintCall();
}

function hideRemoteScreen(userId) {
  if (userId) {
    if (!remoteScreens.has(userId)) return;
    remoteScreens.delete(userId);
    if (focusedScreen === userId) focusedScreen = remoteScreens.keys().next().value || (screenStream ? "self" : "");
  } else {
    remoteScreens.clear();
    focusedScreen = screenStream ? "self" : "";
  }
  screenFrom = focusedScreen === "self" ? "" : focusedScreen;
  if (!remoteScreens.size && !screenStream) {
    stageOpen = false;
    stageHeld = false;
  }
  paintCall();
}

function clearRemoteScreen() {
  remoteScreens.clear();
  focusedScreen = "";
  screenFrom = "";
  stageOpen = false;
  stageHeld = false;
  const video = $("msg-screen");
  const selfVideo = $("msg-self-screen");
  const stage = $("msg-stage");
  const thumbs = $("msg-stage-thumbs");
  if (video) video.srcObject = null;
  if (selfVideo) selfVideo.srcObject = null;
  const screenAudio = $("msg-screen-audio");
  if (screenAudio) screenAudio.srcObject = null;
  if (stage) stage.hidden = true;
  if (thumbs) {
    thumbs.dataset.sig = "";
    thumbs.replaceChildren();
  }
}

function clearRemoteAudio(userId) {
  const audio = callAudios.get(userId);
  if (!audio) return;
  audio.srcObject = null;
  audio.remove();
  callAudios.delete(userId);
}

function clearAllCallAudio() {
  for (const id of [...callAudios.keys()]) clearRemoteAudio(id);
}

function playCallAudio(userId, stream) {
  let audio = callAudios.get(userId);
  if (!audio) {
    audio = document.createElement("audio");
    audio.autoplay = true;
    ($("msg-callbar") || document.body).append(audio);
    callAudios.set(userId, audio);
  }
  if (audio.srcObject !== stream) {
    audio.srcObject = stream;
    void audio.play().catch(() => {});
  }
}

async function raiseShareRate(entry) {
  let peers = {};
  try { peers = entry.room.getPeers() || {}; } catch { peers = {}; }
  for (const info of Object.values(peers)) {
    const connection = info && info.connection;
    if (!connection || typeof connection.getSenders !== "function") continue;
    for (const sender of connection.getSenders()) {
      if (!sender.track || sender.track.kind !== "video") continue;
      try {
        const params = sender.getParameters();
        if (!params.encodings || !params.encodings.length) params.encodings = [{}];
        params.encodings[0].maxFramerate = 60;
        params.degradationPreference = "maintain-framerate";
        await sender.setParameters(params);
      } catch {
        /* The browser keeps its own pace. */
      }
    }
  }
}

async function shareStreamTo(chatId, userId, stream, type) {
  for (const entry of chatEntries(chatId)) {
    try {
      await entry.room.addStream(stream, { target: userId, metadata: { type } });
      if (type === "screen") await raiseShareRate(entry);
      return true;
    } catch {
      /* Another joined room may still reach them. */
    }
  }
  return false;
}

async function shareStream(chatId, stream, type) {
  const targets = isGroup(chatId) ? roomUsers(chatId) : [chatId];
  if (isGroup(chatId) && !targets.length) return true;
  let shared = false;
  for (const userId of targets) {
    if (await shareStreamTo(chatId, userId, stream, type)) shared = true;
  }
  return shared;
}

async function sendCallTo(chatId, userId, payload) {
  if (!KEY_RE.test(userId)) return false;
  if (isGroup(chatId)) {
    const entry = rooms.find((item) => item.id === chatId);
    if (!entry) return false;
    try {
      await entry.mail.send(payload, { target: userId, signal: AbortSignal.timeout(8000) });
      return true;
    } catch {
      return false;
    }
  }
  return sendMail(userId, payload, 8000);
}

async function sendCallNotice(chatId, payload, timeoutMs = 8000) {
  if (isGroup(chatId)) {
    const entry = rooms.find((item) => item.id === chatId);
    if (!entry) return false;
    try {
      await entry.mail.send(payload, { signal: AbortSignal.timeout(timeoutMs) });
      return true;
    } catch {
      return false;
    }
  }
  return sendMail(chatId, payload, timeoutMs);
}

async function sendControl(userId, payload) {
  if (!online.has(userId) && !deliveryRooms(userId).length) return;
  await sendMail(userId, payload, 8000);
}

function markFileSent(userId, id) {
  if (typeof id !== "string") return;
  const item = (threads[userId] || []).find((entry) => entry.id === id && entry.from === "me");
  if (!item || item.status === "sent") return;
  item.status = "sent";
  handedAt.delete(id);
  remember();
  render();
}

async function confirmClear(title, body) {
  if (typeof confirmReset !== "function") return true;
  const values = await confirmReset({ title, body, confirmText: "Clear", danger: true });
  return !!values;
}

async function clearActive() {
  if (!activeUser) return;
  const userId = activeUser;
  const ok = await confirmClear("Clear this chat?", "Messages with this key are removed from this computer. The key and the name stay.");
  if (!ok) return;
  discardListed(threads[userId]);
  delete threads[userId];
  remember();
  render();
}

async function clearAllChats() {
  const ok = await confirmClear("Clear all chats?", "Every message on this computer is removed. Your key and your contacts stay.");
  if (!ok) return;
  for (const list of Object.values(threads)) discardListed(list);
  threads = {};
  remember();
  render();
  toast("All chats were cleared.");
}

function acceptMessage(userId, payload, senderId) {
  if (userId === selfId || (!KEY_RE.test(userId) && !isGroup(userId))) return;
  const item = cleanMessage({
    id: payload?.id,
    text: payload?.text,
    at: payload?.at,
    from: isGroup(userId) && KEY_RE.test(senderId) ? senderId : "them",
    status: "in",
    expireAt: payload?.expireAt,
  });
  if (!item) return;
  const list = threads[userId] || (threads[userId] = []);
  if (list.some((entry) => entry.id === item.id)) return;
  list.push(item);
  trimThread(list);
  if (!activeUser) activeUser = userId;
  remember();
  render();
}

async function acceptFile(userId, raw, senderId) {
  if (userId === selfId || (!KEY_RE.test(userId) && !isGroup(userId))) return;
  const decoded = decodeFilePayload(raw);
  if (!decoded) return;
  const media = cleanMediaKind(decoded.meta.media);
  const mime = allowedMime(media, decoded.meta.mime);
  const body = decoded.body;
  if (!media || !mime || !body || body.byteLength < 1 || body.byteLength > mediaLimit(media)) return;
  const id = typeof decoded.meta.id === "string" ? decoded.meta.id.slice(0, 80) : "";
  if (!id) return;
  const list = threads[userId] || (threads[userId] = []);
  if (list.some((entry) => entry.id === id)) {
    void sendCallNotice(userId, { kind: "file-ack", id });
    return;
  }
  const fileId = safeFileId(id);
  const copy = new Uint8Array(body.byteLength);
  copy.set(body);
  const saved = await window.hushDesktop?.saveMessageFile(fileId, copy);
  if (!saved) {
    toast("A file arrived but could not be saved.");
    return;
  }
  if (decoded.meta.vanishMs != null) storeVanish(userId, decoded.meta.vanishMs, false);
  const item = cleanMessage({
    id,
    text: "",
    at: decoded.meta.at,
    from: isGroup(userId) && KEY_RE.test(senderId) ? senderId : "them",
    status: "in",
    expireAt: decoded.meta.expireAt,
    media,
    fileId,
    mime,
    name: decoded.meta.name,
    bytes: copy.byteLength,
  });
  if (!item) {
    void window.hushDesktop?.deleteMessageFile(fileId);
    return;
  }
  const current = threads[userId] || (threads[userId] = []);
  if (current.some((entry) => entry.id === item.id)) {
    void sendCallNotice(userId, { kind: "file-ack", id: item.id });
    return;
  }
  current.push(item);
  trimThread(current);
  if (!activeUser) activeUser = userId;
  remember();
  render();
  void sendCallNotice(userId, { kind: "file-ack", id: item.id });
}

function refreshOnline() {
  const next = new Set();
  for (const entry of rooms) {
    let users = {};
    try {
      users = entry.room.getUsers() || {};
    } catch {
      users = {};
    }
    for (const userId of Object.keys(users)) {
      if (userId !== selfId) next.add(userId);
    }
  }
  online = next;
}

let retryTimer = 0;

function scheduleRetry() {
  if (retryTimer) return;
  retryTimer = window.setTimeout(() => {
    retryTimer = 0;
    refreshOnline();
    let again = false;
    const waitingIds = new Set(online);
    for (const group of groups) {
      if (roomUsers(group.id).length) waitingIds.add(group.id);
    }
    for (const userId of waitingIds) {
      const waiting = (threads[userId] || []).some((item) => item.from === "me" && item.status === "waiting");
      if (!waiting) continue;
      again = true;
      void flush(userId);
    }
    if (again) scheduleRetry();
  }, 2500);
}

function queueDeliver(userId, item) {
  const run = sendChain.then(() => deliver(userId, item), () => deliver(userId, item));
  sendChain = run.then(() => {}, () => {});
  return run;
}

async function deliver(userId, item) {
  if (isGroup(userId)) {
    if (!roomUsers(userId).length) {
      item.status = "waiting";
      scheduleRetry();
      return false;
    }
  } else if (!deliveryRooms(userId).length) return false;
  try {
    if (item.media && item.fileId) {
      if (Date.now() - (handedAt.get(item.id) || 0) < 20000) return true;
      const bytes = toBytes(await window.hushDesktop?.readMessageFile(item.fileId));
      if (!bytes || !bytes.byteLength) return false;
      const sent = await sendCallNotice(userId, encodeFilePayload({
        id: item.id,
        media: item.media,
        mime: item.mime,
        name: item.name || "",
        at: item.at,
        expireAt: item.expireAt || undefined,
        vanishMs: vanish[userId] || undefined,
      }, bytes), 60000);
      if (!sent) {
        item.status = "waiting";
        scheduleRetry();
        return false;
      }
      handedAt.set(item.id, Date.now());
      scheduleRetry();
      return true;
    }
    const sent = await sendCallNotice(userId, {
      id: item.id,
      text: item.text,
      at: item.at,
      expireAt: item.expireAt || undefined,
      vanishMs: vanish[userId] || undefined,
    }, 8000);
    if (!sent) {
      item.status = "waiting";
      scheduleRetry();
      return false;
    }
    item.status = "sent";
    remember();
    render();
    return true;
  } catch {
    item.status = "waiting";
    scheduleRetry();
    return false;
  }
}

async function flush(userId) {
  const list = threads[userId] || [];
  for (const item of list) {
    if (item.from === "me" && item.status === "waiting") await queueDeliver(userId, item);
  }
}

async function leaveRooms() {
  if (callWith) await finishCall("hangup");
  const current = rooms;
  rooms = [];
  online.clear();
  clearTimeout(retryTimer);
  retryTimer = 0;
  await Promise.all(current.map((entry) => entry.room.leave().catch(() => {})));
}

function connect() {
  return enqueueNet(() => joinNetwork());
}

async function joinNetwork() {
  const gen = ++generation;
  const { createUserIdentity, exportUserIdentity, importUserIdentity, joinRoom } = await import("trystero");
  await leaveRooms();
  if (gen !== generation) return;
  if (!secret) {
    identity = await createUserIdentity();
    if (gen !== generation) return;
    secret = exportUserIdentity(identity);
    selfId = identity.userId;
    keyError = "";
    remember();
    render();
  } else if (!identity) {
    identity = await importUserIdentity(secret);
    if (gen !== generation) return;
    selfId = identity.userId;
    keyError = "";
    render();
  }
  const ids = [selfId, ...contacts.map((item) => item.userId), ...groups.map((item) => item.id)];
  for (const id of ids) {
    if (gen !== generation) return;
    const room = joinRoom({ appId: APP_ID, identity }, id);
    const mail = room.makeAction("mail");
    room.onUserJoin(({ userId }) => {
      if (gen !== generation || userId === selfId) return;
      networkProblem = false;
      online.add(userId);
      if (isGroup(id) && callWith === id && callPhase === "live") {
        void mail.send({ kind: "call", phase: "join" }, { target: userId }).catch(() => {});
        if (localStream) void shareStreamTo(id, userId, localStream, "voice");
        if (screenStream) void shareStreamTo(id, userId, screenStream, "screen");
      }
      render();
      void flush(userId);
      if (isGroup(id)) void flush(id);
    }, { replay: true });
    room.onUserLeave(({ userId }) => {
      if (gen !== generation) return;
      refreshOnline();
      if (isGroup(id)) {
        forgetMember(userId);
        clearRemoteAudio(userId);
        if (remoteScreens.has(userId)) hideRemoteScreen(userId);
        else paintCall();
      } else if (userId && callWith === userId && !online.has(userId)) void finishCall("");
      render();
    });
    room.onPeerStream((stream, context) => {
      if (gen !== generation) return;
      const speaker = context?.userId;
      if (isGroup(id)) {
        if (callWith !== id) return;
        attachCallAudio(speaker, stream, context?.metadata);
        return;
      }
      attachCallAudio(speaker, stream, context?.metadata);
    });
    mail.onMessage((payload, context) => {
      if (gen !== generation) return;
      receiveMail(context.userId, payload, id);
    });
    room.onError((error) => {
      if (gen !== generation) return;
      if (error?.code === "relay-failed") {
        networkProblem = true;
        render();
      }
    });
    rooms.push({ id, room, mail });
  }
  refreshOnline();
  for (const userId of online) void flush(userId);
  render();
}

export function openMailbox(data) {
  return enqueueNet(async () => {
  const saved = data && typeof data === "object" ? data : {};
  secret = typeof saved.secret === "string" ? saved.secret : "";
  identity = null;
  selfId = "";
  contacts = Array.isArray(saved.contacts) ? saved.contacts.map(cleanContact).filter(Boolean).slice(0, MAX_CONTACTS) : [];
  groups = Array.isArray(saved.groups) ? saved.groups.map(cleanGroup).filter(Boolean).slice(0, MAX_GROUPS) : [];
  threads = sanitizeThreads(saved.threads);
  labels = sanitizeLabels(saved.labels);
  vanish = sanitizeVanish(saved.vanish);
  activeUser = contacts[0]?.userId || Object.keys(threads)[0] || "";
  const button = $("mode-messages");
  if (button) button.hidden = false;
  try {
    keyError = "";
    await joinNetwork();
    sweepExpired();
  } catch (error) {
    const detail = String(error && error.message ? error.message : "").replace(/\s+/g, " ").trim().slice(0, 160);
    keyError = detail
      ? `The message key could not be created. ${detail}`
      : "The message key could not be created. Open Messages again to retry.";
    toast("The message key could not be created.");
    render();
  }
  });
}

export function stopMessages() {
  return enqueueNet(async () => {
    generation += 1;
    await leaveRooms();
    identity = null;
  });
}

let resetting = false;

async function resetKey() {
  if (resetting) return;
  resetting = true;
  try {
    if (typeof confirmReset === "function") {
      const values = await confirmReset({
        title: "Delete chats and create a new key?",
        body: "Every contact and message on this computer is removed. The old key stops working. People will need the new key to reach you.",
        confirmText: "Delete and create",
        danger: true,
      });
      if (!values) return;
    }
    await enqueueNet(async () => {
      const { createUserIdentity, exportUserIdentity } = await import("trystero");
      const next = await createUserIdentity();
      secret = exportUserIdentity(next);
      identity = next;
      selfId = next.userId;
      contacts = [];
      groups = [];
      for (const list of Object.values(threads)) discardListed(list);
      threads = {};
      labels = {};
      vanish = {};
      activeUser = "";
      networkProblem = false;
      const body = $("msg-body");
      const keyField = $("msg-key");
      const nameField = $("msg-name");
      if (body) body.value = "";
      if (keyField) keyField.value = "";
      if (nameField) nameField.value = "";
      remember();
      render();
      try {
        await joinNetwork();
      } catch {
        /* The new key is saved even if the network is down. */
      }
      toast("Chats deleted. This is your new key.");
    });
  } finally {
    resetting = false;
  }
}

function sendActive(text) {
  const body = String(text || "").trim().slice(0, MAX_TEXT);
  if (!activeUser || (!isContact(activeUser) && !isGroup(activeUser)) || !body) return;
  const list = threads[activeUser] || (threads[activeUser] = []);
  const item = {
    id: crypto.randomUUID(),
    text: body,
    at: Date.now(),
    from: "me",
    status: "waiting",
  };
  const ttl = vanish[activeUser] || 0;
  if (ttl) item.expireAt = item.at + ttl;
  list.push(item);
  trimThread(list);
  remember();
  render();
  void queueDeliver(activeUser, item);
}

async function sendMedia(userId, file, kind, mime, name) {
  if ((!KEY_RE.test(userId) && !isGroup(userId)) || (!isContact(userId) && !isGroup(userId))) return;
  const media = cleanMediaKind(kind);
  const type = allowedMime(media, mime);
  if (!media || !type) {
    toast("Choose a photo, a video, or a voice message.");
    return;
  }
  if (file.size > mediaLimit(media)) {
    const tooBig = media === "image" ? "That photo is too large." : media === "audio" ? "That voice message is too large." : "That video is too large.";
    toast(tooBig);
    return;
  }
  const bytes = new Uint8Array(await file.arrayBuffer());
  if (!bytes.byteLength) return;
  const id = crypto.randomUUID();
  const saved = await window.hushDesktop?.saveMessageFile(id, bytes);
  if (!saved) {
    toast("That file could not be saved.");
    return;
  }
  const list = threads[userId] || (threads[userId] = []);
  const item = cleanMessage({
    id,
    text: "",
    at: Date.now(),
    from: "me",
    status: "waiting",
    media,
    fileId: id,
    mime: type,
    name,
    bytes: bytes.byteLength,
  });
  if (!item) {
    void window.hushDesktop?.deleteMessageFile(id);
    return;
  }
  const ttl = vanish[userId] || 0;
  if (ttl) item.expireAt = item.at + ttl;
  list.push(item);
  trimThread(list);
  remember();
  render();
  const delivered = await queueDeliver(userId, item);
  if (!delivered) toast(online.has(userId) ? "It could not be sent yet. It stays here and will try again." : "Saved here until they are online.");
}

function stopRecorder(discard) {
  if (!recorder) return;
  const current = recorder;
  current.notesDiscard = discard;
  recorder = null;
  window.clearTimeout(recordTimer);
  recordTimer = 0;
  if (current.state !== "inactive") current.stop();
  render();
}

async function toggleVoice() {
  if (recorder) {
    stopRecorder(false);
    return;
  }
  if (!activeUser || !isContact(activeUser) || typeof MediaRecorder === "undefined" || !navigator.mediaDevices?.getUserMedia) {
    toast("This computer cannot record a voice message.");
    return;
  }
  let stream = null;
  try {
    stream = await navigator.mediaDevices.getUserMedia({ audio: true });
  } catch {
    toast("The microphone could not be used.");
    return;
  }
  const mimeType = MediaRecorder.isTypeSupported("audio/webm;codecs=opus") ? "audio/webm;codecs=opus" : "";
  let next = null;
  try {
    next = mimeType ? new MediaRecorder(stream, { mimeType }) : new MediaRecorder(stream);
  } catch {
    for (const track of stream.getTracks()) track.stop();
    toast("This computer cannot record a voice message.");
    return;
  }
  const chunks = [];
  const userId = activeUser;
  recordStream = stream;
  recorder = next;
  next.ondataavailable = (event) => {
    if (event.data && event.data.size) chunks.push(event.data);
  };
  next.onstop = () => {
    const discard = next.notesDiscard === true;
    const blob = new Blob(chunks, { type: "audio/webm" });
    if (recorder === next) recorder = null;
    for (const track of stream.getTracks()) track.stop();
    if (recordStream === stream) recordStream = null;
    render();
    if (!discard && blob.size) void sendMedia(userId, blob, "audio", "audio/webm", "Voice message");
  };
  next.start();
  recordTimer = window.setTimeout(() => stopRecorder(false), MAX_VOICE_MS);
  render();
}

async function sendChosenFiles(files) {
  const userId = activeUser;
  for (const file of files) {
    const kind = kindFromFile(file);
    if (!kind) {
      toast("Choose a photo or a video.");
      continue;
    }
    await sendMedia(userId, file, kind, mimeForFile(file, kind), file.name || "");
  }
}

export function wireMessages(notify, save, confirm, saveFile) {
  if (wired) return;
  wired = true;
  if (typeof notify === "function") toast = notify;
  if (typeof save === "function") persist = save;
  if (typeof confirm === "function") confirmReset = confirm;
  if (typeof saveFile === "function") saveChatFile = saveFile;
  $("mode-messages")?.addEventListener("click", showMessagesMode);
  $("msg-reset")?.addEventListener("click", () => {
    void resetKey();
  });
  $("msg-copy")?.addEventListener("click", async () => {
    if (!selfId) {
      toast(keyError || "The key is not ready yet.");
      return;
    }
    try {
      await navigator.clipboard.writeText(selfId);
      toast("Key copied.");
    } catch {
      toast("Could not copy the key.");
    }
  });
  $("msg-group")?.addEventListener("click", createGroup);
  $("msg-add-toggle")?.addEventListener("click", () => {
    const form = $("msg-add");
    if (!form) return;
    form.hidden = !form.hidden;
    if (!form.hidden) $("msg-key")?.focus();
  });
  $("msg-rename")?.addEventListener("submit", (event) => {
    event.preventDefault();
    if (activeUser) setLabel(activeUser, $("msg-rename-input").value);
  });
  $("msg-rename-input")?.addEventListener("blur", () => {
    const userId = activeUser;
    const name = $("msg-rename-input").value;
    if (!userId) return;
    setTimeout(() => setLabel(userId, name), 0);
  });
  $("msg-save-contact")?.addEventListener("click", () => {
    if (!activeUser) return;
    addContact(activeUser, $("msg-rename-input")?.value || savedName(activeUser));
  });
  $("msg-add")?.addEventListener("submit", (event) => {
    event.preventDefault();
    addContact($("msg-key").value, $("msg-name").value);
    $("msg-key").value = "";
    $("msg-name").value = "";
  });
  $("msg-remove")?.addEventListener("click", removeActive);
  $("msg-clear")?.addEventListener("click", () => {
    void clearActive();
  });
  $("msg-clear-all")?.addEventListener("click", () => {
    void clearAllChats();
  });
  $("msg-vanish")?.addEventListener("submit", (event) => {
    event.preventDefault();
    if (!activeUser) return;
    const ms = readVanishForm();
    if (!ms) {
      toast("Enter how long messages should stay, or choose Off.");
      return;
    }
    storeVanish(activeUser, ms, true);
  });
  $("msg-vanish-off")?.addEventListener("click", () => {
    if (activeUser) storeVanish(activeUser, 0, true);
  });
  if (!sweepTimer) sweepTimer = window.setInterval(sweepExpired, 15000);
  $("msg-compose")?.addEventListener("submit", (event) => {
    event.preventDefault();
    const field = $("msg-body");
    sendActive(field.value);
    field.value = "";
  });
  $("msg-body")?.addEventListener("keydown", (event) => {
    if (event.key === "Enter" && !event.shiftKey) {
      event.preventDefault();
      $("msg-compose").requestSubmit();
    }
  });
  $("msg-call")?.addEventListener("click", () => {
    void startCall();
  });
  $("msg-call-accept")?.addEventListener("click", () => {
    void answerCall();
  });
  $("msg-call-decline")?.addEventListener("click", () => {
    void finishCall(isGroup(callWith) ? "" : "decline");
  });
  $("msg-call-hangup")?.addEventListener("click", () => {
    void finishCall("hangup");
  });
  $("msg-call-mute")?.addEventListener("click", toggleCallMute);
  $("msg-call-share")?.addEventListener("click", () => {
    void toggleScreenShare();
  });
  $("msg-call-watch")?.addEventListener("click", () => {
    stageHeld = false;
    stageOpen = true;
    paintCall();
  });
  $("msg-stage-min")?.addEventListener("click", () => {
    stageHeld = true;
    stageOpen = false;
    paintCall();
  });
  $("msg-stage-full")?.addEventListener("click", () => {
    const view = $("msg-stage-view");
    if (!view) return;
    if (document.fullscreenElement) void document.exitFullscreen();
    else void view.requestFullscreen().catch(() => toast("Full screen is not available."));
  });
  $("msg-self-stop")?.addEventListener("click", () => {
    void stopScreenShare();
  });
  $("msg-share-close")?.addEventListener("click", hideSharePicker);
  $("msg-voice")?.addEventListener("click", () => {
    void toggleVoice();
  });
  $("msg-voice-cancel")?.addEventListener("click", () => {
    stopRecorder(true);
  });
  $("msg-attach")?.addEventListener("click", () => {
    $("msg-file")?.click();
  });
  $("msg-file")?.addEventListener("change", (event) => {
    const input = event.currentTarget;
    const files = [...(input.files || [])];
    input.value = "";
    void sendChosenFiles(files);
  });
}
