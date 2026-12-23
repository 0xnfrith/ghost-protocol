// The agent's own file storage, for a hosted agent whose order service gives it (its config's `storage: true`): two tools of the profile tool's MCP server (profiletool.mjs serve), each with a skill
// that the same server serves (storageskills.mjs). Every call is the agent's own: a NIP-98 request signed by its key to the order service's POST /v1/machine/storage, which keeps the files under the
// agent's own key and never its owner's, and holds the limits (a file's size, the total, the count).
//
//   uploadStorage {path, share?, shareDays?}
//     path       a file in /data/work or one of the owner's folders under /host, checked as profile_update checks a picture (every link followed, a hard link refused); its name is the file's own
//     share      true to also make a share link of it at once (share links: below)
//     shareDays  how long that link lasts, in days (the order service's default when none is given)
//     It asks the order service for a link (put), sends the bytes there with the size and the type the link was signed for, and says it is done (done): the service checks the object's size.
//     A share link that cannot be made after the file is stored does not fail the call: the answer still gives the file's id, with shareError, so the file is never stored twice.
//
//   downloadStorage {action, id?, to?, days?}
//     save      {id, to?}    the file back, into `to` (a folder, one that is there or a path ending in /, or a file's path in /data/work; /data/work/media/storage by default), never over a file that is there; its size is checked
//     list      {}           the files, newest first, with their ids, sizes, open share links' ends, and what is used of the limits
//     share     {id, days?}  a share link: an address anyone who holds it can open, that ends after `days` and that unshare turns off
//     unshare   {id}         every open share link of the file, off at once
//     delete    {id, confirm} the file and its share links, gone for good; confirm must be true (the owner said to delete it)
//
// The order service's answers are read under a cap (1 MiB: a listing of every file); the PUT sends the bytes with the type its link signed, and fetch sends their length, which it signed too; a link is never followed to another address than the one it names; no key, link or token is written to a log.
import { closeSync, existsSync, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, readSync, realpathSync, renameSync, rmSync, statSync, writeSync } from "node:fs";
import { basename, dirname, extname, join } from "node:path";
import { GpError } from "./out.mjs";
import { L, ROOT } from "./layout.mjs";
import { readJson } from "./files.mjs";
import { hostMounts } from "./folders.mjs";
import { agentSigner, hasAgent } from "./signer.mjs";

export const ROUTE = "/v1/machine/storage";
export const ACTIONS = ["save", "list", "share", "unshare", "delete"];
export const SAVE_DIR = join(ROOT, "media", "storage");
const ID = /^[0-9a-f]{32}$/;

export const UPLOAD = Object.freeze({
  name: "uploadStorage",
  description:
    "Put a file into your own storage, and optionally share it by a link that ends and that you can turn off. Read this tool's skill first (the resource skill://storage/uploadStorage of this server). path is a file in /data/work or in one of your owner's shared folders under /host. " +
    "Returns the file's id: keep it, downloadStorage takes it. If share was asked and the link could not be made, the file is still stored: the answer gives its id and shareError, and downloadStorage share makes the link. After any error, list your files with downloadStorage before you upload again.",
  inputSchema: {
    type: "object",
    properties: {
      path: { type: "string", description: "The file to store: its full path." },
      share: { type: "boolean", description: "true to also make a share link of the file at once." },
      shareDays: { type: "integer", minimum: 1, description: "How long the share link lasts, in days. With none, the order service's default." },
    },
    required: ["path"],
    additionalProperties: false,
  },
});

export const DOWNLOAD = Object.freeze({
  name: "downloadStorage",
  description:
    "Your own storage, five actions: save a stored file back to /data/work, list your files, share (make a new share link of one; older links stay open until they end), unshare (turn all of its share links off), or delete it for good with its links (only with confirm: true, after your owner said to). Read this tool's skill first (the resource skill://storage/downloadStorage of this server).",
  inputSchema: {
    type: "object",
    properties: {
      action: { type: "string", enum: ACTIONS, description: "save, list, share, unshare or delete." },
      id: { type: "string", description: "The file's id (32 lower-case hex characters), as uploadStorage or list gave it. Every action but list needs it." },
      to: { type: "string", description: "save only: a folder or a file's full path in /data/work to save into. With none, /data/work/media/storage." },
      days: { type: "integer", minimum: 1, description: "share only: how long the link lasts, in days. With none, the order service's default." },
      confirm: { type: "boolean", description: "delete only, and required there: true, once your owner said to delete this file." },
    },
    required: ["action"],
    additionalProperties: false,
  },
});

