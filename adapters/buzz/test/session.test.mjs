// What the session tells a channel that runs in a key service (src/session.mjs): the advice line and how strictly
// the channel reads it, the watch the pipe runs, the pipe's writing of it into the stream (only after the key
// service's first byte and only between lines), and the real channel, run as the key service's side runs it,
// showing the agent online and working only for the session that says it is the instance's own claude.
// test/activity.test.mjs has the same channel in the session's own process tree.
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { dirname, join } from "node:path";
import { PassThrough } from "node:stream";
import { after, test } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { decrypt, getConversationKey } from "nostr-tools/nip44";
import { bytesToHex } from "nostr-tools/utils";
import { pipe } from "../src/keyservice.mjs";
import { ADVICE_METHOD, adviceLine, parseAdvice, parseTurnEnd, TURN_END_METHOD, turnEndLine, watchSession } from "../src/session.mjs";
import { message, startFakeRelay } from "./fake-relay.mjs";
import { ADAPTER, identity, LAUNCH, tempDir, waitFor } from "./helpers.mjs";
import { over, starts } from "./transcript.mjs";

const agent = identity();
const partner = identity();
const owner = identity();
const pause = (ms) => new Promise((r) => setTimeout(r, ms));
const closers = [];
after(async () => {
  for (const close of closers) await close();
});

// --- the advice line ------------------------------------------------------------------------

test("the line is one JSON-RPC notification, with a boolean and a fixed word and nothing else", () => {
  assert.equal(adviceLine({ own: true, turn: "busy" }), `{"jsonrpc":"2.0","method":"${ADVICE_METHOD}","params":{"own":true,"turn":"busy"}}\n`);
  assert.equal(adviceLine({ own: false, turn: null }).split("\n").length, 2, "one line");
  assert.deepEqual(JSON.parse(adviceLine({ own: "yes", turn: "typing a prompt about /home/x" })).params, { own: false, turn: null }, "anything else is false and null");
  assert.deepEqual(JSON.parse(adviceLine({ own: true, turn: "idle", path: "/x", prompt: "zebra-canary" })).params, { own: true, turn: "idle" });
});

test("the channel reads exactly that notification and drops anything else", () => {
  const ok = (params, method = ADVICE_METHOD) => parseAdvice({ method, params });
  assert.deepEqual(ok({ own: true, turn: "busy" }), { own: true, turn: "busy" });
  assert.deepEqual(ok({ own: false, turn: null }), { own: false, turn: null });
  for (const bad of [
    undefined, null, [], "x", {}, { own: true }, { turn: "busy" }, { own: 1, turn: "busy" }, { own: "true", turn: "busy" }, { own: true, turn: "working" },
    { own: true, turn: "busy", more: 1 }, { own: true, turn: undefined }, { own: true, turn: ["busy"] }, [true, "busy"],
  ]) {
    assert.equal(ok(bad), null, JSON.stringify(bad));
  }
  assert.equal(ok({ own: true, turn: "busy" }, "notifications/other"), null);
  assert.equal(ok({ own: true, turn: "busy" }, "notifications/initialized"), null);
  assert.equal(parseAdvice(null), null);
  assert.equal(parseAdvice({ params: { own: true, turn: "busy" } }), null);
});

// --- the watch ----------------------------------------------------------------------------------

function fakeClock(start = 1_800_000_000_000) {
  let t = start;
  let seq = 0;
  const timers = new Map();
  return {
    now: () => t,
    setTimeout: (fn, ms) => (timers.set(++seq, { at: t + ms, fn }), seq),
    clearTimeout: (id) => timers.delete(id),
    setInterval: (fn, ms) => (timers.set(++seq, { at: t + ms, fn, every: ms }), seq),
    clearInterval: (id) => timers.delete(id),
    advance(ms) {
      const end = t + ms;
      for (;;) {
        let next = null;
        for (const [id, x] of timers) if (x.at <= end && (!next || x.at < next[1].at)) next = [id, x];
        if (!next) break;
        const [id, x] = next;
        t = x.at;
        if (x.every) x.at += x.every;
        else timers.delete(id);
        x.fn();
      }
      t = end;
    },
  };
}

