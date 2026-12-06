export const ITERATIONS = 600_000;
export const CHUNK_SIZE = 4 * 1024 * 1024;
const CHUNK_AAD = new TextEncoder().encode("HUSH.chunk.v1");
const VAULT_PREFIX = "HUSH.vault.v1";

export function asBytes(value) {
  if (value instanceof Uint8Array) return value;
  if (value instanceof ArrayBuffer) return new Uint8Array(value);
  if (ArrayBuffer.isView(value)) {
    return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
  }
  throw new Error("Damaged encrypted data.");
}

export function concat(parts) {
  const list = parts.map(asBytes);
  const total = list.reduce((sum, part) => sum + part.byteLength, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const part of list) {
    out.set(part, offset);
    offset += part.byteLength;
  }
  return out;
}

export function bufToB64(buffer) {
  const bytes = asBytes(buffer);
  let binary = "";
  const step = 8192;
  for (let i = 0; i < bytes.length; i += step) {
    binary += String.fromCharCode.apply(null, bytes.subarray(i, i + step));
  }
  return btoa(binary);
}

export function b64ToBuf(value) {
  if (typeof value !== "string" || value.length === 0) {
    throw new Error("Damaged backup.");
  }
  const binary = atob(value);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

export function packIvs(ivs) {
  const out = new Uint8Array(ivs.length * 12);
  ivs.forEach((iv, index) => out.set(asBytes(iv), index * 12));
  return out;
}

export function unpackIvs(packed, count) {
  const bytes = asBytes(packed);
  if (bytes.byteLength !== count * 12) throw new Error("Damaged encrypted data.");
  const ivs = [];
  for (let i = 0; i < count; i += 1) ivs.push(bytes.slice(i * 12, (i + 1) * 12));
  return ivs;
}

export async function deriveKey(password, salt, iterations = ITERATIONS) {
  const material = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(password.normalize("NFKC")),
    "PBKDF2",
    false,
    ["deriveKey"]
  );
  return crypto.subtle.deriveKey(
    {
      name: "PBKDF2",
      salt: asBytes(salt),
      iterations,
      hash: "SHA-256",
    },
    material,
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt", "decrypt"]
  );
}

export async function deriveRawKey(password, salt, iterations = ITERATIONS) {
  const material = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(password.normalize("NFKC")),
    "PBKDF2",
    false,
    ["deriveBits"]
  );
  const bits = await crypto.subtle.deriveBits(
    {
      name: "PBKDF2",
      salt: asBytes(salt),
      iterations,
      hash: "SHA-256",
    },
    material,
    256
  );
  return new Uint8Array(bits);
}

export async function importAesKey(raw) {
  return crypto.subtle.importKey("raw", asBytes(raw), "AES-GCM", false, ["encrypt", "decrypt"]);
}

export function chunkAad(index) {
  const out = new Uint8Array(CHUNK_AAD.byteLength + 4);
  out.set(CHUNK_AAD, 0);
  new DataView(out.buffer).setUint32(CHUNK_AAD.byteLength, index, false);
  return out;
}

export async function encryptBytes(key, plain, aad) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const params = { name: "AES-GCM", iv };
  if (aad) params.additionalData = asBytes(aad);
  const ct = new Uint8Array(await crypto.subtle.encrypt(params, key, asBytes(plain)));
  return { iv, ct };
}

export async function decryptBytes(key, iv, ct, aad) {
  const params = { name: "AES-GCM", iv: asBytes(iv) };
  if (aad) params.additionalData = asBytes(aad);
  const plain = await crypto.subtle.decrypt(params, key, asBytes(ct));
  return new Uint8Array(plain);
}

export function verifierPlaintext() {
  const prefix = new TextEncoder().encode(VAULT_PREFIX);
  const rand = crypto.getRandomValues(new Uint8Array(32));
  return concat([prefix, rand]);
}

export function verifierMatches(plain) {
  const prefix = new TextEncoder().encode(VAULT_PREFIX);
  const bytes = asBytes(plain);
  if (bytes.byteLength !== prefix.length + 32) return false;
  let diff = 0;
  for (let i = 0; i < prefix.length; i += 1) diff |= bytes[i] ^ prefix[i];
  return diff === 0;
}

export async function keyUnlocks(key, meta) {
  try {
    const plain = await decryptBytes(key, meta.verifierIv, meta.verifierCt);
    return verifierMatches(plain);
  } catch {
    return false;
  }
}

export async function encryptJson(key, value) {
  const plain = new TextEncoder().encode(JSON.stringify(value));
  return encryptBytes(key, plain);
}

export async function decryptJson(key, iv, ct) {
  const plain = await decryptBytes(key, iv, ct);
  return JSON.parse(new TextDecoder().decode(plain));
}

export function cleanAlbum(value) {
  return String(value || "")
    .replace(/[\u0000-\u001f]/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 40);
}

export function cleanMeta(raw) {
  const kind = raw && raw.kind === "video" ? "video" : "image";
  const duration = Number(raw && raw.duration);
  const hash = String((raw && raw.hash) || "").toLowerCase();
  return {
    name: String((raw && raw.name) || "Untitled").slice(0, 500),
    type: String((raw && raw.type) || "").slice(0, 120),
    size: Math.max(0, Number(raw && raw.size) || 0),
    added: Number(raw && raw.added) || Date.now(),
    favorite: !!(raw && raw.favorite),
    duration: Number.isFinite(duration) && duration > 0 ? duration : null,
    kind,
    album: cleanAlbum(raw && raw.album),
    hash: /^[a-f0-9]{64}$/.test(hash) ? hash : "",
  };
}
