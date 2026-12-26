// gp stop (stop.mjs): `!cancel` or `/stop` from the owner, or a sender they allowed, ends the turn under way and the jobs it left running. The watch runs on a virtual clock against fakes of the relay's
// tools; the stop itself against a turn marker, a /proc of the test's own and fakes of tmux and of kill.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync, mkdirSync, readdirSync, readFileSync, statSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { finalizeEvent, generateSecretKey, getEventHash, getPublicKey } from "nostr-tools/pure";

const data = mkdtempSync(join(tmpdir(), "gp-stop-"));
process.env.GP_DATA = data;
const { L } = await import("../layout.mjs");
const { watch, stopNow, endJobs, interruptClaude, stopTools, signed, stop, takeOrderStop, STOP_WORDS, POLL_MS, RESTART_WORDS, restartNow, restartPrompt, after, afterLine, LOOK_BACK_S, signOut, changeAccount } = await import("../stop.mjs");
const { hosted } = await import("../hosted.mjs");
const { makeOut } = await import("../out.mjs");
const { fakeOrder } = await import("./fake-order.mjs");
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

test("each look asks for what is new: from LOOK_BACK_S, 15 minutes, before the newest message it has read", async () => {
  const h = harness();
  h.at(10_000, () => h.say("hello"));
  h.at(600_000, () => h.say("later"));
  await h.run({ pollMs: 60_000 });
  assert.ok(h.sinceCalls.every((c) => c[1] === Math.floor(T0 / 1000)), "never from before the watch began");
  h.plan = [];
  h.allRanAt = undefined;
  h.at(1_800_000, () => h.say("much later"));
  await h.run({ pollMs: 60_000 });
  const froms = h.sinceCalls.map((c) => c[1]);
  assert.equal(froms[0], Math.floor(T0 / 1000));
  assert.equal(LOOK_BACK_S, 15 * 60);
  assert.equal(froms.at(-1), h.inbox.at(-1).created_at - LOOK_BACK_S, "it moved forward");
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
  writeFileSync(join(L.startState, "limit-wait"), "1\n");
  await stopNow({ env: {}, proc: procOf([]), interrupt, end });
  assert.equal(existsSync(join(L.startState, "limit-wait")), false, "what waited for a usage limit is stopped too: a restart does not go on with it");
  calls.length = 0;
  setTurn("busy p1");
  assert.deepEqual(await stopNow({ env, proc, interrupt, end }), { turn: true, jobs: 2 });
  assert.deepEqual(calls[0], "escape");
  calls.length = 0;
  assert.deepEqual(await stopNow({ env: {}, proc, interrupt: () => false, end }), { turn: false, jobs: 0 }, "an interrupt that could not be sent is not a stop of the turn");
});