function watched({ env = { GP_INSTANCE_NAME: "t-agent", XDG_STATE_HOME: "/nowhere" }, own = false } = {}) {
  const clock = fakeClock();
  const states = [];
  const h = { clock, states, own, turnCallback: null, ownCalls: 0 };
  h.stop = watchSession({
    env,
    onChange: (s) => states.push(s),
    clock,
    own: () => ((h.ownCalls += 1), h.own),
    watch: ({ onTurn }) => {
      h.turnCallback = onTurn;
      return () => (h.turnCallback = null);
    },
  });
  return h;
}

test("watch: no instance says own false, once, and watches nothing", () => {
  const h = watched({ env: {} });
  h.clock.advance(120_000);
  assert.deepEqual(h.states, [{ own: false, turn: null }]);
  assert.equal(h.turnCallback, null);
});

test("watch: a session that is not the instance's own says own false and never a turn, whatever the marker says (a claude -p the agent ran)", () => {
  const h = watched({ own: false });
  h.turnCallback("busy");
  h.clock.advance(5000);
  h.turnCallback("idle");
  h.turnCallback("busy");
  h.clock.advance(120_000);
  assert.deepEqual(h.states, [{ own: false, turn: null }], "said once, and nothing changed since");
  assert.ok(h.ownCalls > 100, "it keeps checking, once a second, until it is the instance's own");
});

test("watch: the instance's own claude says own true with the turn, at each change, and checks again only every 30 s", () => {
  const h = watched({ own: true });
  assert.deepEqual(h.states, [{ own: true, turn: null }]);
  h.turnCallback("busy");
  h.turnCallback("busy");
  h.clock.advance(3000);
  h.turnCallback("idle");
  assert.deepEqual(h.states, [{ own: true, turn: null }, { own: true, turn: "busy" }, { own: true, turn: "idle" }]);
  const calls = h.ownCalls;
  h.clock.advance(61_000);
  assert.equal(h.ownCalls - calls, 2, "twice a minute");
  h.stop();
  h.clock.advance(120_000);
  assert.equal(h.turnCallback, null);
  assert.equal(h.states.length, 3, "nothing after the stop");
});

test("watch: a session known as the instance's own only a little after the start says so then", () => {
  const h = watched({ own: false });
  h.turnCallback("busy");
  h.clock.advance(3000);
  h.own = true;
  h.clock.advance(1000);
  assert.deepEqual(h.states, [{ own: false, turn: null }, { own: true, turn: "busy" }], "with the turn that was already running");
});

// --- the pipe -----------------------------------------------------------------------------------

/** A unix socket server standing in for the key service: it records every byte the pipe sends, and answers on cue. */
async function standIn() {
  const dir = tempDir("session-pipe");
  const path = join(dir, "channel.sock");
  const got = [];
  let socket = null;
  const all = new Set();
  const server = createServer((s) => {
    socket = s;
    all.add(s);
    s.on("data", (d) => got.push(d.toString("utf8")));
  });
  await new Promise((r) => server.listen(path, r));
  // A test that failed leaves its pipe connected, and a server waits for its connections: end them first.
  closers.push(() => new Promise((r) => (all.forEach((s) => s.destroy()), server.close(r))));
  return { path, text: () => got.join(""), answer: (text = "{}\n") => socket.write(text), connected: () => socket !== null };
}

function startPipe(stand, session) {
  const input = new PassThrough();
  const output = new PassThrough();
  output.resume();
  const done = pipe({ path: stand.path, input, output, say: () => {}, session });
  return { input, output, done };
}

const sessionOf = () => {
  let push = null;
  return { watch: (cb) => ((push = cb), () => (push = null)), say: (state) => push?.(adviceLine(state)), active: () => push !== null };
};

test("the pipe: the advice goes in only after the key service's first byte, and the newest one", async () => {
  const stand = await standIn();
  const session = sessionOf();
  const p = startPipe(stand, session);
  p.input.write('{"jsonrpc":"2.0","id":1,"method":"initialize"}\n');
  await waitFor(() => stand.connected() && stand.text().includes("initialize"), { what: "the initialize" });
  session.say({ own: true, turn: null });
  session.say({ own: true, turn: "busy" });
  await pause(150);
  assert.ok(!stand.text().includes(ADVICE_METHOD), "nothing before the key service has answered");
  stand.answer('{"jsonrpc":"2.0","id":1,"result":{}}\n');
  await waitFor(() => stand.text().includes(ADVICE_METHOD), { what: "the advice" });
  const lines = stand.text().trim().split("\n");
  assert.equal(lines.length, 2);
  assert.deepEqual(JSON.parse(lines[1]).params, { own: true, turn: "busy" }, "the newest, not the one before it");
  session.say({ own: true, turn: "idle" });
  await waitFor(() => stand.text().trim().split("\n").length === 3, { what: "the next advice" });
  assert.deepEqual(JSON.parse(stand.text().trim().split("\n")[2]).params, { own: true, turn: "idle" });
  p.input.end();
  await p.done;
  assert.equal(session.active(), false, "the watch stops with the pipe");
});