export const TOOLS = [UPLOAD, DOWNLOAD];

// The words for each refusal of the order service, by its status and code: never anything the service wrote.
function refused(status, code) {
  if (status === 401) return "the order service did not recognise this agent (its key, or a machine that is not running)";
  if (status === 403) return "this agent has no storage: its product does not include it";
  if (status === 404) return "no file of yours has that id: list your files to see their ids";
  if (status === 409 && code === "over_limit") return "that is over your storage's limits (a file's size, the total, or the number of files): list your files to see what is used, and delete what is no longer needed";
  if (status === 409) return "the file is not stored yet: its upload did not finish, so upload it again";
  if (status === 413) return "the request was too large";
  if (status === 400) return "the order service refused the request's form";
  return `the order service could not do it now (it answered ${status}): try again later`;
}

/** Whether this agent has storage: a booted hosted agent whose last config said `storage: true`. */
export function hasStorage() {
  const h = readJson(L.hosted);
  return h.storage === true && /^[0-9a-f]{64}$/.test(h.agent_pubkey ?? "") && typeof h.order_url === "string" && hasAgent();
}

/** One call of the storage route, signed by the agent; returns the answer's body, or throws GpError("storage") with plain words. */
export async function call(body, { fetchImpl = fetch } = {}) {
  const { booted, nip98, request } = await import("./hosted.mjs");
  const h = booted();
  if (!h || !hasAgent()) throw new GpError("storage", "storage is for a hosted agent: this one was not started by an order service");
  const text = JSON.stringify(body);
  const res = await request(h.order_url, "POST", ROUTE, { body: text, authorization: await nip98(await agentSigner(), h.order_url, "POST", ROUTE, text), fetchImpl, max: 1024 * 1024 });
  if (res.status !== 200 || res.body?.ok !== true) throw new GpError("storage", refused(res.status, res.body?.error));
  return res.body;
}

const inside = (p, dir) => p === dir || p.startsWith(`${dir.replace(/\/$/, "")}/`);
const mountsNow = () => {
  try {
    return hostMounts(readFileSync("/proc/self/mountinfo", "utf8"));
  } catch {
    return new Set();
  }
};

/** The file to upload, opened and checked: {fd, real, size, name}. The caller closes fd. Throws GpError("storage") with the reason. */
export function openUpload(path, { root = ROOT, mounts = mountsNow() } = {}) {
  if (typeof path !== "string" || !path.startsWith("/")) throw new GpError("storage", "path must be a full path");
  let real;
  try {
    real = realpathSync(path);
  } catch {
    throw new GpError("storage", `${path} cannot be read`);
  }
  const rootReal = existsSync(root) ? realpathSync(root) : root;
  if (!inside(real, rootReal) && ![...mounts].some((m) => inside(real, m))) throw new GpError("storage", `${path} is outside the folders a file can come from: ${root}, and your owner's shared folders`);
  const fd = openSync(real, "r");
  try {
    const st = fstatSync(fd);
    const before = statSync(real);
    if (!st.isFile()) throw new GpError("storage", `${path} is not a file`);
    if (st.ino !== before.ino || st.dev !== before.dev || lstatSync(real).isSymbolicLink()) throw new GpError("storage", `${path} changed while it was read`);
    if (st.nlink > 1) throw new GpError("storage", `${path} has more than one name (a hard link): copy it and use the copy`);
    return { fd, real, size: st.size, name: basename(real) };
  } catch (err) {
    closeSync(fd);
    throw err;
  }
}

