// age.mjs: the age file format (age-encryption.org/v1) for one X25519 recipient, with Node's own crypto and nothing else,
// so a backup is encrypted on the machine before it leaves it, to a public key whose other half is never on the machine.
// The output is a plain age file: `age -d -i <identity>` opens it, and this module opens what `age -r <recipient>` made.
//
//   encryptStream(recipient)  a Transform: plaintext in, an age file out (age1... recipient)
//   decryptStream(identity)   a Transform: an age file in, plaintext out (AGE-SECRET-KEY-1... identity)
//   parseRecipient, parseIdentity, recipientOf, newIdentity   the Bech32 keys
//
// The format (https://age-encryption.org/v1): a header of one X25519 stanza that wraps a random 16-byte file key, its
// HMAC-SHA256, a 16-byte nonce, then the payload in chunks of 64 KiB, each ChaCha20-Poly1305 under a key made from the
// file key and the nonce, the last chunk flagged. A secret never goes into an error message.
import { Transform } from "node:stream";
import { createCipheriv, createDecipheriv, createHmac, createPublicKey, createPrivateKey, diffieHellman, generateKeyPairSync, hkdfSync, randomBytes, timingSafeEqual } from "node:crypto";

const INTRO = "age-encryption.org/v1";
const X25519_INFO = "age-encryption.org/v1/X25519";
const CHUNK = 64 * 1024;
const TAG = 16;

export class AgeError extends Error {}

// --- Bech32 (BIP 173), as age uses it: no length limit ---
const CHARSET = "qpzry9x8gf2tvdw0s3jn54khce6mua7l";
function polymod(values) {
  const G = [0x3b6a57b2, 0x26508e6d, 0x1ea119fa, 0x3d4233dd, 0x2a1462b3];
  let chk = 1;
  for (const v of values) {
    const b = chk >>> 25;
    chk = ((chk & 0x1ffffff) << 5) ^ v;
    for (let i = 0; i < 5; i++) if ((b >>> i) & 1) chk ^= G[i];
  }
  return chk >>> 0;
}
const hrpExpand = (hrp) => [...[...hrp].map((c) => c.charCodeAt(0) >> 5), 0, ...[...hrp].map((c) => c.charCodeAt(0) & 31)];
function convert(data, from, to, pad) {
  let acc = 0, bits = 0;
  const out = [];
  const max = (1 << to) - 1;
  for (const v of data) {
    acc = (acc << from) | v;
    bits += from;
    while (bits >= to) { bits -= to; out.push((acc >> bits) & max); }
  }
  if (pad) { if (bits > 0) out.push((acc << (to - bits)) & max); }
  else if (bits >= from || ((acc << (to - bits)) & max)) throw new AgeError("bad Bech32 padding");
  return out;
}
export function bech32Encode(hrp, bytes) {
  const data = convert(bytes, 8, 5, true);
  const mod = polymod([...hrpExpand(hrp), ...data, 0, 0, 0, 0, 0, 0]) ^ 1;
  const check = [0, 1, 2, 3, 4, 5].map((i) => (mod >> (5 * (5 - i))) & 31);
  return hrp + "1" + [...data, ...check].map((d) => CHARSET[d]).join("");
}
export function bech32Decode(s) {
  if (typeof s !== "string" || (s !== s.toLowerCase() && s !== s.toUpperCase())) throw new AgeError("not a Bech32 string");
  s = s.toLowerCase();
  const at = s.lastIndexOf("1");
  if (at < 1 || at + 7 > s.length) throw new AgeError("not a Bech32 string");
  const hrp = s.slice(0, at);
  const data = [...s.slice(at + 1)].map((c) => CHARSET.indexOf(c));
  if (data.some((d) => d < 0) || polymod([...hrpExpand(hrp), ...data]) !== 1) throw new AgeError("not a Bech32 string");
  return { hrp, bytes: Buffer.from(convert(data.slice(0, -6), 5, 8, false)) };
}

