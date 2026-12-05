const APP_ID = "notes.desk.messages";
const KEY_RE = /^[0-9A-Za-z]{22}$/;
const MAX_TEXT = 4000;
const MAX_THREAD = 300;
const MAX_CONTACTS = 50;

const $ = (id) => document.getElementById(id);

let toast = () => {};
let persist = () => {};
let confirmReset = null;
let wired = false;
let secret = "";
let selfId = "";
let identity = null;
let contacts = [];
let threads = {};
let activeUser = "";
let online = new Set();
let rooms = [];
let generation = 0;
let networkProblem = false;
let keyError = "";
let labels = {};
let netTask = Promise.resolve();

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

function cleanMessage(item) {
  if (!item || typeof item.id !== "string" || typeof item.text !== "string") return null;
  const text = item.text.slice(0, MAX_TEXT);
  if (!text.trim()) return null;
  return {
    id: item.id.slice(0, 80),
    text,
    at: Number(item.at) || Date.now(),
    from: item.from === "me" ? "me" : "them",
    status: item.status === "sent" || item.status === "waiting" ? item.status : "in",
  };
}

function sanitizeThreads(value) {
  const next = {};
  if (!value || typeof value !== "object") return next;
  for (const [userId, list] of Object.entries(value)) {
    if (!KEY_RE.test(userId) || !Array.isArray(list)) continue;
    const messages = list.map(cleanMessage).filter(Boolean).slice(-MAX_THREAD);
    if (messages.length) next[userId] = messages;
  }
  return next;
}

function savedName(userId) {
  const contact = contacts.find((item) => item.userId === userId);
  if (contact && contact.name) return contact.name;
  return labels[userId] || "";
}

function contactName(userId) {
  return savedName(userId) || userId;
}

function setLabel(userId, name) {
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
  const name = savedName(userId);
  const source = name || userId;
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
  return { secret, contacts, threads, labels };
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
  const ids = new Set(contacts.map((item) => item.userId));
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
  if (!ids.length) {
    const empty = document.createElement("p");
    empty.className = "msg-empty";
    empty.textContent = "Add someone’s key to start a conversation.";
    list.append(empty);
  }
  for (const userId of ids) {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "msg-person";
    button.classList.toggle("on", userId === activeUser);
    const avatar = document.createElement("span");
    avatar.className = "msg-avatar";
    avatar.textContent = avatarLetter(userId);
    avatar.style.background = `hsl(${avatarHue(userId)} 24% 28%)`;
    const name = document.createElement("strong");
    name.textContent = contactName(userId);
    const detail = document.createElement("small");
    const last = threads[userId]?.[threads[userId].length - 1];
    const state = online.has(userId) ? "Online" : "Offline";
    detail.textContent = last ? last.text : state;
    button.append(avatar, name, detail);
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
    if (presence) presence.textContent = keyError
      ? keyError
      : networkProblem
        ? "The introduction network is unavailable. Messages stay on this computer until it is back."
        : "Pick a conversation, or add someone with their key.";
    if (log) {
      log.replaceChildren();
      const empty = document.createElement("p");
      empty.className = "msg-empty";
      empty.textContent = "Messages are encrypted between the two apps.";
      log.append(empty);
    }
    if (remove) remove.hidden = true;
    if (saveContact) saveContact.hidden = true;
    if (compose) compose.hidden = true;
    return;
  }
  if (rename) rename.hidden = false;
  if (renameInput && document.activeElement !== renameInput) renameInput.value = savedName(activeUser);
  if (keyline) keyline.textContent = activeUser;
  if (avatar) {
    avatar.hidden = false;
    avatar.textContent = avatarLetter(activeUser);
    avatar.style.background = `hsl(${avatarHue(activeUser)} 24% 28%)`;
  }
  if (presence) {
    const where = online.has(activeUser) ? "Online" : "Not online";
    presence.textContent = isContact(activeUser) ? where : `${where}. Add them as a contact to reply.`;
  }
  if (remove) remove.hidden = !isContact(activeUser);
  if (saveContact) saveContact.hidden = isContact(activeUser);
  if (compose) compose.hidden = !isContact(activeUser);
  if (!log) return;
  log.replaceChildren();
  const messages = threads[activeUser] || [];
  if (!messages.length) {
    const empty = document.createElement("p");
    empty.className = "msg-empty";
    empty.textContent = isContact(activeUser)
      ? "No messages yet."
      : "This key wrote to you. Add it as a contact to reply.";
    log.append(empty);
  }
  for (const item of messages) {
    const row = document.createElement("div");
    row.className = item.from === "me" ? "msg-bubble mine" : "msg-bubble";
    const text = document.createElement("p");
    text.textContent = item.text;
    const meta = document.createElement("small");
    const when = new Date(item.at).toLocaleString();
    meta.textContent = item.from === "me" && item.status === "waiting" ? `${when} · Waiting` : when;
    row.append(text, meta);
    log.append(row);
  }
  log.scrollTop = log.scrollHeight;
}

