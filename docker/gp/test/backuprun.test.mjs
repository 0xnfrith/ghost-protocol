// backuprun.mjs: one backup end to end, against a stand-in order service and a stand-in bucket on 127.0.0.1. A short-lived key from the order service; the
// pack; daily/ and, once a week, weekly/; in parts when it is large; each object read back and held to the pack's SHA-256; the report; and at most one a day,
// only when something changed. Signature V4 is held to AWS's own worked example. Made-up values only.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash, createHmac, randomBytes } from "node:crypto";
import { createServer } from "node:http";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync, readdirSync } from "node:fs";
import { spawn } from "node:child_process";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { Readable } from "node:stream";
import { buffer } from "node:stream/consumers";

const data = mkdtempSync(join(tmpdir(), "gp-backuprun-"));
process.env.GP_DATA = data;
const { L, GPDIR } = await import("../layout.mjs");
const { isoWeek, runBackup, signS3 } = await import("../backuprun.mjs");
const { decryptStream, newIdentity, recipientOf } = await import("../age.mjs");
const { fakeOrder } = await import("./fake-order.mjs");
test.after(() => rmSync(data, { recursive: true, force: true }));

const sha = (b) => createHash("sha256").update(b).digest("hex");
// A made-up key of the shape the order service gives, made at run time from random bytes, so that no line here looks like a key.
const madeUpCreds = () => ({ accessKeyId: `madeup${randomBytes(6).toString("hex")}`, secretAccessKey: randomBytes(32).toString("hex"), sessionToken: Buffer.from(`made-up ${randomBytes(4).toString("hex")}`).toString("base64") });
const put = (rel, b) => { mkdirSync(dirname(join(data, rel)), { recursive: true }); writeFileSync(join(data, rel), b); };

test("Signature V4 is AWS's own: the worked example of GET Object gives its signature", () => {
  // docs.aws.amazon.com/AmazonS3/latest/API/sig-v4-header-based-auth.html, "Example: GET Object".
  const h = signS3({
    method: "GET", url: "https://examplebucket.s3.amazonaws.com/test.txt", headers: { range: "bytes=0-9" },
    payloadHash: sha(""), // the empty payload's SHA-256, as the example's
    creds: { accessKeyId: "AKIAIOSFODNN7EXAMPLE", secretAccessKey: "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY" },
    region: "us-east-1", now: new Date("2013-05-24T00:00:00Z"),
  });
  // The example's signature, as AWS's page prints it, in four parts of 16 hex.
  const signature = ["f0e8bdb87c964420", "e857bd35b5d6ed31", "0bd44f0170aba48d", "d91039c6036bdb41"].join("");
  assert.equal(h.authorization, `AWS4-HMAC-SHA256 Credential=AKIAIOSFODNN7EXAMPLE/20130524/us-east-1/s3/aws4_request, SignedHeaders=host;range;x-amz-content-sha256;x-amz-date, Signature=${signature}`);
});

test("Signature V4 with a made-up key and a session token is the signature the steps of V4 give, worked out here by hand", () => {
  const creds = madeUpCreds(); // made at run time: no line of this file looks like a key
  const now = new Date("2026-12-22T06:00:00Z");
  const body = sha("made-up body");
  const h = signS3({ method: "PUT", url: "https://127.0.0.1:9/bucket/daily/0123456789abcdef/2026-12-22.age?partNumber=2&uploadId=u1", payloadHash: body, creds, region: "auto", now });
  const hmac = (key, text) => createHmac("sha256", key).update(text).digest();
  const canonical = ["PUT", "/bucket/daily/0123456789abcdef/2026-12-22.age", "partNumber=2&uploadId=u1",
    `host:127.0.0.1:9\nx-amz-content-sha256:${body}\nx-amz-date:20261222T060000Z\nx-amz-security-token:${creds.sessionToken}\n`,
    "host;x-amz-content-sha256;x-amz-date;x-amz-security-token", body].join("\n");
  const scope = "20261222/auto/s3/aws4_request";
  const toSign = ["AWS4-HMAC-SHA256", "20261222T060000Z", scope, sha(canonical)].join("\n");
  const key = ["20261222", "auto", "s3", "aws4_request"].reduce((k, part) => hmac(k, part), `AWS4${creds.secretAccessKey}`);
  const want = createHmac("sha256", key).update(toSign).digest("hex");
  assert.equal(h.authorization, `AWS4-HMAC-SHA256 Credential=${creds.accessKeyId}/${scope}, SignedHeaders=host;x-amz-content-sha256;x-amz-date;x-amz-security-token, Signature=${want}`);
});

test("the ISO week", () => {
  assert.equal(isoWeek(new Date("2026-12-22T06:00:00Z")), "2026-W52");
  assert.equal(isoWeek(new Date("2027-01-01T06:00:00Z")), "2026-W53");
  assert.equal(isoWeek(new Date("2027-01-04T06:00:00Z")), "2027-W01");
});