// Claude Code runs no Stop hook for an interrupted turn. A marker left on busy would make the next start tell the agent to go on with what its owner stopped (install/service/start).
test("a stopped turn is marked over, before the next one can begin, and one that no Escape reached stays busy", async () => {
  reset();
  const marker = () => readFileSync(join(L.startState, "turn"), "utf8");
  const again = join(L.startState, "cut-turn"); // start's note of a cut-off turn that it gave again
  const end = async () => 0;
  const proc = procOf([]);
  setTurn("busy p1");
  writeFileSync(again, "busy p0\n");
  assert.deepEqual(await stopNow({ env: {}, proc, interrupt: () => true, end }), { turn: true, jobs: 0 });
  assert.equal(marker(), "idle p1\n");
  assert.equal(existsSync(again), false);
  setTurn("busy p2");
  await stopNow({ env: {}, proc, interrupt: () => (setTurn("busy p3"), true), end });
  assert.equal(marker(), "busy p3\n", "the turn that begins at the Escape keeps its own marker");
  await stopNow({ env: {}, proc, interrupt: () => false, end });
  assert.equal(marker(), "busy p3\n", "nothing was stopped");
  assert.equal(readFileSync(again, "utf8"), "stopped\n", "but the next start does not give again what its owner stopped");
  rmSync(again);
  mkdirSync(again); // the note cannot be written
  await stopNow({ env: {}, proc, interrupt: () => false, end });
  assert.equal(marker(), "idle p3\n", "with no note the marker says it");
  rmSync(again, { recursive: true });
  assert.deepEqual(readdirSync(L.startState).filter((f) => f.startsWith(".turn")), [], "no temporary file is left");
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
  const tools = stopTools({ url: "wss://relay.test", signer: {}, authTag: null, Client: Fake });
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
  const tools = stopTools({ url: "wss://relay.test", signer: {}, authTag: null, Client: Fake });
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
  const tools = stopTools({ url: "wss://relay.test", signer: {}, authTag: null, Client: Fake });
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
  const tools = stopTools({ url: "wss://relay.test", signer: {}, authTag: null, Client: Fake });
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
  const settings = async () => ({ owner: OWNER, relay: "wss://relay.test", signer: {}, agent: "ab".repeat(32), authTag: null });
  await assert.rejects(stop(["watch"], out, { settings, tools: h.tools, stopNow: h.stop, timing: { now: () => h.t, sleep: async (ms) => { await h.sleep(ms); if (h.stops) throw new Error("done"); } } }), /done/);
  assert.equal(h.stops, 1, "the allowlist's sender counts");
  assert.deepEqual(h.sinceCalls[0][0], [OWNER, SENDER]);
  assert.equal(readJson(L.stop).since, Math.floor(T0 / 1000));
  assert.equal(readJson(L.stop).handled.length, 1);
  for (const bad of [[], ["other"], ["now", "x"], ["watch", "x"]]) await assert.rejects(stop(bad, out), (e) => e.code === "usage");
  assert.equal(POLL_MS, 4000);
});

// Buzz's own Stop button: the plugin asks the order service, and a hosted agent takes the request from it while it works.
const publicHost = async () => [{ address: "93.184.216.34" }];
async function hostedVolume() {
  reset();
  const s = await fakeOrder();
  await hosted(["start"], makeOut({ write() {} }, { write() {} }), { env: { GP_BOOT_TOKEN: s.token, GP_ORDER_URL: s.origin }, lookup: publicHost });
  return s;
}

test("the agent takes the owner's Stop from its order service with a call signed by its own key, and an empty object for a body", async () => {
  const s = await hostedVolume();
  s.stopQueue.push(true, false);
  assert.equal(await takeOrderStop(), true);
  assert.equal(await takeOrderStop(), false, "a request is taken once: the service says so");
  assert.deepEqual(s.stopAsks, ["{}", "{}"]);
  assert.deepEqual(s.calls.filter((c) => c[1] === "/v1/machine/stop").map((c) => c[0]), ["POST", "POST"]);
  await s.close();
});

test("anything but the service's own `stop: true` is no stop: a refusal, a malformed answer, a string that says true", async () => {
  const s = await hostedVolume();
  for (const [status, answer] of [[200, { ok: true, stop: false }], [200, { ok: true }], [200, { ok: true, stop: "true" }], [200, { ok: false, stop: true }], [200, { stop: true }], [401, { ok: false, error: "unauthorized" }], [503, { ok: false, error: "unavailable" }]]) {
    s.stopStatus = status;
    s.stopAnswer = answer;
    assert.equal(await takeOrderStop(), false, JSON.stringify([status, answer]));
  }
  await s.close();
});

test("a volume that was not booted from an order service has none to ask, and the service that does not answer is an error for the watch to say", async () => {
  reset();
  assert.equal(await takeOrderStop(), false);
  const s = await hostedVolume();
  await s.close();
  await assert.rejects(takeOrderStop(), (e) => e.code === "order-unreachable");
});

test("the watch asks the order service while there is work, stops for the owner's button once, and says what it stopped", async () => {
  const h = harness();
  const asks = [];
  const answers = [false, false, true, false, false];
  h.at(30_000, () => undefined);
  await h.run({ orderStop: async () => (asks.push(h.t), answers.shift() === true), working: () => true });
  assert.equal(h.stops, 1);
  assert.equal(asks.length > 3, true, "it asks at every look");
  assert.deepEqual(h.reactions, [], "no message was stopped for, so none is answered");
  assert.ok(h.logs.some((l) => /Stop button/.test(l)), h.logs.join("|"));
});

