// gp stop (stop.mjs): `!cancel` or `/stop` from the owner, or a sender they allowed, ends the turn under way and the jobs it left running. The watch runs on a virtual clock against fakes of the relay's
// tools; the stop itself against a turn marker, a /proc of the test's own and fakes of tmux and of kill.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync, mkdirSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { finalizeEvent, generateSecretKey, getEventHash, getPublicKey } from "nostr-tools/pure";

const data = mkdtempSync(join(tmpdir(), "gp-stop-"));
process.env.GP_DATA = data;
const { L } = await import("../layout.mjs");
const { watch, stopNow, endJobs, interruptClaude, stopTools, signed, stop, STOP_WORDS, POLL_MS } = await import("../stop.mjs");
const { workPids } = await import("../pulse.mjs");
const { readJson, writeJson } = await import("../files.mjs");
test.after(() => rmSync(data, { recursive: true, force: true }));

const OWNER = "a1".repeat(32);
const SENDER = "c3".repeat(32);
const STRANGER = "b2".repeat(32);
const T0 = 1_800_000_000_000;
const ownerKey = generateSecretKey();
const OWNER_PUB = getPublicKey(ownerKey);
const senderKey = generateSecretKey();
const SENDER_PUB = getPublicKey(senderKey);
/** An event as a relay sends it: the JSON of it, with none of the marks nostr-tools keeps on an event it made (a copy of a signed event would otherwise be taken as checked already). */
const plain = (event) => JSON.parse(JSON.stringify(event));
const sign = (content, over = {}, key = ownerKey) => plain(finalizeEvent({ kind: 9, created_at: Math.floor(T0 / 1000), content, tags: [["h", "chan-1"]], ...over }, key));
const reset = () => readdirSync(data).forEach((f) => rmSync(join(data, f), { recursive: true, force: true }));
const procOf = (list) => {
  const root = mkdtempSync(join(tmpdir(), "gp-stop-proc-"));
  list.forEach(([pid, comm, ...argv]) => {
    mkdirSync(join(root, String(pid)));
    writeFileSync(join(root, String(pid), "comm"), `${comm}\n`);
    writeFileSync(join(root, String(pid), "cmdline"), argv.join("\0") + "\0");
  });
  return root;
};
const setTurn = (line) => (mkdirSync(L.startState, { recursive: true }), writeFileSync(join(L.startState, "turn"), `${line}\n`));
const setPane = (pane) => (mkdirSync(L.startState, { recursive: true }), writeFileSync(join(L.startState, "pane-id"), `${pane}\n`));

function harness({ store, results } = {}) {
  const h = { t: T0, ticks: 0, inbox: [], reactions: [], stops: 0, sinceCalls: [], plan: [], ids: 0, logs: [], store: store ?? { saved: {}, load() { return this.saved; }, save(v) { this.saved = JSON.parse(JSON.stringify(v)); } } };
  h.say = (content, { from = OWNER, kind = 9, channel = "chan-1" } = {}) => {
    const m = { id: String(++h.ids).padStart(64, "0"), pubkey: from, kind, content, created_at: Math.floor(h.t / 1000), tags: channel ? [["h", channel]] : [] };
    h.inbox.push(m);
    return m;
  };
  h.at = (ms, fn) => h.plan.push({ when: T0 + ms, fn });
  h.tools = {
    since: async (authors, seconds) => (h.sinceCalls.push([authors, seconds]), h.inbox.filter((m) => m.created_at >= seconds && authors.includes(m.pubkey))),
    react: async (m, content) => h.reactions.push([m.id, content]),
  };
  h.stop = async () => (h.stops++, results?.shift() ?? { turn: true, jobs: 0 });
  h.sleep = async (ms) => {
    h.t += ms;
    if (++h.ticks > 200) throw new Error("the watch did not end");
    for (const p of h.plan.filter((x) => x.when <= h.t && !x.ran)) {
      p.ran = true;
      p.fn();
    }
    // Three looks after the last thing that was planned, the test is over.
    if (h.plan.every((x) => x.ran)) h.allRanAt ??= h.ticks;
    if (h.allRanAt !== undefined && h.ticks >= h.allRanAt + 3) throw Object.assign(new Error("end"), { end: true });
  };
  h.run = async (extra = {}) => {
    try {
      await watch({ tools: h.tools, who: () => [OWNER, SENDER], stop: h.stop, owner: OWNER, store: h.store, now: () => h.t, sleep: h.sleep, log: (l) => h.logs.push(l), ...extra });
    } catch (err) {
      if (!err.end) throw err;
    }
  };
  return h;
}