// A file's type from its name, for the few kinds people share most; anything else is sent as bytes.
const TYPES = { ".pdf": "application/pdf", ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".gif": "image/gif", ".webp": "image/webp", ".svg": "image/svg+xml", ".mp4": "video/mp4", ".mov": "video/quicktime", ".webm": "video/webm", ".mp3": "audio/mpeg", ".wav": "audio/wav", ".m4a": "audio/mp4", ".txt": "text/plain", ".md": "text/markdown", ".csv": "text/csv", ".json": "application/json", ".html": "text/html", ".zip": "application/zip", ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document", ".xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", ".pptx": "application/vnd.openxmlformats-officedocument.presentationml.presentation" };
export const typeOf = (name) => TYPES[extname(name).toLowerCase()] ?? "application/octet-stream";

// A presigned link of R2's, as the order service gave it: https, and the host the service named; never followed elsewhere.
function linkUrl(link, method) {
  let u;
  try {
    u = new URL(link?.url);
  } catch {
    throw new GpError("storage", "the order service gave no link");
  }
  if (u.protocol !== "https:" || link.method !== method) throw new GpError("storage", "the order service gave a link of another kind");
  return u;
}

const shownFile = (f) => ({ id: f.id, name: f.name, size: f.size, contentType: f.contentType, state: f.state, ...(Array.isArray(f.shares) ? { openShareLinks: f.shares.map((s) => ({ endsAt: new Date(s.expiresAt).toISOString() })) } : {}) });
const shownShare = (s) => ({ url: s.url, endsAt: new Date(s.expiresAt).toISOString() });

/** uploadStorage. */
export async function upload(input, { fetchImpl = fetch, fileOpts } = {}) {
  const keys = Object.keys(input ?? {});
  if (keys.some((k) => !(k in UPLOAD.inputSchema.properties))) throw new GpError("usage", "uploadStorage takes path, share and shareDays only");
  if (input.share !== undefined && typeof input.share !== "boolean") throw new GpError("usage", "share is true or false");
  if (input.shareDays !== undefined && (!Number.isInteger(input.shareDays) || input.shareDays < 1)) throw new GpError("usage", "shareDays is a whole number of days, 1 or more");
  if (input.shareDays !== undefined && input.share !== true) throw new GpError("usage", "shareDays is for share: true");
  const file = openUpload(input.path, fileOpts);
  let bytes;
  let put;
  try {
    const contentType = typeOf(file.name);
    put = await call({ op: "put", name: file.name, size: file.size, contentType }, { fetchImpl });
    if (put.link?.headers?.["content-length"] !== String(file.size)) throw new GpError("storage", "the order service gave a link for another size");
    // The service took the size, which its limits allow: read that many bytes, and the file must still be that size.
    bytes = Buffer.alloc(file.size);
    let got = 0;
    while (got < file.size) {
      const n = readSync(file.fd, bytes, got, file.size - got, got);
      if (n === 0) break;
      got += n;
    }
    if (got !== file.size || fstatSync(file.fd).size !== file.size) throw new GpError("storage", `${input.path} changed while it was read`);
  } finally {
    closeSync(file.fd);
  }
  const url = linkUrl(put.link, "PUT");
  const headers = put.link.headers ?? {};
  let res;
  try {
    res = await fetchImpl(url, { method: "PUT", headers: { "content-type": headers["content-type"] }, body: bytes, redirect: "error", signal: AbortSignal.timeout(Math.max(60_000, Math.ceil(file.size / 100_000) * 1000)) });
  } catch {
    throw new GpError("storage", "the upload did not reach the storage: try again");
  }
  await res.body?.cancel?.().catch(() => undefined);
  if (res.status !== 200) throw new GpError("storage", `the storage refused the upload (${res.status}): try again`);
  const done = await call({ op: "done", id: put.file.id }, { fetchImpl });
  const out = { file: shownFile(done.file) };
  if (input.share === true) {
    // The file is stored and counts against the limits: a share that fails now is said, never a lost id.
    try {
      out.share = shownShare((await call({ op: "share", id: put.file.id, ...(input.shareDays ? { days: input.shareDays } : {}) }, { fetchImpl })).share);
    } catch (err) {
      if (!(err instanceof GpError)) throw err;
      out.shareError = `the file is stored, but its share link was not made (${err.message}): make it with downloadStorage, action share, id ${put.file.id}`;
    }
  }
  return out;
}

// Where a saved file goes: `to` is a folder (that is there) or a file's path in /data/work; a name that is taken gets " (1)", " (2)", ... before its extension.
export function saveTarget(to, name, { root = ROOT } = {}) {
  const rootReal = existsSync(root) ? realpathSync(root) : root;
  let dir;
  let file;
  if (to === undefined) {
    dir = join(rootReal, "media", "storage");
    file = name;
  } else {
    if (typeof to !== "string" || !to.startsWith("/")) throw new GpError("usage", "to must be a full path");
    const isDir = to.endsWith("/") || (existsSync(to) && statSync(to).isDirectory());
    dir = isDir ? to : dirname(to);
    file = isDir ? name : basename(to);
  }
  // Checked before any folder is made: the nearest folder that is there, every link followed, must be in the work folder.
  let there = dir;
  while (!existsSync(there) && dirname(there) !== there) there = dirname(there);
  if (!inside(realpathSync(there), rootReal)) throw new GpError("storage", `a file is saved in ${root} only`);
  mkdirSync(dir, { recursive: true });
  const dirReal = realpathSync(dir);
  if (!inside(dirReal, rootReal)) throw new GpError("storage", `a file is saved in ${root} only`);
  const ext = extname(file);
  const stem = file.slice(0, file.length - ext.length);
  for (let n = 0; n < 1000; n++) {
    const candidate = join(dirReal, n === 0 ? file : `${stem} (${n})${ext}`);
    if (!existsSync(candidate)) return candidate;
  }
  throw new GpError("storage", `${dirReal} has too many files called ${file}`);
}

/** downloadStorage. */
export async function download(input, { fetchImpl = fetch, root = ROOT } = {}) {
  const keys = Object.keys(input ?? {});
  if (keys.some((k) => !(k in DOWNLOAD.inputSchema.properties))) throw new GpError("usage", "downloadStorage takes action, id, to, days and confirm only");
  const { action, id, to, days, confirm } = input ?? {};
  if (!ACTIONS.includes(action)) throw new GpError("usage", `action is one of ${ACTIONS.join(", ")}`);
  if (action === "list") {
    if (id !== undefined || to !== undefined || days !== undefined || confirm !== undefined) throw new GpError("usage", "list takes no other field");
    const r = await call({ op: "list" }, { fetchImpl });
    return { files: r.files.map(shownFile), used: r.used, limits: r.limits };
  }
  if (typeof id !== "string" || !ID.test(id)) throw new GpError("usage", "id is a file's id: 32 lower-case hex characters, as uploadStorage or list gave it");
  if (to !== undefined && action !== "save") throw new GpError("usage", "to is for save only");
  if (days !== undefined && action !== "share") throw new GpError("usage", "days is for share only");
  if (confirm !== undefined && action !== "delete") throw new GpError("usage", "confirm is for delete only");
  if (action === "delete" && confirm !== true) {
    throw new GpError("usage", "delete removes the file and every share link of it for good: ask your owner first, then call it again with confirm: true");
  }
  if (action === "share") {
    if (days !== undefined && (!Number.isInteger(days) || days < 1)) throw new GpError("usage", "days is a whole number, 1 or more");
    const r = await call({ op: "share", id, ...(days !== undefined ? { days } : {}) }, { fetchImpl });
    return { file: shownFile(r.file), share: shownShare(r.share) };
  }
  if (action === "unshare") return { id, linksTurnedOff: (await call({ op: "unshare", id }, { fetchImpl })).revoked };
  if (action === "delete") return { deleted: (await call({ op: "delete", id }, { fetchImpl })).deleted };
  // save
  const r = await call({ op: "get", id }, { fetchImpl });
  const url = linkUrl(r.link, "GET");
  const target = saveTarget(to, r.file.name, { root });
  let res;
  try {
    res = await fetchImpl(url, { method: "GET", redirect: "error", signal: AbortSignal.timeout(Math.max(60_000, Math.ceil(r.file.size / 100_000) * 1000)) });
  } catch {
    throw new GpError("storage", "the storage did not answer: try again");
  }
  if (res.status !== 200) {
    await res.body?.cancel?.().catch(() => undefined);
    throw new GpError("storage", `the storage did not give the file (${res.status}): try again`);
  }
  // Written to a file beside the target and renamed into place once whole and of the file's size, so a failed save leaves nothing.
  const part = `${target}.part-${process.pid}`;
  const fd = openSync(part, "wx", 0o644);
  let n = 0;
  try {
    for await (const chunk of res.body ?? []) {
      n += chunk.length;
      if (n > r.file.size) throw new GpError("storage", "the storage sent more than the file's size");
      writeSync(fd, chunk);
    }
  } catch (err) {
    closeSync(fd);
    rmSync(part, { force: true });
    throw err instanceof GpError ? err : new GpError("storage", "the download stopped: try again");
  }
  closeSync(fd);
  if (n !== r.file.size) {
    rmSync(part, { force: true });
    throw new GpError("storage", "the file came back short: try again");
  }
  renameSync(part, target);
  return { file: shownFile(r.file), savedTo: target };
}

/** One tool call, by name: the text of the answer, or an error's plain words. */
export async function runTool(name, args, opts) {
  try {
    const out = name === UPLOAD.name ? await upload(args ?? {}, opts) : name === DOWNLOAD.name ? await download(args ?? {}, opts) : null;
    if (out === null) return { isError: true, content: [{ type: "text", text: `no tool ${name}` }] };
    return { content: [{ type: "text", text: JSON.stringify(out, null, 2) }] };
  } catch (err) {
    return { isError: true, content: [{ type: "text", text: err instanceof GpError ? err.message : `${name} did not finish: ${err?.message ?? err}` }] };
  }
}