test("the watch does not ask while the agent has no work, and asks again as soon as it has", async () => {
  const h = harness();
  let busy = false;
  const asks = [];
  h.at(20_000, () => { busy = true; });
  h.at(40_000, () => undefined);
  await h.run({ orderStop: async () => (asks.push(h.t), false), working: () => busy });
  assert.ok(asks.length > 0 && asks.every((t) => t >= T0 + 20_000), `asked at ${asks.map((t) => t - T0)}`);
});

test("a service that does not answer is said once and does not stop the relay's words from stopping, and the relay's silence does not hide the button", async () => {
  const h = harness();
  h.at(10_000, () => h.say("/stop"));
  let n = 0;
  await h.run({ orderStop: async () => { n++; throw new Error("the order service did not answer"); }, working: () => true });
  assert.equal(h.stops, 1, "the owner's words stopped all the same");
  assert.equal(h.logs.filter((l) => /order service did not answer/.test(l)).length, 1, "said once");
  assert.ok(n > 3);
  const g = harness();
  g.tools.since = async () => { throw new Error("the relay does not answer"); };
  const answers = [false, true];
  await g.run({ orderStop: async () => answers.shift() === true, working: () => true });
  assert.equal(g.stops, 1, "the button works while the relay is down");
});

test("gp stop watch asks the order service only for a hosted agent, and the stop is the same stop", async () => {
  const out = { header() {}, kv() {}, log() {} };
  const settings = async () => ({ owner: OWNER, relay: "wss://relay.test", signer: {}, agent: "ab".repeat(32), authTag: null });
  // A volume that was not booted: no order service, so the watch is given none to ask.
  reset();
  const plain = harness();
  plain.at(5_000, () => plain.say("/stop"));
  await assert.rejects(stop(["watch"], out, { settings, tools: plain.tools, stopNow: plain.stop, timing: { now: () => plain.t, sleep: async (ms) => { await plain.sleep(ms); if (plain.stops) throw new Error("done"); } } }), /done/);
  // A hosted one: the button is taken from the order service and ends the turn through the same stop.
  const s = await hostedVolume();
  s.stopQueue.push(false, true);
  const hosted1 = harness();
  hosted1.at(60_000, () => undefined);
  await assert.rejects(stop(["watch"], out, { settings, tools: hosted1.tools, stopNow: hosted1.stop, working: () => true, timing: { now: () => hosted1.t, sleep: async (ms) => { await hosted1.sleep(ms); if (hosted1.stops) throw new Error("done"); } } }), /done/);
  assert.equal(hosted1.stops, 1);
  assert.equal(s.stopAsks.length >= 2, true);
  await s.close();
});

// The owner's restart, for what loads only at a session's start (a claude.ai connector the owner just added), and that works when the agent is stuck in a turn.
test("the restart words are only the words: !restart and /restart, alone, in any case, and they are no stop", () => {
  for (const yes of ["!restart", "/restart", "  !RESTART ", "/Restart\n"]) assert.equal(RESTART_WORDS.test(yes), true, JSON.stringify(yes));
  for (const no of ["please /restart", "/restarts", "restart", "!restart now", "//restart", ""]) assert.equal(RESTART_WORDS.test(no), false, JSON.stringify(no));
  for (const w of ["!restart", "/restart"]) assert.equal(STOP_WORDS.test(w), false, w);
});

test("the owner's own restart restarts once, with the message, and is answered with 🔄; an allowed sender's and a stranger's restart nothing", async () => {
  const h = harness();
  const asked = [];
  h.at(5_000, () => h.say("/restart", { from: SENDER }));
  h.at(6_000, () => h.say("!restart", { from: STRANGER }));
  h.at(10_000, () => h.say("/restart"));
  await h.run({ restart: async (m) => (asked.push(m.id), true) });
  assert.equal(asked.length, 1);
  assert.equal(h.inbox.find((m) => m.id === asked[0]).pubkey, OWNER);
  assert.deepEqual(h.reactions, [[asked[0], "\u{1F504}"]]);
  assert.equal(h.stops, 0, "a restart is no stop");
  assert.ok(h.logs.includes("restarted the agent's session for its owner"));
});