test("the words are only the words: !cancel and /stop, alone, in any case", () => {
  for (const yes of ["!cancel", "/stop", "  !CANCEL ", "/Stop\n", "\t/stop"]) assert.equal(STOP_WORDS.test(yes), true, JSON.stringify(yes));
  for (const no of ["please /stop that", "!cancel the render", "stop", "/stopper", "!cancelled", "//stop", "", "I said !cancel"]) assert.equal(STOP_WORDS.test(no), false, JSON.stringify(no));
});

test("the owner's words stop, once, and are answered with a reaction on that message", async () => {
  const h = harness();
  const m = h.say("hello");
  h.at(10_000, () => h.say("!cancel"));
  h.at(20_000, () => h.say("/stop"));
  await h.run();
  assert.equal(h.stops, 2);
  assert.deepEqual(h.reactions.map((r) => r[1]), ["\u{1F6D1}", "\u{1F6D1}"]);
  assert.ok(!h.reactions.some((r) => r[0] === m.id), "an ordinary message gets none");
});

test("a stop counts in any channel the agent reads: a direct message or a room", async () => {
  const h = harness();
  h.at(5_000, () => h.say("/stop", { channel: "dm-1" }));
  h.at(10_000, () => h.say("!cancel", { channel: "room-2" }));
  await h.run();
  assert.equal(h.stops, 2);
  assert.deepEqual(h.reactions.length, 2);
});

test("a message of someone else's is no stop even when the relay gave it: the keys are held here too", async () => {
  const h = harness();
  h.tools.since = async () => h.inbox;
  h.at(5_000, () => h.say("!cancel", { from: STRANGER }));
  h.at(10_000, () => h.say("/stop", { kind: 7 }));
  await h.run();
  assert.equal(h.stops, 0);
});

test("a stranger's words, other words, and a message of another kind stop nothing; a sender the owner allowed stops", async () => {
  const h = harness();
  h.at(5_000, () => h.say("!cancel", { from: STRANGER }));
  h.at(6_000, () => h.say("!cancel the render"));
  h.at(7_000, () => h.say("!cancel", { kind: 7 }));
  h.at(30_000, () => h.say("/stop", { from: SENDER }));
  await h.run();
  assert.equal(h.stops, 1, "only the allowed sender's words");
  assert.equal(h.reactions.length, 1);
  assert.deepEqual(h.sinceCalls[0][0], [OWNER, SENDER], "only their messages are asked for");
});

test("nothing running is said with another reaction, and a stop that ended jobs or a turn is the stop sign", async () => {
  const h = harness({ results: [{ turn: false, jobs: 0 }, { turn: false, jobs: 2 }, { turn: true, jobs: 0 }] });
  h.at(5_000, () => h.say("!cancel"));
  h.at(15_000, () => h.say("!cancel"));
  h.at(25_000, () => h.say("/stop"));
  await h.run();
  assert.deepEqual(h.reactions.map((r) => r[1]), ["\u{1F44C}", "\u{1F6D1}", "\u{1F6D1}"]);
});