test("the pipe: every report of a turn's end goes in, in its order, after the newest advice", async () => {
  const stand = await standIn();
  let say;
  let report;
  const p = startPipe(stand, { watch: (onLine, onReport) => (([say, report] = [onLine, onReport]), () => {}) });
  p.input.write('{"jsonrpc":"2.0","id":1,"method":"initialize"}\n');
  await waitFor(() => stand.connected(), { what: "the connection" });
  const ends = [{ outcome: "finished", at: 1, messages: ["a".repeat(64)] }, { since: 2 }, { outcome: "failed", at: 3, messages: ["b".repeat(64)] }];
  report(turnEndLine(ends[0]));
  report(turnEndLine(ends[1]));
  say(adviceLine({ own: true, turn: null }));
  await pause(100);
  assert.ok(!stand.text().includes(TURN_END_METHOD), "nothing before the key service has answered");
  stand.answer();
  await waitFor(() => stand.text().trim().split("\n").length === 4, { what: "the lines" });
  report(turnEndLine(ends[2]));
  await waitFor(() => stand.text().trim().split("\n").length === 5, { what: "the last line" });
  const lines = stand.text().trim().split("\n").slice(1).map((l) => JSON.parse(l));
  assert.equal(lines[0].method, ADVICE_METHOD, "whose session it is, first");
  assert.deepEqual(lines.slice(1).map(parseTurnEnd), ends);
  p.input.end();
  await p.done;
});

test("the real pipe: says whose session it is, then when its claude started, then the end of a turn from the transcript", async () => {
  const stand = await standIn();
  const dir = tempDir("pipe-turns");
  const inst = join(dir, "ghost-protocol", "t-agent");
  mkdirSync(inst, { recursive: true });
  writeFileSync(join(inst, "pane-pid"), `${process.pid}\n`); // the pipe's parent
  writeFileSync(join(dir, "s.jsonl"), "");
  writeFileSync(join(inst, "transcript"), `${join(dir, "s.jsonl")}\n`);
  const child = spawn(process.execPath, [LAUNCH, "channel"], { env: { PATH: process.env.PATH, BUZZ_KEY_SOCKET: dirname(stand.path), XDG_STATE_HOME: dir, GP_INSTANCE_NAME: "t-agent" }, stdio: ["pipe", "ignore", "ignore"] });
  closers.push(() => child.kill());
  child.stdin.write('{"jsonrpc":"2.0","id":1,"method":"initialize"}\n');
  await waitFor(() => stand.connected(), { what: "the connection" });
  stand.answer();
  const id = "a".repeat(64);
  appendFileSync(join(dir, "s.jsonl"), starts(id, "p1") + over());
  const said = () => stand.text().trim().split("\n").slice(1).map((l) => JSON.parse(l));
  await waitFor(() => said().some((l) => l.params.messages), { what: "the end of the turn" });
  const lines = said();
  assert.deepEqual(lines[0].params, { own: true, turn: null });
  const ends = lines.filter((l) => l.method === TURN_END_METHOD).map((l) => l.params);
  assert.ok(ends.some((p) => p.since > 0));
  assert.deepEqual(ends.filter((p) => p.messages).map((p) => [p.outcome, p.messages]), [["finished", [id]]]);
  assert.ok(!stand.text().includes("made-up words") && !stand.text().includes(dir), "no text and no path crosses");
});

