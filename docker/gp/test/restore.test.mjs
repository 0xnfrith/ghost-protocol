// restore.mjs: a hosted agent brought back on a new box. The run and its nonce from the boot answer; a one-time identity whose recipient is sent once; the pack, which the
// restore workflow re-encrypted to it, downloaded, opened, unpacked and moved into the data folder; done; and the identity and the run gone. Made-up values only.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createServer } from "node:http";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { Readable } from "node:stream";
import { buffer } from "node:stream/consumers";

const data = mkdtempSync(join(tmpdir(), "gp-restore-"));
const out = mkdtempSync(join(tmpdir(), "gp-restore-out-"));
process.env.GP_DATA = data;
const { L, GPDIR } = await import("../layout.mjs");
const { pack } = await import("../backup.mjs");
const { decryptStream, encryptStream, newIdentity, recipientOf } = await import("../age.mjs");
const { runRestore, restoreOf, RETELL_MS, TRY_AGAIN_MS, WAIT_MS } = await import("../restore.mjs");
const { backupHeld, backupHold } = await import("../backupstate.mjs");
const { hosted } = await import("../hosted.mjs");
const { makeOut } = await import("../out.mjs");
const { fakeOrder } = await import("./fake-order.mjs");
test.after(() => { open(data); rmSync(data, { recursive: true, force: true }); rmSync(out, { recursive: true, force: true }); });
const put = (rel, text) => { mkdirSync(dirname(join(data, rel)), { recursive: true }); writeFileSync(join(data, rel), text); };

const OPERATOR = newIdentity();
const RUN = "ab".repeat(16);
const NONCE = "cd".repeat(32);

test("the boot answer's restore is taken only in its shape", () => {
  assert.deepEqual(restoreOf({ run: RUN, nonce: NONCE }), { run: RUN, nonce: NONCE });
  for (const bad of [null, {}, { run: RUN }, { run: "x", nonce: NONCE }, { run: RUN, nonce: "x" }]) assert.equal(restoreOf(bad), null);
});

test("a restore: the recipient sent once with the nonce, the pack opened and moved in, done, and nothing of the run left", async () => {
  // The old box's state, packed as a backup is: encrypted to the operator's backup key.
  put("work/agent/notes/restore-marker.md", "the marker note\n");
  put(".claude/projects/-data-work-agent/memory/MEMORY.md", "- remembered\n");
  mkdirSync(GPDIR, { recursive: true });
  writeFileSync(L.backup, JSON.stringify({ recipient: recipientOf(OPERATOR) }));
  const backup = join(out, "kept.age");
  await pack({ out: backup });
  // The new box: the agent's key and hosted state, the new box's own empty home, and the run from its boot answer.
  rmSync(join(data, "work"), { recursive: true, force: true });
  rmSync(join(data, ".claude"), { recursive: true, force: true });
  put("work/agent/CLAUDE.md", "# Core Memory\n");
  const order = await fakeOrder();
  order.restore = { run: RUN, nonce: NONCE };
  writeFileSync(L.key, order.agentSecretKey + "\n", { mode: 0o600 });
  writeFileSync(L.hosted, JSON.stringify({ order_url: order.origin, agent_pubkey: order.agentPubkey }));
  writeFileSync(L.restoreRun, JSON.stringify({ run: RUN, nonce: NONCE }));
  // The workflow's part: once the box sent its recipient, the backup is opened with the operator's key and re-encrypted to it, and served.
  let served = null;
  const file = createServer((req, res) => { res.writeHead(served ? 200 : 404); res.end(served ?? ""); });
  await new Promise((r) => file.listen(0, "127.0.0.1", r));
  const sleep = async () => {
    if (order.restoreRecipient && !served) {
      served = await buffer(Readable.from([readFileSync(backup)]).pipe(decryptStream(OPERATOR)).pipe(encryptStream(order.restoreRecipient)));
      order.restoreUrl = `http://127.0.0.1:${file.address().port}/pack`;
    }
  };
  try {
    const r = await runRestore({ sleep });
    assert.equal(r.state, "done");
  } finally { await new Promise((r) => file.close(r)); await order.close(); }
  assert.equal(readFileSync(join(data, "work/agent/notes/restore-marker.md"), "utf8"), "the marker note\n", "the marker is back");
  assert.equal(order.restoreMarker, createHash("sha256").update("the marker note\n").digest("hex"), "and its hash is what done says");
  assert.equal(readFileSync(join(data, ".claude/projects/-data-work-agent/memory/MEMORY.md"), "utf8"), "- remembered\n");
  assert.equal(order.restoreDone, true);
  assert.ok(order.restoreRecipient.startsWith("age1"));
  for (const gone of [L.restoreRun, L.restoreIdentity, join(GPDIR, "restore-in")]) assert.ok(!existsSync(gone), `${gone} is left`);
  assert.ok(!served.includes(Buffer.from("the marker note")), "the pack was encrypted on the way");
});