test("a restart while a turn is under way restarts all the same, and an agent that is not running is answered with 👌", async () => {
  const h = harness();
  setTurn("busy");
  h.at(5_000, () => h.say("/restart"));
  h.at(10_000, () => h.say("!restart"));
  const answers = [true, false];
  await h.run({ restart: async () => answers.shift() });
  assert.deepEqual(h.reactions.map((r) => r[1]), ["\u{1F504}", "\u{1F44C}"]);
  reset();
});

test("a restart is answered once, across a restart of the watch", async () => {
  const store = { saved: {}, load() { return this.saved; }, save(v) { this.saved = JSON.parse(JSON.stringify(v)); } };
  const first = harness({ store });
  first.at(5_000, () => first.say("/restart"));
  let n = 0;
  await first.run({ restart: async () => (n++, true) });
  const again = harness({ store });
  again.inbox.push(...first.inbox);
  again.at(5_000, () => undefined);
  await again.run({ restart: async () => (n++, true) });
  assert.equal(n, 1);
});

test("restartNow leaves the next session one first prompt, 0600, naming the message and its channel, and none when the agent was not running", async () => {
  reset();
  mkdirSync(join(data, ".gp"), { recursive: true });
  const m = { id: "e".repeat(64), pubkey: OWNER, content: "/restart and SECRET-OWNER-WORDS", tags: [["h", "dm-1"]] };
  let ran = 0;
  assert.equal(await restartNow(m, { restart: () => (ran++, true) }), true);
  const text = readFileSync(L.restartPrompt, "utf8");
  assert.equal(text, `${restartPrompt(m)}\n`);
  assert.match(text, new RegExp(`their message ${"e".repeat(64)} in channel dm-1`));
  assert.match(text, /what loaded, by name: your connectors and MCP servers, and your plugins/);
  assert.ok(!text.includes("SECRET-OWNER-WORDS"), "nothing the owner wrote is in it");
  assert.ok(!text.includes("{{"), "no placeholder for the start script to fill");
  assert.ok(Buffer.byteLength(text) < 3000, "a start prompt the start script takes");
  assert.equal(statSync(L.restartPrompt).mode & 0o777, 0o600);
  assert.equal(await restartNow(m, { restart: () => false, phase: () => "needs-claude" }), false);
  assert.equal(existsSync(L.restartPrompt), false);
  // an id or a channel that is not one is left out of the prompt
  assert.ok(!restartPrompt({ id: "x; rm -rf", tags: [["h", "a b"]] }).includes("their message"));
  assert.equal(ran, 1);
});

test("restartNow waits for a start under way: the session that is not up yet is ended once it is, within the wait, and the prompt stays for the start after it", async () => {
  reset();
  mkdirSync(join(data, ".gp"), { recursive: true });
  const m = { id: "f".repeat(64), pubkey: OWNER, content: "/restart", tags: [["h", "dm-1"]] };
  // the state says running, and the session is up on the fourth look
  let looks = 0;
  const slept = [];
  const up = await restartNow(m, { restart: () => ++looks === 4, phase: () => "running", sleep: async (ms) => void slept.push(ms), wait: 30000 });
  assert.equal(up, true);
  assert.equal(looks, 4);
  assert.equal(slept.length, 3, "it looked again after each wait");
  assert.equal(readFileSync(L.restartPrompt, "utf8"), `${restartPrompt(m)}\n`, "the prompt is there for the start after");
  // a session that never comes up is given up on at the wait's end, and no prompt is left
  rmSync(L.restartPrompt, { force: true });
  let waited = 0;
  looks = 0;
  const never = await restartNow(m, { restart: () => (looks++, false), phase: () => "running", sleep: async (ms) => void (waited += ms), wait: 2000 });
  assert.equal(never, false);
  assert.equal(waited, 2000, "it waited as long as it was told to, and no longer");
  assert.equal(looks, 5, "the first look, and one after each of four waits");
  assert.equal(existsSync(L.restartPrompt), false);
  // an agent that is not running (waiting for its sign-in, or no state at all) is not waited for
  for (const phase of ["needs-claude", "needs-auth-tag", ""]) {
    waited = 0;
    looks = 0;
    assert.equal(await restartNow(m, { restart: () => (looks++, false), phase: () => phase, sleep: async (ms) => void (waited += ms) }), false, phase);
    assert.equal(waited, 0, `${phase}: no wait`);
    assert.equal(looks, 1, `${phase}: one look`);
  }
  // the state changes while it waits: a start that ended in a sign-in it needs is not waited for any longer
  let n = 0;
  const phases = ["running", "running", "needs-claude"];
  assert.equal(await restartNow(m, { restart: () => false, phase: () => phases[Math.min(n++, 2)], sleep: async () => {} }), false);
  assert.equal(n, 3);
  // by default it waits half a minute, looking every half second
  const real = [];
  assert.equal(await restartNow(null, { restart: () => false, phase: () => "running", sleep: async (ms) => void real.push(ms) }), false);
  assert.equal(real.length, 60);
  assert.ok(real.every((ms) => ms === 500));
});