test("the report of a turn's end: exactly its words, times and ids, or nothing", () => {
  const id = "a".repeat(64);
  const parse = (params) => parseTurnEnd({ method: TURN_END_METHOD, params });
  assert.deepEqual(parse({ since: 5 }), { since: 5 });
  assert.deepEqual(parse({ outcome: "finished", at: 5, messages: [id] }), { outcome: "finished", at: 5, messages: [id] });
  const good = { outcome: "finished", at: 5, messages: [id] };
  for (const bad of [null, [], {}, { since: "5" }, { since: -1 }, { since: 5, at: 5 }, { ...good, outcome: "answered" }, { ...good, at: 1.5 }, { ...good, messages: [] }, { ...good, messages: [id.toUpperCase()] }, { ...good, messages: [[id]] }, { ...good, messages: Array(65).fill(id) }, { ...good, path: "/x" }]) {
    assert.equal(parse(bad), null, JSON.stringify(bad));
  }
  assert.equal(parseTurnEnd({ method: ADVICE_METHOD, params: good }), null);
});

test("the pipe: never inside a line the session is sending: it waits for the line's end", async () => {
  const stand = await standIn();
  const session = sessionOf();
  const p = startPipe(stand, session);
  p.input.write('{"jsonrpc":"2.0","id":1,"method":"initialize"}\n');
  await waitFor(() => stand.connected(), { what: "the connection" });
  stand.answer();
  await pause(100);
  p.input.write('{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"task","argu');
  await pause(100);
  session.say({ own: true, turn: "busy" });
  await pause(200);
  assert.ok(!stand.text().includes(ADVICE_METHOD), "it did not land inside the session's line");
  p.input.write('ments":{}}}\n');
  await waitFor(() => stand.text().includes(ADVICE_METHOD), { what: "the advice after the line" });
  const lines = stand.text().trim().split("\n");
  assert.equal(lines.length, 3);
  assert.doesNotThrow(() => lines.forEach((l) => JSON.parse(l)), "every line is whole JSON");
  assert.equal(JSON.parse(lines[1]).id, 2);
  assert.equal(JSON.parse(lines[2]).method, ADVICE_METHOD);
  p.input.end();
  await p.done;
});

test("the pipe: without a session it writes only what the session sent, byte for byte", async () => {
  const stand = await standIn();
  const p = startPipe(stand, null);
  const bytes = '{"jsonrpc":"2.0","id":1,"method":"initialize"}\n{"jsonrpc":"2.0","method":"notifications/initialized"}\n';
  p.input.write(bytes);
  await waitFor(() => stand.text() === bytes, { what: "the bytes" });
  stand.answer();
  await pause(300);
  assert.equal(stand.text(), bytes);
  p.input.end();
  await p.done;
});

// --- the channel, run as the key service's side runs it -----------------------------------------------

const relays = [];
after(async () => {
  for (const r of relays) await r.close();
});
const authTag = () => JSON.stringify(["auth", owner.pubkey, "created_at<4294967295", bytesToHex(randomBytes(64))]);
const ofAgent = (relay, kind) => relay.stats.events.filter((e) => e.pubkey === agent.pubkey && e.kind === kind);
const frames = (relay) => ofAgent(relay, 24200).map((e) => JSON.parse(decrypt(e.content, getConversationKey(owner.secret, agent.pubkey))));

/** The served channel and a client that plays the pipe: it sends the advice as the pipe does. */
async function served(relay, env = {}) {
  const dir = tempDir("session-served");
  mkdirSync(join(dir, "state"), { recursive: true });
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [join(ADAPTER, "test", "as-key-service.mjs")],
    env: {
      BUZZ_PRIVATE_KEY: agent.hex,
      BUZZ_RELAY_URL: relay.url,
      BUZZ_CHANNELS: "*",
      BUZZ_AUTH_TAG: authTag(),
      BUZZ_STATE_DIR: join(dir, "state"),
      BUZZ_LOG_FILE: join(dir, "channel.log"),
      BUZZ_BACKOFF_MS: "50",
      BUZZ_HEARTBEAT_MS: "200",
      BUZZ_STATUS_PRESENCE_MS: "200",
      BUZZ_ACTIVITY_TYPING_MS: "100",
      BUZZ_ACTIVITY_LIVENESS_MS: "250",
      BUZZ_ACTIVITY_GRACE_MS: "1500",
      BUZZ_ROOMS_REFRESH_MS: "300",
      ...env,
    },
    stderr: "pipe",
  });
  const client = new Client({ name: "pipe", version: "0" });
  await client.connect(transport);
  const advise = (own, turn) => client.notification({ method: ADVICE_METHOD, params: { own, turn } });
  closers.push(() => client.close().catch(() => {}));
  return { client, advise, log: () => readFileSyncSafe(join(dir, "channel.log")) };
}
import { readFileSync } from "node:fs";
const readFileSyncSafe = (p) => {
  try {
    return readFileSync(p, "utf8");
  } catch {
    return "";
  }
};

