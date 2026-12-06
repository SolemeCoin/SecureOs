const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const { pipeline } = require("stream/promises");

const SKIP_DIRS = new Set([
  "Cache",
  "Code Cache",
  "GPUCache",
  "DawnGraphiteCache",
  "DawnWebGPUCache",
  "ShaderCache",
  "GrShaderCache",
  "GraphiteDawnCache",
  "Crashpad",
]);

function createBrowserSeal(app) {
  let key = null;
  let sessionLive = false;
  let slot = "";

  function useSlot(id) {
    if (id == null || id === "" || id === "vault") {
      slot = "";
      return;
    }
    if (typeof id !== "string" || !/^[a-f0-9]{32}$/.test(id)) throw new Error("Missing key");
    slot = id;
  }

  function locations() {
    const userData = app.getPath("userData");
    const sealed = slot
      ? path.join(userData, "vaults", slot)
      : path.join(userData, "sealed-browser");
    return {
      sealed,
      files: path.join(sealed, "files"),
      manifest: path.join(sealed, "manifest.bin"),
      cookies: path.join(sealed, "cookies.bin"),
      state: path.join(sealed, "state.bin"),
      staging: path.join(sealed, "staging"),
      trash: path.join(sealed, "trash"),
      profile: path.join(userData, "Partitions", "hush-browser"),
      downloads: path.join(userData, "browser-downloads"),
      mail: path.join(sealed, "mail"),
    };
  }

  function mailFile(id) {
    if (typeof id !== "string" || !/^[0-9A-Za-z-]{8,80}$/.test(id)) throw new Error("Bad message file.");
    const root = path.resolve(locations().mail);
    const dest = path.resolve(root, `${id}.bin`);
    if (dest !== path.join(root, `${id}.bin`)) throw new Error("Bad message file.");
    return dest;
  }

  function setKey(raw) {
    const next = Buffer.from(raw);
    if (next.length !== 32) throw new Error("Missing key");
    if (key) key.fill(0);
    key = next;
  }

  function clearKey() {
    if (key) key.fill(0);
    key = null;
    sessionLive = false;
  }

  function hasKey() {
    return Boolean(key);
  }

  function setSessionLive(live) {
    sessionLive = Boolean(live);
  }

  function downloadsDir() {
    return locations().downloads;
  }

  function delay(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  function discardPlain() {
    const dirs = locations();
    for (const target of [dirs.profile, dirs.downloads, `${dirs.profile}.restoring`, `${dirs.downloads}.restoring`]) {
      try {
        fs.rmSync(target, { recursive: true, force: true });
      } catch (error) {
        console.error(error);
      }
    }
  }

  function prepareStorage() {
    const dirs = locations();
    fs.mkdirSync(dirs.sealed, { recursive: true });
    const stagingManifest = path.join(dirs.staging, "manifest.bin");
    if (!fs.existsSync(dirs.manifest) && fs.existsSync(stagingManifest)) {
      for (const name of ["files", "manifest.bin", "cookies.bin"]) {
        const from = path.join(dirs.staging, name);
        const to = path.join(dirs.sealed, name);
        if (fs.existsSync(from) && !fs.existsSync(to)) fs.renameSync(from, to);
      }
      fs.rmSync(dirs.staging, { recursive: true, force: true });
    } else if (fs.existsSync(dirs.staging)) {
      fs.rmSync(dirs.staging, { recursive: true, force: true });
    }
    fs.rmSync(dirs.trash, { recursive: true, force: true });
    if (fs.existsSync(dirs.manifest)) discardPlain();
  }

  function encryptBuffer(plain) {
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv("aes-256-gcm", key, iv);
    const body = Buffer.concat([cipher.update(plain), cipher.final()]);
    return Buffer.concat([iv, body, cipher.getAuthTag()]);
  }

  function decryptBuffer(blob) {
    if (!key) throw new Error("Not signed in.");
    if (!Buffer.isBuffer(blob) || blob.length < 28) throw new Error("Damaged browser data.");
    const iv = blob.subarray(0, 12);
    const tag = blob.subarray(blob.length - 16);
    const body = blob.subarray(12, blob.length - 16);
    const decipher = crypto.createDecipheriv("aes-256-gcm", key, iv);
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(body), decipher.final()]);
  }

  async function writeEncrypted(file, plain) {
    const tmp = `${file}.part`;
    await fs.promises.mkdir(path.dirname(file), { recursive: true });
    await fs.promises.writeFile(tmp, encryptBuffer(Buffer.isBuffer(plain) ? plain : Buffer.from(plain)));
    await fs.promises.rm(file, { force: true });
    await fs.promises.rename(tmp, file);
  }

  async function readEncrypted(file) {
    return decryptBuffer(await fs.promises.readFile(file));
  }

  async function lanes(count, limit, worker) {
    let cursor = 0;
    let failure = null;
    const lane = async () => {
      while (!failure) {
        const index = cursor;
        cursor += 1;
        if (index >= count) return;
        try {
          await worker(index);
        } catch (error) {
          failure = error;
        }
      }
    };
    const width = Math.min(limit, count);
    await Promise.all(Array.from({ length: width }, () => lane()));
    if (failure) throw failure;
  }

  async function encryptFile(src, dest, aad) {
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv("aes-256-gcm", key, iv);
    if (aad) cipher.setAAD(Buffer.from(String(aad), "utf8"));
    const tmp = `${dest}.part`;
    await fs.promises.mkdir(path.dirname(dest), { recursive: true });
    const out = fs.createWriteStream(tmp);
    try {
      await new Promise((resolve, reject) => {
        out.write(iv, (error) => (error ? reject(error) : resolve()));
      });
      await pipeline(fs.createReadStream(src), cipher, out);
      await fs.promises.appendFile(tmp, cipher.getAuthTag());
      await fs.promises.rename(tmp, dest);
    } catch (error) {
      await fs.promises.rm(tmp, { force: true }).catch(() => {});
      throw error;
    }
  }

  async function encryptFileRetry(src, dest, aad) {
    let last = null;
    for (let attempt = 0; attempt < 6; attempt += 1) {
      try {
        await encryptFile(src, dest, aad);
        return;
      } catch (error) {
        last = error;
        if (error.code !== "EBUSY" && error.code !== "EPERM" && error.code !== "EACCES") throw error;
        await delay(200 * (attempt + 1));
      }
    }
    throw last;
  }

  async function decryptFile(src, dest, aad) {
    const stat = await fs.promises.stat(src);
    if (stat.size < 28) throw new Error("Damaged browser data.");
    const handle = await fs.promises.open(src, "r");
    try {
      const iv = Buffer.alloc(12);
      const tag = Buffer.alloc(16);
      await handle.read(iv, 0, 12, 0);
      await handle.read(tag, 0, 16, stat.size - 16);
      const decipher = crypto.createDecipheriv("aes-256-gcm", key, iv);
      decipher.setAuthTag(tag);
      if (aad) decipher.setAAD(Buffer.from(String(aad), "utf8"));
      await fs.promises.mkdir(path.dirname(dest), { recursive: true });
      const tmp = `${dest}.part`;
      if (stat.size === 28) {
        decipher.final();
        await fs.promises.writeFile(tmp, Buffer.alloc(0));
      } else {
        await pipeline(
          fs.createReadStream(src, { start: 12, end: stat.size - 17 }),
          decipher,
          fs.createWriteStream(tmp)
        );
      }
      await fs.promises.rename(tmp, dest);
    } finally {
      await handle.close();
    }
  }

  function cookieFile(rel) {
    return /(^|\/)Cookies(-journal)?$/.test(rel);
  }

  function skippableFile(name) {
    return name === "LOCK" || name.endsWith("-journal") || name.endsWith("-wal") || name.endsWith("-shm") || name.endsWith(".lock");
  }

  async function collect(root, prefix, out) {
    if (!fs.existsSync(root)) return;
    const entries = await fs.promises.readdir(root, { withFileTypes: true });
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      const abs = path.join(root, entry.name);
      if (entry.isDirectory()) {
        if (SKIP_DIRS.has(entry.name)) {
          await fs.promises.rm(abs, { recursive: true, force: true }).catch(() => {});
          continue;
        }
        await collect(abs, `${prefix}/${entry.name}`, out);
        continue;
      }
      if (!entry.isFile()) continue;
      const rel = `${prefix}/${entry.name}`;
      if (cookieFile(rel)) continue;
      out.push({ abs, rel, optional: skippableFile(entry.name) });
    }
  }

  function inside(root, relRest) {
    const dest = path.resolve(root, ...relRest.split("/"));
    const base = path.resolve(root);
    if (dest !== base && !dest.startsWith(base + path.sep)) return "";
    return dest;
  }

  async function commitStaging() {
    const dirs = locations();
    await fs.promises.rm(dirs.trash, { recursive: true, force: true });
    await fs.promises.mkdir(dirs.trash, { recursive: true });
    const moved = [];
    const shift = async (name) => {
      const live = path.join(dirs.sealed, name);
      if (!fs.existsSync(live)) return;
      await fs.promises.rename(live, path.join(dirs.trash, name));
      moved.push(name);
    };
    try {
      await shift("files");
      await shift("manifest.bin");
      await shift("cookies.bin");
      await fs.promises.rename(path.join(dirs.staging, "files"), dirs.files);
      await fs.promises.rename(path.join(dirs.staging, "manifest.bin"), dirs.manifest);
      if (fs.existsSync(path.join(dirs.staging, "cookies.bin"))) {
        await fs.promises.rename(path.join(dirs.staging, "cookies.bin"), dirs.cookies);
      }
      await fs.promises.rm(dirs.staging, { recursive: true, force: true });
      await fs.promises.rm(dirs.trash, { recursive: true, force: true });
    } catch (error) {
      if (!fs.existsSync(dirs.manifest)) {
        for (const name of moved) {
          const from = path.join(dirs.trash, name);
          const to = path.join(dirs.sealed, name);
          if (fs.existsSync(from) && !fs.existsSync(to)) {
            await fs.promises.rename(from, to).catch(() => {});
          }
        }
      }
      throw error;
    }
  }

  async function saveMail(id, bytes) {
    if (!key) throw new Error("Not signed in.");
    const buf = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes);
    if (!buf.length || buf.length > 48 * 1024 * 1024) throw new Error("That file is too large.");
    await writeEncrypted(mailFile(id), buf);
  }

  async function readMail(id) {
    if (!key) throw new Error("Not signed in.");
    const file = mailFile(id);
    if (!fs.existsSync(file)) return null;
    return readEncrypted(file);
  }

  async function deleteMail(id) {
    if (!key) return;
    await fs.promises.rm(mailFile(id), { force: true });
  }

  async function writeState(json) {
    if (!key) throw new Error("Not signed in.");
    if (typeof json !== "string" || json.length > 8 * 1024 * 1024) throw new Error("Could not save browser data.");
    await writeEncrypted(locations().state, json);
  }

  async function readState() {
    const file = locations().state;
    if (!fs.existsSync(file)) return "";
    return (await readEncrypted(file)).toString("utf8");
  }

  async function sealProfile(cookies, options = {}) {
    if (!key) throw new Error("Not signed in.");
    if (!sessionLive && fs.existsSync(locations().manifest)) return;
    const dirs = locations();
    await fs.promises.rm(dirs.staging, { recursive: true, force: true });
    await fs.promises.mkdir(path.join(dirs.staging, "files"), { recursive: true });
    const items = [];
    await collect(dirs.profile, "profile", items);
    await collect(dirs.downloads, "downloads", items);
    const manifest = [];
    await lanes(items.length, 4, async (index) => {
      const item = items[index];
      const name = crypto.randomBytes(16).toString("hex");
      try {
        await encryptFileRetry(item.abs, path.join(dirs.staging, "files", name), item.rel);
        manifest.push({ rel: item.rel, name, aad: 1 });
      } catch (error) {
        if (!item.optional) throw error;
      }
    });
    await writeEncrypted(path.join(dirs.staging, "manifest.bin"), JSON.stringify(manifest));
    const cookieList = Array.isArray(cookies) ? cookies : [];
    await writeEncrypted(path.join(dirs.staging, "cookies.bin"), JSON.stringify(cookieList));
    await commitStaging();
    if (!options.keepPlain) discardPlain();
  }

  async function restorePlain() {
    const dirs = locations();
    const manifest = JSON.parse((await readEncrypted(dirs.manifest)).toString("utf8"));
    if (!Array.isArray(manifest)) throw new Error("Damaged browser data.");
    let cookies = [];
    if (fs.existsSync(dirs.cookies)) {
      const parsed = JSON.parse((await readEncrypted(dirs.cookies)).toString("utf8"));
      if (Array.isArray(parsed)) cookies = parsed;
    }
    const profileTmp = `${dirs.profile}.restoring`;
    const downloadsTmp = `${dirs.downloads}.restoring`;
    await fs.promises.rm(profileTmp, { recursive: true, force: true });
    await fs.promises.rm(downloadsTmp, { recursive: true, force: true });
    try {
      await lanes(manifest.length, 4, async (index) => {
        const item = manifest[index];
        const rel = typeof item.rel === "string" ? item.rel : "";
        const name = typeof item.name === "string" ? item.name : "";
        if (!/^[a-f0-9]{32}$/.test(name)) return;
        const slash = rel.indexOf("/");
        if (slash <= 0) return;
        const kind = rel.slice(0, slash);
        const rest = rel.slice(slash + 1);
        if (!rest || rest.split("/").some((part) => !part || part === "." || part === "..")) return;
        const root = kind === "profile" ? profileTmp : kind === "downloads" ? downloadsTmp : "";
        if (!root) return;
        const dest = inside(root, rest);
        if (!dest) return;
        const src = path.join(dirs.files, name);
        if (!src.startsWith(dirs.files + path.sep) && src !== dirs.files) return;
        await decryptFile(src, dest, item.aad ? rel : "");
      });
      await fs.promises.rm(dirs.profile, { recursive: true, force: true });
      await fs.promises.rm(dirs.downloads, { recursive: true, force: true });
      if (fs.existsSync(profileTmp)) await fs.promises.rename(profileTmp, dirs.profile);
      if (fs.existsSync(downloadsTmp)) await fs.promises.rename(downloadsTmp, dirs.downloads);
    } catch (error) {
      await fs.promises.rm(profileTmp, { recursive: true, force: true }).catch(() => {});
      await fs.promises.rm(downloadsTmp, { recursive: true, force: true }).catch(() => {});
      throw error;
    }
    return cookies;
  }

  async function begin() {
    if (!key) throw new Error("Not signed in.");
    if (sessionLive) return { already: true, state: "", cookies: [], hadSeal: true };
    prepareStorage();
    const dirs = locations();
    const hadSeal = fs.existsSync(dirs.manifest);
    let state = "";
    if (fs.existsSync(dirs.state)) state = await readState();
    let cookies = [];
    if (hadSeal) cookies = await restorePlain();
    return { already: false, state, cookies, hadSeal };
  }

  function sealRel(rel) {
    if (rel === "state.bin" || rel === "cookies.bin" || rel === "manifest.bin") return rel;
    if (/^files\/[a-f0-9]{32}$/.test(rel)) return rel;
    if (/^mail\/[0-9A-Za-z-]{8,80}\.bin$/.test(rel)) return rel;
    return "";
  }

  function sealPath(rel) {
    const safe = sealRel(rel);
    if (!safe) throw new Error("Bad backup file.");
    const root = path.resolve(locations().sealed);
    const dest = path.resolve(root, ...safe.split("/"));
    if (dest !== root && !dest.startsWith(root + path.sep)) throw new Error("Bad backup file.");
    return dest;
  }

  async function listSeal() {
    const dirs = locations();
    const out = [];
    const add = async (rel) => {
      const abs = sealPath(rel);
      if (!fs.existsSync(abs)) return;
      const stat = await fs.promises.stat(abs);
      if (!stat.isFile() || stat.size < 1) return;
      if (stat.size > 80 * 1024 * 1024) throw new Error("A saved browser file is too large to export.");
      out.push({ rel, size: stat.size });
    };
    for (const name of ["manifest.bin", "cookies.bin", "state.bin"]) await add(name);
    if (fs.existsSync(dirs.files)) {
      for (const name of await fs.promises.readdir(dirs.files)) {
        if (/^[a-f0-9]{32}$/.test(name)) await add(`files/${name}`);
      }
    }
    if (fs.existsSync(dirs.mail)) {
      for (const name of await fs.promises.readdir(dirs.mail)) {
        if (/^[0-9A-Za-z-]{8,80}\.bin$/.test(name)) await add(`mail/${name}`);
      }
    }
    return out;
  }

  async function readSeal(rel) {
    return fs.promises.readFile(sealPath(rel));
  }

  async function clearSeal() {
    const dirs = locations();
    await fs.promises.rm(dirs.files, { recursive: true, force: true });
    await fs.promises.rm(dirs.mail, { recursive: true, force: true });
    await fs.promises.rm(dirs.manifest, { force: true });
    await fs.promises.rm(dirs.cookies, { force: true });
    await fs.promises.rm(dirs.state, { force: true });
    await fs.promises.mkdir(dirs.sealed, { recursive: true });
  }

  async function writeSeal(rel, bytes) {
    const dest = sealPath(rel);
    const buf = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes);
    if (!buf.length || buf.length > 80 * 1024 * 1024) throw new Error("A saved browser file is too large to import.");
    await fs.promises.mkdir(path.dirname(dest), { recursive: true });
    await fs.promises.writeFile(dest, buf);
  }

  async function wipeFiles() {
    const dirs = locations();
    clearKey();
    await fs.promises.rm(dirs.sealed, { recursive: true, force: true });
    discardPlain();
  }

  return {
    useSlot,
    setKey,
    clearKey,
    hasKey,
    setSessionLive,
    downloadsDir,
    prepareStorage,
    writeState,
    saveMail,
    readMail,
    deleteMail,
    listSeal,
    readSeal,
    clearSeal,
    writeSeal,
    sealProfile,
    begin,
    wipeFiles,
  };
}

module.exports = { createBrowserSeal };
