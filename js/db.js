const DB_NAME = "hush";
const DB_VERSION = 1;

let dbPromise = null;
let rootPromise = null;
let activeSlot = "vault";

export function useAccount(slot) {
  if (slot == null || slot === "" || slot === "vault") {
    activeSlot = "vault";
    return;
  }
  if (typeof slot !== "string" || !/^[a-f0-9]{32}$/.test(slot)) {
    throw new Error("Could not open local storage.");
  }
  activeSlot = slot;
}

function owns(row) {
  const slot = row && row.slot;
  if (activeSlot === "vault") return !slot;
  return slot === activeSlot;
}

function stamp(item) {
  const row = { ...item };
  if (activeSlot === "vault") delete row.slot;
  else row.slot = activeSlot;
  return row;
}

function openDb() {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, DB_VERSION);
    request.onupgradeneeded = () => {
      const database = request.result;
      if (!database.objectStoreNames.contains("meta")) database.createObjectStore("meta");
      if (!database.objectStoreNames.contains("items")) {
        database.createObjectStore("items", { keyPath: "id" });
      }
    };
    request.onsuccess = () => {
      const database = request.result;
      database.onversionchange = () => {
        database.close();
        dbPromise = null;
      };
      resolve(database);
    };
    request.onerror = () => reject(request.error || new Error("Could not open local storage."));
  });
}

function database() {
  if (!dbPromise) dbPromise = openDb();
  return dbPromise;
}

function requestToPromise(request) {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error || new Error("Storage request failed."));
  });
}

function writeTx(storeNames, fill) {
  return database().then(
    (db) =>
      new Promise((resolve, reject) => {
        const tx = db.transaction(storeNames, "readwrite");
        const stores = {};
        for (const name of storeNames) stores[name] = tx.objectStore(name);
        try {
          fill(stores);
        } catch (error) {
          reject(error);
          return;
        }
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error || new Error("Storage write failed."));
        tx.onabort = () => reject(tx.error || new Error("Storage write was aborted."));
      })
  );
}

async function hushRoot(create) {
  if (!navigator.storage?.getDirectory) {
    throw new Error("Encrypted file storage is unavailable. Open Notes from start.bat.");
  }
  if (!rootPromise) {
    rootPromise = navigator.storage.getDirectory().then((root) =>
      root.getDirectoryHandle("hush", { create: true })
    );
  }
  try {
    return await rootPromise;
  } catch (error) {
    rootPromise = null;
    if (!create) return null;
    throw error;
  }
}

async function itemsDir(create) {
  const root = await hushRoot(create);
  if (!root) return null;
  try {
    if (activeSlot === "vault") return await root.getDirectoryHandle("items", { create });
    const slots = await root.getDirectoryHandle("slots", { create });
    const account = await slots.getDirectoryHandle(activeSlot, { create });
    return await account.getDirectoryHandle("items", { create });
  } catch (error) {
    if (!create) return null;
    throw error;
  }
}

async function generationDir(id, gen, create) {
  const parent = await itemsDir(create);
  if (!parent) throw new Error("Encrypted file storage is unavailable.");
  let itemDir;
  try {
    itemDir = await parent.getDirectoryHandle(id, { create });
  } catch (error) {
    if (!create) throw new Error("That encrypted file is missing.");
    throw error;
  }
  try {
    return await itemDir.getDirectoryHandle(`g${gen}`, { create });
  } catch (error) {
    if (!create) throw new Error("That encrypted file is missing.");
    throw error;
  }
}

export async function getVaultMeta() {
  const db = await database();
  const tx = db.transaction("meta", "readonly");
  return requestToPromise(tx.objectStore("meta").get("vault"));
}

export async function listVaultMetas() {
  const db = await database();
  return new Promise((resolve, reject) => {
    const tx = db.transaction("meta", "readonly");
    const out = [];
    const request = tx.objectStore("meta").openCursor();
    request.onerror = () => reject(request.error || new Error("Storage request failed."));
    request.onsuccess = () => {
      const cursor = request.result;
      if (!cursor) {
        resolve(out);
        return;
      }
      const key = cursor.key;
      const meta = cursor.value;
      const usable = key === "vault" || (typeof key === "string" && /^[a-f0-9]{32}$/.test(key));
      if (usable && meta && typeof meta === "object") out.push({ ...meta, id: key });
      cursor.continue();
    };
  });
}

export function setVaultMeta(meta) {
  const stored = { ...meta };
  delete stored.id;
  return writeTx(["meta"], (stores) => {
    stores.meta.put(stored, activeSlot);
  });
}

async function getItem(id) {
  const db = await database();
  const tx = db.transaction("items", "readonly");
  return requestToPromise(tx.objectStore("items").get(id));
}

export async function listItems() {
  const db = await database();
  const tx = db.transaction("items", "readonly");
  const rows = await requestToPromise(tx.objectStore("items").getAll());
  return (rows || []).filter(owns);
}

export async function clashIds(ids) {
  const db = await database();
  const tx = db.transaction("items", "readonly");
  const rows = (await requestToPromise(tx.objectStore("items").getAll())) || [];
  const taken = new Set(rows.filter((row) => !owns(row)).map((row) => row.id));
  const rename = new Map();
  for (const id of ids) {
    if (taken.has(id)) rename.set(id, crypto.randomUUID());
  }
  return rename;
}