async function relayWith() {
  const relay = await startFakeRelay();
  relays.push(relay);
  const C = randomUUID();
  relay.metadata(C, { type: "stream", visibility: "public", members: [] });
  relay.roster(C, [agent.pubkey, partner.pubkey]);
  return { relay, C };
}

test("served: the session that says it is the instance's own claude is online, and its turn shows the dots and the telemetry", async () => {
  const { relay, C } = await relayWith();
  const s = await served(relay);
  await waitFor(() => relay.stats.auths > 0, { what: "the login" });
  await pause(500);
  assert.equal(relay.presence().size, 0, "nothing until the session says what it is");
  await s.advise(true, null);
  await waitFor(() => relay.presence().get(agent.pubkey) === "online", { what: "online" });
  await waitFor(() => relay.latestSubscription()?.mentions.includes(C), { what: "the room" });
  const m = message(partner.secret, { channel: C, mention: agent.pubkey, content: "please look zebra-canary" });
  relay.publish(m);
  await waitFor(() => ofAgent(relay, 20002).length > 0, { what: "the dots" });
  await s.advise(true, "busy");
  await waitFor(() => frames(relay).some((f) => f.kind === "turn_started"), { what: "the start" });
  assert.deepEqual(frames(relay).find((f) => f.kind === "turn_started").payload, { triggeringEventIds: [m.id] });
  await s.advise(true, "idle");
  await waitFor(() => frames(relay).at(-1)?.kind === "turn_completed", { what: "the end" });
  assert.ok(!relay.stats.events.some((e) => JSON.stringify(e).includes("zebra-canary")));
  assert.match(s.log(), /presence on, when the session's pipe says/);
});

test("served: a claude -p child's pipe says own false: its channel publishes nothing and takes nobody offline", async () => {
  const { relay, C } = await relayWith();
  // The real session listens in another room, so the message the child hears is the child's alone.
  const C0 = randomUUID();
  relay.metadata(C0, { type: "stream", visibility: "public", members: [] });
  relay.roster(C0, [agent.pubkey, partner.pubkey]);
  const real = await served(relay, { BUZZ_CHANNELS: C0 });
  await real.advise(true, null);
  await waitFor(() => relay.presence().get(agent.pubkey) === "online", { what: "the real session online" });
  const events = relay.stats.events.length;
  const child = await served(relay, { BUZZ_CHANNELS: C });
  await waitFor(() => relay.latestSubscription()?.mentions.includes(C), { what: "the room" });
  await child.advise(false, null);
  await pause(300);
  relay.publish(message(partner.secret, { channel: C, mention: agent.pubkey }));
  await child.advise(false, "busy");
  await pause(900);
  await child.client.close();
  await pause(600);
  const after = relay.stats.events.slice(events);
  assert.ok(!after.some((e) => e.pubkey === agent.pubkey && [20002, 24200].includes(e.kind)), "no dots and no telemetry from the child");
  assert.ok(!after.some((e) => e.kind === 20001 && e.content === "offline"), "and no offline");
  assert.equal(relay.presence().get(agent.pubkey), "online", "the real session is still online");
  assert.deepEqual(frames(relay), [], "the real session had no turn");
});

test("served: advice that is not exactly the advice changes nothing", async () => {
  const { relay, C } = await relayWith();
  const s = await served(relay);
  await waitFor(() => relay.latestSubscription()?.mentions.includes(C), { what: "the room" });
  for (const params of [{ own: "true", turn: "busy" }, { own: true }, { own: true, turn: "busy", extra: 1 }, { own: true, turn: "typing" }, null, []]) {
    await s.client.notification({ method: ADVICE_METHOD, params });
  }
  await s.client.notification({ method: "notifications/other", params: { own: true, turn: "busy" } });
  relay.publish(message(partner.secret, { channel: C, mention: agent.pubkey }));
  await pause(900);
  assert.deepEqual([relay.presence().size, ofAgent(relay, 20002).length, ofAgent(relay, 24200).length], [0, 0, 0]);
  await s.advise(true, null);
  await waitFor(() => relay.presence().get(agent.pubkey) === "online", { what: "the real advice still works" });
});

test("not served, the advice is nothing: a channel in the session's own process tree, an instance's own claude, takes its turns from the marker alone", async () => {
  const { relay, C } = await relayWith();
  const dir = tempDir("session-plain");
  const inst = join(dir, "xdg", "ghost-protocol", "t-agent");
  mkdirSync(inst, { recursive: true });
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [join(ADAPTER, "src", "launch.mjs"), "channel"],
    env: {
      BUZZ_RELAY_URL: relay.url,
      BUZZ_KEY_COMMAND: `printf %s ${agent.hex}`,
      BUZZ_AUTH_TAG: authTag(),
      BUZZ_CHANNELS: "*",
      BUZZ_STATE_DIR: join(dir, "state"),
      BUZZ_LOG_FILE: join(dir, "log"),
      BUZZ_ROOMS_REFRESH_MS: "300",
      GP_INSTANCE_NAME: "t-agent",
      XDG_STATE_HOME: join(dir, "xdg"),
      BUZZ_STATUS_POLL_MS: "50",
    },
    stderr: "pipe",
  });
  const client = new Client({ name: "pipe", version: "0" });
  await client.connect(transport);
  writeFileSync(join(inst, "pane-pid"), `${transport.pid}\n`);
  closers.push(() => client.close().catch(() => {}));
  await waitFor(() => relay.latestSubscription()?.mentions.includes(C), { what: "the room" });
  await client.notification({ method: ADVICE_METHOD, params: { own: true, turn: "busy" } });
  relay.publish(message(partner.secret, { channel: C, mention: agent.pubkey }));
  await waitFor(() => ofAgent(relay, 20002).length > 0, { what: "the dots, which the delivery starts" });
  await pause(800);
  assert.deepEqual(frames(relay), [], "no turn from advice: the marker has not said busy");
});