// --- keys ---
const b64url = (b) => Buffer.from(b).toString("base64url");
const pubKey = (raw) => createPublicKey({ key: { kty: "OKP", crv: "X25519", x: b64url(raw) }, format: "jwk" });
const privKey = (raw) => createPrivateKey({ key: { kty: "OKP", crv: "X25519", d: b64url(raw), x: b64url(publicOf(raw)) }, format: "jwk" });
function publicOf(secretRaw) {
  // The public key of a raw X25519 secret: a Diffie-Hellman with the base point 9.
  const base = Buffer.alloc(32);
  base[0] = 9;
  const k = createPrivateKey({ key: Buffer.concat([Buffer.from("302e020100300506032b656e04220420", "hex"), secretRaw]), format: "der", type: "pkcs8" });
  return diffieHellman({ privateKey: k, publicKey: pubKey(base) });
}

export function parseRecipient(s) {
  let d;
  try { d = bech32Decode(s); } catch { throw new AgeError("the recipient is not an age X25519 recipient (age1...)"); }
  if (d.hrp !== "age" || d.bytes.length !== 32) throw new AgeError("the recipient is not an age X25519 recipient (age1...)");
  return d.bytes;
}
export function parseIdentity(s) {
  let d;
  try { d = bech32Decode(String(s).trim()); } catch { throw new AgeError("the identity is not an age X25519 identity"); }
  if (d.hrp !== "age-secret-key-" || d.bytes.length !== 32) throw new AgeError("the identity is not an age X25519 identity");
  return d.bytes;
}
export const recipientOf = (identity) => bech32Encode("age", publicOf(parseIdentity(identity)));
export function newIdentity() {
  const { privateKey } = generateKeyPairSync("x25519");
  return bech32Encode("age-secret-key-", Buffer.from(privateKey.export({ format: "jwk" }).d, "base64url")).toUpperCase();
}

// --- primitives ---
const hkdf = (ikm, salt, info) => Buffer.from(hkdfSync("sha256", ikm, salt, info, 32));
const b64 = (b) => Buffer.from(b).toString("base64").replace(/=+$/, "");
const unb64 = (s) => {
  if (!/^[A-Za-z0-9+/]*$/.test(s) || s.length % 4 === 1) throw new AgeError("the header is not canonical base64");
  const b = Buffer.from(s, "base64");
  if (b64(b) !== s) throw new AgeError("the header is not canonical base64");
  return b;
};
function seal(key, nonce, plain) {
  const c = createCipheriv("chacha20-poly1305", key, nonce, { authTagLength: TAG });
  return Buffer.concat([c.update(plain), c.final(), c.getAuthTag()]);
}
function open(key, nonce, sealed) {
  if (sealed.length < TAG) throw new AgeError("the file is cut short");
  const d = createDecipheriv("chacha20-poly1305", key, nonce, { authTagLength: TAG });
  d.setAuthTag(sealed.subarray(sealed.length - TAG));
  try { return Buffer.concat([d.update(sealed.subarray(0, sealed.length - TAG)), d.final()]); }
  catch { throw new AgeError("the file was changed, or is not for this identity"); }
}
const chunkNonce = (n, last) => {
  const b = Buffer.alloc(12);
  b.writeBigUInt64BE(BigInt(n), 3);
  b[11] = last ? 1 : 0;
  return b;
};
const ZERO12 = Buffer.alloc(12);

// --- encrypt ---
export function encryptStream(recipient) {
  const R = parseRecipient(recipient);
  const fileKey = randomBytes(16);
  const eph = generateKeyPairSync("x25519");
  const E = Buffer.from(eph.publicKey.export({ format: "jwk" }).x, "base64url");
  const shared = diffieHellman({ privateKey: eph.privateKey, publicKey: pubKey(R) });
  const wrapKey = hkdf(shared, Buffer.concat([E, R]), X25519_INFO);
  const body = seal(wrapKey, ZERO12, fileKey);
  const head = `${INTRO}\n-> X25519 ${b64(E)}\n${b64(body)}\n---`;
  const mac = createHmac("sha256", hkdf(fileKey, Buffer.alloc(0), "header")).update(head).digest();
  const nonce = randomBytes(16);
  const key = hkdf(fileKey, nonce, "payload");
  let pending = Buffer.alloc(0);
  let n = 0;
  let started = false;
  const start = (t) => { if (!started) { t.push(Buffer.concat([Buffer.from(`${head} ${b64(mac)}\n`), nonce])); started = true; } };
  return new Transform({
    transform(chunk, _enc, cb) {
      start(this);
      pending = Buffer.concat([pending, chunk]);
      // Keep at least one byte back: the last chunk is only known at the end.
      while (pending.length > CHUNK) {
        this.push(seal(key, chunkNonce(n++, false), pending.subarray(0, CHUNK)));
        pending = pending.subarray(CHUNK);
      }
      cb();
    },
    flush(cb) {
      start(this);
      this.push(seal(key, chunkNonce(n++, true), pending));
      cb();
    },
  });
}