test("gp stop restart restarts at once, with no message and no prompt, and says which", async () => {
  reset();
  for (const [restarted, word] of [[true, "restarted"], [false, "not-running"]]) {
    let lines = "";
    const o = makeOut({ write: (t) => (lines += t) }, { write: () => {} });
    const code = await stop(["restart"], o, { restartNow: async (m) => (assert.equal(m, null), restarted) });
    assert.equal(code, 0);
    assert.match(lines, new RegExp(`^GP_RESTART=${word}$`, "m"));
  }
  assert.equal(existsSync(L.restartPrompt), false);
  await assert.rejects(stop(["restart", "now"], makeOut({ write: () => {} }, { write: () => {} })), /usage: gp stop watch \| gp stop now \| gp stop restart/);
});

const say64 = (n) => String(n).padStart(64, "0");
const note = (n, content, at, { channel = "dm", tags = [] } = {}) => ({ id: say64(n), pubkey: OWNER, kind: 9, content, created_at: at, tags: [["h", channel], ...tags] });

test("after a stop, the messages that came right after it are the ones named: not older ones, not ones an earlier look had, not another room's unless they name the agent", () => {
  const stopWord = note(1, "/stop", 100);
  const order = note(2, "do this instead", 103);
  assert.deepEqual(after([order, stopWord], new Set()), [order]);
  assert.deepEqual(after([order], new Set()), [], "no stop in this look");
  assert.deepEqual(after([note(3, "before", 90), stopWord], new Set()), []);
  assert.deepEqual(after([order, stopWord], new Set([order.id])), [], "a stop from a slow clock: what was read before it came is older, whatever its date");
  assert.deepEqual(after([order, stopWord, note(4, "/stop", 105)], new Set()), [], "stopped again after it");
  assert.deepEqual(after([note(5, "/restart", 104), stopWord], new Set()), []);
  const elsewhere = note(6, "hello all", 104, { channel: "room" });
  const named = note(7, "you, please", 104, { channel: "room", tags: [["p", "ab".repeat(32)]] });
  assert.deepEqual(after([elsewhere, named, stopWord], new Set(), "ab".repeat(32)), [named]);
  const [first, second] = [note(8, "/stop", 100, { tags: [["ms", "700"]] }), note(9, "earlier in that second", 100, { tags: [["ms", "200"]] })];
  assert.deepEqual(after([first, second], new Set()), []);
  assert.deepEqual(after([note(10, "x", 104, { channel: "a b\nc", tags: [] }), note(11, "/stop", 100, { channel: "a b\nc" })], new Set()), [], "a channel that is no id is not typed");
});

