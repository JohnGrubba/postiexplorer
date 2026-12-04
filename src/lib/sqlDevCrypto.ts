/**
 * Password encryption used by Oracle SQL Developer connection exports.
 *
 * Modern SQL Developer (19.2+) encrypts every secret in the export with a key
 * chosen by the user.  There have been several on-disk formats over the years
 * and SQL Developer/SQLcl still decrypts all of them:
 *
 *   1. `v2$<iterations>$<salt>$<iv>$<ciphertext>` — AES-256-GCM, PBKDF2-SHA256,
 *      AAD = property name (`password`, `ExportKeyChecksum`, …).  Current
 *      releases prefer this format when writing.
 *   2. Base64(iv[12] || ciphertext+tag) — AES-256-GCM with the fixed legacy
 *      PBKDF2 salt and 5000 iterations (the bridge format).
 *   3. Base64(iv[16] || ciphertext) — AES-256-CBC, fixed legacy salt,
 *      5000 iterations.  This is the format SQL Developer 19.2 used and the
 *      one we write: it is readable by every SQL Developer from 19.2 to
 *      current (and by SQLcl).
 *   4. Base64(ciphertext) — PBEWithMD5AndDES (v4 … 19.1 export key format).
 *   5. Hex `05 || key[8] || ciphertext` — the old self-contained v3 format.
 *
 * The `ExportKeyChecksum` property is simply the string `ValidKey`, encrypted
 * with the same key.  SQL Developer decrypts it and only accepts the key when
 * the plaintext is exactly `ValidKey`; otherwise passwords are dropped.
 *
 * Provenance: implement format details from observed exports and user-owned
 * data only. Do not paste decompiled or otherwise proprietary Oracle code
 * here — keep this file clean-room (see CONTRIBUTING.md).
 */

const LEGACY_AES_SALT = new Uint8Array([6, 0xb6, 0x61, 0x23, 0x3d, 0x68, 0x32, 0xb8]);
const LEGACY_AES_ITERATIONS = 5000;
const LEGACY_PBE_SALT = new Uint8Array([0x05, 0x13, 0x99, 0x42, 0x93, 0x72, 0xe8, 0xad]);
const LEGACY_PBE_ITERATIONS = 42;
const CHECKSUM_PLAINTEXT = "ValidKey";

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder("utf-8", { fatal: true });

function utf8(s: string): Uint8Array {
  return textEncoder.encode(s);
}

function decodeUtf8(bytes: Uint8Array): string | null {
  try {
    return textDecoder.decode(bytes);
  } catch {
    return null;
  }
}

export function concatBytes(...parts: Uint8Array[]): Uint8Array {
  const total = parts.reduce((n, p) => n + p.length, 0);
  const out = new Uint8Array(total);
  let off = 0;
  for (const p of parts) {
    out.set(p, off);
    off += p.length;
  }
  return out;
}

export function bytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

export function base64ToBytes(value: string): Uint8Array | null {
  try {
    const binary = atob(value.trim());
    const out = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
    return out;
  } catch {
    return null;
  }
}

