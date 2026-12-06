import { b64ToBuf, bufToB64, unpackIvs } from "./crypto.js";
import { listItems, readChunk, writeChunk } from "./db.js";

const MAGIC = "HUSHBAK1";
const MAX_ITEMS = 10000;
const MAX_HEADER = 32 * 1024 * 1024;

function bytesToAscii(bytes) {
  let text = "";
  for (const byte of bytes) text += String.fromCharCode(byte);
  return text;
}

export function encodeHeader(header) {
  const json = new TextEncoder().encode(JSON.stringify(header));
  if (json.byteLength > MAX_HEADER) throw new Error("There are too many files to export in one backup.");
  const out = new Uint8Array(16 + json.byteLength);
  out.set(new TextEncoder().encode(MAGIC), 0);
  const view = new DataView(out.buffer);
  view.setUint32(8, 1, true);
  view.setUint32(12, json.byteLength, true);
  out.set(json, 16);
  return out;
}

function validateHeader(header, fileSize, bodyStart) {
  if (!header || header.format !== 1 || !Array.isArray(header.items)) {
    throw new Error("This file is not a Notes backup.");
  }
  if (!Number.isInteger(header.iterations) || header.iterations < 100_000 || header.iterations > 5_000_000) {
    throw new Error("This backup uses an unsupported password setting.");
  }
  const salt = b64ToBuf(header.salt);
  const verifierIv = b64ToBuf(header.verifierIv);
  const verifierCt = b64ToBuf(header.verifierCt);
  if (salt.byteLength < 16 || verifierIv.byteLength !== 12 || verifierCt.byteLength < 16) {
    throw new Error("This backup is damaged.");
  }
  if (header.items.length > MAX_ITEMS) throw new Error("This backup has too many files.");

  const seen = new Set();
  let cursor = bodyStart;
  for (const item of header.items) {
    if (!item || typeof item.id !== "string" || !/^[0-9a-f-]{36}$/i.test(item.id) || seen.has(item.id)) {
      throw new Error("This backup is damaged.");
    }
    seen.add(item.id);
    if (!Number.isInteger(item.chunkCount) || item.chunkCount < 1 || item.chunkCount > 250_000) {
      throw new Error("This backup is damaged.");
    }
    if (!Number.isInteger(item.chunkSize) || item.chunkSize < 64 * 1024 || item.chunkSize > 4 * 1024 * 1024) {
      throw new Error("This backup is damaged.");
    }
    if (!Array.isArray(item.chunkLens) || item.chunkLens.length !== item.chunkCount) {
      throw new Error("This backup is damaged.");
    }
    const ivs = unpackIvs(b64ToBuf(item.chunkIvs), item.chunkCount);
    item._ivs = ivs;
    for (const len of item.chunkLens) {
      if (!Number.isInteger(len) || len < 16 || len > item.chunkSize + 32) {
        throw new Error("This backup is damaged.");
      }
      cursor += len;
    }
    b64ToBuf(item.metaIv);
    b64ToBuf(item.metaCt);
    if (item.thumbCt != null) {
      b64ToBuf(item.thumbIv);
      b64ToBuf(item.thumbCt);
    }
  }
  if (cursor !== fileSize) throw new Error("This backup file is incomplete or has been edited.");
  return { salt, verifierIv, verifierCt };
}

export async function readBackupHeader(file) {
  if (file.size < 16) throw new Error("This file is not a Notes backup.");
  const prefix = new DataView(await file.slice(0, 16).arrayBuffer());
  const magic = bytesToAscii(new Uint8Array(prefix.buffer, 0, 8));
  if (magic !== MAGIC) throw new Error("This file is not a Notes backup.");
  const version = prefix.getUint32(8, true);
  const headerLen = prefix.getUint32(12, true);
  if (version !== 1) throw new Error("This backup was made by a newer version of Notes.");
  if (headerLen < 2 || headerLen > MAX_HEADER || 16 + headerLen > file.size) {
    throw new Error("This backup is damaged.");
  }
  const jsonBytes = new Uint8Array(await file.slice(16, 16 + headerLen).arrayBuffer());
  let header;
  try {
    header = JSON.parse(new TextDecoder().decode(jsonBytes));
  } catch {
    throw new Error("This backup is damaged.");
  }
  const bodyStart = 16 + headerLen;
  const verified = validateHeader(header, file.size, bodyStart);
  return { header, bodyStart, ...verified };
}

