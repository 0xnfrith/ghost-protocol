// The key process (src/sign-server.mjs) and the signer that asks it (src/signer.mjs, socketSigner): what is signed and what is refused, that
// the list of kinds is the code's own, and that a program goes on when the key process was started again. The key is made up here.
// docker/test holds the same against the real image, where another user holds the key.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createConnection, createServer } from "node:net";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { after, test } from "node:test";
import { decrypt, getConversationKey } from "nostr-tools/nip44";
import { verifyEvent } from "nostr-tools/pure";
import { markTemplate } from "../src/marks.mjs";
import { definitions, specOf } from "../src/reminders.mjs";
import { AHEAD_SECONDS, answer, KINDS, refusal, serveConnection } from "../src/sign-server.mjs";
import { agentSigner, canSignWith, hasAgent, KEY_FOLDER, keyFolder, keyIs, keySigner, signerFromEnv, socketSigner } from "../src/signer.mjs";
import { ADAPTER, identity, LAUNCH, tempDir } from "./helpers.mjs";

const agent = identity();
const other = identity();
const signer = await keySigner(agent.hex);
const now = () => Math.floor(Date.now() / 1000);
const event = (over = {}) => ({ kind: 9, created_at: now(), tags: [["h", "x"]], content: "hello", ...over });
const closers = [];
after(() => closers.forEach((c) => c()));

/** A key process's folder with its sign.sock, in this process. */
async function keyProcess(folder = tempDir("sign")) {
  const open = new Set();
  const server = createServer((s) => (open.add(s), serveConnection(s, signer)));
  await new Promise((r) => server.listen(join(folder, "sign.sock"), r));
  const stop = () => (server.close(), open.forEach((s) => s.destroy()));
  closers.push(stop);
  return { folder, stop };
}
/** What the socket answers to raw text. */
const raw = (folder, text) =>
  new Promise((done) => {
    let got = "";
    const s = createConnection(join(folder, "sign.sock"));
    s.on("connect", () => s.write(text));
    s.on("data", (d) => (got += d));
    s.on("close", () => done(got));
    s.on("error", () => done(got));
    setTimeout(() => s.destroy(), 200);
  });

test("the signer over the socket: the same public key, a valid signature, and text only the other side reads", async () => {
  const { folder } = await keyProcess();
  const far = await socketSigner(folder);
  assert.equal(far.pubkey, agent.pubkey);
  const e = await far.sign(event());
  assert.ok(verifyEvent(e) && e.pubkey === agent.pubkey && e.content === "hello");
  assert.equal(decrypt(await far.encrypt(other.pubkey, "for you"), getConversationKey(other.secret, agent.pubkey)), "for you");
  assert.deepEqual(Object.keys(far).sort(), ["close", "encrypt", "pubkey", "sign"], "and nothing that gives the key");
  far.close();
  await assert.rejects(far.sign(event()), /closed/);
});