test("a restart stops for nothing twice, and a message from before the watch began is not a stop", async () => {
  const h = harness();
  h.say("!cancel"); // said before the watch: it began a moment later
  h.t += 120_000;
  h.at(10_000, () => h.say("!cancel"));
  await h.run();
  assert.equal(h.stops, 1, "the old one was not stopped for");
  const handled = h.store.saved.handled.length;
  assert.equal(handled, 1);
  const again = harness({ store: h.store });
  again.t = h.t + 100_000; // the watch was down: the owner wrote /stop a minute and a half in, and it came back at five minutes
  again.inbox = h.inbox;
  again.ids = h.ids;
  again.say("/stop");
  again.t += 200_000;
  await again.run();
  assert.equal(again.stops, 1, "the one that was handled is not stopped for again, and the one said while it was down is");
});

test("each look asks for what is new: from a minute before the newest message it has read", async () => {
  const h = harness();
  h.at(10_000, () => h.say("hello"));
  h.at(300_000, () => h.say("later"));
  await h.run();
  const froms = h.sinceCalls.map((c) => c[1]);
  assert.equal(froms[0], Math.floor(T0 / 1000));
  assert.ok(froms.at(-1) > froms[0], "it moved forward");
  assert.ok(froms.every((f, i) => i === 0 || f >= froms[i - 1]), "and never back");
});

test("a relay that does not answer is said once and tried again", async () => {
  const h = harness();
  let fails = 3;
  const real = h.tools.since;
  h.tools.since = async (...a) => { if (fails-- > 0) throw new Error("the relay did not answer"); return real(...a); };
  h.at(30_000, () => h.say("!cancel"));
  await h.run();
  assert.equal(h.logs.filter((l) => l === "the relay did not answer").length, 1);
  assert.equal(h.stops, 1);
});

test("the stop ends the turn only when one is under way, and the jobs the image names, and says which", async () => {
  reset();
  const proc = procOf([[11, "bash", "bash", "-c", "ls"], [12, "ffmpeg", "ffmpeg", "-i", "in.mp4"], [13, "python3", "python3", "/opt/transcribe_words.py", "x"], [14, "sleep", "sleep", "1"]]);
  const env = { GP_BUSY_PROGRAMS: "^ffmpeg", GP_BUSY_SCRIPTS: "transcribe_words" };
  assert.deepEqual(workPids(env, proc, 999).sort(), [12, 13]);
  assert.deepEqual(workPids({}, proc, 999), [], "with neither pattern nothing is a job");
  assert.deepEqual(workPids(env, proc, 12), [13], "the command's own process is none");
  const calls = [];
  const interrupt = () => (calls.push("escape"), true);
  const end = async (pids) => (calls.push(["end", pids]), pids.length);
  setTurn("idle p1");
  assert.deepEqual(await stopNow({ env, proc, interrupt, end }), { turn: false, jobs: 2 });
  assert.deepEqual(calls, [["end", [12, 13]]], "no Escape when no turn is under way");
  calls.length = 0;
  setTurn("busy p1");
  assert.deepEqual(await stopNow({ env, proc, interrupt, end }), { turn: true, jobs: 2 });
  assert.deepEqual(calls[0], "escape");
  calls.length = 0;
  assert.deepEqual(await stopNow({ env: {}, proc, interrupt: () => false, end }), { turn: false, jobs: 0 }, "an interrupt that could not be sent is not a stop of the turn");
});

test("the jobs get SIGTERM, and SIGKILL when they are still there after the grace", async () => {
  const sent = [];
  const gone = new Set([102]);
  const kill = (pid, sig) => {
    if (gone.has(pid) && sig !== 0) throw Object.assign(new Error("ESRCH"), { code: "ESRCH" });
    sent.push([pid, sig]);
    if (sig === "SIGTERM" && pid === 101) gone.add(101); // this one ends when told
    if (sig === 0 && gone.has(pid)) throw new Error("gone");
  };
  const slept = [];
  const n = await endJobs([101, 102, 103], { kill, sleep: async (ms) => slept.push(ms), graceMs: 3000 });
  assert.equal(n, 2, "102 was gone already: it is not counted");
  assert.deepEqual(slept, [3000]);
  assert.deepEqual(sent.filter(([, s]) => s === "SIGKILL"), [[103, "SIGKILL"]], "only the one that stayed");
  assert.equal(await endJobs([], { kill, sleep: async () => assert.fail("no wait when there are none") }), 0);
});