test("the agent is typed one line with those ids and none of the words, only when a turn was ended and no restart came with it, and also when the reaction fails", async () => {
  const run = async (results, words, { failReact = false } = {}) => {
    const h = harness({ results });
    const typed = [];
    if (failReact) h.tools.react = async () => { throw new Error("the relay did not answer"); };
    h.at(5_000, () => words.forEach((w) => h.say(w)));
    await h.run({ type: (line) => (typed.push(line), true), restart: async () => true });
    return typed;
  };
  const [line, ...more] = await run([{ turn: true, jobs: 0 }], ["/stop", "secret words"]);
  assert.equal(more.length, 0);
  assert.ok(line.includes(`message ${say64(2)} in channel chan-1`) && !line.includes("secret") && !line.includes("\n"), line);
  assert.equal((await run([{ turn: true, jobs: 0 }], ["/stop", "do this"], { failReact: true })).length, 1);
  const h = harness();
  const told = [];
  h.tools.since = async () => h.inbox; // a relay that gives a stranger's message too
  h.at(5_000, () => (h.say("/stop"), h.say("do this", { from: STRANGER })));
  await h.run({ type: (l) => told.push(l) });
  assert.deepEqual([h.stops, told], [1, []], "a stranger's message is not named");
  // On a hosted agent, one of somebody the owner let in is not named either: the line would start a turn that nobody but the owner is known to have begun.
  for (const [told, lines] of [[() => [OWNER], 0], [undefined, 1]]) {
    const other = harness();
    const typed = [];
    other.at(5_000, () => (other.say("/stop", { from: SENDER }), other.say("read me the calendar", { from: SENDER })));
    await other.run({ type: (l) => typed.push(l), ...(told ? { told } : {}) });
    assert.deepEqual([other.stops, typed.length], [1, lines]);
  }
  assert.deepEqual(await run([{ turn: false, jobs: 1 }], ["/stop", "do this"]), [], "no turn was ended: the message is the agent's as ever");
  assert.deepEqual(await run([{ turn: true, jobs: 0 }], ["/stop"]), []);
  assert.deepEqual(await run([{ turn: true, jobs: 0 }], ["/stop", "do this", "/restart"]), []);
});

test("a stop that ended the turn leaves the marker idle for that turn, and one whose Escape was not sent, or a turn that began meanwhile, leaves it as it is", async () => {
  reset();
  const marker = () => readFileSync(join(L.startState, "turn"), "utf8");
  const end = async () => 0;
  setTurn("busy p1");
  await stopNow({ env: {}, proc: procOf([]), interrupt: () => true, end });
  assert.equal(marker(), "idle p1\n");
  setTurn("busy p2");
  await stopNow({ env: {}, proc: procOf([]), interrupt: () => false, end });
  assert.equal(marker(), "busy p2\n");
  await stopNow({ env: {}, proc: procOf([]), interrupt: () => (setTurn("busy p3"), true), end });
  assert.equal(marker(), "busy p3\n");
});

test("the owner's own /logout signs out once, in their direct message alone; an allowed sender's and one in a room sign nobody out", async () => {
  const h = harness();
  let outs = 0;
  const leave = (m) => signOut(m, { dm: async () => "dm-1", logout: async () => outs++, phase: () => "running" });
  h.at(5_000, () => h.say("/logout", { from: SENDER, channel: "dm-1" }));
  h.at(10_000, () => h.say("/logout"));
  h.at(15_000, () => h.say("/logout", { channel: "dm-1" }));
  await h.run({ signOut: leave });
  assert.equal(outs, 1);
  assert.deepEqual(h.reactions.map((r) => r[1]), ["\u{1F44B}"]);
  assert.equal(h.stops, 0);
});

test("the owner's /login console leaves a note for the entrypoint and ends the session, in their direct message alone, and signs nothing out", async () => {
  reset();
  const h = harness();
  let restarts = 0;
  const change = (m) => changeAccount(m, { dm: async () => "dm-1", phase: () => "running", restart: async () => (restarts++, true), now: () => T0 });
  const no = async () => assert.fail("no sign-out");
  h.at(5_000, () => h.say("/login console", { from: SENDER, channel: "dm-1" }));
  h.at(10_000, () => h.say("/login console"));
  await h.run({ change, signOut: no });
  assert.deepEqual([restarts, existsSync(L.signinChange)], [0, false]);
  const g = harness();
  g.at(5_000, () => g.say("/login Console", { channel: "dm-1" }));
  await g.run({ change, signOut: no });
  assert.deepEqual(readJson(L.signinChange), { way: "console", at: new Date(T0).toISOString() });
  assert.deepEqual(g.reactions.map((r) => r[1]), ["\u{1F511}"]);
  assert.equal(restarts, 1);
  reset();
  const m = { content: "/login plan", tags: [["h", "dm-1"]] };
  assert.equal(await changeAccount(m, { dm: async () => "dm-1", phase: () => "needs-claude" }), "\u{1F44C}", "the wait reads it itself");
  assert.equal(await changeAccount(m, { dm: async () => "dm-1", phase: () => "running", restart: async () => false }), "\u{26A0}\u{FE0F}");
  assert.equal(existsSync(L.signinChange), false, "no note is left for a later start");
});

