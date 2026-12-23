// gp-github-review through the broker: the client (src/review-broker.mjs, reached from github-review.mjs's main
// when GP_SITREP_URL is set) against a stand-in the broker on 127.0.0.1 that checks what the real one checks of the
// request (the NIP-98 event: its signature, kind, its four tags and nothing else, the exact address, POST, the body's
// sha256, a nonce never seen before, a created_at within 60 s; the body's exact fields), and answers as it is told.
// Both signers: the agent's key file (a box where the agent holds it) and the key service's git.sock (an exe.dev VM), whose review-broker
// op (src/git-auth.mjs) signs for the broker's review endpoint at its pinned address and for nothing else.
// Keys are made here, at run time; none is written anywhere but this test's own temporary folder.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer as createHttpServer } from "node:http";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { verifyEvent } from "nostr-tools/pure";
import { answer, relayGitOrigin, brokerSign } from "../src/git-auth.mjs";
import { chooseSigner, defaultKeyFileOf, keyServiceFolder, brokerReviewUrl } from "../src/review-broker.mjs";
import { keySigner } from "../src/signer.mjs";
import { ADAPTER, identity } from "./helpers.mjs";

const CLIENT = join(ADAPTER, "..", "..", "tools", "github-review", "gp-github-review");
const agent = identity();
const signer = await keySigner(agent.secret);
const dir = mkdtempSync(join(tmpdir(), "gp-review-broker-"));
after(() => rmSync(dir, { recursive: true, force: true }));
const KEY_FILE = join(dir, "agent.key");
writeFileSync(KEY_FILE, `${agent.hex}\n`, { mode: 0o600 });
const SHA = "a".repeat(40);
// The data folders the client is run with (GP_DATA), so its default key file is never the one of the box the test
// runs on: an empty one, and one whose .gp/agent.key is another key than the agent's, as a box's own key would be.
const NO_DATA = join(dir, "data-empty");
mkdirSync(NO_DATA);
function dataWithKey(name, hex) {
  const data = join(dir, name);
  mkdirSync(join(data, ".gp"), { recursive: true });
  writeFileSync(join(data, ".gp", "agent.key"), `${hex}\n`, { mode: 0o600 });
  return data;
}
const BOX_DATA = dataWithKey("data-box", identity().hex);

// ---------------------------------------------------------------- the stand-in the broker

const broker = { requests: [], seenNonces: new Set(), seenIds: new Set(), reply: null, problems: [], url: "" };
let server;
before(async () => {
  server = createHttpServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const raw = Buffer.concat(chunks);
      const problem = checkRequest(req, raw);
      broker.requests.push({ problem, body: raw.toString("utf8") });
      if (problem) {
        broker.problems.push(problem);
        res.writeHead(401, { "Content-Type": "application/json" });
        return res.end(JSON.stringify({ ok: false, check: "signature", why: problem }));
      }
      const [status, body, type = "application/json"] = broker.reply ?? [200, { ok: true, posted: true, review_id: 1, app: "section9-reviewer" }];
      res.writeHead(status, { "Content-Type": type });
      res.end(typeof body === "string" ? body : JSON.stringify(body));
    });
  });
  await new Promise((done) => server.listen(0, "127.0.0.1", done));
  broker.base = `http://127.0.0.1:${server.address().port}`;
  broker.url = `${broker.base}/github/review`;
});
after(() => server?.close());

/** What the broker's review endpoint checks of a request; the problem, or null. */
function checkRequest(req, raw) {
  if (req.method !== "POST" || req.url !== "/github/review") return "not POST /github/review";
  const auth = req.headers.authorization ?? "";
  broker.lastAuth = auth;
  if (!auth.startsWith("Nostr ")) return "no Nostr authorization";
  const b64 = auth.slice(6);
  if (b64.length > 8192) return "the event is too long";
  let ev;
  try {
    ev = JSON.parse(Buffer.from(b64, "base64").toString("utf8"));
  } catch {
    return "the event is not JSON";
  }
  if (!verifyEvent(ev)) return "bad signature";
  if (ev.kind !== 27235) return "not kind 27235";
  if (ev.pubkey !== agent.pubkey) return "not the agent's key";
  if (Math.abs(ev.created_at - Math.floor(Date.now() / 1000)) > 60) return "outside the window";
  const names = ev.tags.map((t) => t[0]).sort();
  if (names.join(",") !== "method,nonce,payload,u") return `tags are ${names.join(",")}`;
  const tag = (n) => ev.tags.find((t) => t[0] === n)[1];
  if (tag("u") !== broker.url) return "u is not the exact address";
  if (tag("method") !== "POST") return "method is not POST";
  if (tag("payload") !== createHash("sha256").update(raw).digest("hex")) return "payload is not the body's sha256";
  if (!tag("nonce") || broker.seenNonces.has(tag("nonce"))) return "nonce missing or seen";
  if (broker.seenIds.has(ev.id)) return "event seen";
  broker.seenNonces.add(tag("nonce"));
  broker.seenIds.add(ev.id);
  if (raw.length > 128 * 1024) return "body too long";
  let body;
  try {
    body = JSON.parse(raw.toString("utf8"));
  } catch {
    return "body not JSON";
  }
  // The body as the real broker's own body check holds it: five fields and no other, each to its rule.
  if (typeof body !== "object" || body === null || Array.isArray(body)) return "body not one object";
  if (!["body,event,head_sha,pr,repo", "body,comments,event,head_sha,pr,repo"].includes(Object.keys(body).sort().join(","))) return "body fields";
  if (typeof body.repo !== "string" || !/^[A-Za-z0-9][A-Za-z0-9-]{0,38}\/[A-Za-z0-9._-]{1,100}$/.test(body.repo)) return "repo";
  if (typeof body.pr !== "number" || !Number.isSafeInteger(body.pr) || body.pr < 1 || body.pr > 2_147_483_647) return "pr";
  if (typeof body.head_sha !== "string" || !/^[0-9a-f]{40}$/.test(body.head_sha)) return "head_sha";
  if (!["APPROVE", "REQUEST_CHANGES"].includes(body.event)) return "event";
  if (typeof body.body !== "string" || Buffer.byteLength(body.body, "utf8") > 60_000) return "body";
  if (body.event === "REQUEST_CHANGES" && body.body.trim() === "") return "REQUEST_CHANGES needs a body";
  return null;
}

