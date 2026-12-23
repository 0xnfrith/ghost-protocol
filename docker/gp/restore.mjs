// restore.mjs: a hosted agent brought back from its backup on a new box, run by `gp hosted start` before the agent starts, when the boot answer named a
// restore run (hosted.mjs keeps it in .gp/restore.json: the run and its one-time nonce, which only this box's boot answer held).
//
//   1. A one-time age identity of this box, .gp/restore-identity (0600), kept until the run ends so a restart goes on with it. Its public half is sent once, with the
//      run's nonce (POST /v1/machine/restore-recipient): the order service takes it from the box that holds the nonce, never from the old box, which has the same key.
//   2. The pack: the restore workflow re-encrypts the backup to that public half, and the config this box pulls then carries its link (config.restore.url).
//   3. It is downloaded encrypted, opened with the one-time identity and unpacked into an empty folder, every entry checked first (backup.mjs `unpack`), then moved into
//      the data folder: a file of the backup replaces the new box's own of that name, and nothing else is touched.
//   4. Done, with the nonce (POST /v1/machine/restore-done): only now does the order name this box. The identity, the run and the downloaded file are removed.
// The backup key's own private half is never here: the box holds only its one-time identity, for one run.
import { createWriteStream, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { newIdentity, recipientOf } from "./age.mjs";
import { unpack } from "./backup.mjs";
import { readJson } from "./files.mjs";
import { booted, nip98, request } from "./hosted.mjs";
import { agentSigner } from "./signer.mjs";
import { DATA, GPDIR, L } from "./layout.mjs";
import { GpError } from "./out.mjs";

export const WAIT_MS = 30 * 60 * 1000;
// The file a staging check plants and holds a restored box to (its SHA-256, in restore-done).
export const MARKER = "work/agent/notes/restore-marker.md";
export const POLL_MS = 10 * 1000;
const RUN = /^[0-9a-f]{32}$/;
const NONCE = /^[0-9a-f]{64}$/;
const fail = (step, message) => new GpError(`restore-${step}`, message, 1);

// A valid run from the boot answer's `restore`, or null.
export const restoreOf = (c) => (c && typeof c === "object" && RUN.test(c.run ?? "") && NONCE.test(c.nonce ?? "") ? { run: c.run, nonce: c.nonce } : null);

async function call(h, method, path, body, fetchImpl) {
  const text = body === undefined ? undefined : JSON.stringify(body);
  const authorization = await nip98(await agentSigner(), h.order_url, method, path, text);
  return request(h.order_url, method, path, { body: text, authorization, fetchImpl });
}

// Each regular file and folder of `from` moved into `to`, by name: a folder is made where none is, a file replaces one of its name, and nothing is done through a link.
function moveInto(from, to) {
  for (const name of readdirSync(from)) {
    const src = join(from, name);
    const dst = join(to, name);
    const st = lstatSync(src);
    let there = null;
    try { there = lstatSync(dst); } catch { there = null; }
    if (there?.isSymbolicLink()) throw fail("unpack", "a path of the data folder is a link");
    if (st.isDirectory()) {
      if (there && !there.isDirectory()) rmSync(dst, { force: true });
      if (!there || !there.isDirectory()) mkdirSync(dst, { mode: 0o700 });
      moveInto(src, dst);
    } else if (st.isFile()) {
      if (there?.isDirectory()) rmSync(dst, { recursive: true, force: true });
      renameSync(src, dst);
    }
  }
}

export async function runRestore({ fetchImpl = fetch, sleep = (ms) => new Promise((r) => setTimeout(r, ms)), now = () => Date.now() } = {}) {
  const r = restoreOf(readJson(L.restoreRun, null));
  if (!r) return { state: "none" };
  const h = booted();
  if (!h) throw fail("not-booted", "this agent was not made by an order service");
  // 1. The one-time identity, made once for the run.
  if (!existsSync(L.restoreIdentity)) writeFileSync(L.restoreIdentity, newIdentity() + "\n", { mode: 0o600, flag: "wx" });
  const identity = readFileSync(L.restoreIdentity, "utf8").trim();
  const sent = await call(h, "POST", "/v1/machine/restore-recipient", { run: r.run, nonce: r.nonce, recipient: recipientOf(identity) }, fetchImpl);
  // 409 is a recipient already taken: this box's own, sent before a restart.
  if (sent.status !== 200 && sent.status !== 409) throw fail("recipient", `the order service did not take the recipient (${sent.status})`);
  // 2. The link, once the pack is ready.
  const until = now() + WAIT_MS;
  let url = null;
  while (url === null) {
    const c = await call(h, "GET", "/v1/machine/config", undefined, fetchImpl);
    const restore = c.body?.config?.restore;
    if (c.status === 200 && restore?.run === r.run && typeof restore.url === "string") url = restore.url;
    else if (now() > until) throw fail("wait", "the pack was not ready in time");
    else await sleep(POLL_MS);
  }
  // 3. Downloaded encrypted, opened and unpacked into an empty folder, then moved in.
  const dir = join(GPDIR, "restore-in");
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = join(dir, "pack.age");
  const into = join(dir, "files");
  try {
    const res = await fetchImpl(url, { redirect: "error", signal: AbortSignal.timeout(WAIT_MS) });
    if (res.status !== 200 || !res.body) throw fail("download", `the pack could not be downloaded (${res.status})`);
    await pipeline(Readable.fromWeb(res.body), createWriteStream(file, { mode: 0o600 }));
    const u = await unpack({ in: file, into, identity });
    rmSync(file, { force: true });
    moveInto(into, DATA);
    // 4. Done: the order names this box now. The marker is the SHA-256 of the restore marker file the backup brought back, or null: the staging check holds it.
    let marker = null;
    try { marker = createHash("sha256").update(readFileSync(join(DATA, MARKER))).digest("hex"); } catch { marker = null; }
    const done = await call(h, "POST", "/v1/machine/restore-done", { run: r.run, nonce: r.nonce, marker }, fetchImpl);
    if (done.status !== 200) throw fail("done", `the order service did not take the restore as done (${done.status})`);
    rmSync(L.restoreIdentity, { force: true });
    rmSync(L.restoreRun, { force: true });
    return { state: "done", run: r.run, files: u.files };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
