// Sealed values on a page, with no engine: open an item of a sealed `.rete`
// with WebCrypto (HKDF-SHA256 and AES-256-GCM). The construction is the one in
// docs/sealed.md (SPEC section 5.5); this file is a second implementation of
// it, checked against the same known answers as the Rust one.

const HEADER_LEN = 32;
const SEGMENT = 65536;
const TAG = 16;
const ENC = new TextEncoder();
const ITEM_INFO = ENC.encode("rete/seal/v1 item");

let SUBTLE = null;

// WebCrypto. Node 18, still in `engines`, has it only as node:crypto's
// `webcrypto` (globalThis.crypto came in Node 19), so take it from there. A
// browser has it in a secure context only (https or localhost).
async function subtle() {
  if (SUBTLE) return SUBTLE;
  let s = globalThis.crypto?.subtle;
  if (!s && typeof process !== "undefined" && process.versions?.node) {
    const { webcrypto } = await import("node:crypto");
    s = webcrypto.subtle;
  }
  if (!s) throw new Error("sealed values need WebCrypto (crypto.subtle): in a browser, an https or localhost page");
  SUBTLE = s;
  return s;
}

const hexToBytes = (h) => {
  const t = h.trim();
  if (!/^[0-9a-fA-F]{64}$/.test(t)) throw new Error("a seal key is 64 hex characters or 32 bytes");
  const out = new Uint8Array(32);
  for (let i = 0; i < 32; i++) out[i] = parseInt(t.slice(2 * i, 2 * i + 2), 16);
  return out;
};

/** A key or an item key as 32 bytes: 64 hex characters, or a Uint8Array/ArrayBuffer. */
function keyBytes(k) {
  if (typeof k === "string") return hexToBytes(k);
  const b = k instanceof Uint8Array ? k : new Uint8Array(k);
  if (b.length !== 32) throw new Error("a seal key is 64 hex characters or 32 bytes");
  return b;
}

const u64le = (n) => {
  const b = new Uint8Array(8);
  new DataView(b.buffer).setBigUint64(0, BigInt(n), true);
  return b;
};

/**
 * Parse the 32-byte header of a sealed item (`bytes` holds at least those).
 * Returns `{ slot, size, salt }`, `size` being the plaintext length.
 */
export function sealedHeader(bytes) {
  if (bytes.length < HEADER_LEN) throw new Error("sealed item: truncated");
  const magic = String.fromCharCode(bytes[0], bytes[1], bytes[2], bytes[3]);
  if (magic !== "RSL1") throw new Error("sealed item: bad magic");
  if (bytes[4] !== 1) throw new Error("sealed item: unknown version");
  if (bytes[5] & ~1) throw new Error("sealed item: unknown flags"); // bit0: a sealed literal
  if (bytes[6] !== 16) throw new Error("sealed item: unknown segment size");
  const size = new DataView(bytes.buffer, bytes.byteOffset + 8, 8).getBigUint64(0, true);
  if (size > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error("sealed item: length out of range");
  return { slot: bytes[7], size: Number(size), salt: bytes.slice(16, 32) };
}

const segmentCount = (size) => Math.max(1, Math.ceil(size / SEGMENT));

/** The item key of `K` for the item at `rel` (HKDF-SHA256), as 32 bytes. */
export async function sealedItemKey(key, header, rel) {
  const s = await subtle();
  const ikm = await s.importKey("raw", keyBytes(key), "HKDF", false, ["deriveBits"]);
  const info = new Uint8Array(ITEM_INFO.length + 9);
  info.set(ITEM_INFO);
  info[ITEM_INFO.length] = header.slot;
  info.set(u64le(rel), ITEM_INFO.length + 1);
  return new Uint8Array(
    await s.deriveBits({ name: "HKDF", hash: "SHA-256", salt: header.salt, info }, ikm, 256),
  );
}

async function itemCryptoKey({ key, itemKey }, head, rel) {
  if ((key === undefined) === (itemKey === undefined)) {
    throw new Error("give exactly one of key and itemKey");
  }
  const raw = itemKey !== undefined ? keyBytes(itemKey) : await sealedItemKey(key, head, rel);
  return (await subtle()).importKey("raw", raw, "AES-GCM", false, ["decrypt"]);
}

async function decryptSegments(ck, headerBytes, rel, first, count, last, bytes) {
  const aad = new Uint8Array(HEADER_LEN + 8);
  aad.set(headerBytes.subarray(0, HEADER_LEN));
  aad.set(u64le(rel), HEADER_LEN);
  const parts = [];
  let at = 0;
  for (let i = 0; i < count; i++) {
    const idx = first + i;
    const isLast = idx === last;
    const n = Math.min(SEGMENT + TAG, bytes.length - at);
    if (n < TAG || (!isLast && n !== SEGMENT + TAG)) throw new Error("sealed item: truncated");
    const iv = new Uint8Array(12);
    new DataView(iv.buffer).setBigUint64(3, BigInt(idx), false);
    iv[11] = isLast ? 1 : 0;
    let pt;
    try {
      pt = await (await subtle()).decrypt(
        { name: "AES-GCM", iv, additionalData: aad, tagLength: 128 },
        ck,
        bytes.subarray(at, at + n),
      );
    } catch {
      throw new Error(
        `sealed item at offset ${rel}: segment ${idx} failed to open (wrong key, moved item, or damaged bytes)`,
      );
    }
    parts.push(new Uint8Array(pt));
    at += n;
  }
  const out = new Uint8Array(parts.reduce((a, p) => a + p.length, 0));
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.length;
  }
  return out;
}