test("refused: a bare hash, a kind that is not on the list, a time ahead, another key's event, and what is no event", async () => {
  const { folder } = await keyProcess();
  const far = await socketSigner(folder);
  await assert.rejects(far.sign(event({ kind: 1 })), /kind of event is not signed/);
  await assert.rejects(far.sign(event({ created_at: now() + 3600 })), /ahead of this machine's clock/);
  assert.equal(refusal(event({ created_at: now() + 2 }), agent.pubkey), null, "a second or two ahead is a profile's");
  assert.ok(refusal(event({ created_at: now() + AHEAD_SECONDS + 2 }), agent.pubkey));
  assert.ok(refusal(event({ pubkey: other.pubkey }), agent.pubkey));
  assert.equal(refusal(event({ pubkey: agent.pubkey }), agent.pubkey), null);
  const hash = "ab".repeat(32);
  for (const e of [hash, null, [], {}, { id: hash }, event({ id: hash }), event({ kind: "9" }), event({ tags: [[1]] }), event({ content: 1 }), event({ created_at: 1.5 })]) {
    assert.ok(refusal(e, agent.pubkey), JSON.stringify(e));
  }
  for (const q of [{ op: "sign", event: hash }, { op: "sign", hash }, { op: "schnorr", hash }, { op: "decrypt", from: other.pubkey, text: "x" }, { op: "key" }, { op: "shared", with: other.pubkey }, 7, null, "x"]) {
    const a = await answer(JSON.stringify(q), signer);
    assert.deepEqual(Object.keys(a), ["error"], JSON.stringify(q));
  }
  // A random number that is asked for is not used: two answers differ, and the call has no place for one.
  const q = JSON.stringify({ op: "encrypt", to: other.pubkey, text: "x", nonce: "00".repeat(32) });
  assert.notEqual((await answer(q, signer)).text, (await answer(q, signer)).text);
});

test("no answer holds the key, or repeats what was sent", async () => {
  const { folder } = await keyProcess();
  const lines = [`{"op":"pubkey"}`, `{"op":"sign","event":${JSON.stringify(event())}}`, `{"op":"encrypt","to":"${other.pubkey}","text":"a"}`, `{"op":"encrypt","to":"${"f".repeat(64)}","text":"zebra"}`, "zebra"];
  const got = await raw(folder, `${lines.join("\n")}\n`);
  assert.equal(got.trim().split("\n").length, lines.length, "one answer each, in order");
  assert.ok(!got.includes(agent.hex) && !got.includes(agent.nsec) && !got.includes("zebra"));
  assert.equal(await raw(folder, "x".repeat(3 * 1024 * 1024)), "", "a line without an end is cut off");
});

test("the kinds are the ones our code signs: no more, no fewer", () => {
  const repo = join(ADAPTER, "..", "..");
  const files = ["adapters/buzz/src", "docker/gp"].flatMap((d) => readdirSync(join(repo, d)).filter((f) => f.endsWith(".mjs") && f !== "sign-server.mjs").map((f) => join(repo, d, f)));
  const code = files.map((f) => readFileSync(f, "utf8").replace(/\/\*[\s\S]*?\*\//g, " ").replace(/(^|[^:"'`\\])\/\/.*$/gm, "$1"));
  const named = new Map(code.flatMap((c) => [...c.matchAll(/\b(KIND_[A-Z_]+) = (\d+)/g)].map((m) => [m[1], Number(m[2])])));
  // An event to sign is written out where it is made: { kind: …, created_at: … }.
  const signed = new Set(code.flatMap((c) => [...c.matchAll(/\bkind: (KIND_[A-Z_]+|\d+),\s*created_at\b/g)].map((m) => (named.has(m[1]) ? named.get(m[1]) : Number(m[1])))));
  assert.deepEqual([...signed].sort((a, b) => a - b), [...KINDS].sort((a, b) => a - b));
});

test("of workflows only a reminder is signed, in exactly its form, and of deletions only one reminder's end", () => {
  const spec = (a) => specOf({ what: 'say "hi" \\ to {{trigger.text}}', ...a }, now());
  const made = [{ in_minutes: 5 }, ...["hourly", "daily"].map((repeat) => ({ repeat, time: "09:00", zone: "Europe/Berlin" })), { repeat: "weekly", days: ["mon", "sun"], time: "00:30", zone: "Asia/Bangkok" }, { repeat: "monthly", day: 31, time: "23:00", zone: "America/New_York" }]
    .flatMap((a) => definitions({ id: "0a1b2c3d", spec: spec(a), name: "Rem", channel: randomUUID(), link: "link", now: now(), ids: [randomUUID(), randomUUID()] }));
  for (const e of made) assert.equal(refusal(e, agent.pubkey), null, e.content);
  const good = made[1];
  const text = (a, b) => ({ ...good, content: good.content.replace(a, b) });
  for (const e of [
    text("on: schedule", "on: message_posted"), text("action: send_message", "action: call_webhook"), text(/cron: "0 \d+/, 'cron: "0 *'), text(/cron: "0 \d+/, 'cron: "0 1,2,3'), text(/cron: "0/, 'cron: "*'),
    text("reminder:", "{{trigger.text}}"), text("reminder:", "\\u007b\\u007btrigger.text}}"), text("reminder:", "{\\u007btrigger.text}}"), text("reminder:", "\\x7b\\x7btrigger.text}}"), text("reminder:", "\\u0072eminder:"), { ...good, content: `${good.content}  - id: more\n    action: send_message\n    text: "x"\n` }, { ...good, content: "" },
    { ...good, tags: good.tags.slice(0, 2) }, { ...good, tags: [...good.tags, ["p", other.pubkey]] }, { ...good, tags: [["d", "x"], ...good.tags.slice(1)] },
  ]) assert.equal(refusal(e, agent.pubkey), "of this kind only a reminder is signed here", e.content);
  const off = (tags, content = "") => ({ kind: 5, created_at: now(), tags, content });
  const d = randomUUID();
  assert.equal(refusal(off([["a", `30620:${agent.pubkey}:${d}`]]), agent.pubkey), null);
  for (const e of [off([["e", "a".repeat(64)]]), off([["a", `30620:${other.pubkey}:${d}`]]), off([["a", `30617:${agent.pubkey}:${d}`]]), off([["a", `30620:${agent.pubkey}:${d}`], ["e", "a".repeat(64)]]), off([]), off([["a", `30620:${agent.pubkey}:${d}`]], "x")]) {
    assert.equal(refusal(e, agent.pubkey), "of this kind only the end of a reminder is signed here", JSON.stringify(e.tags));
  }
});

test("of Buzz's artifacts only the answer mark is signed, in exactly its shape", () => {
  const [id, answerId, room, d] = ["a".repeat(64), "b".repeat(64), randomUUID(), randomUUID()];
  const mark = (outcome) => ({ ...markTemplate({ d, channel: room, id, outcome, answer: answerId }, now()) });
  for (const outcome of ["answered", "none", "failed"]) assert.equal(refusal(mark(outcome), agent.pubkey), null, outcome);
  const good = mark("answered");
  const swap = (name, value) => ({ ...good, tags: good.tags.map((t) => (t[0] === name ? [name, value] : t)) });
  const plus = (...t) => ({ ...good, tags: [...good.tags, t] });
  const less = (name) => ({ ...good, tags: good.tags.filter((t) => t[0] !== name) });
  const bad = [
    { ...good, content: "x" }, { ...good, tags: [] }, swap("type", "buzz.agent.instructions"), swap("op", "update"), swap("op", "delete"), swap("d", "agent-instructions"), swap("h", "x"),
    swap("title", "Other"), swap("ar", "2"), swap("outcome", "done"), plus("op", "delete"), plus("d", d), plus("type", "buzz.agent.instructions"), plus("p", other.pubkey), plus("toString", "x"),
    plus("e", id, "", "request"), plus("e", id, "", "op"), plus("e", id), less("type"), less("outcome"), less("e"),
    { ...good, tags: good.tags.filter((t) => t[3] !== "answer") }, { ...mark("none"), tags: [...mark("none").tags, ["e", answerId, "", "answer"]] },
    { ...good, tags: good.tags.map((t) => (t[0] === "op" ? [...t, "delete"] : t)) },
  ];
  for (const e of bad) assert.equal(refusal(e, agent.pubkey), "of this kind only the answer mark is signed here", JSON.stringify(e.tags));
});

test("a key process that is started again: the question waits for it; one that never comes back is an error", async () => {
  const one = await keyProcess();
  const far = await socketSigner(one.folder);
  one.stop();
  rmSync(join(one.folder, "sign.sock"), { force: true });
  const asked = far.sign(event());
  setTimeout(() => keyProcess(one.folder), 300);
  assert.ok(verifyEvent(await asked));
  const gone = tempDir("sign-gone");
  const t = Date.now();
  await assert.rejects(socketSigner(gone), /could not reach the key process/);
  assert.ok(Date.now() - t < 11_000, "within its own time");
});

test("where the key is: a folder with a sign.sock is asked, a server's key service without one is not, and a data folder that is not /data has its own file", async () => {
  const { folder } = await keyProcess();
  assert.equal(keyFolder({ BUZZ_KEY_SOCKET: folder, GP_DATA: "/somewhere" }), folder);
  assert.equal(keyFolder({ BUZZ_KEY_SOCKET: tempDir("no-sign"), GP_DATA: "/somewhere" }), null);
  assert.equal(keyFolder({ GP_DATA: "/somewhere" }), null);
  assert.equal(keyFolder({}), existsSync(KEY_FOLDER) ? KEY_FOLDER : null);
  assert.equal((await signerFromEnv({ BUZZ_KEY_SOCKET: folder })).pubkey, agent.pubkey);
  const before = { GP_DATA: process.env.GP_DATA, BUZZ_KEY_SOCKET: process.env.BUZZ_KEY_SOCKET };
  try {
    // A key file is there too: it is never looked at.
    process.env.GP_DATA = tempDir("sign-data");
    process.env.BUZZ_KEY_SOCKET = folder;
    mkdirSync(join(process.env.GP_DATA, ".gp"));
    const file = join(process.env.GP_DATA, ".gp", "agent.key");
    writeFileSync(file, other.hex);
    assert.deepEqual([hasAgent(), canSignWith(file)], [false, false], "no agent until the key process has said which");
    await assert.rejects(agentSigner());
    writeFileSync(join(folder, "pubkey"), `${agent.pubkey}\n`);
    assert.deepEqual([hasAgent(), canSignWith(file)], [true, true]);
    assert.equal((await agentSigner()).pubkey, agent.pubkey);
    assert.equal(keyIs(), "readable", "a file that opens is readable, whoever signs");
  } finally {
    for (const [k, v] of Object.entries(before)) v === undefined ? delete process.env[k] : (process.env[k] = v);
  }
});

test("the launcher: our own programs run on this side with no key; it refuses one beside the socket, and starts no key process by hand", async () => {
  const { folder } = await keyProcess();
  const run = (args, env) => spawnSync(process.execPath, [LAUNCH, ...args], { env: { PATH: process.env.PATH, ...env }, encoding: "utf8", timeout: 20_000 });
  const both = run(["status"], { BUZZ_KEY_SOCKET: folder, BUZZ_KEY_COMMAND: "echo x" });
  assert.notEqual(both.status, 0);
  assert.match(both.stderr, /this side must hold no key/);
  for (const target of ["sign", "git"]) assert.match(run([target], { BUZZ_KEY_SOCKET: folder }).stderr, /usage/);
  const piped = run(["send"], { BUZZ_KEY_SOCKET: tempDir("no-sign-2") });
  assert.notEqual(piped.status, 0, "a server's key service without a sign.sock refuses it as before");
});