export function bytesToHex(bytes: Uint8Array): string {
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

function hexToBytes(value: string): Uint8Array | null {
  const hex = value.trim();
  if (hex.length === 0 || hex.length % 2 !== 0 || !/^[0-9a-fA-F]+$/.test(hex)) return null;
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return out;
}

function randomBytes(length: number): Uint8Array {
  const out = new Uint8Array(length);
  crypto.getRandomValues(out);
  return out;
}

function asBufferSource(bytes: Uint8Array): BufferSource {
  return bytes as unknown as BufferSource;
}

// ── PBKDF2 / AES (WebCrypto) ───────────────────────────────────────────────

const derivedKeyCache = new Map<string, Promise<Uint8Array>>();

function pbkdf2(password: string, salt: Uint8Array, iterations: number): Promise<Uint8Array> {
  const cacheKey = `${iterations}:${bytesToBase64(salt)}:${password}`;
  const cached = derivedKeyCache.get(cacheKey);
  if (cached) return cached;
  const promise = (async () => {
    const baseKey = await crypto.subtle.importKey("raw", asBufferSource(utf8(password)), "PBKDF2", false, ["deriveBits"]);
    const bits = await crypto.subtle.deriveBits(
      { name: "PBKDF2", salt: asBufferSource(salt), iterations, hash: "SHA-256" },
      baseKey,
      256,
    );
    return new Uint8Array(bits);
  })();
  derivedKeyCache.set(cacheKey, promise);
  return promise;
}

async function importAes(keyBytes: Uint8Array, usage: KeyUsage): Promise<CryptoKey> {
  return crypto.subtle.importKey("raw", asBufferSource(keyBytes), "AES-CBC", false, [usage]);
}

async function aesCbcDecrypt(data: Uint8Array, keyBytes: Uint8Array, iv: Uint8Array): Promise<Uint8Array | null> {
  try {
    const key = await importAes(keyBytes, "decrypt");
    const plain = await crypto.subtle.decrypt({ name: "AES-CBC", iv: asBufferSource(iv) }, key, asBufferSource(data));
    return new Uint8Array(plain);
  } catch {
    return null;
  }
}

async function aesCbcEncrypt(data: Uint8Array, keyBytes: Uint8Array, iv: Uint8Array): Promise<Uint8Array> {
  const key = await importAes(keyBytes, "encrypt");
  const cipher = await crypto.subtle.encrypt({ name: "AES-CBC", iv: asBufferSource(iv) }, key, asBufferSource(data));
  return new Uint8Array(cipher);
}

async function aesGcmDecrypt(
  data: Uint8Array,
  keyBytes: Uint8Array,
  iv: Uint8Array,
  aad: Uint8Array,
): Promise<Uint8Array | null> {
  try {
    const key = await crypto.subtle.importKey("raw", asBufferSource(keyBytes), "AES-GCM", false, ["decrypt"]);
    const plain = await crypto.subtle.decrypt(
      {
        name: "AES-GCM",
        iv: asBufferSource(iv),
        additionalData: aad.length > 0 ? asBufferSource(aad) : undefined,
        tagLength: 128,
      },
      key,
      asBufferSource(data),
    );
    return new Uint8Array(plain);
  } catch {
    return null;
  }
}

// ── Legacy DES / MD5 (SQL Developer ≤ 19.1) ────────────────────────────────

const MD5_SHIFT = [
  7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22, 5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20, 5, 9,
  14, 20, 4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23, 6, 10, 15, 21, 6, 10, 15, 21, 6, 10,
  15, 21, 6, 10, 15, 21,
];

const MD5_K = Array.from({ length: 64 }, (_, i) => Math.floor(Math.abs(Math.sin(i + 1)) * 0x100000000) >>> 0);

function rotl32(x: number, n: number): number {
  return ((x << n) | (x >>> (32 - n))) >>> 0;
}

export function md5(input: Uint8Array): Uint8Array {
  const bitLength = input.length * 8;
  const lengthBytes = 8;
  const paddedLength = (((input.length + lengthBytes) >> 6) + 1) * 64;
  const message = new Uint8Array(paddedLength);
  message.set(input);
  message[input.length] = 0x80;

  const low = bitLength >>> 0;
  const high = Math.floor(bitLength / 0x100000000);
  const lengthPos = paddedLength - 8;
  message[lengthPos] = low & 0xff;
  message[lengthPos + 1] = (low >>> 8) & 0xff;
  message[lengthPos + 2] = (low >>> 16) & 0xff;
  message[lengthPos + 3] = (low >>> 24) & 0xff;
  message[lengthPos + 4] = high & 0xff;
  message[lengthPos + 5] = (high >>> 8) & 0xff;
  message[lengthPos + 6] = (high >>> 16) & 0xff;
  message[lengthPos + 7] = (high >>> 24) & 0xff;

  let a0 = 0x67452301;
  let b0 = 0xefcdab89;
  let c0 = 0x98badcfe;
  let d0 = 0x10325476;

  const m = new Uint32Array(16);
  for (let offset = 0; offset < message.length; offset += 64) {
    for (let i = 0; i < 16; i++) {
      const p = offset + i * 4;
      m[i] = (message[p] | (message[p + 1] << 8) | (message[p + 2] << 16) | (message[p + 3] << 24)) >>> 0;
    }
    let a = a0;
    let b = b0;
    let c = c0;
    let d = d0;
    for (let i = 0; i < 64; i++) {
      let f: number;
      let g: number;
      if (i < 16) {
        f = (b & c) | (~b & d);
        g = i;
      } else if (i < 32) {
        f = (d & b) | (~d & c);
        g = (5 * i + 1) % 16;
      } else if (i < 48) {
        f = b ^ c ^ d;
        g = (3 * i + 5) % 16;
      } else {
        f = c ^ (b | ~d);
        g = (7 * i) % 16;
      }
      const sum = (a + f + MD5_K[i] + m[g]) >>> 0;
      a = d;
      d = c;
      c = b;
      b = (b + rotl32(sum, MD5_SHIFT[i])) >>> 0;
    }
    a0 = (a0 + a) >>> 0;
    b0 = (b0 + b) >>> 0;
    c0 = (c0 + c) >>> 0;
    d0 = (d0 + d) >>> 0;
  }

  const out = new Uint8Array(16);
  const words = [a0, b0, c0, d0];
  for (let i = 0; i < 4; i++) {
    out[i * 4] = words[i] & 0xff;
    out[i * 4 + 1] = (words[i] >>> 8) & 0xff;
    out[i * 4 + 2] = (words[i] >>> 16) & 0xff;
    out[i * 4 + 3] = (words[i] >>> 24) & 0xff;
  }
  return out;
}

const DES_IP = [
  58, 50, 42, 34, 26, 18, 10, 2, 60, 52, 44, 36, 28, 20, 12, 4, 62, 54, 46, 38, 30, 22, 14, 6, 64, 56, 48, 40,
  32, 24, 16, 8, 57, 49, 41, 33, 25, 17, 9, 1, 59, 51, 43, 35, 27, 19, 11, 3, 61, 53, 45, 37, 29, 21, 13, 5,
  63, 55, 47, 39, 31, 23, 15, 7,
];
const DES_FP = [
  40, 8, 48, 16, 56, 24, 64, 32, 39, 7, 47, 15, 55, 23, 63, 31, 38, 6, 46, 14, 54, 22, 62, 30, 37, 5, 45, 13,
  53, 21, 61, 29, 36, 4, 44, 12, 52, 20, 60, 28, 35, 3, 43, 11, 51, 19, 59, 27, 34, 2, 42, 10, 50, 18, 58, 26,
  33, 1, 41, 9, 49, 17, 57, 25,
];
const DES_E = [
  32, 1, 2, 3, 4, 5, 4, 5, 6, 7, 8, 9, 8, 9, 10, 11, 12, 13, 12, 13, 14, 15, 16, 17, 16, 17, 18, 19, 20, 21,
  20, 21, 22, 23, 24, 25, 24, 25, 26, 27, 28, 29, 28, 29, 30, 31, 32, 1,
];
const DES_P = [
  16, 7, 20, 21, 29, 12, 28, 17, 1, 15, 23, 26, 5, 18, 31, 10, 2, 8, 24, 14, 32, 27, 3, 9, 19, 13, 30, 6, 22,
  11, 4, 25,
];
const DES_PC1 = [
  57, 49, 41, 33, 25, 17, 9, 1, 58, 50, 42, 34, 26, 18, 10, 2, 59, 51, 43, 35, 27, 19, 11, 3, 60, 52, 44, 36,
  63, 55, 47, 39, 31, 23, 15, 7, 62, 54, 46, 38, 30, 22, 14, 6, 61, 53, 45, 37, 29, 21, 13, 5, 28, 20, 12, 4,
];
const DES_PC2 = [
  14, 17, 11, 24, 1, 5, 3, 28, 15, 6, 21, 10, 23, 19, 12, 4, 26, 8, 16, 7, 27, 20, 13, 2, 41, 52, 31, 37, 47,
  55, 30, 40, 51, 45, 33, 48, 44, 49, 39, 56, 34, 53, 46, 42, 50, 36, 29, 32,
];
const DES_SHIFTS = [1, 1, 2, 2, 2, 2, 2, 2, 1, 2, 2, 2, 2, 2, 2, 1];
const DES_SBOX = [
  [
    14, 4, 13, 1, 2, 15, 11, 8, 3, 10, 6, 12, 5, 9, 0, 7, 0, 15, 7, 4, 14, 2, 13, 1, 10, 6, 12, 11, 9, 5, 3, 8,
    4, 1, 14, 8, 13, 6, 2, 11, 15, 12, 9, 7, 3, 10, 5, 0, 15, 12, 8, 2, 4, 9, 1, 7, 5, 11, 3, 14, 10, 0, 6, 13,
  ],
  [
    15, 1, 8, 14, 6, 11, 3, 4, 9, 7, 2, 13, 12, 0, 5, 10, 3, 13, 4, 7, 15, 2, 8, 14, 12, 0, 1, 10, 6, 9, 11, 5,
    0, 14, 7, 11, 10, 4, 13, 1, 5, 8, 12, 6, 9, 3, 2, 15, 13, 8, 10, 1, 3, 15, 4, 2, 11, 6, 7, 12, 0, 5, 14, 9,
  ],
  [
    10, 0, 9, 14, 6, 3, 15, 5, 1, 13, 12, 7, 11, 4, 2, 8, 13, 7, 0, 9, 3, 4, 6, 10, 2, 8, 5, 14, 12, 11, 15, 1,
    13, 6, 4, 9, 8, 15, 3, 0, 11, 1, 2, 12, 5, 10, 14, 7, 1, 10, 13, 0, 6, 9, 8, 7, 4, 15, 14, 3, 11, 5, 2, 12,
  ],
  [
    7, 13, 14, 3, 0, 6, 9, 10, 1, 2, 8, 5, 11, 12, 4, 15, 13, 8, 11, 5, 6, 15, 0, 3, 4, 7, 2, 12, 1, 10, 14, 9,
    10, 6, 9, 0, 12, 11, 7, 13, 15, 1, 3, 14, 5, 2, 8, 4, 3, 15, 0, 6, 10, 1, 13, 8, 9, 4, 5, 11, 12, 7, 2, 14,
  ],
  [
    2, 12, 4, 1, 7, 10, 11, 6, 8, 5, 3, 15, 13, 0, 14, 9, 14, 11, 2, 12, 4, 7, 13, 1, 5, 0, 15, 10, 3, 9, 8, 6,
    4, 2, 1, 11, 10, 13, 7, 8, 15, 9, 12, 5, 6, 3, 0, 14, 11, 8, 12, 7, 1, 14, 2, 13, 6, 15, 0, 9, 10, 4, 5, 3,
  ],
  [
    12, 1, 10, 15, 9, 2, 6, 8, 0, 13, 3, 4, 14, 7, 5, 11, 10, 15, 4, 2, 7, 12, 9, 5, 6, 1, 13, 14, 0, 11, 3, 8,
    9, 14, 15, 5, 2, 8, 12, 3, 7, 0, 4, 10, 1, 13, 11, 6, 4, 3, 2, 12, 9, 5, 15, 10, 11, 14, 1, 7, 6, 0, 8, 13,
  ],
  [
    4, 11, 2, 14, 15, 0, 8, 13, 3, 12, 9, 7, 5, 10, 6, 1, 13, 0, 11, 7, 4, 9, 1, 10, 14, 3, 5, 12, 2, 15, 8, 6,
    1, 4, 11, 13, 12, 3, 7, 14, 10, 15, 6, 8, 0, 5, 9, 2, 6, 11, 13, 8, 1, 4, 10, 7, 9, 5, 0, 15, 14, 2, 3, 12,
  ],
  [
    13, 2, 8, 4, 6, 15, 11, 1, 10, 9, 3, 14, 5, 0, 12, 7, 1, 15, 13, 8, 10, 3, 7, 4, 12, 5, 6, 11, 0, 14, 9, 2,
    7, 11, 4, 1, 9, 12, 14, 2, 0, 6, 10, 13, 15, 3, 5, 8, 2, 1, 14, 7, 4, 10, 8, 13, 15, 12, 9, 0, 3, 5, 6, 11,
  ],
];

function bytesToBits(bytes: Uint8Array): number[] {
  const bits: number[] = [];
  for (const b of bytes) {
    for (let i = 7; i >= 0; i--) bits.push((b >> i) & 1);
  }
  return bits;
}

function bitsToBytes(bits: number[]): Uint8Array {
  const out = new Uint8Array(bits.length / 8);
  for (let i = 0; i < out.length; i++) {
    let v = 0;
    for (let j = 0; j < 8; j++) v = (v << 1) | bits[i * 8 + j];
    out[i] = v;
  }
  return out;
}

function permute(bits: number[], table: number[]): number[] {
  return table.map((p) => bits[p - 1]);
}

function xorBits(a: number[], b: number[]): number[] {
  return a.map((v, i) => v ^ b[i]);
}

function desSubkeys(key: Uint8Array): number[][] {
  const keyBits = permute(bytesToBits(key), DES_PC1);
  let c = keyBits.slice(0, 28);
  let d = keyBits.slice(28);
  const subkeys: number[][] = [];
  for (let round = 0; round < 16; round++) {
    const shift = DES_SHIFTS[round];
    c = [...c.slice(shift), ...c.slice(0, shift)];
    d = [...d.slice(shift), ...d.slice(0, shift)];
    subkeys.push(permute([...c, ...d], DES_PC2));
  }
  return subkeys;
}

function desFeistel(right: number[], subkey: number[]): number[] {
  const expanded = permute(right, DES_E);
  const mixed = xorBits(expanded, subkey);
  const out: number[] = [];
  for (let box = 0; box < 8; box++) {
    const bits = mixed.slice(box * 6, box * 6 + 6);
    const row = (bits[0] << 1) | bits[5];
    const col = (bits[1] << 3) | (bits[2] << 2) | (bits[3] << 1) | bits[4];
    const value = DES_SBOX[box][row * 16 + col];
    out.push((value >> 3) & 1, (value >> 2) & 1, (value >> 1) & 1, value & 1);
  }
  return permute(out, DES_P);
}

function desBlock(block: Uint8Array, subkeys: number[][], decrypt: boolean): Uint8Array {
  let bits = permute(bytesToBits(block), DES_IP);
  let left = bits.slice(0, 32);
  let right = bits.slice(32);
  for (let round = 0; round < 16; round++) {
    const subkey = subkeys[decrypt ? 15 - round : round];
    const f = desFeistel(right, subkey);
    const next = xorBits(left, f);
    left = right;
    right = next;
  }
  return bitsToBytes(permute([...right, ...left], DES_FP));
}

function desCbcDecrypt(data: Uint8Array, key: Uint8Array, iv: Uint8Array): Uint8Array | null {
  if (data.length === 0 || data.length % 8 !== 0 || key.length !== 8 || iv.length !== 8) return null;
  const subkeys = desSubkeys(key);
  const out = new Uint8Array(data.length);
  let previous = iv;
  for (let offset = 0; offset < data.length; offset += 8) {
    const block = data.subarray(offset, offset + 8);
    const plain = desBlock(block, subkeys, true);
    for (let i = 0; i < 8; i++) out[offset + i] = plain[i] ^ previous[i];
    previous = block;
  }
  return out;
}

function pkcsUnpad(bytes: Uint8Array, blockSize: number): Uint8Array | null {
  if (bytes.length === 0) return null;
  const pad = bytes[bytes.length - 1];
  if (pad < 1 || pad > blockSize || pad > bytes.length) return null;
  for (let i = bytes.length - pad; i < bytes.length; i++) {
    if (bytes[i] !== pad) return null;
  }
  return bytes.subarray(0, bytes.length - pad);
}

function pbePasswordBytes(password: string): Uint8Array {
  // PBEWithMD5AndDES is a PKCS#5 v1.5 cipher: Java's PBEKey casts each UTF-16
  // char to one byte.  (PBKDF2-SHA256, used by the newer formats, is UTF-8.)
  const out = new Uint8Array(password.length);
  for (let i = 0; i < password.length; i++) out[i] = password.charCodeAt(i) & 0xff;
  return out;
}

function pbeMd5DesDecrypt(data: Uint8Array, password: string): string | null {
  // PBEWithMD5AndDES: 42 MD5 iterations over password || salt, final digest
  // supplies the 8-byte DES key and the 8-byte IV.
  let digest = md5(concatBytes(pbePasswordBytes(password), LEGACY_PBE_SALT));
  for (let i = 1; i < LEGACY_PBE_ITERATIONS; i++) digest = md5(digest);
  const decrypted = desCbcDecrypt(data, digest.subarray(0, 8), digest.subarray(8, 16));
  if (!decrypted) return null;
  const plain = pkcsUnpad(decrypted, 8);
  return plain ? decodeUtf8(plain) : null;
}

function v3HexDecrypt(value: string): string | null {
  const trimmed = value.trim();
  if (!/^05[0-9a-fA-F]+$/.test(trimmed) || trimmed.length % 2 !== 0) return null;
  const bytes = hexToBytes(trimmed);
  if (!bytes || bytes[0] !== 0x05 || bytes.length < 10) return null;
  const key = bytes.subarray(1, 9);
  const cipher = bytes.subarray(9);
  const decrypted = desCbcDecrypt(cipher, key, new Uint8Array(8));
  if (!decrypted) return null;
  const plain = pkcsUnpad(decrypted, 8);
  return plain ? decodeUtf8(plain) : null;
}

// ── Public API ─────────────────────────────────────────────────────────────

/** Old v3 exports embed a random DES key in the ciphertext and need no password. */
export function decryptSelfContainedSecret(value: string): string | null {
  if (!value) return "";
  return v3HexDecrypt(value);
}

/**
 * Try every SQL Developer secret format (newest first) with `key`.
 * Returns `null` when no format produced valid UTF-8 / padding.
 */
export async function decryptSqlDevSecret(value: string, key: string, propertyName: string): Promise<string | null> {
  const trimmed = value.trim();
  if (trimmed === "") return "";
  if (key === "") return null;

  if (trimmed.startsWith("v2$")) {
    const parts = trimmed.split("$");
    if (parts.length !== 5 || parts[0] !== "v2") return null;
    const iterations = Number(parts[1]);
    if (!Number.isInteger(iterations) || iterations <= 0) return null;
    const salt = base64ToBytes(parts[2]);
    const iv = base64ToBytes(parts[3]);
    const cipher = base64ToBytes(parts[4]);
    if (!salt || !iv || !cipher || salt.length !== 16 || iv.length !== 12 || cipher.length === 0) return null;
    const derived = await pbkdf2(key, salt, iterations);
    const plain = await aesGcmDecrypt(cipher, derived, iv, utf8(propertyName));
    return plain ? decodeUtf8(plain) : null;
  }

  const data = base64ToBytes(trimmed);
  if (!data) return null;

  // Legacy AES-GCM bridge format (12-byte IV prefix).
  if (data.length > 12) {
    const derived = await pbkdf2(key, LEGACY_AES_SALT, LEGACY_AES_ITERATIONS);
    const plain = await aesGcmDecrypt(data.subarray(12), derived, data.subarray(0, 12), utf8(propertyName));
    const text = plain ? decodeUtf8(plain) : null;
    if (text !== null) return text;
  }

  // SQL Developer 19.2 AES-CBC format (16-byte IV prefix).
  if (data.length > 16) {
    const derived = await pbkdf2(key, LEGACY_AES_SALT, LEGACY_AES_ITERATIONS);
    const plain = await aesCbcDecrypt(data.subarray(16), derived, data.subarray(0, 16));
    const text = plain ? decodeUtf8(plain) : null;
    if (text !== null) return text;
  }

  // SQL Developer 4 … 19.1 export-key format.
  return pbeMd5DesDecrypt(data, key);
}

/**
 * Encrypt a secret using the SQL Developer 19.2 AES-CBC format.
 * We deliberately write this (instead of the newer `v2$…` GCM format) because
 * every SQL Developer/SQLcl from 19.2 to current can read it, while older
 * 19.2–24 releases cannot read `v2$…`.
 */
export async function encryptSqlDevSecret(plaintext: string, key: string): Promise<string> {
  if (key === "") throw new Error("Encryption key is required");
  const derived = await pbkdf2(key, LEGACY_AES_SALT, LEGACY_AES_ITERATIONS);
  const iv = randomBytes(16);
  const cipher = await aesCbcEncrypt(utf8(plaintext), derived, iv);
  return bytesToBase64(concatBytes(iv, cipher));
}

/** The encrypted marker SQL Developer stores in `ExportKeyChecksum`. */
export async function buildExportChecksum(key: string): Promise<string> {
  return encryptSqlDevSecret(CHECKSUM_PLAINTEXT, key);
}

/** Verify `ExportKeyChecksum`; returns `null` when the property is absent. */
export async function verifyExportChecksum(checksum: string, key: string): Promise<boolean | null> {
  if (!checksum.trim()) return null;
  const plain = await decryptSqlDevSecret(checksum, key, "ExportKeyChecksum");
  return plain === CHECKSUM_PLAINTEXT;
}

export { CHECKSUM_PLAINTEXT };