test("the interrupt is one Escape in the pane start recorded, and none where there is no pane", () => {
  reset();
  const seen = [];
  const exec = (cmd, args) => seen.push([cmd, ...args]);
  assert.equal(interruptClaude({ exec }), false, "no pane recorded");
  setPane("not-a-pane");
  assert.equal(interruptClaude({ exec }), false);
  setPane("%3");
  assert.equal(interruptClaude({ exec }), true);
  assert.deepEqual(seen, [["tmux", "-L", "agent", "send-keys", "-t", "%3", "Escape"]]);
  assert.equal(interruptClaude({ exec: () => { throw new Error("no tmux"); } }), false);
});

test("the tools ask for the keys' messages and put the reaction on the message, in its channel", async () => {
  const seen = { q: [], p: [], closed: 0 };
  const good = sign("/stop");
  class Fake {
    async open() { return this; }
    close() { seen.closed++; }
    async query(f) { seen.q.push(f); return [good]; }
    async publish(t) { seen.p.push(t); return t; }
  }
  const tools = stopTools({ url: "wss://relay.test", secret: new Uint8Array(32).fill(2), authTag: null, Client: Fake });
  assert.deepEqual(await tools.since([OWNER, SENDER], 1_800_000_000), [good]);
  assert.deepEqual(seen.q, [[{ kinds: [9], authors: [OWNER, SENDER], since: 1_800_000_000, limit: 50 }]]);
  await tools.react({ id: "e".repeat(64), pubkey: OWNER, tags: [["h", "chan-1"], ["p", "x"]] }, "\u{1F6D1}");
  assert.deepEqual([seen.p[0].kind, seen.p[0].content, seen.p[0].tags], [7, "\u{1F6D1}", [["h", "chan-1"], ["e", "e".repeat(64)], ["p", OWNER]]]);
  await tools.react({ id: "f".repeat(64), pubkey: OWNER, tags: [] }, "x");
  assert.equal(seen.p.length, 1, "a message that names no channel gets no reaction");
  assert.equal(seen.closed, 2);
});

test("a relay's answer is believed only when its id and signature check: changed, forged and malformed events are none", async () => {
  const strangerKey = generateSecretKey();
  const good = sign("/stop");
  const base = { kind: 9, created_at: Math.floor(T0 / 1000), content: "/stop", tags: [["h", "chan-1"]], pubkey: OWNER_PUB };
  const forged = plain({ ...base, id: getEventHash(base), sig: sign("/stop", {}, strangerKey).sig });
  const bad = [
    plain({ ...good, content: "!cancel" }),
    plain({ ...good, id: "0".repeat(64) }),
    plain({ ...good, sig: "0".repeat(128) }),
    plain({ ...good, sig: undefined }),
    plain({ ...good, tags: undefined }),
    forged,
    plain({ ...base, id: getEventHash(base), sig: "0".repeat(128) }),
    { id: "x" },
    {},
    [],
    null,
    "/stop",
    5,
  ];
  for (const event of bad) assert.equal(signed(event), false, JSON.stringify(event));
  assert.equal(signed(good), true);
  assert.equal(signed(Object.freeze(plain(good))), false, "a check that throws (a frozen copy cannot take the mark nostr-tools keeps) is no check");
  class Fake {
    async open() { return this; }
    close() {}
    async query() { return [...bad, good]; }
  }
  const tools = stopTools({ url: "wss://relay.test", secret: new Uint8Array(32).fill(2), authTag: null, Client: Fake });
  assert.deepEqual(await tools.since([OWNER_PUB], 0), [good]);
});