function addContact(userId, name) {
  const key = String(userId || "").trim();
  if (!KEY_RE.test(key)) {
    toast("That key should be 22 letters and numbers.");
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
  contacts = contacts.filter((item) => item.userId !== activeUser);
  delete threads[activeUser];
  activeUser = "";
  remember();
  render();
  void connect();
}

function acceptMessage(userId, payload) {
  if (!KEY_RE.test(userId) || userId === selfId) return;
  const item = cleanMessage({
    id: payload?.id,
    text: payload?.text,
    at: payload?.at,
    from: "them",
    status: "in",
  });
  if (!item) return;
  const list = threads[userId] || (threads[userId] = []);
  if (list.some((entry) => entry.id === item.id)) return;
  list.push(item);
  if (list.length > MAX_THREAD) list.splice(0, list.length - MAX_THREAD);
  if (!activeUser) activeUser = userId;
  remember();
  render();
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

async function deliver(userId, item) {
  const entry = rooms.find((room) => room.id === userId);
  if (!entry || !online.has(userId)) return false;
  try {
    await entry.mail.send({ id: item.id, text: item.text, at: item.at }, { target: userId });
    item.status = "sent";
    remember();
    render();
    return true;
  } catch {
    item.status = "waiting";
    return false;
  }
}

async function flush(userId) {
  const list = threads[userId] || [];
  for (const item of list) {
    if (item.from === "me" && item.status === "waiting") await deliver(userId, item);
  }
}

async function leaveRooms() {
  const current = rooms;
  rooms = [];
  online.clear();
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
  const ids = [selfId, ...contacts.map((item) => item.userId)];
  for (const id of ids) {
    if (gen !== generation) return;
    const room = joinRoom({ appId: APP_ID, identity }, id);
    const mail = room.makeAction("mail");
    room.onUserJoin(({ userId }) => {
      if (gen !== generation || userId === selfId) return;
      networkProblem = false;
      online.add(userId);
      render();
      void flush(userId);
    }, { replay: true });
    room.onUserLeave(() => {
      if (gen !== generation) return;
      refreshOnline();
      render();
    });
    mail.onMessage((payload, context) => {
      if (gen !== generation) return;
      acceptMessage(context.userId, payload);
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
  threads = sanitizeThreads(saved.threads);
  labels = sanitizeLabels(saved.labels);
  activeUser = contacts[0]?.userId || Object.keys(threads)[0] || "";
  const button = $("mode-messages");
  if (button) button.hidden = false;
  try {
    keyError = "";
    await joinNetwork();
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
      threads = {};
      labels = {};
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
  if (!activeUser || !isContact(activeUser) || !body) return;
  const list = threads[activeUser] || (threads[activeUser] = []);
  const item = {
    id: crypto.randomUUID(),
    text: body,
    at: Date.now(),
    from: "me",
    status: "waiting",
  };
  list.push(item);
  if (list.length > MAX_THREAD) list.splice(0, list.length - MAX_THREAD);
  remember();
  render();
  void deliver(activeUser, item);
}

export function wireMessages(notify, save, confirm) {
  if (wired) return;
  wired = true;
  if (typeof notify === "function") toast = notify;
  if (typeof save === "function") persist = save;
  if (typeof confirm === "function") confirmReset = confirm;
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
}