export async function putItem(item) {
  const row = stamp(item);
  const current = await getItem(row.id);
  if (current && !owns(current)) throw new Error("Could not store that file.");
  return writeTx(["items"], (stores) => {
    stores.items.put(row);
  });
}

export function deleteItemRecord(id) {
  return writeTx(["items"], (stores) => {
    stores.items.delete(id);
  });
}

export async function commitVault(meta, items) {
  const stored = { ...meta };
  delete stored.id;
  const rows = items.map(stamp);
  for (const row of rows) {
    const current = await getItem(row.id);
    if (current && !owns(current)) throw new Error("Could not store that file.");
  }
  return writeTx(["meta", "items"], (stores) => {
    stores.meta.put(stored, activeSlot);
    for (const row of rows) stores.items.put(row);
  });
}

export async function wipeAccount() {
  const slot = activeSlot;
  const rows = await listItems();
  await writeTx(["meta", "items"], (stores) => {
    stores.meta.delete(slot);
    for (const row of rows) stores.items.delete(row.id);
  });
  const root = await hushRoot(false);
  if (!root) return;
  try {
    if (slot === "vault") {
      await root.removeEntry("items", { recursive: true });
      return;
    }
    const slots = await root.getDirectoryHandle("slots");
    await slots.removeEntry(slot, { recursive: true });
  } catch {
    /* already gone */
  }
}

export async function writeChunk(id, gen, index, bytes) {
  const dir = await generationDir(id, gen, true);
  const handle = await dir.getFileHandle(`${index}.bin`, { create: true });
  const writable = await handle.createWritable();
  await writable.write(asBlob(bytes));
  await writable.close();
}

export async function readChunk(id, gen, index) {
  const dir = await generationDir(id, gen, false);
  const handle = await dir.getFileHandle(`${index}.bin`);
  const file = await handle.getFile();
  return file.arrayBuffer();
}

function asBlob(bytes) {
  if (bytes instanceof Blob) return bytes;
  const view = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  const copy = new Uint8Array(view.byteLength);
  copy.set(view);
  return new Blob([copy]);
}

async function discardDir(dir) {
  const nested = [];
  for await (const [name, handle] of dir.entries()) nested.push([name, handle]);
  for (const [name, handle] of nested) {
    if (handle.kind === "directory") await discardDir(handle);
    await dir.removeEntry(name);
  }
}

export async function deleteItemFiles(id) {
  const parent = await itemsDir(false);
  if (!parent) return;
  try {
    await parent.removeEntry(id, { recursive: true });
  } catch {
    try {
      const dir = await parent.getDirectoryHandle(id);
      await discardDir(dir);
      await parent.removeEntry(id);
    } catch {
      /* already gone */
    }
  }
}

export async function deleteGeneration(id, gen) {
  const parent = await itemsDir(false);
  if (!parent) return;
  try {
    const itemDir = await parent.getDirectoryHandle(id);
    try {
      await itemDir.removeEntry(`g${gen}`, { recursive: true });
    } catch {
      const dir = await itemDir.getDirectoryHandle(`g${gen}`);
      await discardDir(dir);
      await itemDir.removeEntry(`g${gen}`);
    }
  } catch {
    /* already gone */
  }
}

export async function garbageCollect(validGens) {
  const parent = await itemsDir(false);
  if (!parent) return;
  const ids = [];
  for await (const [id, handle] of parent.entries()) {
    if (handle.kind === "directory") ids.push(id);
  }
  for (const id of ids) {
    const keep = validGens.get(id);
    if (keep == null) {
      await deleteItemFiles(id);
      continue;
    }
    let itemDir;
    try {
      itemDir = await parent.getDirectoryHandle(id);
    } catch {
      continue;
    }
    const names = [];
    for await (const [name, handle] of itemDir.entries()) {
      if (handle.kind === "directory") names.push(name);
    }
    for (const name of names) {
      if (name !== `g${keep}`) {
        try {
          await itemDir.removeEntry(name, { recursive: true });
        } catch {
          /* ignore leftover files */
        }
      }
    }
  }
}

function deleteDatabase() {
  return new Promise((resolve, reject) => {
    const request = indexedDB.deleteDatabase(DB_NAME);
    request.onsuccess = () => resolve();
    request.onerror = () => reject(request.error || new Error("Could not delete the library."));
    request.onblocked = () => resolve();
  });
}

export async function wipeAll() {
  if (dbPromise) {
    try {
      const db = await dbPromise;
      db.close();
    } catch {
      /* ignore */
    }
  }
  dbPromise = null;
  await deleteDatabase();
  rootPromise = null;
  if (!navigator.storage?.getDirectory) return;
  const root = await navigator.storage.getDirectory();
  try {
    await root.removeEntry("hush", { recursive: true });
  } catch {
    try {
      const dir = await root.getDirectoryHandle("hush");
      await discardDir(dir);
      await root.removeEntry("hush");
    } catch {
      /* already gone */
    }
  }
}

export async function storageStatus() {
  const estimate = navigator.storage?.estimate ? await navigator.storage.estimate() : null;
  const persisted = navigator.storage?.persisted ? await navigator.storage.persisted() : false;
  return { estimate, persisted };
}

export async function askPersistentStorage() {
  if (!navigator.storage?.persist) return false;
  try {
    return await navigator.storage.persist();
  } catch {
    return false;
  }
}