function reset(reply = null) {
  broker.requests = [];
  broker.problems = [];
  broker.reply = reply;
}

// ---------------------------------------------------------------- the stand-in key service

/** A git.sock in its own folder, answering with git-auth.mjs's answer() for a key service pinned to `pinned`. Records the requests. */
async function keyService(label, pinned) {
  const folder = join(dir, label);
  mkdirSync(folder);
  const state = { signer, authTag: undefined, origin: relayGitOrigin("wss://relay.example.com"), broker: pinned };
  const requests = [];
  const srv = createServer((conn) => {
    let text = "";
    conn.on("data", async (chunk) => {
      text += chunk;
      const nl = text.indexOf("\n");
      if (nl < 0) return;
      const request = JSON.parse(text.slice(0, nl));
      requests.push(request);
      const { owner: _o, repo: _r, ...body } = await answer(state, request);
      conn.end(`${JSON.stringify(body)}\n`);
    });
  });
  await new Promise((done) => srv.listen(join(folder, "git.sock"), done));
  after(() => srv.close());
  return { folder, requests, state };
}

// Run with spawn, never spawnSync: the stand-ins answer from this process's event loop.
// The child's environment is built here: nothing of this process's is passed on, and its data folder is an empty one
// of the test's own unless a test names another, so no key file of the box's is ever read.
function client(args, env = {}, input = "") {
  return new Promise((done) => {
    const child = spawn(process.execPath, [CLIENT, ...args], { env: { PATH: process.env.PATH, GP_DATA: NO_DATA, ...env }, stdio: ["pipe", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (c) => (stdout += c));
    child.stderr.on("data", (c) => (stderr += c));
    child.on("close", (code) => done({ code, stdout, stderr }));
    child.stdin.end(input);
  });
}
const keyFileEnv = () => ({ GP_SITREP_URL: broker.base, GP_KEY_FILE: KEY_FILE });

// ---------------------------------------------------------------- the address

test("The broker's address: https (http to loopback only), trailing slashes off, then /github/review; nothing else", () => {
  assert.equal(brokerReviewUrl(undefined), null);
  assert.equal(brokerReviewUrl(""), null);
  assert.equal(brokerReviewUrl("https://broker.example.com"), "https://broker.example.com/github/review");
  assert.equal(brokerReviewUrl("https://BROKER.example.com/"), "https://broker.example.com/github/review");
  assert.equal(brokerReviewUrl("https://broker.example.com:443"), "https://broker.example.com/github/review");
  assert.equal(brokerReviewUrl("https://broker.example.com:8443"), "https://broker.example.com:8443/github/review");
  assert.equal(brokerReviewUrl("http://127.0.0.1:9"), "http://127.0.0.1:9/github/review");
  // The broker routes /github/review at its root alone (its http.ts matches the whole path), so an address with a path is refused here.
  for (const bad of ["https://broker.example.com/base", "https://broker.example.com/base/", "https://broker.example.com//", "http://broker.example.com", "ftp://broker.example.com", "https://u@example.com", "https://u:p@example.com", "https://broker.example.com/?a=1", "https://broker.example.com/?", "https://broker.example.com/#x", "not a url"]) {
    assert.throws(() => brokerReviewUrl(bad), /GP_SITREP_URL/, bad);
  }
});

// ---------------------------------------------------------------- the key service's signing action

const PINNED = "https://broker.example.com/github/review";
const pinnedState = () => ({ signer, authTag: ["auth", "x"], origin: relayGitOrigin("wss://relay.example.com"), broker: PINNED });
const PAYLOAD = "b".repeat(64);
const ask = (fields) => answer(pinnedState(), { op: "review-broker", method: "POST", url: PINNED, payload: PAYLOAD, ...fields });

test("the key service signs the broker's review endpoint: exactly u, method POST, payload and a nonce, at the pinned address, no owner tag", async () => {
  const a = await ask({});
  assert.equal(a.ok, true);
  const ev = JSON.parse(Buffer.from(a.event, "base64").toString("utf8"));
  assert.ok(verifyEvent(ev));
  assert.equal(ev.kind, 27235);
  assert.equal(ev.pubkey, agent.pubkey);
  assert.equal(ev.tags.length, 4);
  assert.deepEqual(ev.tags.slice(0, 3), [["u", PINNED], ["method", "POST"], ["payload", PAYLOAD]]);
  assert.equal(ev.tags[3][0], "nonce");
  assert.match(ev.tags[3][1], /^[0-9a-f]{32}$/);
  assert.notEqual(JSON.parse(Buffer.from((await ask({})).event, "base64").toString("utf8")).tags[3][1], ev.tags[3][1], "a new nonce each time");
  assert.ok(Math.abs(ev.created_at - Date.now() / 1000) < 5);
  // The git sign-in and the ping are as they were.
  assert.equal((await answer(pinnedState(), { op: "ping" })).pubkey, agent.pubkey);
  assert.equal((await answer(pinnedState(), { op: "sign", protocol: "https", host: "relay.example.com", path: `git/${agent.pubkey}/hive` })).ok, true);
});

test("the key service refuses any other address than the pinned one", async () => {
  for (const url of [
    "https://other.example.com/github/review",
    "https://broker.example.com/github/token",
    "https://broker.example.com/github/review/",
    "https://broker.example.com/github/review?x=1",
    "https://BROKER.example.com/github/review",
    "http://broker.example.com/github/review",
    "https://u@example.com/github/review",
    "https://broker.example.com.evil/github/review",
    "https://broker.example.com/x/../github/review",
    "",
    undefined,
    42,
  ]) {
    const a = await ask({ url });
    assert.equal(a.ok, false, String(url));
    assert.equal(a.event, undefined);
    if (typeof url === "string") assert.match(a.error, /only the broker's review endpoint/, url);
  }
});

test("the key service refuses any other method", async () => {
  for (const method of ["GET", "post", "PUT", "DELETE", "", undefined]) {
    const a = await ask({ method });
    assert.equal(a.ok, false, String(method));
    assert.equal(a.event, undefined);
    assert.match(a.error, /only POST/);
  }
});

test("the key service refuses a payload that is not a sha256 in lower-case hex, and any other field", async () => {
  for (const payload of ["B".repeat(64), "b".repeat(63), "b".repeat(65), "", 7, undefined]) {
    const a = await ask({ payload });
    assert.equal(a.ok, false, String(payload));
    assert.match(a.error, /payload must be/);
  }
  for (const extra of [{ tags: [["x"]] }, { created_at: 1 }, { kind: 1 }, { body: "{}" }]) {
    const a = await ask(extra);
    assert.equal(a.ok, false, JSON.stringify(extra));
    assert.match(a.error, /exactly the fields/);
  }
  const noPayload = await answer(pinnedState(), { op: "review-broker", method: "POST", url: PINNED });
  assert.equal(noPayload.ok, false);
});

test("a key service with no broker address signs nothing for the broker", async () => {
  const a = await answer({ ...pinnedState(), broker: null }, { op: "review-broker", method: "POST", url: PINNED, payload: PAYLOAD });
  assert.equal(a.ok, false);
  assert.match(a.error, /signs for no review broker/);
});

test("brokerSign builds the four tags and nothing else", async () => {
  const ev = JSON.parse(Buffer.from(await brokerSign(signer, PINNED, PAYLOAD), "base64").toString("utf8"));
  assert.deepEqual(ev.tags.map((t) => t[0]), ["u", "method", "payload", "nonce"]);
});

// ---------------------------------------------------------------- which key signs

test("the signer: --socket names the key service when it has a git.sock; else GP_KEY_FILE; else GP_KEY_SOCKET; else the default key file; else the one key service with a git.sock", async () => {
  const none = join(dir, "no-such-key");
  const withGit = await keyService("ks-signer", PINNED);
  assert.deepEqual(chooseSigner(withGit.folder, { GP_KEY_FILE: KEY_FILE }, { defaultKeyFile: none }), { folder: withGit.folder });
  // --socket names a folder with no git.sock (a GitHub slot's, say) and a key file is there: the key file signs.
  const noGit = join(dir, "ks-no-git");
  mkdirSync(noGit);
  writeFileSync(join(noGit, "github.sock"), "");
  assert.deepEqual(chooseSigner(noGit, { GP_KEY_FILE: KEY_FILE }, { defaultKeyFile: none }), { keyFile: KEY_FILE });
  assert.deepEqual(chooseSigner(noGit, {}, { defaultKeyFile: KEY_FILE, run: join(dir, "empty-run") }), { keyFile: KEY_FILE });
  assert.deepEqual(chooseSigner("/run/x", { GP_KEY_FILE: KEY_FILE }, { defaultKeyFile: none }), { keyFile: KEY_FILE });
  assert.deepEqual(chooseSigner(null, { GP_KEY_FILE: KEY_FILE }, { defaultKeyFile: none }), { keyFile: KEY_FILE });
  assert.deepEqual(chooseSigner(null, {}, { defaultKeyFile: KEY_FILE, run: join(dir, "empty-run") }), { keyFile: KEY_FILE });
  assert.deepEqual(chooseSigner(null, { GP_KEY_SOCKET: withGit.folder }, { defaultKeyFile: none, run: join(dir, "empty-run") }), { folder: withGit.folder });
  // GP_KEY_SOCKET naming a folder with no git.sock is not used: the refusal says there is no key to sign with, never a bare ENOENT.
  assert.match(chooseSigner(null, { GP_KEY_SOCKET: noGit }, { defaultKeyFile: none, run: join(dir, "empty-run") }).error, /no relay key to sign with/);
  // A run folder with one key service that has only a git.sock (no GitHub App slot): found.
  const run = join(dir, "run");
  mkdirSync(run);
  const ks = await keyService(join("run", "agent-1"), PINNED);
  assert.equal(keyServiceFolder({}, run), ks.folder);
  assert.deepEqual(chooseSigner(null, {}, { defaultKeyFile: none, run }), { folder: ks.folder });
  // A signer named outright beats one found by default. With every signer there: --socket, then GP_KEY_FILE, then
  // GP_KEY_SOCKET, then the default key file (a box's own), then the one key service found.
  const all = { GP_KEY_FILE: KEY_FILE, GP_KEY_SOCKET: withGit.folder };
  const boxKey = join(BOX_DATA, ".gp", "agent.key");
  assert.deepEqual(chooseSigner(withGit.folder, all, { defaultKeyFile: boxKey, run }), { folder: withGit.folder });
  assert.deepEqual(chooseSigner(null, all, { defaultKeyFile: boxKey, run }), { keyFile: KEY_FILE });
  assert.deepEqual(chooseSigner(noGit, all, { defaultKeyFile: boxKey, run }), { keyFile: KEY_FILE });
  assert.deepEqual(chooseSigner(null, { GP_KEY_SOCKET: withGit.folder }, { defaultKeyFile: boxKey, run }), { folder: withGit.folder });
  assert.deepEqual(chooseSigner(noGit, { GP_KEY_SOCKET: withGit.folder }, { defaultKeyFile: boxKey, run }), { folder: withGit.folder });
  // GP_KEY_SOCKET with no git.sock names no signer: the default key file signs, before the key service found.
  assert.deepEqual(chooseSigner(null, { GP_KEY_SOCKET: noGit }, { defaultKeyFile: boxKey, run }), { keyFile: boxKey });
  assert.deepEqual(chooseSigner(null, {}, { defaultKeyFile: boxKey, run }), { keyFile: boxKey });
  // The default key file is <GP_DATA>/.gp/agent.key, else /data's; it is what chooseSigner reads when none is passed.
  assert.equal(defaultKeyFileOf({}), "/data/.gp/agent.key");
  assert.equal(defaultKeyFileOf({ GP_DATA: BOX_DATA }), boxKey);
  assert.deepEqual(chooseSigner(null, { GP_DATA: BOX_DATA }, { run }), { keyFile: boxKey });
  assert.deepEqual(chooseSigner(null, { GP_DATA: NO_DATA }, { run }), { folder: ks.folder });
  // A default key file this process cannot read leaves the key service found to sign (as root, every file reads, so this half is skipped).
  const locked = join(dir, "locked.key");
  writeFileSync(locked, `${agent.hex}\n`, { mode: 0o000 });
  if (process.getuid?.() !== 0) assert.deepEqual(chooseSigner(null, {}, { defaultKeyFile: locked, run }), { folder: ks.folder });
  assert.match(chooseSigner(null, {}, { defaultKeyFile: none, run: join(dir, "empty-run") }).error, /no relay key to sign with/);
});

// ---------------------------------------------------------------- the client, end to end

test("key file: an APPROVE with no body is posted through the broker, signed with the key file, and nothing else is sent", async () => {
  reset([200, { ok: true, posted: true, review_id: 101, app: "section9-reviewer", repo: "o/r", pr: 5, head_sha: SHA, event: "APPROVE" }]);
  const r = await client(["review", "o/r", "5", SHA, "APPROVE"], keyFileEnv());
  assert.deepEqual(broker.problems, []);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(r.stdout, `posted: APPROVE on o/r#5 at ${SHA} (review 101, as section9-reviewer)\n`);
  assert.equal(broker.requests.length, 1);
  assert.deepEqual(JSON.parse(broker.requests[0].body), { repo: "o/r", pr: 5, head_sha: SHA, event: "APPROVE", body: "" });
});

test("key file: --comments <file> sends the review's inline findings in the one request; a file that is not a list of findings sends nothing", async () => {
  reset([200, { ok: true, posted: true, review_id: 102, app: "section9-reviewer", repo: "o/r", pr: 8, head_sha: SHA, event: "REQUEST_CHANGES" }]);
  const file = join(dir, "findings.json");
  const comments = [{ path: "src/a.mjs", line: 12, side: "RIGHT", body: "HIGH: a finding" }];
  writeFileSync(file, JSON.stringify(comments));
  const r = await client(["--comments", file, "review", "o/r", "8", SHA, "REQUEST_CHANGES", "one HIGH"], keyFileEnv());
  assert.equal(r.code, 0, r.stderr);
  assert.deepEqual(JSON.parse(broker.requests[0].body), { repo: "o/r", pr: 8, head_sha: SHA, event: "REQUEST_CHANGES", body: "one HIGH", comments });
  reset();
  writeFileSync(file, JSON.stringify([{ path: "/etc/x", line: 1, body: "x" }]));
  const bad = await client(["--comments", file, "review", "o/r", "8", SHA, "REQUEST_CHANGES", "one HIGH"], keyFileEnv());
  assert.equal(bad.code, 1);
  assert.match(bad.stderr, /comments\[0\]\.path must be a file of the repository, relative/);
  assert.equal(broker.requests.length, 0);
});

test("key file: REQUEST_CHANGES with a body from stdin; two requests in one second each get their own nonce", async () => {
  reset();
  const [a, b] = await Promise.all([
    client(["review", "o/r", "6", SHA, "REQUEST_CHANGES", "-"], keyFileEnv(), "fix the ünïcode\n"),
    client(["review", "o/r", "7", SHA, "REQUEST_CHANGES", "also this"], keyFileEnv()),
  ]);
  assert.deepEqual(broker.problems, []);
  assert.equal(a.code, 0, a.stderr);
  assert.equal(b.code, 0, b.stderr);
  assert.equal(JSON.parse(broker.requests.find((x) => JSON.parse(x.body).pr === 6).body).body, "fix the ünïcode\n");
});

test("exe.dev: the key service's git.sock signs, with --socket or GP_KEY_SOCKET, and the request is the same, also with another key at the default key file", async () => {
  const ks = await keyService("ks-ok", broker.url);
  reset();
  // BOX_DATA's .gp/agent.key is not the agent's: had it signed, the broker would refuse "not the agent's key".
  const r = await client(["--socket", ks.folder, "review", "o/r", "8", SHA, "APPROVE", "lgtm"], { GP_SITREP_URL: broker.base, GP_DATA: BOX_DATA });
  assert.deepEqual(broker.problems, []);
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, /^posted: APPROVE on o\/r#8/);
  assert.equal(ks.requests.length, 1);
  assert.deepEqual(Object.keys(ks.requests[0]).sort(), ["method", "op", "payload", "url"]);
  assert.equal(ks.requests[0].url, broker.url);
  assert.equal(ks.requests[0].payload, createHash("sha256").update(broker.requests[0].body).digest("hex"));
  const r2 = await client(["review", "o/r", "9", SHA, "APPROVE"], { GP_SITREP_URL: broker.base, GP_KEY_SOCKET: ks.folder, GP_DATA: BOX_DATA });
  assert.deepEqual(broker.problems, []);
  assert.equal(r2.code, 0, r2.stderr);
  assert.equal(broker.requests.length, 2);
  assert.equal(ks.requests.length, 2);
  // And with no data folder of the test's at all: the client's own default, whatever the box holds there.
  const r3 = await client(["review", "o/r", "10", SHA, "APPROVE"], { GP_SITREP_URL: broker.base, GP_KEY_SOCKET: ks.folder, GP_DATA: "" });
  assert.equal(r3.code, 0, r3.stderr);
  assert.equal(ks.requests.length, 3);
});

test("key file: with nothing named, the default key file in the data folder signs, end to end", async () => {
  reset();
  const r = await client(["review", "o/r", "11", SHA, "APPROVE"], { GP_SITREP_URL: broker.base, GP_DATA: dataWithKey("data-agent", agent.hex) });
  assert.deepEqual(broker.problems, []);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(broker.requests.length, 1);
  // Another key there (a box's own) is the one that signs, and the broker refuses it: nothing else stood in.
  reset();
  const other = await client(["review", "o/r", "12", SHA, "APPROVE"], { GP_SITREP_URL: broker.base, GP_DATA: BOX_DATA });
  assert.equal(other.code, 1);
  assert.match(other.stderr, /not the agent's key/);
});

test("key file: --socket naming a folder with no git.sock still signs with the key file, end to end", async () => {
  const folder = join(dir, "gh-only");
  mkdirSync(folder);
  const srv = createServer((conn) => conn.end(`${JSON.stringify({ ok: false, error: "the GitHub slot was asked" })}\n`));
  await new Promise((done) => srv.listen(join(folder, "github.sock"), done));
  after(() => srv.close());
  reset();
  const r = await client(["--socket", folder, "review", "o/r", "5", SHA, "APPROVE"], keyFileEnv());
  assert.deepEqual(broker.problems, []);
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, /^posted: APPROVE on o\/r#5/);
  assert.equal(broker.requests.length, 1);
});

test("a redirect is never followed: the second server hears nothing, and it is refused", async () => {
  const second = { hits: 0 };
  const target = createHttpServer((req, res) => {
    second.hits += 1;
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ ok: true, posted: true, review_id: 1 }));
  });
  await new Promise((done) => target.listen(0, "127.0.0.1", done));
  after(() => target.close());
  const redirector = createHttpServer((req, res) => {
    req.resume();
    req.on("end", () => {
      res.writeHead(302, { Location: `http://127.0.0.1:${target.address().port}/github/review` });
      res.end();
    });
  });
  await new Promise((done) => redirector.listen(0, "127.0.0.1", done));
  after(() => redirector.close());
  const r = await client(["review", "o/r", "5", SHA, "APPROVE"], { GP_SITREP_URL: `http://127.0.0.1:${redirector.address().port}`, GP_KEY_FILE: KEY_FILE });
  assert.equal(r.code, 1);
  assert.match(r.stderr, /^refused: /);
  assert.equal(second.hits, 0);
});

test("exe.dev: a key service pinned to another broker signs nothing, and nothing is sent", async () => {
  const ks = await keyService("ks-other", "https://elsewhere.example.com/github/review");
  reset();
  const r = await client(["--socket", ks.folder, "review", "o/r", "8", SHA, "APPROVE"], { GP_SITREP_URL: broker.base });
  assert.equal(r.code, 1);
  assert.match(r.stderr, /^refused: the key service refused to sign: only the broker's review endpoint/);
  assert.equal(broker.requests.length, 0);
});

test("exe.dev: a key service with no broker address: the refusal is printed, and nothing is sent", async () => {
  const ks = await keyService("ks-none", null);
  reset();
  const r = await client(["--socket", ks.folder, "review", "o/r", "8", SHA, "APPROVE"], { GP_SITREP_URL: broker.base });
  assert.equal(r.code, 1);
  assert.match(r.stderr, /^refused: the key service refused to sign: this key service signs for no review broker/);
  assert.equal(broker.requests.length, 0);
});

test("an event signed for another address than GP_SITREP_URL is never sent", async () => {
  // A key service that answers with a good event for another address (as one set up with another GP_SITREP_URL would, were it not refused there).
  const folder = join(dir, "ks-liar");
  mkdirSync(folder);
  const srv = createServer((conn) => {
    conn.on("data", async () => conn.end(`${JSON.stringify({ ok: true, event: await brokerSign(signer, "https://elsewhere.example.com/github/review", PAYLOAD) })}\n`));
  });
  await new Promise((done) => srv.listen(join(folder, "git.sock"), done));
  after(() => srv.close());
  reset();
  const r = await client(["--socket", folder, "review", "o/r", "8", SHA, "APPROVE"], { GP_SITREP_URL: broker.base });
  assert.equal(r.code, 1);
  assert.match(r.stderr, /signed for another broker address/);
  assert.equal(broker.requests.length, 0);
});

test("COMMENT is refused here, before anything is signed or sent", async () => {
  const ks = await keyService("ks-comment", broker.url);
  reset();
  const r = await client(["--socket", ks.folder, "review", "o/r", "5", SHA, "COMMENT", "a note"], { GP_SITREP_URL: broker.base });
  assert.equal(r.code, 1);
  assert.equal(r.stderr, "refused: event: the broker posts APPROVE or REQUEST_CHANGES only, never COMMENT\n");
  assert.equal(ks.requests.length, 0);
  assert.equal(broker.requests.length, 0);
});

test("a request of the wrong form is refused here with the key service's own words, and nothing is sent", async () => {
  reset();
  for (const [args, said] of [
    [["review", "o/r", "5", "A".repeat(40), "APPROVE"], /^refused: head_sha must be/],
    [["review", "o/r/x", "5", SHA, "APPROVE"], /^refused: repo must be/],
    [["review", "o/r", "5", SHA, "REQUEST_CHANGES"], /^refused: REQUEST_CHANGES needs a body/],
    [["review", "o/r", "5", SHA, "MERGE"], /^refused: event must be/],
  ]) {
    const r = await client(args, keyFileEnv());
    assert.equal(r.code, 1, args.join(" "));
    assert.match(r.stderr, said);
  }
  const big = await client(["review", "o/r", "5", SHA, "REQUEST_CHANGES", "-"], keyFileEnv(), "x".repeat(60_001));
  assert.equal(big.code, 2);
  assert.equal(broker.requests.length, 0);
});

test("--slot with GP_SITREP_URL is a usage error: the broker picks the App", async () => {
  reset();
  const r = await client(["--slot", "0xnfrith", "review", "o/r", "5", SHA, "APPROVE"], keyFileEnv());
  assert.equal(r.code, 2);
  assert.match(r.stderr, /--slot names a key service's App slot/);
  assert.equal(broker.requests.length, 0);
});

test("a refusal is printed as refused: <check>: <why>, exit 1, sent once", async () => {
  for (const [status, check, why] of [
    [403, "class", "the agent's class does not cover this repo"],
    [409, "head", "the head is not a…a: read the pull request again"],
    [409, "hold", "the title starts with HOLD:"],
    [429, "rate", "at most 10 a minute"],
  ]) {
    reset([status, { ok: false, check, why }]);
    const r = await client(["review", "o/r", "5", SHA, "APPROVE"], keyFileEnv());
    assert.equal(r.code, 1, check);
    assert.equal(r.stderr, `refused: ${check}: ${why.replace(/[^\x20-\x7e]/g, "?")}\n`);
    assert.equal(r.stdout, "");
    assert.equal(broker.requests.length, 1);
  }
});

test("The broker's words are printed as printable ASCII only, cut short", async () => {
  reset([422, { ok: false, check: "public-text", why: `\u001b[31mred\u0007${"y".repeat(500)}` }]);
  const r = await client(["review", "o/r", "5", SHA, "APPROVE"], keyFileEnv());
  assert.equal(r.code, 1);
  assert.doesNotMatch(r.stderr, /[\u0000-\u0008\u000b-\u001f\u007f]/);
  assert.ok(r.stderr.length < 260);
});

test("409 moved: printed as posted, with the review id and a warning; exit 3; never sent again", async () => {
  // The broker says moved for a head that moved, a pull request that became held or a draft, or one it could not read again: the warning names all of them and claims none.
  reset([409, { ok: false, check: "moved", posted: true, review_id: 4242, why: "the pull request's head, hold or draft state changed while it was posted" }]);
  const r = await client(["review", "o/r", "5", SHA, "APPROVE"], keyFileEnv());
  assert.equal(r.code, 3);
  assert.match(r.stderr, /^posted, but the pull request changed: review 4242 on o\/r#5 was posted at a{40}, and then its head moved, it became held or a draft, or the broker could not read it again \(moved: /);
  assert.match(r.stderr, /It is not posted again/);
  assert.doesNotMatch(r.stderr, /^refused/);
  assert.equal(broker.requests.length, 1);
});

test("the request the client sends passes the real broker's body rules: a REQUEST_CHANGES with a multi-byte body, a big pr number", async () => {
  reset();
  const r = await client(["review", "Some-Org/repo.name_1", "2147483647", SHA, "REQUEST_CHANGES", "-"], keyFileEnv(), "fix this \u00e9\u{1f600}\n");
  assert.equal(r.code, 0, r.stderr);
  assert.equal(broker.problems.length, 0, broker.problems.join("; "));
  assert.deepEqual(JSON.parse(broker.requests[0].body), { repo: "Some-Org/repo.name_1", pr: 2147483647, head_sha: SHA, event: "REQUEST_CHANGES", body: "fix this \u00e9\u{1f600}\n" });
});

test("posted:true in an answer that is not the usual one (not 200 ok, not moved): printed as posted, exit 3, never sent again", async () => {
  reset([201, { ok: true, posted: true, review_id: 55 }]);
  const r = await client(["review", "o/r", "5", SHA, "APPROVE"], keyFileEnv());
  assert.equal(r.code, 3);
  assert.match(r.stderr, /^posted: review 55 on o\/r#5 was posted, but the broker's answer was not the usual one \(HTTP 201\)/);
  assert.doesNotMatch(r.stderr, /head moved/);
  assert.equal(broker.requests.length, 1);
});

test("a body that is over 128 KiB once written as JSON is refused here, and nothing is sent", async () => {
  reset();
  // 60,000 bytes of control characters: each is six bytes in JSON.
  const r = await client(["review", "o/r", "5", SHA, "REQUEST_CHANGES", "-"], keyFileEnv(), `x${"\u0001".repeat(59_000)}`);
  assert.equal(r.code, 1);
  assert.match(r.stderr, /^refused: the request is longer than the broker takes/);
  assert.equal(broker.requests.length, 0);
});

test("an answer over 64 KiB is not read as the broker's", async () => {
  reset([403, { ok: false, check: "class", why: "x".repeat(70 * 1024) }]);
  const r = await client(["review", "o/r", "5", SHA, "APPROVE"], keyFileEnv());
  assert.equal(r.code, 1);
  assert.match(r.stderr, /the broker's answer was not one \(HTTP 403\)/);
});

test("--json escapes the C1 controls and direction marks in the broker's answer", async () => {
  reset([403, { ok: false, check: "class", why: "a\u202eb\u009bc" }]);
  const r = await client(["--json", "review", "o/r", "5", SHA, "APPROVE"], keyFileEnv());
  assert.equal(r.code, 1);
  assert.doesNotMatch(r.stdout, /[\u007f-\u009f\u202e]/);
  assert.equal(JSON.parse(r.stdout).why, "a\u202eb\u009bc");
});

test("a redirect, 404 or 405 that is not the broker's answer: exit 1, not posted, sent once", async () => {
  for (const [status, text] of [[404, "not found\n"], [405, ""], [301, ""]]) {
    reset([status, text, "text/plain"]);
    const r = await client(["review", "o/r", "5", SHA, "APPROVE"], keyFileEnv());
    assert.equal(r.code, 1, String(status));
    assert.match(r.stderr, new RegExp(`^refused: not posted: GP_SITREP_URL answered HTTP ${status} and no broker's answer`));
    assert.doesNotMatch(r.stderr, /not known whether/);
    assert.equal(broker.requests.length, 1);
  }
});

test("GP_SITREP_URL written in upper case with a trailing slash: the event's u is the broker's own form (new URL(u).href), end to end", async () => {
  reset();
  const port = new URL(broker.base).port;
  const r = await client(["review", "o/r", "5", SHA, "APPROVE"], { GP_SITREP_URL: `HTTP://127.0.0.1:${port}/`, GP_KEY_FILE: KEY_FILE });
  assert.equal(r.code, 0, r.stderr);
  assert.equal(broker.problems.length, 0, broker.problems.join("; "));
  const u = JSON.parse(Buffer.from(broker.lastAuth.slice(6), "base64").toString("utf8")).tags.find((t) => t[0] === "u")[1];
  assert.equal(u, broker.url);
  assert.equal(new URL(u).href, u);
});

test("an answer that is not the broker's, or none: exit 1, not known whether posted, never sent again", async () => {
  reset([502, "<html>bad gateway</html>", "text/html"]);
  let r = await client(["review", "o/r", "5", SHA, "APPROVE"], keyFileEnv());
  assert.equal(r.code, 1);
  assert.match(r.stderr, /^refused: the broker's answer was not one \(HTTP 502\): it is not known whether the review was posted/);
  assert.equal(broker.requests.length, 1);
  reset([500, { ok: false }]);
  r = await client(["review", "o/r", "5", SHA, "APPROVE"], keyFileEnv());
  assert.equal(r.code, 1);
  assert.match(r.stderr, /not known whether the review was posted/);
  assert.equal(broker.requests.length, 1);
  // A port that answers nothing.
  const dead = createHttpServer();
  await new Promise((done) => dead.listen(0, "127.0.0.1", done));
  const port = dead.address().port;
  await new Promise((done) => dead.close(done));
  r = await client(["review", "o/r", "5", SHA, "APPROVE"], { GP_SITREP_URL: `http://127.0.0.1:${port}`, GP_KEY_FILE: KEY_FILE });
  assert.equal(r.code, 1);
  assert.match(r.stderr, /^refused: the broker gave no answer: it is not known whether the review was posted/);
});

test("--json prints the broker's answer as it came", async () => {
  const said = { ok: true, posted: true, review_id: 9, app: "0xnfrith-reviewer", repo: "o/r", pr: 5, head_sha: SHA, event: "APPROVE" };
  reset([200, said]);
  const r = await client(["--json", "review", "o/r", "5", SHA, "APPROVE"], keyFileEnv());
  assert.equal(r.code, 0);
  assert.deepEqual(JSON.parse(r.stdout), said);
});

test("a key file that is not a key: refused, nothing sent, and the file's text never printed", async () => {
  const bad = join(dir, "bad.key");
  writeFileSync(bad, "nsec-not-hex-zzzz\n", { mode: 0o600 });
  reset();
  const r = await client(["review", "o/r", "5", SHA, "APPROVE"], { GP_SITREP_URL: broker.base, GP_KEY_FILE: bad });
  assert.equal(r.code, 1);
  assert.match(r.stderr, /does not hold a key of 64 hex characters/);
  assert.doesNotMatch(r.stderr + r.stdout, /zzzz/);
  assert.equal(broker.requests.length, 0);
});

test("the header and the key are never printed", async () => {
  reset([409, { ok: false, check: "moved", posted: true, review_id: 1, why: "x" }]);
  const r = await client(["review", "o/r", "5", SHA, "APPROVE"], keyFileEnv());
  assert.doesNotMatch(r.stdout + r.stderr, /Nostr |eyJ|"sig"/);
  assert.ok(!(r.stdout + r.stderr).includes(agent.hex));
});

test("GP_SITREP_URL unset: the review goes to the key service's GitHub socket, its request line as before, and the broker hears nothing", async () => {
  const folder = join(dir, "gh-fallback");
  mkdirSync(folder);
  const lines = [];
  const srv = createServer((conn) => {
    let text = "";
    conn.on("data", (c) => {
      text += c;
      const nl = text.indexOf("\n");
      if (nl < 0) return;
      lines.push(text.slice(0, nl));
      conn.end(`${JSON.stringify({ ok: true, action: "review", review: { state: "APPROVED", html_url: "https://github.com/o/r/pull/5#r" } })}\n`);
    });
  });
  await new Promise((done) => srv.listen(join(folder, "github.sock"), done));
  after(() => srv.close());
  reset();
  const r = await client(["--socket", folder, "review", "o/r", "5", SHA, "APPROVE", "ok"], { GP_KEY_FILE: KEY_FILE });
  assert.equal(r.code, 0, r.stderr);
  assert.equal(r.stdout, `posted: APPROVED on o/r#5 at ${SHA} https://github.com/o/r/pull/5#r\n`);
  assert.deepEqual(lines, [JSON.stringify({ action: "review", repo: "o/r", pr: 5, head_sha: SHA, event: "APPROVE", body: "ok" })]);
  assert.equal(broker.requests.length, 0);
  // COMMENT still goes to the key service there (it decides).
  const c = await client(["--socket", folder, "review", "o/r", "5", SHA, "COMMENT", "n"], {});
  assert.equal(c.code, 0, c.stderr);
  assert.equal(JSON.parse(lines[1]).event, "COMMENT");
});