export function recordToHeaderItem(record) {
  const item = {
    id: record.id,
    gen: 1,
    chunkCount: record.chunkCount,
    chunkSize: record.chunkSize,
    chunkLens: record.chunkLens,
    chunkIvs: bufToB64(record.chunkIvs),
    metaIv: bufToB64(record.metaIv),
    metaCt: bufToB64(record.metaCt),
    thumbIv: record.thumbIv ? bufToB64(record.thumbIv) : null,
    thumbCt: record.thumbCt ? bufToB64(record.thumbCt) : null,
  };
  if (record.bound === 1) item.bound = 1;
  return item;
}

export async function buildBackupHeader(meta, records) {
  return {
    app: "hush",
    format: 1,
    exported: Date.now(),
    iterations: meta.iterations,
    salt: bufToB64(meta.salt),
    verifierIv: bufToB64(meta.verifierIv),
    verifierCt: bufToB64(meta.verifierCt),
    items: records.map(recordToHeaderItem),
  };
}

export async function writeBackupFile(writable, meta, onProgress) {
  const records = await listItems();
  const header = await buildBackupHeader(meta, records);
  const headerBytes = encodeHeader(header);
  await writable.write(headerBytes);
  let done = 0;
  const total = records.reduce((sum, record) => sum + record.chunkCount, 0) || 1;
  for (const record of records) {
    for (let index = 0; index < record.chunkCount; index += 1) {
      const ct = await readChunk(record.id, record.gen, index);
      if (ct.byteLength !== record.chunkLens[index]) {
        throw new Error("A stored file is damaged, so the backup was stopped.");
      }
      await writable.write(new Uint8Array(ct));
      done += 1;
      onProgress(done / total);
    }
  }
}

export function headerItemToRecord(item) {
  const record = {
    id: item.id,
    gen: 1,
    chunkCount: item.chunkCount,
    chunkSize: item.chunkSize,
    chunkLens: item.chunkLens.slice(),
    chunkIvs: b64ToBuf(item.chunkIvs),
    metaIv: b64ToBuf(item.metaIv),
    metaCt: b64ToBuf(item.metaCt),
    thumbIv: item.thumbIv ? b64ToBuf(item.thumbIv) : null,
    thumbCt: item.thumbCt ? b64ToBuf(item.thumbCt) : null,
  };
  if (item.bound === 1) record.bound = 1;
  return record;
}

export async function importBackupBody(file, parsed, onProgress, renameIds) {
  const rename = renameIds instanceof Map ? renameIds : new Map();
  const records = [];
  let offset = parsed.bodyStart;
  let done = 0;
  const total = parsed.header.items.reduce((sum, item) => sum + item.chunkCount, 0) || 1;
  for (const item of parsed.header.items) {
    const id = rename.get(item.id) || item.id;
    for (let index = 0; index < item.chunkCount; index += 1) {
      const len = item.chunkLens[index];
      await writeChunk(id, 1, index, file.slice(offset, offset + len));
      offset += len;
      done += 1;
      onProgress(done / total);
    }
    records.push({ ...headerItemToRecord(item), id });
  }
  return {
    meta: {
      v: 1,
      iterations: parsed.header.iterations,
      salt: parsed.salt,
      verifierIv: parsed.verifierIv,
      verifierCt: parsed.verifierCt,
      created: Date.now(),
    },
    records,
  };
}
