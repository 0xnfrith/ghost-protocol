// The files attached to a delivered message, fetched to a local folder so the agent can open them.
//
// Only the community's own media is fetched: a URL under the relay's own `/media/` (Blossom, BUD-01),
// named by the file's sha256, the way Block's buzz-mcp fetches it (media_get). The request carries a
// Blossom authorization (kind 24242, `t get`, valid for a minute) signed by the channel's signer and, when
// the agent logs in through its owner, the owner's NIP-OA tag (`x-auth-tag`), so a relay that serves media
// only to members serves the agent too. Redirects are refused, so the signature goes nowhere else. The file
// must match its sha256 and be no larger than the cap; a file is written under a temporary name and renamed
// into place, owner-only, and the same file is fetched once. The folder is kept under MEDIA_DIR_MAX_BYTES:
// after each new file, the files fetched longest ago are removed until it fits (the new one always stays).
import { createHash, randomUUID } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/** The largest attachment fetched by default, in bytes. */
export const MEDIA_MAX_BYTES = 25 * 1024 * 1024;
/** The most the media folder holds, in bytes: past it, the files fetched longest ago go first. */
export const MEDIA_DIR_MAX_BYTES = 500 * 1024 * 1024;
/** How long a message waits for its files, all of them together: every message behind it, in any room, waits too. */
export const MEDIA_TIMEOUT_MS = 20_000;
/** What a file says that was not here when the time was over, the one it cut off too: the agent can still ask for it. */
const TOO_SLOW = `not fetched: the message's files did not all come within ${MEDIA_TIMEOUT_MS / 1000} seconds; fetch it with media_get`;
const NAME = /^([0-9a-f]{64})(\.[a-z0-9]{1,8})?$/;
/** The temporary name a file is written under. One this old was left by a process that was killed while it wrote. */
const PARTIAL = /^\.[0-9a-f]{64}(\.[a-z0-9]{1,8})?\.[0-9a-f-]{36}$/;
const PARTIAL_LEFT_MS = 3600_000;

/** Why a fetch did not give a file: a short reason the agent can read. */
export class MediaError extends Error {}

/**
 * The local copy of one attachment (src/extras.mjs, attachmentsOf): `{ path, size, type }`. Throws a
 * MediaError that says why when the file is not the community's own, is larger than `maxBytes` (said by its
 * tag or found while reading), does not match its sha256, or cannot be fetched. `signal` ends the fetch: the
 * files of one message share one, so that a slow line holds the message up once and not once per file. A file
 * that is here already is given even after it.
 */
export async function fetchMedia(file, { relayHttpUrl, signer, authTag, dir, maxBytes = MEDIA_MAX_BYTES, dirMaxBytes = MEDIA_DIR_MAX_BYTES, signal = AbortSignal.timeout(MEDIA_TIMEOUT_MS), fetchImpl = globalThis.fetch, now = () => Math.floor(Date.now() / 1000) }) {
  const base = relayHttpUrl.replace(/\/+$/, "");
  const prefix = `${base}/media/`;
  if (!file.url.startsWith(prefix)) throw new MediaError("not this community's media; not fetched");
  const name = file.url.slice(prefix.length);
  const m = NAME.exec(name);
  if (!m) throw new MediaError("not this community's media; not fetched");
  if (file.size !== undefined && file.size > maxBytes) throw new MediaError(`larger than ${maxBytes} bytes; not fetched`);
  const path = join(dir, name);
  if (existsSync(path)) return { path, size: statSync(path).size, type: file.type };
  if (signal.aborted) throw new MediaError(TOO_SLOW);
  let response;
  try {
    const at = now();
    const auth = await signer.sign({ kind: 24242, created_at: at, content: "Get media", tags: [["t", "get"], ["expiration", String(at + 60)], ["server", new URL(base).host]] });
    response = await fetchImpl(`${prefix}${name}`, {
      headers: {
        authorization: `Nostr ${Buffer.from(JSON.stringify(auth)).toString("base64url")}`,
        ...(authTag ? { "x-auth-tag": JSON.stringify(authTag) } : {}),
      },
      redirect: "error",
      signal,
    });
  } catch {
    throw new MediaError(signal.aborted ? TOO_SLOW : "could not be fetched");
  }
  if (!response.ok) {
    await response.body?.cancel?.().catch(() => {});
    throw new MediaError(`could not be fetched (HTTP ${response.status})`);
  }
  const declared = Number(response.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > maxBytes) {
    await response.body?.cancel?.().catch(() => {});
    throw new MediaError(`larger than ${maxBytes} bytes; not fetched`);
  }
  const chunks = [];
  let size = 0;
  const hash = createHash("sha256");
  try {
    for await (const chunk of response.body ?? []) {
      size += chunk.length;
      if (size > maxBytes) throw new MediaError(`larger than ${maxBytes} bytes; not fetched`);
      hash.update(chunk);
      chunks.push(chunk);
    }
  } catch (err) {
    throw err instanceof MediaError ? err : new MediaError(signal.aborted ? TOO_SLOW : "could not be fetched");
  }
  if (hash.digest("hex") !== m[1]) throw new MediaError("did not match its sha256; not kept");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const partial = join(dir, `.${name}.${randomUUID()}`);
  try {
    writeFileSync(partial, Buffer.concat(chunks), { mode: 0o600 });
    chmodSync(partial, 0o600);
    renameSync(partial, path);
  } catch {
    rmSync(partial, { force: true });
    throw new MediaError("could not be saved");
  }
  pruneMedia(dir, dirMaxBytes, name);
  const type = (response.headers.get("content-type") ?? "").split(";")[0].trim().toLowerCase();
  return { path, size, type: type || file.type };
}

/** Removes the media files fetched longest ago (by modification time) until `dir` holds at most `maxTotal` bytes; never `keep`. A half-written file a killed process left goes too. */
export function pruneMedia(dir, maxTotal, keep) {
  let files;
  try {
    const names = readdirSync(dir);
    for (const n of names.filter((n) => PARTIAL.test(n))) {
      if (Date.now() - statSync(join(dir, n)).mtimeMs > PARTIAL_LEFT_MS) rmSync(join(dir, n), { force: true });
    }
    files = names
      .filter((n) => NAME.test(n))
      .map((n) => {
        const st = statSync(join(dir, n));
        return { n, size: st.size, at: st.mtimeMs };
      })
      .sort((a, b) => a.at - b.at || (a.n < b.n ? -1 : 1));
  } catch {
    return;
  }
  let total = files.reduce((t, f) => t + f.size, 0);
  for (const f of files) {
    if (total <= maxTotal) break;
    if (f.n === keep) continue;
    try {
      rmSync(join(dir, f.n), { force: true });
      total -= f.size;
    } catch {
      // the next fetch tries again
    }
  }
}
