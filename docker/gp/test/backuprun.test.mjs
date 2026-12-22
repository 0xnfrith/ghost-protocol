// backuprun.mjs: one backup end to end, against a stand-in order service and a stand-in bucket on 127.0.0.1. A short-lived key from the order service; the
// pack; daily/ and, once a week, weekly/; in parts when it is large; each object read back and held to the pack's SHA-256; the report; and at most one a day,
// only when something changed. Signature V4 is held to AWS's own worked example. Made-up values only.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash, createHmac, randomBytes } from "node:crypto";
import { createServer } from "node:http";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync, readdirSync } from "node:fs";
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
  const { BACKOFF_FIRST_MS, backingOff } = await import("../backuprun.mjs");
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