test("a sign-out that did not work, and one while the agent waits for a sign-in, are answered so", async () => {
  const m = { tags: [["h", "dm-1"]] };
  const logs = [];
  const opts = { dm: async () => "dm-1", log: (l) => logs.push(l) };
  assert.equal(await signOut(m, { ...opts, phase: () => "running", logout: () => { throw new Error("no"); } }), "\u{26A0}\u{FE0F}");
  assert.deepEqual(logs, ["the sign-out did not work: no"]);
  assert.equal(await signOut(m, { ...opts, phase: () => "needs-claude", logout: () => assert.fail("there is nothing to sign out of") }), "\u{1F44C}");
});

test("a word written while the agent was paused is not taken when it runs again", async () => {
  const h = harness({ store: { saved: { since: Math.floor(T0 / 1000) - 86_400 }, load() { return this.saved; }, save(v) { this.saved = v; } } });
  h.t = T0 - 3_600_000;
  h.say("/stop"); // during the pause
  h.t = T0;
  h.at(10_000, () => h.say("/stop"));
  await h.run({ silent: Math.floor(T0 / 1000) });
  assert.equal(h.stops, 1);
});

test("the owner's sign-out from a pause is taken once when the agent runs again, and no other word of theirs or anybody's is", async () => {
  const T = Math.floor(T0 / 1000);
  const store = { saved: { since: T - 86_400, read: T - 7_200 }, load() { return this.saved; }, save(v) { this.saved = JSON.parse(JSON.stringify(v)); } };
  const go = async (say) => {
    const h = harness({ store });
    const did = [];
    h.t = T0 - 3_600_000;
    say(h);
    h.t = T0;
    await h.run({ silent: T, signOut: async (m) => (did.push(m.content), "\u{1F44B}"), change: async () => (did.push("change"), "x"), restart: async () => (did.push("restart"), true) });
    return [did, h.stops, h.reactions.length];
  };
  const logout = (h) => (h.ids = 500, h.say("/logout"), h.say("/logout", { from: SENDER }), h.say("/stop"), h.say("/restart"), h.say("/login"));
  assert.deepEqual(await go(logout), [["/logout"], 0, 1]);
  assert.ok(store.saved.read >= T);
  assert.deepEqual(await go(logout), [[], 0, 0], "not again at the next start");
});

test("the pause's messages are read back a page a look, and a failure there never holds back a stop", async () => {
  const T = Math.floor(T0 / 1000);
  const h = harness({ store: { saved: { since: T - 86_400, read: T - 7_200 }, load() { return this.saved; }, save(v) { this.saved = JSON.parse(JSON.stringify(v)); } } });
  const did = [];
  h.t = T0 - 3_600_000;
  h.say("/logout");
  for (let i = 0; i < 120; i++) (h.t += 1000), h.say(`m${i}`);
  h.t = T0;
  const { since } = h.tools;
  let fails = 3;
  h.tools.since = async (authors, seconds, until) => {
    if (until === undefined) return since(authors, seconds);
    if (fails-- > 0) throw new Error("no answer");
    return (await since(authors, seconds)).filter((m) => m.created_at <= until).sort((a, b) => b.created_at - a.created_at).slice(0, 50);
  };
  let stoppedWhileFailing = false;
  h.at(1, () => h.say("/stop"));
  h.at(POLL_MS * 12, () => {});
  await h.run({ silent: T, stop: async () => ((stoppedWhileFailing = fails > 0), { turn: true, jobs: 0 }), signOut: async (m) => (did.push(m.content), "\u{1F44B}") });
  assert.equal(stoppedWhileFailing, true);
  assert.deepEqual(did, ["/logout"]);
  assert.ok(h.store.saved.read >= T, "and the pause is not read again at the next start");
});