// A stand-in bucket: it holds the key's session token and secret to the signature, the bucket to the key's, and serves objects and multipart uploads.
async function fakeBucket(creds, bucket) {
  const objects = new Map();
  const uploads = new Map();
  const calls = [];
  let n = 0;
  let corrupt = false;
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = Buffer.concat(chunks);
    const url = new URL(req.url, `http://${req.headers.host}`);
    calls.push(`${req.method} ${url.pathname}${url.search}`);
    const again = signS3({ method: req.method, url: url.href, payloadHash: req.headers["x-amz-content-sha256"], creds, now: new Date(req.headers["x-amz-date"].replace(/^(\d{4})(\d\d)(\d\d)T(\d\d)(\d\d)(\d\d)Z$/, "$1-$2-$3T$4:$5:$6Z")) });
    if (again.authorization !== req.headers.authorization || req.headers["x-amz-security-token"] !== creds.sessionToken || sha(body) !== req.headers["x-amz-content-sha256"]) { res.writeHead(403); return res.end("<Error><Code>SignatureDoesNotMatch</Code></Error>"); }
    const [, b, ...rest] = url.pathname.split("/");
    const key = decodeURIComponent(rest.join("/"));
    if (b !== bucket || !/^(daily|weekly)\/0123456789abcdef\//.test(key)) { res.writeHead(403); return res.end("<Error><Code>AccessDenied</Code></Error>"); }
    const q = url.searchParams;
    if (req.method === "POST" && q.has("uploads")) { const id = `u${++n}`; uploads.set(id, new Map()); res.writeHead(200); return res.end(`<InitiateMultipartUploadResult><UploadId>${id}</UploadId></InitiateMultipartUploadResult>`); }
    if (req.method === "PUT" && q.get("uploadId")) { uploads.get(q.get("uploadId")).set(Number(q.get("partNumber")), body); res.writeHead(200, { etag: `"e${q.get("partNumber")}"` }); return res.end(); }
    if (req.method === "POST" && q.get("uploadId")) { const parts = uploads.get(q.get("uploadId")); objects.set(key, Buffer.concat([...parts.keys()].sort((x, y) => x - y).map((k) => parts.get(k)))); uploads.delete(q.get("uploadId")); res.writeHead(200); return res.end("<CompleteMultipartUploadResult/>"); }
    if (req.method === "DELETE" && q.get("uploadId")) { uploads.delete(q.get("uploadId")); res.writeHead(204); return res.end(); }
    if (req.method === "PUT") { objects.set(key, body); res.writeHead(200); return res.end(); }
    if (req.method === "GET" && objects.has(key)) { const o = objects.get(key); res.writeHead(200); return res.end(corrupt ? Buffer.concat([o, Buffer.from("x")]) : o); }
    res.writeHead(404); res.end("<Error><Code>NoSuchKey</Code></Error>");
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  return { endpoint: `http://127.0.0.1:${server.address().port}`, objects, uploads, calls, close: () => new Promise((r) => server.close(r)), set corrupt(v) { corrupt = v; } };
}

const ID = newIdentity();
let order, bucket;
const BUCKET = "example-us-agents";
const CREDS = madeUpCreds();

test.before(async () => {
  order = await fakeOrder();
  bucket = await fakeBucket(CREDS, BUCKET);
  mkdirSync(GPDIR, { recursive: true });
  writeFileSync(L.key, order.agentSecretKey + "\n", { mode: 0o600 });
  writeFileSync(L.hosted, JSON.stringify({ order_url: order.origin, agent_pubkey: order.agentPubkey }));
  writeFileSync(L.backup, JSON.stringify({ recipient: recipientOf(ID) }));
  order.backupKey = { key: { ...CREDS, expiresAt: Date.now() + 3600e3 }, bucket: BUCKET, region: "us", endpoint: bucket.endpoint, prefixes: ["daily/0123456789abcdef/", "weekly/0123456789abcdef/"], recipient: recipientOf(ID) };
  put("work/agent/notes.md", "notes\n");
  put("work/media/raw/clip.bin", randomBytes(300 * 1024));
  put(".gp/agent.key.copy-that-must-not-go", "x");
});
test.after(async () => { await order.close(); await bucket.close(); });

const open = async (b) => buffer(Readable.from([b]).pipe(decryptStream(ID)));
const DAY1 = new Date("2026-12-22T06:00:00Z");

test("one backup: a key from the order service, the pack in parts to daily/ and weekly/, each read back, and the report", async () => {
  const r = await runBackup({ now: () => DAY1, partBytes: 64 * 1024 });
  assert.equal(r.state, "backed-up");
  assert.deepEqual(r.objects, ["daily/0123456789abcdef/2026-12-22.age", "weekly/0123456789abcdef/2026-W52.age"]);
  for (const o of r.objects) {
    const b = bucket.objects.get(o);
    assert.equal(sha(b), r.sha256, `${o} is the pack`);
    assert.equal(b.subarray(0, 21).toString(), "age-encryption.org/v1", "encrypted before it left");
    assert.ok((await open(b)).includes(Buffer.from("notes\n")));
  }
  assert.ok(bucket.calls.some((c) => c.includes("?uploads")), "a large pack went in parts");
  assert.equal(bucket.uploads.size, 0, "no upload is left open");
  assert.deepEqual(order.backupsDone.at(-1), { objects: r.objects, sha256: r.sha256, size: r.size });
  assert.equal(r.reported, true);
  assert.deepEqual(readdirSync(join(GPDIR, "backup-out")), [], "the local pack is removed");
});

test("at most one a day, and none while nothing changed", async () => {
  const before = bucket.calls.length;
  assert.equal((await runBackup({ now: () => DAY1 })).state, "current", "the same day");
  assert.equal((await runBackup({ now: () => new Date("2026-12-23T06:00:00Z") })).state, "current", "a new day, but nothing changed");
  assert.equal((await runBackup({ now: () => new Date("2026-12-27T06:00:00Z") })).state, "current", "five days on, nothing changed");
  assert.equal(bucket.calls.length, before, "nothing was sent");
  put("work/agent/notes.md", "notes, changed\n");
  const r = await runBackup({ now: () => new Date("2026-12-23T06:00:00Z") });
  assert.equal(r.state, "backed-up");
  assert.deepEqual(r.objects, ["daily/0123456789abcdef/2026-12-23.age"], "the week has its weekly already");
});

test("a read-back that is not the pack is no backup: the step is named, and the last good one stays", async () => {
  const kept = readFileSync(join(GPDIR, "backup-state.json"), "utf8");
  put("work/agent/notes.md", "changed again\n");
  bucket.corrupt = true;
  try {
    await assert.rejects(runBackup({ now: () => new Date("2026-12-24T06:00:00Z") }), (e) => e.code === "backup-readback");
  } finally { bucket.corrupt = false; }
  assert.equal(readFileSync(join(GPDIR, "backup-state.json"), "utf8"), kept);
  assert.deepEqual(readdirSync(join(GPDIR, "backup-out")), []);
});

test("no key from the order service is a failure of the key step, and nothing is packed or sent", async () => {
  const k = order.backupKey;
  order.backupKey = null;
  const before = bucket.calls.length;
  try {
    await assert.rejects(runBackup({ now: () => new Date("2026-12-25T06:00:00Z"), force: true }), (e) => e.code === "backup-key");
  } finally { order.backupKey = k; }
  assert.equal(bucket.calls.length, before);
});

test("a recipient replaced on the order service while the box runs: the next backup opens with the new identity and not the old, whatever the box kept", async () => {
  const k = order.backupKey;
  const NEW = newIdentity();
  order.backupKey = { ...k, recipient: recipientOf(NEW) };
  put("work/agent/notes.md", "after the key was replaced\n");
  try {
    const r = await runBackup({ now: () => new Date("2026-12-26T06:00:00Z"), force: true });
    assert.equal(r.state, "backed-up");
    assert.equal(JSON.parse(readFileSync(L.backup, "utf8")).recipient, recipientOf(ID), "the box still keeps the old one: it is not what it packs to");
    const b = bucket.objects.get(r.objects[0]);
    assert.ok((await buffer(Readable.from([b]).pipe(decryptStream(NEW)))).includes(Buffer.from("after the key was replaced\n")), "opens with the new identity");
    await assert.rejects(open(b), "the old identity opens it no more");
  } finally { order.backupKey = k; }
});

test("a key with no current recipient makes no backup, and says why", async () => {
  const k = order.backupKey;
  const before = bucket.calls.length;
  for (const recipient of [undefined, "", "age1nope"]) {
    order.backupKey = { ...k, recipient };
    try {
      await assert.rejects(runBackup({ now: () => new Date("2026-12-27T06:00:00Z"), force: true }), (e) => e.code === "backup-key" && /no current backup recipient/.test(e.message));
    } finally { order.backupKey = k; }
  }
  assert.equal(bucket.calls.length, before, "nothing was sent");
  assert.deepEqual(readdirSync(join(GPDIR, "backup-out")), [], "nothing was packed");
});

test("no recipient is no backup", async () => {
  const kept = readFileSync(L.backup);
  rmSync(L.backup);
  try { assert.deepEqual(await runBackup({ force: true }), { state: "off" }); } finally { writeFileSync(L.backup, kept); }
});

test("the key and the token are never written to the state or the local folder", async () => {
  const state = readFileSync(join(GPDIR, "backup-state.json"), "utf8");
  for (const secret of [CREDS.secretAccessKey, CREDS.sessionToken]) assert.ok(!state.includes(secret));
  assert.ok(!existsSync(join(GPDIR, "backup-key.json")));
});

test("while a backup runs the pulse counts the agent busy, and the lock goes when the run ends", async () => {
  const { busyReasons } = await import("../pulse.mjs");
  writeFileSync(L.backupLock, JSON.stringify({ pid: process.pid, at: Date.now() }));
  try {
    assert.ok(busyReasons().includes("backup"), "a live run is busy");
    writeFileSync(L.backupLock, JSON.stringify({ pid: process.pid, at: Date.now() - 3 * 60 * 60 * 1000 }));
    assert.ok(!busyReasons().includes("backup"), "a lock hours old counts for nothing");
    writeFileSync(L.backupLock, JSON.stringify({ pid: 2 ** 22 + 12345, at: Date.now() }));
    assert.ok(!busyReasons().includes("backup"), "a lock whose process is gone counts for nothing");
  } finally { rmSync(L.backupLock, { force: true }); }
  put("work/agent/notes.md", "changed for the lock\n");
  await runBackup({ now: () => new Date("2026-12-27T06:00:00Z") });
  assert.ok(!existsSync(L.backupLock), "the run removed its lock");
});

test("an agent that just went idle starts a backup, and a busy one does not", async () => {
  rmSync(L.backupFailed, { force: true }); // the failed runs of the tests above are no backoff of this one
  const hosted = await import("../hosted.mjs");
  const started = [];
  hosted.setStartBackup(() => (started.push(1), "started"));
  writeFileSync(L.pulse, JSON.stringify({ status: "busy", at: Date.now() - 120_000 }));
  const r = await hosted.pulse({ fetchImpl: fetch, env: {} });
  assert.equal(r.sent, "idle");
  assert.equal(r.backup, "started");
  assert.equal(started.length, 1);
  writeFileSync(L.backupLock, JSON.stringify({ pid: process.pid, at: Date.now() }));
  try {
    const busy = await hosted.pulse({ fetchImpl: fetch, env: {} });
    assert.notEqual(busy.sent, "idle");
    assert.equal(started.length, 1, "no backup while one runs");
  } finally { rmSync(L.backupLock, { force: true }); }
});

test("a key with no folders of this agent, or a whole folder of every agent, is refused before anything is packed", async () => {
  const k = order.backupKey;
  const before = bucket.calls.length;
  try {
    for (const prefixes of [undefined, [], ["daily/", "weekly/"], ["daily/0123456789abcdef/"], ["daily/x/", "weekly/x/"]]) {
      order.backupKey = { ...k, prefixes };
      await assert.rejects(runBackup({ now: () => new Date("2026-12-28T06:00:00Z"), force: true }), (e) => e.code === "backup-key", JSON.stringify(prefixes));
    }
  } finally { order.backupKey = k; }
  assert.equal(bucket.calls.length, before);
});

test("nothing changed for six days is a backup all the same, so a recent copy is there before daily/ expires", async () => {
  const kept = JSON.parse(readFileSync(join(GPDIR, "backup-state.json"), "utf8"));
  writeFileSync(join(GPDIR, "backup-state.json"), JSON.stringify({ ...kept, date: "2027-01-01" }));
  const { fingerprint } = await import("../backuprun.mjs");
  writeFileSync(join(GPDIR, "backup-state.json"), JSON.stringify({ ...kept, date: "2027-01-01", fingerprint: fingerprint() }));
  assert.equal((await runBackup({ now: () => new Date("2027-01-06T06:00:00Z") })).state, "current", "five days");
  assert.equal((await runBackup({ now: () => new Date("2027-01-07T06:00:00Z") })).state, "backed-up", "six days");
});

for (const how of ["refused", "not answered"]) {
  test(`a report the order service ${how} is not done: the next round reports the same backup again, until it is confirmed, and packs nothing again`, async () => {
    const day = how === "refused" ? "2027-02-01" : "2027-02-08";
    put("work/agent/notes.md", `changed for the ${how} report\n`);
    if (how === "refused") order.backupDoneStatus = 503;
    else order.backupDoneHang = true;
    let first;
    try {
      first = await runBackup({ now: () => new Date(`${day}T06:00:00Z`) });
    } finally {
      order.backupDoneStatus = undefined;
      order.backupDoneHang = false;
    }
    assert.equal(first.state, "backed-up");
    assert.equal(first.reported, false, `${how}: not reported`);
    assert.equal(JSON.parse(readFileSync(join(GPDIR, "backup-state.json"), "utf8")).reported, false, "and kept so");
    const confirmed = (order.backupsDone ?? []).length;
    const uploads = bucket.calls.filter((c) => c.startsWith("PUT") || c.includes("?uploads")).length;
    // The next round, the same day: nothing is due, but the backup is reported again, and now confirmed.
    const next = await runBackup({ now: () => new Date(`${day}T07:00:00Z`) });
    assert.equal(next.state, "current");
    assert.equal(next.reportedAgain, true);
    assert.equal(next.reported, true);
    assert.equal((order.backupsDone ?? []).length, confirmed + 1, "the order service has it now");
    assert.deepEqual(order.backupsDone.at(-1), { objects: first.objects, sha256: first.sha256, size: first.size }, "the same backup");
    assert.equal(bucket.calls.filter((c) => c.startsWith("PUT") || c.includes("?uploads")).length, uploads, "nothing packed or sent again");
    assert.equal(JSON.parse(readFileSync(join(GPDIR, "backup-state.json"), "utf8")).reported, true);
    // Confirmed: not reported a third time.
    const tries = order.backupDoneTries.length;
    assert.equal((await runBackup({ now: () => new Date(`${day}T08:00:00Z`) })).reportedAgain, false);
    assert.equal(order.backupDoneTries.length, tries);
  });
}

test("a backup that keeps failing lets the box go quiet: after a failure no run starts until its backoff ends, longer after each, and a good run clears it", async () => {
  const { BACKOFF_FIRST_MS, backingOff } = await import("../backupstate.mjs");
  const hosted = await import("../hosted.mjs");
  rmSync(L.backupFailed, { force: true });
  const k = order.backupKey;
  const t0 = Date.parse("2027-03-01T06:00:00Z");
  put("work/agent/notes.md", "changed, for the backoff\n");
  order.backupKey = null; // the key step fails, every time
  try {
    await assert.rejects(runBackup({ now: () => new Date(t0) }), (e) => e.code === "backup-key");
    const f1 = JSON.parse(readFileSync(L.backupFailed, "utf8"));
    assert.deepEqual([f1.at, f1.count, f1.step], [t0, 1, "backup-key"], "the failed try is kept");
    assert.equal((await runBackup({ now: () => new Date(t0 + 60_000) })).state, "backing-off", "the next run waits");
    // The idle pulse starts nothing while it waits, so the box can go quiet.
    const started = [];
    hosted.setStartBackup(() => (started.push(1), "started"));
    writeFileSync(L.pulse, JSON.stringify({ status: "busy", at: t0 - 120_000 }));
    const quiet = await hosted.pulse({ fetchImpl: fetch, env: {}, now: t0 + 120_000 });
    assert.equal(quiet.sent, "idle");
    assert.equal(started.length, 0, "no run started while it backs off");
    assert.equal(quiet.backup, undefined);
    // After the first backoff it tries again; a second failure waits twice as long.
    await assert.rejects(runBackup({ now: () => new Date(t0 + BACKOFF_FIRST_MS + 1) }), (e) => e.code === "backup-key");
    assert.equal(JSON.parse(readFileSync(L.backupFailed, "utf8")).count, 2);
    assert.notEqual(backingOff(t0 + BACKOFF_FIRST_MS + 1 + BACKOFF_FIRST_MS + 60_000), null, "still waiting: the second backoff is twice the first");
    assert.equal(backingOff(t0 + BACKOFF_FIRST_MS + 1 + 2 * BACKOFF_FIRST_MS + 1), null);
    // A forced run does not wait.
    await assert.rejects(runBackup({ now: () => new Date(t0 + BACKOFF_FIRST_MS + 2), force: true }), (e) => e.code === "backup-key");
  } finally {
    order.backupKey = k;
  }
  // A good run clears it.
  const later = t0 + 10 * BACKOFF_FIRST_MS;
  assert.equal((await runBackup({ now: () => new Date(later) })).state, "backed-up");
  assert.equal(existsSync(L.backupFailed), false, "a good run clears the backoff");
});

// --- who may run, and when: a restore on this box, one run at a time, the first backup, and a failure that is told ---

const STATE = L.backupState;
const readState = () => JSON.parse(readFileSync(STATE, "utf8"));
const hostedModule = () => import("../hosted.mjs");
const sent = () => bucket.calls.length;
// One look of the pulse with a start that only counts: { r, started }.
async function look({ now = Date.now(), env = {} } = {}) {
  const hosted = await hostedModule();
  const started = [];
  hosted.setStartBackup((at) => (started.push(at), "started"));
  return { r: await hosted.pulse({ fetchImpl: fetch, env, now, proc: "/nowhere" }), started: started.length };
}
const agentState = (line) => writeFileSync(L.agentState, `${line} 2027-04-01T00:00:00Z\n`);
// A box as it is before its first backup, with its agent running and nothing to do.
const fresh = () => {
  for (const f of [STATE, L.backupFailed, L.backupLock, L.restoreRun, L.restoreFailed]) rmSync(f, { force: true });
  writeFileSync(L.pulse, JSON.stringify({ status: "idle", at: Date.now() }));
  agentState("running");
};
// Another process of this machine, that does nothing: { pid, end }.
const other = async () => {
  const p = spawn("sleep", ["600"], { stdio: "ignore" });
  await new Promise((r) => p.once("spawn", r));
  return { pid: p.pid, end: () => new Promise((r) => { p.once("exit", r); p.kill("SIGKILL"); }) };
};

for (const [how, file, why] of [
  ["open", () => [L.restoreRun, { run: "ab".repeat(16), nonce: "cd".repeat(32) }], "restore-open"],
  ["failed", () => [L.restoreFailed, { run: "ab".repeat(16), step: "write", path: "work/x", at: "2027-04-01T05:00:00.000Z" }], "restore-failed"],
  ["over for good", () => [L.restoreFailed, { run: "ab".repeat(16), step: "restore-over", at: "2027-04-01T05:00:00.000Z", over: true }], "restore-failed"],
]) {
  test(`a box whose restore is ${how} makes no backup, not from the pulse, not by hand and not with --force, and says which it is`, async () => {
    fresh();
    put("work/agent/notes.md", `changed on a box whose restore is ${how}\n`);
    const [path, value] = file();
    writeFileSync(path, JSON.stringify(value));
    const asked = order.calls.length;
    try {
      for (const force of [false, true]) {
        const r = await runBackup({ now: () => new Date("2027-04-01T06:00:00Z"), force });
        assert.equal(r.state, "held");
        assert.equal(r.held.why, why);
      }
      assert.equal(order.calls.length, asked, "no key was asked for");
      assert.ok(!existsSync(L.backupLock), "and no lock is left");
      // The pulse: neither a first backup nor one after work, and its own output says why.
      assert.deepEqual([(await look()).started, (await look()).r.held], [0, why]);
      writeFileSync(L.pulse, JSON.stringify({ status: "busy", at: Date.now() - 120_000 }));
      const after = await look();
      assert.deepEqual([after.r.sent, after.r.backup, after.started], ["idle", "held", 0]);
      const { makeOut } = await import("../out.mjs");
      const so = [];
      await (await hostedModule()).hosted(["pulse"], makeOut({ write: (t) => so.push(t) }, { write() {} }), { env: {} });
      assert.match(so.join(""), /^GP_BACKUP=held$/m);
      assert.match(so.join(""), new RegExp(`^GP_BACKUP_HELD=${why}$`, "m"));
      const { backupLines } = await import("../backupstate.mjs");
      const lines = backupLines();
      assert.deepEqual(lines.slice(0, 2), [["BACKUP", "held"], ["BACKUP_HELD", why]]);
      if (value.path) assert.ok(lines.some(([k, v]) => k === "BACKUP_HELD_PATH" && v === "work/x"));
    } finally { rmSync(path, { force: true }); }
    assert.equal((await look()).started, 1, "with no restore in the way it does");
  });
}

test("an agent with no good backup makes its first one as soon as it runs and has nothing to do; after that only its work starts one", async () => {
  fresh();
  agentState("starting");
  assert.equal((await look()).started, 0, "not before the agent runs");
  agentState("needs-claude");
  assert.equal((await look()).started, 0, "nor while it waits for its owner's sign-in");
  agentState("running");
  mkdirSync(L.startState, { recursive: true });
  writeFileSync(join(L.startState, "turn"), "busy p1\n");
  assert.equal((await look()).started, 0, "nor while it works");
  rmSync(join(L.startState, "turn"));
  writeFileSync(L.pulse, JSON.stringify({ status: "idle", at: Date.now() }));
  const first = await look();
  assert.deepEqual([first.r.sent, first.r.backup, first.started], ["quiet", "started", 1], "awake with nothing to do: no work was needed");
  assert.equal((await runBackup({ now: () => new Date("2027-04-02T06:00:00Z") })).state, "backed-up");
  // The run said `busy` as it began to work, so the next look says `idle` and starts a run that finds nothing to do, says nothing, and ends it there.
  const after = await look();
  assert.deepEqual([after.r.sent, after.started], ["idle", 1]);
  assert.equal((await runBackup({ now: () => new Date("2027-04-02T06:01:00Z") })).state, "current");
  assert.equal((await look()).started, 0, "it has one now, so it waits for work");
  assert.equal((await look({ now: Date.now() + 5 * 24 * 3600e3 })).started, 0, "for as long as it takes");
  writeFileSync(L.pulse, JSON.stringify({ status: "busy", at: Date.now() - 120_000 }));
  assert.equal((await look()).started, 1, "and work, once done, starts one");
  // With backups off nothing starts.
  const kept = readFileSync(L.backup);
  rmSync(L.backup);
  rmSync(STATE);
  try { assert.equal((await look()).started, 0); } finally { writeFileSync(L.backup, kept); }
});

test("the first backup waited for no work, so it is not its day's: the first work is backed up the same day, and then the day has had its one", async () => {
  fresh();
  const at = (h) => ({ now: () => new Date(`2027-04-03T${h}:00:00Z`) });
  assert.equal((await runBackup(at("06"))).state, "backed-up");
  assert.equal((await runBackup(at("07"))).state, "current", "nothing changed");
  put("work/agent/notes.md", "the first work\n");
  assert.equal((await runBackup(at("08"))).state, "backed-up");
  put("work/agent/notes.md", "more work\n");
  assert.equal((await runBackup(at("09"))).state, "current");
});

test("a first backup that fails waits like any other: the pulse, seconds later, starts none until the wait is over", async () => {
  fresh();
  const { BACKOFF_FIRST_MS } = await import("../backupstate.mjs");
  const k = order.backupKey;
  order.backupKey = null;
  const t0 = Date.now();
  try { await assert.rejects(runBackup({ now: () => new Date(t0) })); } finally { order.backupKey = k; }
  assert.equal((await look({ now: t0 + 15_000 })).started, 0);
  assert.equal((await look({ now: t0 + BACKOFF_FIRST_MS - 1 })).started, 0);
  assert.equal((await look({ now: t0 + BACKOFF_FIRST_MS })).started, 1);
});

test("a run that failed after an hour waits from its failure, not from its start", async () => {
  fresh();
  const k = order.backupKey;
  order.backupKey = null;
  const times = ["2027-04-04T06:00:00Z", "2027-04-04T07:00:00Z"];
  try { await assert.rejects(runBackup({ now: () => new Date(times.length > 1 ? times.shift() : times[0]) })); } finally { order.backupKey = k; }
  assert.equal(JSON.parse(readFileSync(L.backupFailed, "utf8")).at, Date.parse("2027-04-04T07:00:00Z"));
});

test("never two at once: a run finds the lock of another that lives and does nothing, and the lock of one that is gone, or whose pid is another process now, or is hours old, is taken over and counted", async () => {
  const { backupRunning, lockHeld } = await import("../backupstate.mjs");
  const o = await other();
  const at = Date.parse("2027-04-05T06:00:00Z");
  const lock = (v) => writeFileSync(L.backupLock, JSON.stringify({ pid: o.pid, at, ...v }));
  try {
    fresh();
    lock({});
    const before = sent();
    for (const force of [false, true]) assert.equal((await runBackup({ now: () => new Date(at + 60_000), force })).state, "running");
    assert.equal(sent(), before);
    assert.equal(JSON.parse(readFileSync(L.backupLock, "utf8")).pid, o.pid, "the lock is still the other's");
    assert.equal(existsSync(L.backupFailed), false);
    for (const [what, v, step] of [["gone", { pid: 2 ** 22 + 12345 }, "backup-killed"], ["another process has its pid", { start: "another-boot:1" }, "backup-killed"], ["hours old", { at: at - 3 * 3600e3 }, "backup-too-long"]]) {
      fresh();
      order.backupsFailed = [];
      lock(v);
      assert.equal(lockHeld(at), false, what);
      assert.equal(backupRunning(at), false, what);
      assert.equal((await runBackup({ now: () => new Date(at) })).state, "backing-off", `${what}: it counts as a failed run, so the next waits`);
      assert.equal(JSON.parse(readFileSync(L.backupFailed, "utf8")).step, step, what);
      assert.deepEqual(order.backupsFailed, [{ step: step.slice("backup-".length), count: 1 }], what);
      assert.ok(!existsSync(L.backupLock));
      assert.equal((await runBackup({ now: () => new Date(at), force: true })).state, "backed-up", what);
      assert.ok(!existsSync(L.backupLock));
    }
  } finally { await o.end(); }
});

test("the pulse finds the lock of a run that was killed: it is counted and told once, and the next run waits", async () => {
  fresh();
  order.backupsFailed = [];
  writeFileSync(L.backupLock, JSON.stringify({ pid: 2 ** 22 + 12345, at: Date.now() }));
  assert.equal((await look()).started, 0);
  assert.equal((await look()).started, 0);
  assert.deepEqual(order.backupsFailed, [{ step: "killed", count: 1 }]);
});

test("a run that only looks whether a backup is due is not work, so a box that has gone idle does not go busy and idle for ever", async () => {
  const { takeLock, lockWorks, releaseLock } = await import("../backupstate.mjs");
  const { busyReasons } = await import("../pulse.mjs");
  fresh();
  const now = Date.now();
  assert.equal(takeLock(process.pid, now), true);
  assert.ok(!busyReasons({ env: {}, now, proc: "/nowhere" }).includes("backup"));
  assert.equal((await look({ now })).started, 0, "and none starts beside it");
  lockWorks(now);
  assert.ok(busyReasons({ env: {}, now, proc: "/nowhere" }).includes("backup"));
  releaseLock(process.pid + 1);
  assert.ok(existsSync(L.backupLock), "only its own process lets it go");
  releaseLock();
  assert.ok(!existsSync(L.backupLock));
});

test("the run the pulse starts has the lock from its start, with its own pid: the next look starts no second one, and the run makes the first backup by itself", async () => {
  const hosted = await import(`../hosted.mjs?real`);
  fresh();
  put("work/agent/notes.md", "for a run of its own\n");
  const done = order.backupsDone.length;
  let working = false;
  order.onBackupDone = async () => { working = (await import("../backupstate.mjs")).backupRunning(Date.now()); };
  const env = {};
  try {
    const r = await hosted.pulse({ env, proc: "/nowhere" });
    assert.equal(r.backup, "started");
    const lock = JSON.parse(readFileSync(L.backupLock, "utf8"));
    assert.ok(Number.isInteger(lock.pid) && lock.pid !== process.pid, "the child's pid");
    const again = await hosted.pulse({ env, proc: "/nowhere" });
    assert.equal(again.backup, undefined);
    for (let n = 0; n < 200 && existsSync(L.backupLock); n++) await new Promise((r) => setTimeout(r, 100));
    assert.ok(!existsSync(L.backupLock), "the run let it go");
    assert.equal(order.backupsDone.length, done + 1, "one backup, once");
    assert.equal(working, true, "it was work while it ran");
    assert.equal(readState().reported, true);
    assert.ok(!existsSync(L.backupFailed));
  } finally { order.onBackupDone = undefined; }
});

test("each failed run is told to the order service, with its step and how many in a row; a service with no such route, or none at all, changes nothing", async () => {
  fresh();
  order.backupsFailed = [];
  const { backupFailing } = await import("../backupstate.mjs");
  const run = (day) => runBackup({ now: () => new Date(`2027-05-0${day}T06:00:00Z`), force: true });
  const k = order.backupKey;
  put("work/agent/notes.md", "for the failures\n");
  order.backupKey = null;
  try {
    await assert.rejects(run(1), (e) => e.code === "backup-key");
    await assert.rejects(run(2), (e) => e.code === "backup-key");
    assert.deepEqual(order.backupsFailed, [{ step: "key", count: 1 }, { step: "key", count: 2 }]);
    assert.deepEqual(backupFailing(), { step: "key", count: 2, since: "2027-05-01T06:00:00.000Z" }, "since the first of them");
    order.backupFailedStatus = 404;
    await assert.rejects(run(3), (e) => e.code === "backup-key", "the run's own error");
    order.backupFailedStatus = undefined;
  } finally { order.backupKey = k; }
  bucket.corrupt = true;
  try { await assert.rejects(run(4), (e) => e.code === "backup-readback"); } finally { bucket.corrupt = false; }
  // Storage that answers nothing is the upload's failure.
  const noStorage = (url, init) => (String(url).startsWith(bucket.endpoint) ? Promise.reject(new TypeError("fetch failed")) : fetch(url, init));
  await assert.rejects(runBackup({ now: () => new Date("2027-05-05T06:00:00Z"), force: true, fetchImpl: noStorage }), (e) => e.code === "backup-upload");
  assert.deepEqual(order.backupsFailed.slice(2), [{ step: "readback", count: 4 }, { step: "upload", count: 5 }]);
  assert.equal((await run(6)).state, "backed-up");
  assert.equal(backupFailing(), null, "a good run ends it");
  assert.equal(order.backupsFailed.length, 4);
});

test("while the order service runs a restore of the agent it gives no key: the box makes none, waits, and does not tell the service what it knows", async () => {
  fresh();
  order.backupsFailed = [];
  order.backupHeld = true;
  const t0 = Date.now();
  try { await assert.rejects(runBackup({ now: () => new Date(t0) }), (e) => e.code === "backup-restore-open"); } finally { order.backupHeld = false; }
  assert.deepEqual(order.backupsFailed, []);
  assert.equal((await look({ now: t0 + 15_000 })).started, 0);
});

const refuse = (status, answer) => { order.backupDoneStatus = status; order.backupDoneAnswer = answer; };

test("an agent the order service has no place for yet has not failed: nothing is counted or told, it is no work, and the box asks again after the same wait each time", async () => {
  fresh();
  const { BACKOFF_FIRST_MS, backingOff, backupFailing, backupRunning } = await import("../backupstate.mjs");
  put("work/agent/notes.md", "no place yet\n");
  order.backupsFailed = [];
  let t = Date.parse("2027-07-14T06:00:00Z");
  writeFileSync(L.backupFailed, JSON.stringify({ step: "backup-key", count: 4, since: 1, at: 1 })); // it did not answer before, and now it does
  const working = [];
  order.onBackupKey = () => working.push(backupRunning(t));
  order.backupNoPlace = true;
  try {
    for (let n = 0; n < 4; n++) {
      assert.deepEqual([(await runBackup({ now: () => new Date(t) })).state, backupFailing(), order.backupsFailed], ["not-yet", null, []]);
      assert.equal((await runBackup({ now: () => new Date(t + 60_000) })).state, "backing-off", "not asked at every look");
      assert.equal(backingOff(t) - t, BACKOFF_FIRST_MS);
      t = backingOff(t);
    }
    assert.deepEqual(working, [false, false, false, false]);
    assert.equal(existsSync(L.backupState), false);
    // A failure after it is the first in a row.
    order.backupNoPlace = false;
    order.backupHeld = true;
    await assert.rejects(runBackup({ now: () => new Date(t) }));
    assert.equal(backupFailing().count, 1);
  } finally { order.backupNoPlace = order.backupHeld = false; order.onBackupKey = undefined; }
  assert.equal((await runBackup({ now: () => new Date(backingOff(t)) })).state, "backed-up", "once it has its place");
});

test("a backup's report that is still owed is counted on while the order service has no place for the next one", async () => {
  fresh();
  const { backingOff, backupFailing } = await import("../backupstate.mjs");
  let t = Date.parse("2027-07-16T06:00:00Z");
  try {
    refuse(503);
    assert.equal((await runBackup({ now: () => new Date(t) })).reported, false);
    order.backupNoPlace = true;
    put("work/agent/notes.md", "the next day's work\n");
    t += 24 * 60 * 60 * 1000;
    const r = await runBackup({ now: () => new Date(t) });
    assert.deepEqual([r.state, r.reported, backupFailing().step, backupFailing().count], ["not-yet", false, "report", 2]);
    order.backupsFailed = [];
    refuse(409, { ok: false, error: "conflict", reason: "restore_open" });
    t = backingOff(t);
    await runBackup({ now: () => new Date(t) });
    assert.deepEqual([backupFailing().count, order.backupsFailed], [3, []], "a refusal the service knows of is not told here either");
    refuse(undefined);
    assert.equal((await runBackup({ now: () => new Date(backingOff(t)) })).reported, true);
    assert.equal(backupFailing(), null);
  } finally { refuse(undefined); order.backupNoPlace = false; }
});

test("the report waits for minutes, since the order service copies a large pack before it answers; every other call waits seconds", async () => {
  fresh();
  const { REPORT_WAIT_MS } = await import("../backuprun.mjs");
  const real = AbortSignal.timeout;
  const waits = new Map();
  let last = 0;
  AbortSignal.timeout = (ms) => ((last = ms), real.call(AbortSignal, ms));
  const seen = (url, init) => { if (init.signal) waits.set(new URL(url).pathname, last); return fetch(url, init); };
  try { await runBackup({ now: () => new Date("2027-05-10T06:00:00Z"), force: true, fetchImpl: seen }); } finally { AbortSignal.timeout = real; }
  assert.equal(REPORT_WAIT_MS, 300_000);
  assert.deepEqual([waits.get("/v1/machine/backup-done"), waits.get("/v1/machine/backup-key")], [REPORT_WAIT_MS, 20_000]);
});

test("a backup is kept before its report is sent, and its pack is gone from the disk: a run that ends in that wait has lost nothing", async () => {
  fresh();
  let then = null;
  order.onBackupDone = () => { then = { state: existsSync(STATE) ? readState() : {}, out: readdirSync(join(GPDIR, "backup-out")) }; };
  let r;
  try { r = await runBackup({ now: () => new Date("2027-05-11T06:00:00Z") }); } finally { order.onBackupDone = undefined; }
  assert.deepEqual([then.state.reported, then.state.sha256, then.out], [false, r.sha256, []]);
  assert.equal(readState().reported, true);
});

test("an unconfirmed report is sent again without new work, not at every look, and never holds up the next backup for more than an hour", async () => {
  fresh();
  const { REPORT_BACKOFF_MS, backingOff, backupFailing } = await import("../backupstate.mjs");
  order.backupsFailed = [];
  const t0 = Date.now();
  order.backupDoneStatus = 503;
  try {
    assert.equal((await runBackup({ now: () => new Date(t0) })).reported, false);
    assert.deepEqual([backupFailing().step, backupFailing().count], ["report", 1]);
    assert.equal((await look({ now: t0 + 15_000 })).started, 0, "not at once");
    let t = t0;
    for (let n = 0; n < 8; n++) {
      t = backingOff(t);
      assert.equal((await look({ now: t })).started, 1, "again, with no work in between");
      assert.equal((await runBackup({ now: () => new Date(t) })).reported, false);
      assert.ok(backingOff(t) - t <= REPORT_BACKOFF_MS);
    }
    assert.deepEqual(order.backupsFailed.map((f) => [f.step, f.count]), [3, 4, 5, 6, 7, 8, 9].map((n) => ["report", n]), "told from the third in a row on: one or two are an outage that passes");
    order.backupDoneStatus = undefined;
    const good = await runBackup({ now: () => new Date(backingOff(t)) });
    assert.deepEqual([good.reported, backupFailing()], [true, null]);
    assert.equal((await look({ now: t + 24 * 3600e3 })).started, 0, "confirmed: it waits for work again");
  } finally { order.backupDoneStatus = undefined; }
});

test("reports refused in a row are told although each is of a new backup, whatever the refusal says, and one that is taken ends the count", async () => {
  fresh();
  const { backupFailing } = await import("../backupstate.mjs");
  order.backupsFailed = [];
  const day = async (n) => { put("work/agent/notes.md", `day ${n} of the refused reports\n`); return runBackup({ now: () => new Date(`2027-07-0${n}T06:00:00Z`) }); };
  try {
    refuse(429, { ok: false, error: "rate_limited" });
    for (const n of [1, 2]) assert.deepEqual([(await day(n)).state, order.backupsFailed], ["backed-up", []], `day ${n}: a good backup, and nothing is told yet`);
    refuse(503);
    assert.deepEqual([(await day(3)).reported, order.backupsFailed], [false, [{ step: "report", count: 3 }]]);
    refuse(undefined);
    assert.equal((await day(4)).reported, true);
    assert.equal(backupFailing(), null);
    refuse(503);
    await day(5);
    assert.deepEqual([backupFailing().count, order.backupsFailed.length], [1, 1], "the next refusal is the first again");
    // Taken at last, and the new backup's own is refused: the first again, too.
    let n = 0;
    order.onBackupDone = () => refuse(n++ === 0 ? undefined : 503);
    assert.deepEqual([(await day(6)).reported, backupFailing().count], [false, 1]);
    // The old one's refused once more, and the new backup's own taken: the order service has the newest, so nothing is owed.
    n = 0;
    order.onBackupDone = () => refuse(n++ === 0 ? 503 : undefined);
    assert.deepEqual([(await day(7)).reported, backupFailing()], [true, null]);
  } finally { order.onBackupDone = undefined; refuse(undefined); }
});

test("a good backup ends the failures of other steps: the report it still owes starts at one", async () => {
  fresh();
  const { backupFailing } = await import("../backupstate.mjs");
  put("work/agent/notes.md", "after two failed uploads\n");
  writeFileSync(L.backupFailed, JSON.stringify({ step: "backup-upload", count: 2, since: 1, at: 1 }));
  order.backupsFailed = [];
  try {
    refuse(503);
    assert.equal((await runBackup({ now: () => new Date("2027-07-10T06:00:00Z") })).state, "backed-up");
    assert.deepEqual([backupFailing().step, backupFailing().count, order.backupsFailed], ["report", 1, []]);
  } finally { refuse(undefined); }
});

test("a report refused because a restore of the agent is under way is never told, however often: the order service runs it", async () => {
  fresh();
  const { backingOff, backupFailing } = await import("../backupstate.mjs");
  order.backupsFailed = [];
  let t = Date.parse("2027-07-12T06:00:00Z");
  try {
    refuse(409, { ok: false, error: "conflict", reason: "restore_open" });
    for (let n = 0; n < 5; n++) {
      assert.equal((await runBackup({ now: () => new Date(t) })).reported, false);
      t = backingOff(t);
    }
    assert.deepEqual([backupFailing().count, order.backupsFailed], [5, []]);
  } finally { refuse(undefined); }
});

test("what the pack left out is kept with the backup, and comes with the run's result", async () => {
  fresh();
  put("work/agent/.env", "A=made up\n");
  try {
    const r = await runBackup({ now: () => new Date("2027-05-12T06:00:00Z") });
    assert.ok(r.left_out.count >= 1);
    assert.ok(r.left_out.items.some((i) => i.path === "work/agent/.env" && i.why));
    assert.deepEqual(readState().left_out, r.left_out);
    const { backupStatus } = await import("../backupstate.mjs");
    assert.deepEqual([backupStatus().state, backupStatus().last, backupStatus().left_out], ["on", "2027-05-12", r.left_out.count]);
  } finally { rmSync(join(data, "work/agent/.env")); }
});

test("a killed run's pack goes at the next run and at the box's start, and the pack of a run that lives stays", async () => {
  const { clearLeftovers } = await import("../backupstate.mjs");
  const dir = join(GPDIR, "backup-out");
  const names = ["4194000-1.age", "4194000-1.age.tmp-4194000"];
  const leave = () => names.forEach((n) => writeFileSync(join(dir, n), "left"));
  fresh();
  leave();
  await runBackup({ now: () => new Date("2027-05-13T06:00:00Z") });
  assert.deepEqual(readdirSync(dir), []);
  leave();
  const { makeOut } = await import("../out.mjs");
  assert.equal(await (await hostedModule()).hosted(["start"], makeOut({ write() {} }, { write() {} }), { env: {}, lookup: async () => [{ address: "93.184.216.34" }] }), 0);
  assert.deepEqual(readdirSync(dir), []);
  const o = await other();
  try {
    leave();
    writeFileSync(join(dir, `${o.pid}-2.age`), "being sent");
    writeFileSync(L.backupLock, JSON.stringify({ pid: o.pid, at: Date.now() }));
    clearLeftovers(Date.now());
    assert.deepEqual(readdirSync(dir), [`${o.pid}-2.age`]);
  } finally { await o.end(); rmSync(L.backupLock, { force: true }); clearLeftovers(Date.now()); }
});