// --- decrypt ---
export function decryptStream(identity) {
  const s = parseIdentity(identity);
  const S = publicOf(s);
  const priv = privKey(s);
  let buf = Buffer.alloc(0);
  let key = null;
  let n = 0;
  let done = false;
  const header = (t) => {
    // The header ends at the line that starts "--- "; then 16 bytes of nonce.
    const text = buf.toString("latin1");
    const end = text.indexOf("\n---");
    if (end < 0) { if (buf.length > 16 * 1024) throw new AgeError("the header is too long"); return false; }
    const macEnd = text.indexOf("\n", end + 4);
    if (macEnd < 0 || buf.length < macEnd + 1 + 16) return false;
    const lines = text.slice(0, end).split("\n");
    if (lines[0] !== INTRO) throw new AgeError("it is not an age v1 file");
    let fileKey = null;
    for (let i = 1; i < lines.length; i++) {
      if (!lines[i].startsWith("-> ")) throw new AgeError("the header is malformed");
      const args = lines[i].slice(3).split(" ");
      const bodyLines = [];
      while (i + 1 < lines.length && !lines[i + 1].startsWith("-> ")) bodyLines.push(lines[++i]);
      if (args[0] !== "X25519" || args.length !== 2 || fileKey) continue;
      const E = unb64(args[1]);
      if (E.length !== 32) throw new AgeError("the header is malformed");
      const shared = diffieHellman({ privateKey: priv, publicKey: pubKey(E) });
      const wrapKey = hkdf(shared, Buffer.concat([E, S]), X25519_INFO);
      try { fileKey = open(wrapKey, ZERO12, unb64(bodyLines.join(""))); } catch { /* another recipient's stanza */ }
    }
    if (!fileKey || fileKey.length !== 16) throw new AgeError("the file is not for this identity");
    const head = text.slice(0, end + 4);
    const mac = unb64(text.slice(end + 5, macEnd));
    const want = createHmac("sha256", hkdf(fileKey, Buffer.alloc(0), "header")).update(head, "latin1").digest();
    if (mac.length !== 32 || !timingSafeEqual(mac, want)) throw new AgeError("the header was changed");
    const nonce = buf.subarray(macEnd + 1, macEnd + 17);
    key = hkdf(fileKey, nonce, "payload");
    buf = buf.subarray(macEnd + 17);
    return true;
  };
  return new Transform({
    transform(chunk, _enc, cb) {
      try {
        if (done) throw new AgeError("there are bytes after the last chunk");
        buf = Buffer.concat([buf, chunk]);
        if (!key && !header(this)) return cb();
        // A full sealed chunk that is not the last has more bytes after it.
        while (buf.length > CHUNK + TAG) {
          this.push(open(key, chunkNonce(n++, false), buf.subarray(0, CHUNK + TAG)));
          buf = buf.subarray(CHUNK + TAG);
        }
        cb();
      } catch (e) { cb(e); }
    },
    flush(cb) {
      try {
        if (!key) throw new AgeError("the file is cut short");
        const last = open(key, chunkNonce(n, true), buf);
        if (last.length === 0 && n > 0) throw new AgeError("the last chunk is empty");
        done = true;
        this.push(last);
        cb();
      } catch (e) { cb(e); }
    },
  });
}
