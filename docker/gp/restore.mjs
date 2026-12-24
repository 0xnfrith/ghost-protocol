// restore.mjs: a hosted agent brought back from its backup on a new box, run by `gp hosted start` before the agent starts, when the boot answer named a
// restore run (hosted.mjs keeps it in .gp/restore.json: the run and its one-time nonce, which only this box's boot answer held).
//
//   1. A one-time age identity of this box, .gp/restore-identity (0600), kept until the run ends so a restart goes on with it. Its public half is sent, with the
//      run's nonce (POST /v1/machine/restore-recipient): the order service takes it from the box that holds the nonce, never from the old box, which has the same key.
//   2. The pack: the restore workflow re-encrypts the backup to that public half, and the config this box pulls then carries its link (config.restore.url). While it
//      waits, the box sends its recipient again every RETELL_MS, so that it hears when the run is over, and a poll with no answer is only a poll.
//   3. It is downloaded encrypted, opened with the one-time identity and unpacked into an empty folder, every entry checked first (backup.mjs `unpack`), then moved into
//      the data folder: a file of the backup replaces the new box's own of that name, and nothing else is touched. All of it or none: when a folder can't be written, the
//      error names it and every move made so far is undone (`moveIn`).
//   4. Done, with the nonce (POST /v1/machine/restore-done): only now does the order name this box. The identity, the run and the downloaded file are removed.
//
// A conflict (409) has a reason, and they are not the same: `restore_done`, the run was finished before, so this is the agent's box and only the files of the run go;
// `restore_over` (taken back, or failed) and `restore_taken` (another box took this one's place) end the run on this box for good, at once and with no wait, now and at every
// later start. An order service from before the reasons gives none: then it is this box's own recipient, sent before a restart, and the box waits for its pack.
//
// A run that fails is kept in .gp/restore-failed.json, with the step and the folder that could not be written, and a later start tries it again. From the boot answer until
// the run is done this box makes no backup (backupstate.mjs `backupHold`): it has none of the agent yet, or not all of it.
// The backup key's own private half is never here: the box holds only its one-time identity, for one run.
import { chmodSync, createWriteStream, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, rmdirSync, rmSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { dirname, join, relative } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { newIdentity, recipientOf } from "./age.mjs";
import { readAllowlist, setOrderSenders } from "./allow.mjs";
import { unpack } from "./backup.mjs";
import { readJson, writeJson } from "./files.mjs";
import { booted, nip98, request } from "./hosted.mjs";
import { agentSigner } from "./signer.mjs";
import { DATA, GPDIR, L } from "./layout.mjs";
import { GpError } from "./out.mjs";

export const WAIT_MS = 30 * 60 * 1000;
// The file a staging check plants and holds a restored box to (its SHA-256, in restore-done).
export const MARKER = "work/agent/notes/restore-marker.md";
export const POLL_MS = 10 * 1000;
/** How often a box that waits for its pack asks whether its run still stands. */
export const RETELL_MS = 60 * 1000;
/** The waits between the tries of a call that has to be answered (the first recipient, and done): an order service that is away for a moment ends no restore. */
export const TRY_AGAIN_MS = [5_000, 15_000, 30_000];
const RUN = /^[0-9a-f]{32}$/;
const NONCE = /^[0-9a-f]{64}$/;
const DIR = join(GPDIR, "restore-in");
const fail = (step, message, path) => Object.assign(new GpError(`restore-${step}`, message, 1), path === undefined ? {} : { path });

// A valid run from the boot answer's `restore`, or null.
export const restoreOf = (c) => (c && typeof c === "object" && RUN.test(c.run ?? "") && NONCE.test(c.nonce ?? "") ? { run: c.run, nonce: c.nonce } : null);

async function call(h, method, path, body, fetchImpl) {
  const text = body === undefined ? undefined : JSON.stringify(body);
  const authorization = await nip98(await agentSigner(), h.order_url, method, path, text);
  return request(h.order_url, method, path, { body: text, authorization, fetchImpl });
}

// The answer of a call, or null when there was none: no connection, no answer in time, or a 5xx.
async function answered(ask) {
  try {
    const a = await ask();
    return a.status >= 500 ? null : a;
  } catch (e) {
    if (e?.code === "order-unreachable") return null;
    throw e;
  }
}
async function mustAnswer(step, ask, sleep) {
  for (const wait of [...TRY_AGAIN_MS, null]) {
    const a = await answered(ask);
    if (a !== null) return a;
    if (wait !== null) await sleep(wait);
  }
  throw fail(step, "the order service did not answer");
}
// What a conflict says of the run: "done", "over" (for good), or null for none of them.
const ENDS = { restore_done: "done", restore_over: "over", restore_taken: "over" };
const endOf = (a) => (a?.status === 409 && Object.hasOwn(ENDS, a.body?.reason ?? "") ? { end: ENDS[a.body.reason], reason: a.body.reason } : null);

// A folder of the restore's own, whatever is in it: a read-only folder of the pack keeps what it holds from being removed, so each is opened up first. One that will not go
// is no failure of the restore: the next one removes it, or says that it can't.
function removeTree(dir) {
  const open = (d) => {
    chmodSync(d, 0o700);
    for (const e of readdirSync(d, { withFileTypes: true })) if (e.isDirectory()) open(join(d, e.name));
  };
  try { open(dir); } catch { /* not there */ }
  try { rmSync(dir, { recursive: true, force: true }); } catch { /* left */ }
}

/**
 * Each regular file and folder of `from` moved into `to`, by name: a folder is made where none is, a file replaces one of its name, and nothing is done through a link.
 * `then` is the last step. All of it or none: what is replaced waits in `aside`, and when a step fails, each one before it is undone, the last first.
 * A folder that the pack brings as read-only is no obstacle: the unpacked copy is the restore's own, so it is opened up to be moved, and the folder that is made for it
 * gets the mode it came with at the end, when all is in it. A folder of `to` that can't be written is one, and the error names it.
 */
export function moveIn(from, to, aside, then = () => {}) {
  const undo = [];
  const modes = [];
  const step = (dst, act, back) => {
    try {
      act();
    } catch (e) {
      const path = relative(to, dirname(dst)) || ".";
      throw fail("write", `the folder ${path} of the data folder can't be written (${e?.code ?? "unknown"})`, path);
    }
    undo.push(back);
  };
  const setAside = (dst) => {
    const kept = join(aside, String(undo.length));
    step(dst, () => renameSync(dst, kept), () => renameSync(kept, dst));
  };
  const into = (src, dst) => {
    const mode = lstatSync(src).mode & 0o777;
    if ((mode & 0o700) !== 0o700) chmodSync(src, mode | 0o700);
    for (const name of readdirSync(src)) {
      const s = join(src, name);
      const d = join(dst, name);
      const st = lstatSync(s);
      let there = null;
      try { there = lstatSync(d); } catch { there = null; }
      if (there?.isSymbolicLink()) throw fail("write", `${relative(to, d)} of the data folder is a link`, relative(to, d));
      if (st.isDirectory()) {
        const make = !there?.isDirectory();
        if (there && make) setAside(d);
        if (make) step(d, () => mkdirSync(d, { mode: 0o700 }), () => rmdirSync(d));
        into(s, d);
        if (make) modes.push([d, st.mode & 0o777]); // after what is in it, so the deepest is first
      } else if (st.isFile()) {
        if (there) setAside(d);
        step(d, () => renameSync(s, d), () => rmSync(d, { force: true }));
      }
    }
  };
  try {
    mkdirSync(aside, { recursive: true, mode: 0o700 });
    into(from, to);
    then();
    for (const [d, mode] of modes) step(d, () => chmodSync(d, mode), () => chmodSync(d, 0o700));
  } catch (e) {
    let left = 0;
    for (const back of undo.reverse()) try { back(); } catch { left += 1; }
    if (left > 0) e.message = `${e.message}; ${left} of ${undo.length} moves could not be undone`;
    throw e;
  }
}

// The files of a run, gone: first what it unpacked, then the identity, and the run itself last, so that a start that is cut off here does it again.
function clearRun() {
  removeTree(DIR);
  rmSync(L.restoreIdentity, { force: true });
  rmSync(L.restoreRun, { force: true });
}

const stepOf = (e) => String(e?.code ?? "unknown").replace(/^restore-/, "").toLowerCase();

/** The restore of this box, if it has one: { state: "none" | "done" | "over" }, or an error that names the step it stopped at. */
export async function runRestore({ fetchImpl = fetch, sleep = (ms) => new Promise((r) => setTimeout(r, ms)), now = () => Date.now() } = {}) {
  const before = readJson(L.restoreFailed, {});
  if (before.over === true) {
    clearRun();
    return { state: "over", reason: before.step };
  }
  const r = restoreOf(readJson(L.restoreRun, null));
  if (!r) return { state: "none" };
  const h = booted();
  if (!h) throw fail("not-booted", "this agent was not made by an order service");
  try {
    const { files, end = "done", reason } = await restore({ r, h, fetchImpl, sleep, now });
    if (end === "over") {
      // Kept before the run goes: this box is nobody's agent now, and makes no backup ever again.
      writeJson(L.restoreFailed, { run: r.run, step: reason.replace(/_/g, "-"), at: new Date(now()).toISOString(), over: true });
      clearRun();
      return { state: "over", reason };
    }
    rmSync(L.restoreFailed, { force: true });
    clearRun();
    return { state: "done", run: r.run, files };
  } catch (e) {
    writeJson(L.restoreFailed, { run: r.run, step: stepOf(e), ...(e?.path === undefined ? {} : { path: e.path }), at: new Date(now()).toISOString() });
    removeTree(DIR);
    throw e;
  }
}

// The run itself: { files } when it is done, or { end, reason } when the order service says that it ended before.
async function restore({ r, h, fetchImpl, sleep, now }) {
  const moved = readJson(L.restoreRun, {}).moved;
  // The files are in since an earlier start, and only `done` was not taken: the agent has worked here since, so nothing is moved over its work again.
  if (moved && typeof moved === "object") return done({ r, h, fetchImpl, sleep, moved });
  // 1. The one-time identity, made once for the run.
  if (!existsSync(L.restoreIdentity)) writeFileSync(L.restoreIdentity, newIdentity() + "\n", { mode: 0o600, flag: "wx" });
  const identity = readFileSync(L.restoreIdentity, "utf8").trim();
  const tell = () => call(h, "POST", "/v1/machine/restore-recipient", { run: r.run, nonce: r.nonce, recipient: recipientOf(identity) }, fetchImpl);
  const sent = await mustAnswer("recipient", tell, sleep);
  if (endOf(sent)) return endOf(sent);
  // 409 with no reason is an older order service's word for a recipient already taken: this box's own, sent before a restart.
  if (sent.status !== 200 && !(sent.status === 409 && sent.body?.reason === undefined)) throw fail("recipient", `the order service did not take the recipient (${sent.status})`);
  // 2. The link, once the pack is ready.
  const until = now() + WAIT_MS;
  let told = now();
  let url = null;
  while (url === null) {
    const c = await answered(() => call(h, "GET", "/v1/machine/config", undefined, fetchImpl));
    const config = c?.body?.config?.restore;
    if (c?.status === 200 && config?.run === r.run && typeof config.url === "string") {
      url = config.url;
      break;
    }
    if (now() > until) throw fail("wait", "the pack was not ready in time");
    if (now() - told >= RETELL_MS) {
      const ended = endOf(await answered(tell));
      if (ended) return ended;
      told = now();
    }
    await sleep(POLL_MS);
  }
  // 3. Downloaded encrypted, opened and unpacked into an empty folder, then moved in.
  removeTree(DIR);
  mkdirSync(DIR, { recursive: true, mode: 0o700 });
  const file = join(DIR, "pack.age");
  const into = join(DIR, "files");
  try {
    const res = await fetchImpl(url, { redirect: "error", signal: AbortSignal.timeout(WAIT_MS) });
    if (res.status !== 200 || !res.body) throw fail("download", `the pack could not be downloaded (${res.status})`);
    await pipeline(Readable.fromWeb(res.body), createWriteStream(file, { mode: 0o600 }));
  } catch (e) {
    throw e instanceof GpError ? e : fail("download", `the pack could not be downloaded (${e?.cause?.code ?? e?.code ?? e?.name ?? "unknown"})`);
  }
  const u = await unpack({ in: file, into, identity });
  rmSync(file, { force: true });
  // The senders the order lists are the ones this start's own pull has just brought, not the backup's: the file that comes back holds the owner's own senders and the
  // order's of its day, and one the order has dropped since must not speak to the agent until the next pull.
  const order = readAllowlist().filter((e) => e.source === "order").map((e) => e.pubkey);
  moveIn(into, DATA, join(DIR, "replaced"), () => {
    try { setOrderSenders(readJson(L.config).owner, order); } catch (e) { throw fail("write", `the senders' file can't be written (${e?.code ?? "unknown"})`, relative(DATA, GPDIR)); }
  });
  // 4. Done: the order names this box now. The marker is the SHA-256 of the restore marker file the backup brought back, or null: the staging check holds it.
  let marker = null;
  try { marker = createHash("sha256").update(readFileSync(join(DATA, MARKER))).digest("hex"); } catch { marker = null; }
  const kept = { marker, files: u.files };
  writeJson(L.restoreRun, { ...r, moved: kept }, 0o600);
  return done({ r, h, fetchImpl, sleep, moved: kept });
}

async function done({ r, h, fetchImpl, sleep, moved }) {
  const marker = typeof moved.marker === "string" ? moved.marker : null;
  const a = await mustAnswer("done", () => call(h, "POST", "/v1/machine/restore-done", { run: r.run, nonce: r.nonce, marker }, fetchImpl), sleep);
  const ended = endOf(a);
  if (ended?.end === "over") return ended;
  if (a.status !== 200 && !ended) throw fail("done", `the order service did not take the restore as done (${a.status})`);
  return { files: moved.files };
}