test("no run is no restore", async () => {
  rmSync(L.restoreRun, { force: true });
  assert.deepEqual(await runRestore(), { state: "none" });
});

// --- a restore that ends early, that waits, and that can't write ---

// Folders a test made read-only are opened again, so that they can be emptied.
function open(dir) {
  if (!existsSync(dir)) return;
  chmodSync(dir, 0o700);
  for (const e of readdirSync(dir, { withFileTypes: true })) if (e.isDirectory()) open(join(dir, e.name));
}
const empty = () => { open(data); for (const f of readdirSync(data)) rmSync(join(data, f), { recursive: true, force: true }); mkdirSync(GPDIR, { recursive: true }); };
// Every path under the data folder with its kind, mode and content: what a restore that was undone must leave as it was.
const tree = (dir = data) => readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
  const p = join(dir, e.name);
  const st = lstatSync(p);
  const line = `${relative(data, p)} ${(st.mode & 0o777).toString(8)} ${st.isSymbolicLink() ? `-> ${readlinkSync(p)}` : st.isFile() ? readFileSync(p, "utf8") : "/"}`;
  return st.isDirectory() ? [line, ...tree(p)] : [line];
}).sort();
let packs = 0;
// A new box with a run from its boot answer, and the service and the pack's address it talks to. `before` puts the old box's files in place, which are packed; `box` the new box's own.
// `clock` is what `sleep` moves on and `now` reads, so a wait costs a test nothing; `slept` is each wait.
async function world({ before = () => put("work/agent/notes.md", "from the backup\n"), box = () => put("work/agent/CLAUDE.md", "# the new box\n"), ready = true } = {}) {
  empty();
  before();
  writeFileSync(L.backup, JSON.stringify({ recipient: recipientOf(OPERATOR) }));
  const file = join(out, `pack-${packs++}.age`);
  await pack({ out: file });
  empty();
  box();
  const order = await fakeOrder();
  order.restore = { run: RUN, nonce: NONCE };
  writeFileSync(L.key, order.agentSecretKey + "\n", { mode: 0o600 });
  writeFileSync(L.config, JSON.stringify({ owner: order.ownerPubkey }));
  writeFileSync(L.hosted, JSON.stringify({ order_url: order.origin, agent_pubkey: order.agentPubkey }));
  writeFileSync(L.backup, JSON.stringify({ recipient: recipientOf(OPERATOR) }));
  writeFileSync(L.restoreRun, JSON.stringify({ run: RUN, nonce: NONCE }));
  const w = { order, slept: [], clock: Date.parse("2027-01-05T06:00:00Z"), ready };
  const server = createServer(async (req, res) => {
    const pack = await buffer(Readable.from([readFileSync(file)]).pipe(decryptStream(OPERATOR)).pipe(encryptStream(order.restoreRecipient)));
    res.writeHead(200);
    res.end(pack);
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const link = () => { if (w.ready && order.restoreRecipient) order.restoreUrl = `http://127.0.0.1:${server.address().port}/pack`; };
  w.sleep = async (ms) => { w.slept.push(ms); w.clock += ms; await w.onSleep?.(); link(); };
  w.run = (extra = {}) => runRestore({ sleep: w.sleep, now: () => w.clock, ...extra });
  w.asked = (path) => order.calls.filter((c) => c[1] === `/v1/machine/${path}`).length;
  w.close = async () => { server.closeAllConnections(); await new Promise((r) => server.close(r)); await order.close(); };
  return w;
}
const text = (rel) => readFileSync(join(data, rel), "utf8");
const gone = (...paths) => { for (const p of paths) assert.ok(!existsSync(p), `${p} is left`); };
const IN = join(GPDIR, "restore-in");
// A folder with no right to write stops only a user who is not root.
const asRoot = process.getuid?.() === 0 ? "root writes into any folder" : false;

for (const reason of ["restore_over", "restore_taken"]) {
  test(`a run that has ended (${reason}) ends on this box at once, with no wait, now and at every later start, and the box never makes a backup again`, async () => {
    const w = await world();
    w.order.restoreEnded = reason;
    try {
      assert.deepEqual(await w.run(), { state: "over", reason });
      assert.deepEqual([w.slept, w.asked("config"), w.asked("restore-recipient")], [[], 0, 1], "it waited for nothing");
      gone(L.restoreRun, L.restoreIdentity, IN);
      assert.equal(backupHeld(), "restore-failed");
      assert.equal(backupHold().over, true);
      // A later start asks nothing and waits for nothing.
      const calls = w.order.calls.length;
      assert.equal((await w.run()).state, "over");
      assert.deepEqual([w.order.calls.length, w.slept], [calls, []]);
      assert.equal(backupHeld(), "restore-failed", "and it stays so");
      gone(join(data, "work/agent/notes.md"));
    } finally { await w.close(); }
  });
}

test("a run that was finished before is this box's: its files go, nothing is moved again, and it is a normal box", async () => {
  const w = await world({ box: () => put("work/agent/notes.md", "worked on since\n") });
  w.order.restoreEnded = "restore_done";
  writeFileSync(L.restoreFailed, JSON.stringify({ run: RUN, step: "done", at: "2027-01-05T05:00:00Z" }));
  try {
    assert.equal((await w.run()).state, "done");
    assert.deepEqual(w.slept, []);
    gone(L.restoreRun, L.restoreIdentity, L.restoreFailed, IN);
    assert.equal(backupHeld(), null);
    assert.equal(text("work/agent/notes.md"), "worked on since\n");
  } finally { await w.close(); }
});

test("a restart in the middle sends the same recipient again and goes on, with an order service that names its conflicts and with an older one that does not", async () => {
  for (const old of [false, true]) {
    const w = await world();
    w.order.restoreNoReasons = old;
    const identity = newIdentity();
    writeFileSync(L.restoreIdentity, identity + "\n", { mode: 0o600 });
    w.order.restoreRecipient = recipientOf(identity); // sent before the restart
    try {
      assert.equal((await w.run()).state, "done", old ? "older" : "with reasons");
      assert.equal(text("work/agent/notes.md"), "from the backup\n");
    } finally { await w.close(); }
  }
});

test("a poll with no answer, or with a 5xx, is only a poll: the restore goes on", async () => {
  const w = await world({ ready: false });
  let n = 0;
  w.onSleep = () => { n += 1; w.order.configStatus = n < 3 ? 503 : undefined; if (n === 5) w.ready = true; };
  // The third and fourth polls get no answer at all.
  const flaky = (url, init) => (n >= 2 && n < 4 && String(url).endsWith("/config") ? Promise.reject(new TypeError("fetch failed")) : fetch(url, init));
  w.order.configStatus = 503;
  try {
    assert.equal((await w.run({ fetchImpl: flaky })).state, "done");
    assert.ok(n >= 5);
    assert.equal(backupHeld(), null);
  } finally { await w.close(); }
});

test("a run that ends while the box waits for its pack is heard of within about a minute, not after the whole wait", async () => {
  const w = await world({ ready: false });
  const t0 = w.clock;
  let since = null;
  w.onSleep = () => { if (since === null && w.clock - t0 >= 5 * 60_000) { since = w.clock; w.order.restoreEnded = "restore_over"; } };
  try {
    assert.equal((await w.run()).state, "over");
    assert.ok(w.clock - since <= RETELL_MS + 10_000, `it took ${(w.clock - since) / 1000} s`);
    assert.ok(w.clock - t0 < WAIT_MS);
    assert.equal(new Set(w.order.restoreTold).size, 1, "always the same recipient");
  } finally { await w.close(); }
});

test("an order service that is away for a moment ends no restore, at the first call or at the last; one that stays away does, and a later start goes on", async () => {
  const w = await world();
  w.order.restoreAway = 2;
  w.onSleep = () => { if (w.order.restoreRecipient && w.away === undefined) w.away = w.order.restoreAway = 2; };
  try {
    assert.equal((await w.run()).state, "done");
    assert.equal(w.order.restoreDone, true);
  } finally { await w.close(); }
  const v = await world();
  v.order.restoreAway = Infinity;
  try {
    await assert.rejects(v.run(), (e) => e.code === "restore-recipient");
    assert.deepEqual(v.slept, TRY_AGAIN_MS);
    assert.deepEqual([backupHeld(), backupHold().step, backupHold().over, existsSync(L.restoreRun)], ["restore-failed", "recipient", false, true]);
    v.order.restoreAway = 0;
    assert.equal((await v.run()).state, "done");
    assert.equal(backupHeld(), null);
    gone(L.restoreFailed);
  } finally { await v.close(); }
});

test("when only the last call fails, the next start sends it again and moves nothing over what the agent has done since", async () => {
  const w = await world();
  const noDone = (url, init) => (String(url).endsWith("/restore-done") ? Promise.reject(new TypeError("fetch failed")) : fetch(url, init));
  try {
    await assert.rejects(w.run({ fetchImpl: noDone }), (e) => e.code === "restore-done");
    assert.equal(text("work/agent/notes.md"), "from the backup\n", "the files are in");
    assert.equal(backupHeld(), "restore-failed", "and no backup is made until the order names this box");
    gone(IN);
    put("work/agent/notes.md", "worked on since\n");
    const polls = w.asked("config");
    assert.equal((await w.run()).state, "done");
    assert.deepEqual([text("work/agent/notes.md"), w.asked("config"), w.order.restoreDone], ["worked on since\n", polls, true]);
    gone(L.restoreRun, L.restoreIdentity, L.restoreFailed);
    // And a run that was taken back in the meantime is over, whatever is in the folder.
    writeFileSync(L.restoreRun, JSON.stringify({ run: RUN, nonce: NONCE, moved: { marker: null, files: 1 } }));
    w.order.restoreEnded = "restore_over";
    assert.equal((await w.run()).state, "over");
    assert.equal(backupHold().over, true);
  } finally { await w.close(); }
});

test("a folder that the backup itself holds as read-only comes back with what is in it, and with its own mode", async () => {
  const w = await world({
    before: () => {
      put("work/media/kept/deep/a.txt", "a\n");
      put("work/media/kept/b.txt", "b\n");
      chmodSync(join(data, "work/media/kept/deep"), 0o500);
      chmodSync(join(data, "work/media/kept"), 0o500);
      put("work/agent/notes.md", "from the backup\n");
    },
  });
  try {
    assert.equal((await w.run()).state, "done");
    assert.deepEqual([text("work/media/kept/deep/a.txt"), text("work/media/kept/b.txt")], ["a\n", "b\n"]);
    for (const d of ["work/media/kept", "work/media/kept/deep"]) assert.equal(statSync(join(data, d)).mode & 0o777, 0o500, d);
    assert.equal(statSync(join(data, "work/media")).mode & 0o200, 0o200);
    gone(IN);
  } finally { await w.close(); }
});

// A pack with files before and after the place that stops it, a folder made and one replaced, and a read-only folder, which the undo and the clean-up have to get through.
const spread = () => {
  put("work/agent/CLAUDE.md", "# the old box\n");
  put("work/agent/new/one.txt", "1\n");
  put("work/agent/was-a-file/two.txt", "2\n");
  put("work/agent/was-a-folder", "3\n");
  put("work/aro/r.txt", "r\n");
  chmodSync(join(data, "work/aro"), 0o500);
  put("work/repos/x/four.txt", "4\n");
  // Below the place that stops it, so it is still in the unpacked copy, unopened, when that has to go.
  put("work/repos/x/ro/five.txt", "5\n");
  chmodSync(join(data, "work/repos/x/ro"), 0o500);
};
const own = () => {
  put("work/agent/CLAUDE.md", "# the new box\n");
  put("work/agent/was-a-file", "a file here\n");
  put("work/agent/was-a-folder/inside.txt", "inside\n");
};
async function stoppedAndUndone(w, path) {
  const was = tree().filter((l) => !l.startsWith(".gp/restore"));
  await assert.rejects(w.run(), (e) => e.code === "restore-write" && e.message.includes(path) && !/could not be undone/.test(e.message));
  assert.deepEqual(tree().filter((l) => !l.startsWith(".gp/restore")), was, "the data folder is as it was");
  gone(IN);
  assert.deepEqual([backupHold().why, backupHold().step, backupHold().path], ["restore-failed", "write", path]);
  assert.notEqual(w.order.restoreDone, true, "the order service is not told that it is done");
}

test("a folder of the box that can't be written stops the restore: it is named, every move is undone, and a start after it was put right finishes", { skip: asRoot }, async () => {
  const w = await world({ before: spread, box: () => { own(); put("work/repos/x/own.txt", "own\n"); chmodSync(join(data, "work/repos/x"), 0o500); } });
  try {
    await stoppedAndUndone(w, "work/repos/x");
    chmodSync(join(data, "work/repos/x"), 0o700);
    assert.equal((await w.run()).state, "done");
    assert.deepEqual([text("work/agent/CLAUDE.md"), text("work/agent/was-a-file/two.txt"), text("work/agent/was-a-folder"), text("work/repos/x/four.txt"), text("work/repos/x/own.txt")], ["# the old box\n", "2\n", "3\n", "4\n", "own\n"]);
    gone(IN, L.restoreFailed);
    assert.equal(backupHeld(), null);
  } finally { await w.close(); }
});

test("a link where the backup has a folder stops it the same way, for any user: nothing goes through the link, and every move is undone", async () => {
  const elsewhere = mkdtempSync(join(out, "elsewhere-"));
  const w = await world({ before: spread, box: () => { own(); mkdirSync(join(data, "work/repos")); symlinkSync(elsewhere, join(data, "work/repos/x")); } });
  try {
    await stoppedAndUndone(w, "work/repos/x");
    assert.deepEqual(readdirSync(elsewhere), []);
  } finally { await w.close(); }
});

test("the order's own senders are the ones of today's pull, not the backup's; the ones the owner added come back", async () => {
  const [dropped, today, friend] = ["a1", "b2", "c3"].map((x) => x.repeat(32));
  const list = (entries, more = {}) => writeFileSync(L.allowlist, JSON.stringify({ entries, ...more }));
  const w = await world({
    before: () => { put("work/agent/notes.md", "n\n"); list([{ pubkey: dropped, source: "order" }, { pubkey: friend, source: "owner", proof: "made up" }], { used: ["made-up-id"] }); },
    box: () => list([{ pubkey: today, source: "order" }]),
  });
  try {
    assert.equal((await w.run()).state, "done");
    const now = JSON.parse(readFileSync(L.allowlist, "utf8"));
    assert.deepEqual(now.entries, [{ pubkey: today, source: "order" }, { pubkey: friend, source: "owner", proof: "made up" }]);
    assert.deepEqual(now.used, ["made-up-id"], "and the owner's words already used");
    assert.equal(statSync(L.allowlist).mode & 0o777, 0o644);
  } finally { await w.close(); }
});

test("a pack that can't be downloaded or opened moves nothing, and the step is kept", async () => {
  const w = await world();
  const bad = (how) => (url, init) => (String(url).endsWith("/pack") ? how() : fetch(url, init));
  const was = tree().filter((l) => !l.startsWith(".gp/restore"));
  try {
    for (const [how, step] of [[() => Promise.reject(new TypeError("fetch failed")), "download"], [async () => new Response("no", { status: 403 }), "download"], [async () => new Response("not a pack"), "unpack-refused"]]) {
      await assert.rejects(w.run({ fetchImpl: bad(how) }));
      assert.equal(backupHold().step, step);
      gone(IN);
      assert.deepEqual(tree().filter((l) => !l.startsWith(".gp/restore")), was);
    }
  } finally { await w.close(); }
});

test("gp hosted start says how the restore of this box ended, and names the folder it could not write", async () => {
  const w = await world();
  const start = async () => {
    const so = [];
    const code = await hosted(["start"], makeOut({ write: (t) => so.push(t) }, { write() {} }), { env: {}, lookup: async () => [{ address: "93.184.216.34" }] });
    return [code, so.join("")];
  };
  try {
    w.order.backup = { recipient: recipientOf(OPERATOR) };
    w.order.restoreEnded = "restore_over";
    let [code, said] = await start();
    assert.equal(code, 0, "the agent starts all the same");
    assert.match(said, /^GP_RESTORE=over$/m);
    [code, said] = await start();
    assert.match(said, /^GP_RESTORE=over$/m, "and at the next start");
  } finally { await w.close(); }
  const v = await world({ before: spread, box: () => { own(); mkdirSync(join(data, "work/repos")); symlinkSync(out, join(data, "work/repos/x")); } });
  try {
    v.order.backup = { recipient: recipientOf(OPERATOR) };
    const identity = newIdentity();
    writeFileSync(L.restoreIdentity, identity + "\n");
    v.order.restoreRecipient = recipientOf(identity);
    await v.sleep(0); // the workflow's link is there before the box starts
    const [code, said] = await start();
    assert.equal(code, 0);
    assert.match(said, /^GP_RESTORE=failed$/m);
    assert.match(said, /^GP_BACKUP_HELD_PATH=work\/repos\/x$/m);
  } finally { await v.close(); }
});
