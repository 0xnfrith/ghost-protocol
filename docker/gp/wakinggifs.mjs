// gp hosted gifs: a hosted agent puts its two waking gifs on its own relay, once. While a sleeping hosted box wakes, the order service has
// the agent answer its owner at once with "GHOST PROTOCOL COMING ONLINE", and links the gif only when the relay already holds it (read by
// its sha256). This is what puts them there: the agent's own media on its own relay, uploaded with its own key, as profile_update does a
// picture (Blossom BUD-02, kind 24242).
//
//   - It reads only the two files shipped in the image (GIF_PINS, in waking/ beside this file), and sends one only when its bytes have the
//     sha256 pinned for it in the image's install/pins.env. No path, address or name comes from the config, the relay or the caller: the relay's address is only where they go.
//   - It asks the relay first (HEAD <relay>/media/<sha256>.gif) and uploads only a gif that is not there, and keeps what it found
//     (.gp/waking-gifs.json, per relay), so a later start asks nothing.
//   - It never fails the agent's start: the entrypoint runs it in the background, it ends after GIF_TIMEOUT_MS whatever happens, and a
//     failure is said in one line and tried again at the next start.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { readJson, writeJson } from "./files.mjs";
import { L } from "./layout.mjs";
import { GP_ROOT } from "./paths.mjs";

/** The two gifs, by their file name in waking/, and the key of install/pins.env that pins each one's sha256 (the hashes the order service links). */
export const GIF_PINS = Object.freeze({ "coming-online.gif": "WAKING_GIF_SHA256_COMING_ONLINE", "online.gif": "WAKING_GIF_SHA256_ONLINE" });
/** The image's own pins file: GHOST Protocol's checkout, never a path from the config, the relay or the caller. */
export const PINS_FILE = join(GP_ROOT, "install", "pins.env");
/** `{ name: sha256 }` for the two gifs, read from the pins file; throws when a pin is missing or not 64 lower-case hex. */
export function gifPins(file = PINS_FILE) {
  const values = new Map();
  for (const line of readFileSync(file, "utf8").split("\n")) {
    const m = /^([A-Z0-9_]+)="([^"]*)"$/.exec(line.trim());
    if (m) values.set(m[1], m[2]);
  }
  const out = {};
  for (const [name, key] of Object.entries(GIF_PINS)) {
    const v = values.get(key);
    if (!/^[0-9a-f]{64}$/.test(v ?? "")) throw new Error(`no pin ${key}`);
    out[name] = v;
  }
  return Object.freeze(out);
}
export const GIF_DIR = join(dirname(fileURLToPath(import.meta.url)), "waking");
/** How long one call to the relay may take. */
export const GIF_TIMEOUT_MS = 15_000;

const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");

/**
 * Puts both gifs on the agent's relay when they are not there yet. Never throws: answers `{ result, gifs }`, where result is `done`
 * (both are there now), `skipped` (nothing to do: no hosted key, or both were there at an earlier start) or `failed: <why>`.
 */
export async function uploadWakingGifs({ fetchImpl = fetch, dir = GIF_DIR, identity, now = () => Date.now() } = {}) {
  let id;
  try {
    id = await (identity ?? (await import("./profiletool.mjs")).identity)();
  } catch (err) {
    return { result: `skipped: ${err?.code ?? "no identity"}` };
  }
  let GIFS;
  try {
    GIFS = gifPins();
  } catch (err) {
    return { result: `failed: ${err?.message ?? err}` };
  }
  const kept = readJson(L.wakingGifs, {});
  if (kept.relay === id.base && Object.values(GIFS).every((h) => (kept.there ?? []).includes(h))) return { result: "skipped" };
  const there = [];
  try {
    const { finalizeEvent } = await import("nostr-tools/pure");
    for (const [name, pinned] of Object.entries(GIFS)) {
      const bytes = readFileSync(join(dir, name));
      if (sha256(bytes) !== pinned) throw new Error(`${name} is not the pinned file`);
      const at = `${id.base}/media/${pinned}.gif`;
      const head = await fetchImpl(at, { method: "HEAD", redirect: "error", signal: AbortSignal.timeout(GIF_TIMEOUT_MS) });
      if (head.status !== 200) {
        const s = Math.floor(now() / 1000);
        const auth = finalizeEvent({ kind: 24242, created_at: s, content: "Upload file", tags: [["t", "upload"], ["x", pinned], ["expiration", String(s + 60)], ["server", new URL(id.base).host]] }, id.secret);
        const res = await fetchImpl(`${id.base}/upload`, {
          method: "PUT",
          headers: { authorization: `Nostr ${Buffer.from(JSON.stringify(auth)).toString("base64url")}`, "content-type": "image/gif", "x-sha-256": pinned, ...(id.tagText ? { "x-auth-tag": id.tagText } : {}) },
          body: bytes,
          redirect: "error",
          signal: AbortSignal.timeout(GIF_TIMEOUT_MS),
        });
        if (!res.ok) throw new Error(`the relay refused ${name} (${res.status})`);
      }
      there.push(pinned);
    }
  } catch (err) {
    if (there.length > 0) writeJson(L.wakingGifs, { relay: id.base, there });
    return { result: `failed: ${err?.message ?? err}`, gifs: there.length };
  }
  writeJson(L.wakingGifs, { relay: id.base, there });
  return { result: "done", gifs: there.length };
}