// --- the status line under a key service: its turns are the advice's -----------------------------------------

const STATUS_FAST = { BUZZ_STATUS: "on", BUZZ_STATUS_SETTLE_MS: "100", BUZZ_STATUS_GAP_MS: "300" };
const lines = (relay) => ofAgent(relay, 30315).map((e) => e.content);
const waitLine = (relay, want) => waitFor(() => lines(relay).at(-1) === want, { timeout: 8000, what: `the line ${want}` });

test("served: with BUZZ_STATUS on, the status line goes out once the pipe says the session is the instance's own, and its turns are the advice's", async () => {
  const { relay } = await relayWith();
  const s = await served(relay, STATUS_FAST);
  await waitFor(() => relay.stats.auths > 0, { what: "the login" });
  await pause(600);
  assert.deepEqual(lines(relay), [], "no line until the session says what it is");
  assert.equal(relay.presence().size, 0, "and no presence");
  await s.advise(true, null);
  await waitFor(() => relay.presence().get(agent.pubkey) === "online", { what: "online" });
  await waitLine(relay, "idle");
  await s.advise(true, "busy");
  await waitLine(relay, "working");
  await s.advise(true, "idle");
  await waitLine(relay, "idle");
  assert.match(s.log(), /status line on, with its turns from the session's pipe/);
  assert.doesNotMatch(s.log(), /the status line is off here/);
  // The status event is the plugin's one shape (README, "Status line"): kind 30315, a `d` tag general, no channel tag.
  const event = ofAgent(relay, 30315).at(-1);
  assert.deepEqual(event.tags.filter((t) => t[0] === "d"), [["d", "general"]]);
  assert.ok(!event.tags.some((t) => t[0] === "h"));
});

test("served: a session that is not the instance's own claude publishes no status line, whatever its turns", async () => {
  const { relay } = await relayWith();
  const s = await served(relay, STATUS_FAST);
  await waitFor(() => relay.stats.auths > 0, { what: "the login" });
  await s.advise(false, null);
  await s.advise(false, "busy");
  await pause(900);
  await s.advise(false, "idle");
  await pause(600);
  assert.deepEqual(lines(relay), []);
  assert.equal(relay.presence().size, 0);
});

test("served: without BUZZ_STATUS the key service's channel publishes no status line, as before, and a turn is only the dots", async () => {
  const { relay } = await relayWith();
  const s = await served(relay);
  await waitFor(() => relay.stats.auths > 0, { what: "the login" });
  await s.advise(true, null);
  await waitFor(() => relay.presence().get(agent.pubkey) === "online", { what: "online" });
  await s.advise(true, "busy");
  await pause(900);
  await s.advise(true, "idle");
  await pause(600);
  assert.deepEqual(lines(relay), []);
  assert.doesNotMatch(s.log(), /status line on/);
});

test("served: advice that is not exactly the advice does not move the status line", async () => {
  const { relay } = await relayWith();
  const s = await served(relay, STATUS_FAST);
  await waitFor(() => relay.stats.auths > 0, { what: "the login" });
  await s.advise(true, null);
  await waitLine(relay, "idle");
  const before = lines(relay).length;
  for (const params of [{ own: true, turn: "working" }, { own: true, turn: "busy", more: 1 }, { own: "true", turn: "busy" }, { own: true }]) {
    await s.client.notification({ method: ADVICE_METHOD, params });
  }
  await s.client.notification({ method: "notifications/other", params: { own: true, turn: "busy" } });
  await pause(900);
  assert.equal(lines(relay).length, before, "no new line");
  assert.equal(lines(relay).at(-1), "idle");
});

test("served: a turn marker and a denial file in a readable state folder move nothing: the channel never reads the state folder, only the pipe's advice", async () => {
  const { relay } = await relayWith();
  const xdg = tempDir("served-xdg");
  const inst = join(xdg, "ghost-protocol", "t-agent");
  mkdirSync(inst, { recursive: true });
  // a marker that says busy is there before the channel starts, and a wait file appears after it: what a channel of the session's own tree would turn into "working" and "waiting"
  writeFileSync(join(inst, "turn"), "busy 1\n");
  const s = await served(relay, { ...STATUS_FAST, GP_INSTANCE_NAME: "t-agent", XDG_STATE_HOME: xdg, BUZZ_STATUS_POLL_MS: "50" });
  await waitFor(() => relay.stats.auths > 0, { what: "the login" });
  await s.advise(true, null);
  await waitLine(relay, "idle");
  writeFileSync(join(inst, "turn"), "busy 2\n");
  writeFileSync(join(inst, "status-wait"), "deny 5\n");
  await pause(1200);
  writeFileSync(join(inst, "turn"), "idle 2\n");
  writeFileSync(join(inst, "status-wait"), "deny 6\n");
  await pause(1200);
  assert.deepEqual(lines(relay), ["idle"], "one line, from the advice alone: no working, no waiting");
  // and the advice still moves it
  await s.advise(true, "busy");
  await waitLine(relay, "working");
});

test("served: a turn that arrives with advice that says the session is not the instance's own is not kept, so the first line, once it is, is idle and not busy", async () => {
  const { relay } = await relayWith();
  const s = await served(relay, STATUS_FAST);
  await waitFor(() => relay.stats.auths > 0, { what: "the login" });
  await s.advise(false, "busy");
  await pause(600);
  assert.deepEqual(lines(relay), []);
  await s.advise(true, null);
  await waitLine(relay, "idle");
  await pause(600);
  assert.ok(!lines(relay).includes("working"), "never working: the busy that came while it was not the instance's own was dropped");
});

test("served: the turn the status line takes is the advice's, so a turn that ends while the channel is down is not reported busy after a restart", async () => {
  const { relay } = await relayWith();
  const first = await served(relay, STATUS_FAST);
  await waitFor(() => relay.stats.auths > 0, { what: "the login" });
  await first.advise(true, "busy");
  await waitLine(relay, "working");
  await first.client.close();
  const second = await served(relay, STATUS_FAST);
  await second.advise(true, "idle");
  await waitLine(relay, "idle");
});

test("served: the first status line goes out at once when the pipe says the session is the instance's own, not at the next retry of the beat", async () => {
  const { relay } = await relayWith();
  // The presence beat re-asks "is it own?" every 2 s while the answer is no; the pipe's advice must not wait for that.
  const s = await served(relay, { ...STATUS_FAST, BUZZ_STATUS_PRESENCE_MS: "600000" });
  await waitFor(() => relay.stats.auths > 0, { what: "the login" });
  await pause(300);
  assert.deepEqual(lines(relay), []);
  await s.advise(true, null);
  await waitFor(() => lines(relay).at(-1) === "idle", { timeout: 1000, what: "the first line, within a second of the advice" });
});