test("a relay that puts the owner's words under their key, a day ahead, stops nothing and does not hide the owner's real words", async () => {
  const h = harness();
  const base = { kind: 9, created_at: Math.floor(T0 / 1000) + 86_400, content: "/stop", tags: [["h", "chan-1"]], pubkey: OWNER_PUB };
  const forged = plain({ ...base, id: getEventHash(base), sig: "0".repeat(128) });
  const answers = [forged];
  const reacted = [];
  class Fake {
    async open() { return this; }
    close() {}
    async query([f]) { return answers.filter((e) => e.created_at >= f.since); }
    async publish(t) { reacted.push(t.tags.find((x) => x[0] === "e")[1]); return t; }
  }
  const tools = stopTools({ url: "wss://relay.test", secret: new Uint8Array(32).fill(2), authTag: null, Client: Fake });
  const real = sign("!cancel", { created_at: Math.floor((T0 + 10_000) / 1000) });
  h.at(10_000, () => answers.push(real));
  await h.run({ tools, who: () => [OWNER_PUB] });
  assert.equal(h.stops, 1, "the signed words alone");
  assert.deepEqual(reacted, [real.id]);
  assert.ok(!reacted.includes(forged.id));
});

test("a signed message of an allowed sender dated a day ahead does not push the look past the owner's real words", async () => {
  const h = harness();
  const looks = [];
  const answers = [];
  class Fake {
    async open() { return this; }
    close() {}
    async query([f]) { looks.push([f.since, Math.floor(h.t / 1000)]); return answers.filter((e) => e.created_at >= f.since && f.authors.includes(e.pubkey)); }
    async publish() {}
  }
  const tools = stopTools({ url: "wss://relay.test", secret: new Uint8Array(32).fill(2), authTag: null, Client: Fake });
  const ahead = sign("a message that is only dated ahead", { created_at: Math.floor(T0 / 1000) + 86_400 }, senderKey);
  assert.equal(signed(ahead), true, "it is a genuinely signed event");
  h.at(5_000, () => answers.push(ahead));
  h.at(20_000, () => answers.push(sign("/stop", { created_at: Math.floor((T0 + 20_000) / 1000) })));
  await h.run({ tools, who: () => [OWNER_PUB, SENDER_PUB] });
  assert.equal(h.stops, 1, "the owner's /stop is read after the message dated ahead");
  assert.ok(looks.every(([since, clock]) => since <= clock), "no look starts after the clock");
  assert.ok(looks.length > 3, "and the watch kept looking");
});

test("gp stop now says what it stopped, gp stop watch keeps its start and what it handled in the volume, and anything else is usage", async () => {
  reset();
  const so = [];
  const out = { header: () => so.push("H"), kv: (k, v) => so.push(`${k}=${v}`), log() {} };
  assert.equal(await stop(["now"], out, { stopNow: async () => ({ turn: true, jobs: 3 }) }), 0);
  assert.deepEqual(so, ["H", "STOP=stopped", "STOP_TURN=interrupted", "STOP_JOBS=3"]);
  so.length = 0;
  await stop(["now"], out, { stopNow: async () => ({ turn: false, jobs: 0 }) });
  assert.deepEqual(so, ["H", "STOP=nothing-running", "STOP_TURN=none", "STOP_JOBS=0"]);
  writeJson(L.allowlist, { entries: [{ pubkey: SENDER, source: "order" }] }, 0o644);
  const h = harness();
  h.at(5_000, () => h.say("/stop", { from: SENDER }));
  const settings = async () => ({ owner: OWNER, relay: "wss://relay.test", secret: new Uint8Array(32), agent: "ab".repeat(32), authTag: null });
  await assert.rejects(stop(["watch"], out, { settings, tools: h.tools, stopNow: h.stop, timing: { now: () => h.t, sleep: async (ms) => { await h.sleep(ms); if (h.stops) throw new Error("done"); } } }), /done/);
  assert.equal(h.stops, 1, "the allowlist's sender counts");
  assert.deepEqual(h.sinceCalls[0][0], [OWNER, SENDER]);
  assert.equal(readJson(L.stop).since, Math.floor(T0 / 1000));
  assert.equal(readJson(L.stop).handled.length, 1);
  for (const bad of [[], ["other"], ["now", "x"], ["watch", "x"]]) await assert.rejects(stop(bad, out), (e) => e.code === "usage");
  assert.equal(POLL_MS, 4000);
});