/**
 * Open a whole sealed item.
 *
 * - `bytes`: the stored item, as `fn:blobRef` ranges it (`off`, `len`).
 * - `{ key }`: the 32-byte seal key, as 64 hex characters or bytes. Or
 *   `{ itemKey }`: the key of this one item, from a key server, which opens the
 *   item and nothing else.
 * - `rel`: the item's offset in the blob section, the `rel` of the `fn:blobRef`
 *   answer. An item moved to another offset does not open.
 *
 * Returns the plaintext as a `Uint8Array`. A wrong key, a moved item or a changed
 * byte throws an error that names the segment.
 */
export async function openSealed(bytes, keys, rel) {
  const b = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  const head = sealedHeader(b);
  const n = segmentCount(head.size);
  if (b.length !== HEADER_LEN + head.size + TAG * n) throw new Error("sealed item: wrong length");
  const ck = await itemCryptoKey(keys, head, rel);
  return decryptSegments(ck, b, rel, 0, n, n - 1, b.subarray(HEADER_LEN));
}

/** Read the numbers of an `fn:blobRef` answer for a sealed value. */
export function parseSealedRef(ref) {
  const p = Object.fromEntries(
    String(ref)
      .split("&")
      .map((kv) => {
        const i = kv.indexOf("=");
        return [kv.slice(0, i), decodeURIComponent(kv.slice(i + 1))];
      }),
  );
  if (p.seal !== "rsl1") throw new Error("not a sealed blobRef");
  return { off: Number(p.off), len: Number(p.len), type: p.type, slot: Number(p.slot), rel: Number(p.rel) };
}

/**
 * Which bytes of the file to fetch for the plaintext range `[p0, p1)` of a
 * sealed value (for a service worker that streams a sealed video).
 *
 * `ref` is the `fn:blobRef` answer (a string) or what {@link parseSealedRef}
 * returns. Returns:
 *
 * - `header`: `[start, end)` file offsets of the 32-byte item header, which the
 *   decrypting side needs once;
 * - `start`, `end`: `[start, end)` file offsets of the whole segments that hold
 *   the range;
 * - `first`: the index of the first of those segments;
 * - `skip`: bytes to drop from the front of what {@link openSealedSegments}
 *   returns, and `take` the bytes to keep after that;
 * - `size`: the plaintext length.
 *
 * `p1` is cut at the end of the value.
 */
export function sealedSegmentRange(ref, p0, p1) {
  const r = typeof ref === "string" ? parseSealedRef(ref) : ref;
  const n = Math.max(1, Math.ceil((r.len - HEADER_LEN) / (SEGMENT + TAG)));
  const size = r.len - HEADER_LEN - TAG * n;
  if (size < 0) throw new Error("sealed item: wrong length");
  const lo = Math.max(0, Math.min(p0, size));
  const hi = Math.max(lo, Math.min(p1, size));
  const first = Math.floor(lo / SEGMENT);
  const lastIdx = hi > lo ? Math.floor((hi - 1) / SEGMENT) : first;
  const segStart = (i) => r.off + HEADER_LEN + i * (SEGMENT + TAG);
  const end = Math.min(segStart(lastIdx + 1), r.off + r.len);
  return {
    header: [r.off, r.off + HEADER_LEN],
    start: segStart(first),
    end,
    first,
    skip: lo - first * SEGMENT,
    take: hi - lo,
    size,
  };
}

/**
 * Decrypt the consecutive segments fetched for {@link sealedSegmentRange}.
 *
 * - `header`: the 32 header bytes;
 * - `keys`, `rel`: as {@link openSealed};
 * - `first`: the index of the first segment in `segments`, and `size` the
 *   plaintext length of the whole value (both from `sealedSegmentRange`);
 * - `segments`: the bytes from `start` to `end`.
 *
 * Returns the plaintext of those segments, whole.
 */
export async function openSealedSegments(header, keys, rel, first, segments) {
  const head = sealedHeader(header);
  const n = segmentCount(head.size);
  const count = Math.ceil(segments.length / (SEGMENT + TAG));
  if (first + count > n) throw new Error("sealed item: segments past the end");
  const ck = await itemCryptoKey(keys, head, rel);
  return decryptSegments(ck, header, rel, first, count, n - 1, segments);
}
