// The signer (src/signer.mjs), and the order of what our programs send when a signature takes time. A key in hand signs at once, so a
// signer here is made slow on purpose: what went out in order while signing was immediate must still do so.
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, test } from "node:test";
import { inspect } from "node:util";
import { decrypt, getConversationKey } from "nostr-tools/nip44";
import { getPublicKey, verifyEvent } from "nostr-tools/pure";
import { bytesToHex } from "nostr-tools/utils";
import { Activity, KIND_OBSERVER, KIND_TYPING } from "../src/activity.mjs";
import { RelayClient } from "../src/client.mjs";
import { ConfigError } from "../src/config.mjs";
import { RelayListener } from "../src/relay.mjs";
import { agentSigner, canSignWith, hasAgent, inOrder, keepKey, keepKeyFromEnv, KeyFileError, keyFileOf, keyForBuzzTools, keySigner, makeAgent, signerFromEnv } from "../src/signer.mjs";
import { RelaySocket } from "../src/socket.mjs";
import { message, startFakeRelay } from "./fake-relay.mjs";
import { closeAll, fakeClock, identity, startChannel, tempDir, waitFor } from "./helpers.mjs";

const agent = identity();
const owner = identity();
const partner = identity();
const signer = await keySigner(agent.secret);
const pause = (ms) => new Promise((r) => setTimeout(r, ms));
const relays = [];
after(async () => {
  await closeAll();
  for (const r of relays) await r.close();
});

/** A signer each of whose answers waits until the test lets it go: release() lets the oldest go, release(n) the one at n. */
function heldSigner() {
  const held = [];
  const hold = (make) => new Promise((resolve, reject) => held.push({ go: () => make().then(resolve, reject), fail: () => reject(new Error("no answer")) }));
  return {
    pubkey: signer.pubkey,
    held,
    sign: (event) => hold(() => signer.sign(event)),
    encrypt: (to, text) => hold(() => signer.encrypt(to, text)),
    release: async (n = 0) => {
      held.splice(n, 1)[0].go();
      await pause(5);
    },
    fail: async (n = 0) => {
      held.splice(n, 1)[0].fail();
      await pause(5);
    },
  };
}

// ---- the signer

test("a signer signs a copy with its key, and gives out neither the key nor a way to it", async () => {
  const s = await keySigner(agent.hex);
  assert.deepEqual([s.pubkey, (await keySigner(agent.nsec)).pubkey, (await keySigner(agent.secret)).pubkey], [agent.pubkey, agent.pubkey, agent.pubkey]);
  const template = { kind: 1, created_at: 5, tags: [["t", "x"]], content: "hello" };
  const event = await s.sign(template);
  assert.ok(verifyEvent(event) && event.pubkey === agent.pubkey);
  assert.deepEqual(template, { kind: 1, created_at: 5, tags: [["t", "x"]], content: "hello" }, "the template is as it was");
  assert.deepEqual(Object.keys(s), ["pubkey", "sign", "encrypt", "close"]);
  const shown = inspect(s, { depth: 9, showHidden: true }) + JSON.stringify(s);
  assert.ok(!shown.includes(agent.hex) && !shown.includes(agent.nsec) && !shown.includes("Uint8Array"));
  for (const bad of ["", "abc", "nsec1abc"]) await assert.rejects(keySigner(bad), ConfigError);
});

test("both calls are promises from the start, a failure too; after close() nothing is signed", async () => {
  const bytes = Uint8Array.from(agent.secret);
  const s = await keySigner(bytes);
  bytes.fill(0);
  assert.ok(s.sign({ kind: 1, created_at: 1, tags: [], content: "" }) instanceof Promise, "the key was copied: a caller that clears its own changes nothing");
  assert.ok(s.encrypt(owner.pubkey, "x") instanceof Promise);
  const bad = s.encrypt("not a key", "x");
  assert.ok(bad instanceof Promise, "never thrown");
  await assert.rejects(bad);
  s.close();
  await assert.rejects(s.sign({ kind: 1, created_at: 1, tags: [], content: "" }), /closed/);
  await assert.rejects(s.encrypt(owner.pubkey, "x"), /closed/);
});

test("encrypt makes its nonce itself, whatever a caller passes: a caller that chose it could read the shared key out of the answer", async () => {
  const mine = new Uint8Array(32).fill(7);
  const text = "the same words";
  const two = [await signer.encrypt(owner.pubkey, text, mine), await signer.encrypt(owner.pubkey, text, mine)];
  const nonceOf = (payload) => Buffer.from(payload, "base64").subarray(1, 33);
  assert.notEqual(two[0], two[1]);
  for (const payload of two) {
    assert.ok(!nonceOf(payload).equals(Buffer.from(mine)));
    assert.equal(decrypt(payload, getConversationKey(owner.secret, agent.pubkey)), text, "the one it is for reads it");
  }
  const shared = bytesToHex(getConversationKey(agent.secret, owner.pubkey));
  assert.ok(!two.some((p) => Buffer.from(p, "base64").toString("hex").includes(shared)));
});

test("the key in the environment is taken and removed before the promise is returned", async () => {
  const env = { BUZZ_PRIVATE_KEY: agent.hex, OTHER: "1" };
  const p = signerFromEnv(env);
  assert.deepEqual(env, { OTHER: "1" }, "removed at once");
  assert.equal((await p).pubkey, agent.pubkey);
  const bad = { BUZZ_PRIVATE_KEY: "zebra-not-a-key" };
  await assert.rejects(signerFromEnv(bad), (e) => e instanceof ConfigError && !e.message.includes("zebra"));
  assert.deepEqual(bad, {}, "a bad one too");
  await assert.rejects(signerFromEnv({}), (e) => e instanceof ConfigError && /64 hex characters or an nsec1 key/.test(e.message));
  await assert.rejects(signerFromEnv({}, { missing: "no key here" }), (e) => e instanceof ConfigError && e.message === "no key here");
});

test("the key file: whether there is an agent, a new one, a key that was given, and why there is no signer", async () => {
  const before = process.env.GP_DATA;
  const data = tempDir("signer");
  process.env.GP_DATA = data;
  try {
    const file = join(data, ".gp", "agent.key");
    assert.equal(keyFileOf(), file);
    assert.equal(keyFileOf({}), "/data/.gp/agent.key");
    assert.deepEqual([hasAgent(), canSignWith(file)], [false, false]);
    await assert.rejects(agentSigner(), (e) => e instanceof KeyFileError && e.code === "unreadable");
    keepKeyFromEnv({ GP_RELAY_KEY: "  " });
    assert.equal(existsSync(file), false, "no key given, none written");

    const pubkey = await makeAgent();
    assert.deepEqual([hasAgent(), canSignWith(file)], [true, true]);
    assert.equal(statSync(file).mode & 0o777, 0o600);
    assert.match(readFileSync(file, "utf8"), /^[0-9a-f]{64}\n$/);
    assert.equal((await agentSigner()).pubkey, pubkey);
    assert.equal(getPublicKey(Buffer.from(await keyForBuzzTools(), "hex")), pubkey);

    keepKeyFromEnv({ GP_RELAY_KEY: ` ${agent.nsec} ` });
    assert.equal((await agentSigner()).pubkey, agent.pubkey, "an nsec1 key is a key");
    assert.equal(await keyForBuzzTools(), agent.hex, "and is given as hex");
    await assert.rejects(agentSigner({ hexOnly: true }), (e) => e instanceof KeyFileError && e.code === "not-a-key");
    keepKey("zebra");
    assert.equal(hasAgent(), true, "a key file that holds no key is still an agent's: init must not make a second one");
    await assert.rejects(agentSigner(), (e) => e instanceof ConfigError && !e.message.includes("zebra"));
  } finally {
    if (before === undefined) delete process.env.GP_DATA;
    else process.env.GP_DATA = before;
  }
});

// ---- the order

test("in order: the second event waits for the first one's signature, a failed one holds up nothing, and settled() waits for all", async () => {
  const slow = heldSigner();
  const out = [];
  const send = inOrder(slow, (event) => (out.push(event.content), `took ${event.content}`));
  const event = (content) => ({ kind: 1, created_at: 1, tags: [], content });
  const answers = ["one", "two", "three"].map((c) => send(event(c)));
  answers[1].catch(() => {});
  let settled = false;
  send.settled().then(() => (settled = true));
  await pause(5);
  assert.deepEqual([slow.held.length, out], [1, []], "one signature at a time");
  await slow.release();
  assert.deepEqual([slow.held.length, out], [1, ["one"]]);
  await slow.fail();
  assert.deepEqual([out, settled], [["one"], false]);
  await slow.release();
  assert.deepEqual([out, settled], [["one", "three"], true]);
  assert.equal(await answers[0], "took one");
  await assert.rejects(answers[1], /no answer/);
  // An answer that never comes does not hold up the next event.
  const stuck = inOrder(signer, (e) => (out.push(e.content), new Promise(() => {})));
  stuck(event("four"));
  stuck(event("five"));
  await stuck.settled();
  assert.deepEqual(out.slice(-2), ["four", "five"]);
});

test("the activity: a frame that is slow to encrypt keeps its place before the dots and the frames after it", async () => {
  const slow = heldSigner();
  const sent = [];
  const logs = [];
  const clock = fakeClock();
  const activity = new Activity({ send: inOrder(signer, (e) => sent.push(e)), signer: slow, agent: agent.pubkey, owner: owner.pubkey, clock, log: (m) => logs.push(m) });
  activity.connected();
  activity.turnMarker("busy"); // turn_started
  activity.delivered({ channel: "c", event: "11".repeat(32) }); // turn_steered, then a pulse
  activity.stop(); // turn_completed
  await pause(5);
  assert.deepEqual([slow.held.length, sent.length], [3, 0], "nothing passes the first frame");
  await slow.release(2);
  await slow.release(1);
  assert.equal(sent.length, 0, "the last ones are encrypted first, and wait");
  await slow.release(0);
  const read = (e) => (e.kind === KIND_OBSERVER ? JSON.parse(decrypt(e.content, getConversationKey(owner.secret, agent.pubkey))).kind : e.kind);
  assert.deepEqual(sent.map(read), ["turn_started", "turn_steered", KIND_TYPING, "turn_completed"]);
  assert.deepEqual(logs, []);
});

test("the activity: a frame that could not be encrypted is said, and what follows goes out", async () => {
  const slow = heldSigner();
  const sent = [];
  const logs = [];
  const activity = new Activity({ send: inOrder(signer, (e) => sent.push(e)), signer: slow, agent: agent.pubkey, owner: owner.pubkey, clock: fakeClock(), log: (m) => logs.push(m) });
  activity.connected();
  activity.delivered({ channel: "c", event: "11".repeat(32) });
  activity.turnMarker("busy");
  activity.stop();
  await slow.fail();
  await slow.release();
  assert.deepEqual(sent.map((e) => e.kind), [KIND_TYPING, KIND_OBSERVER]);
  assert.deepEqual(logs, ["activity: could not encrypt a telemetry frame"]);
});

/** A `ws` stand-in whose first dial is answered 401 with a Nostr challenge, as `ws` does it: the destroyed request brings an error and a close too. */
function gatedDials() {
  const dials = [];
  class Dial extends EventEmitter {
    constructor(url, options) {
      super();
      this.readyState = 0;
      this.authorization = options?.headers?.authorization;
      dials.push(this);
    }
    refuse() {
      this.emit("unexpected-response", { destroy: () => setImmediate(() => (this.emit("error", new Error("socket hang up")), this.emit("close", 1006, ""))) }, { statusCode: 401, headers: { "www-authenticate": "Nostr" }, resume() {} });
    }
    send() {}
    terminate() {}
  }
  return { Dial, dials };
}

test("the relay socket: while the second dial's header is signed, the first dial's own end is nobody's", async () => {
  const slow = heldSigner();
  const { Dial, dials } = gatedDials();
  const ws = new RelaySocket("ws://relay.example.com", { signer: slow, WebSocketImpl: Dial });
  const events = [];
  ws.onopen = () => events.push("open");
  ws.onerror = (e) => events.push(e.message);
  ws.onclose = () => events.push("close");
  dials[0].refuse();
  await pause(10);
  assert.deepEqual([events, dials.length, ws.readyState], [[], 1, 0], "still connecting");
  await slow.release();
  assert.equal(dials.length, 2);
  assert.match(dials[1].authorization, /^Nostr /);
  dials[1].readyState = 1;
  dials[1].emit("open");
  assert.deepEqual([events, ws.httpAuth], [["open"], true]);
});

test("the relay socket: closed while the header is signed, it dials no more; a header that cannot be signed is the refusal", async () => {
  const slow = heldSigner();
  const one = gatedDials();
  const closed = new RelaySocket("ws://relay.example.com", { signer: slow, WebSocketImpl: one.Dial });
  closed.onerror = () => assert.fail("a closed socket says nothing");
  one.dials[0].refuse();
  closed.close();
  await slow.release();
  assert.deepEqual([one.dials.length, closed.readyState], [1, 3]);

  const two = gatedDials();
  const failed = new RelaySocket("ws://relay.example.com", { signer: slow, WebSocketImpl: two.Dial });
  const errors = [];
  failed.onerror = (e) => errors.push(e.refused);
  two.dials[0].refuse();
  await slow.fail();
  await pause(10);
  assert.deepEqual([errors, two.dials.length, failed.readyState], [[{ status: 401, wwwAuthenticate: "Nostr" }], 1, 3]);
});

/** A socket stand-in for the listener and the client: open() is the relay's, `sent` what the program sent. */
function plainSockets() {
  const sockets = [];
  class Socket {
    constructor() {
      this.readyState = 0;
      this.sent = [];
      sockets.push(this);
    }
    send(data) {
      this.sent.push(JSON.parse(data));
    }
    close() {
      this.readyState = 3;
    }
    open() {
      this.readyState = 1;
      this.onopen?.({});
    }
    frame(m) {
      this.onmessage?.({ data: JSON.stringify(m) });
    }
  }
  return { Socket, sockets };
}

function listenerWith(slow, Socket, log = () => {}) {
  return new RelayListener({
    relayUrl: "ws://relay.example.com", signer: slow, channels: [randomUUID()], watchPubkey: agent.pubkey, ownPubkey: agent.pubkey,
    state: { since: () => 0, has: () => false, record() {} }, format: () => ({}), deliver: async () => {}, onDeliveryError: () => {}, log,
    catchupMaxAge: 3600, backoffMs: 10, backoffMaxMs: 20, heartbeatMs: 10_000, connectTimeoutMs: 5000, liveTimeoutMs: 5000, random: () => 0.5, WebSocketImpl: Socket,
  });
}

test("the listener's login: only the newest challenge of the connection that is still there is answered", async (t) => {
  const slow = heldSigner();
  const { Socket, sockets } = plainSockets();
  const log = [];
  const listener = listenerWith(slow, Socket, (l) => log.push(l));
  t.after(() => listener.stop());
  const challengeOf = (m) => m[1].tags.find((x) => x[0] === "challenge")[1];
  listener.start();
  sockets[0].open();
  sockets[0].frame(["AUTH", "first"]);
  sockets[0].frame(["AUTH", "second"]);
  await slow.release(1);
  await slow.release(0);
  assert.deepEqual(sockets[0].sent.filter((m) => m[0] === "AUTH").map(challengeOf), ["second"], "the overtaken one is dropped, whichever is signed last");

  sockets[0].frame(["AUTH", "third"]);
  sockets[0].onclose({ code: 1006 });
  await waitFor(() => sockets.length === 2, { what: "the next connection" });
  sockets[1].open();
  await slow.release();
  assert.equal(sockets[1].sent.length, 0, "a login of the lost connection goes nowhere");

  sockets[1].frame(["AUTH", "fourth"]);
  await slow.fail();
  assert.ok(log.includes("could not sign the login"));
  await waitFor(() => sockets.length === 3, { what: "a new try after a login that could not be signed" });
});

test("the client: two edits in a row reach the relay in the order they were made, and a login that cannot be signed is said at once", async () => {
  const slow = heldSigner();
  const { Socket, sockets } = plainSockets();
  const client = new RelayClient({ url: "ws://relay.example.com", signer: slow, timeoutMs: 5000, WebSocketImpl: Socket });
  const opening = client.open();
  sockets[0].open();
  await pause(5);
  sockets[0].frame(["AUTH", "x"]);
  await slow.release();
  sockets[0].frame(["OK", sockets[0].sent[0][1].id, true, ""]);
  await opening;
  const edit = (content) => client.publish({ kind: 40003, created_at: 1, tags: [], content });
  const both = [edit("one"), edit("two")];
  await pause(5);
  assert.equal(slow.held.length, 1);
  await slow.release();
  await slow.release();
  const out = sockets[0].sent.slice(1).map((m) => m[1]);
  assert.deepEqual(out.map((e) => e.content), ["one", "two"], "the second does not wait for the relay's answer to the first");
  for (const e of [...out].reverse()) sockets[0].frame(["OK", e.id, true, ""]);
  assert.deepEqual((await Promise.all(both)).map((e) => e.content), ["one", "two"]);
  client.close();

  const other = new RelayClient({ url: "ws://relay.example.com", signer: slow, timeoutMs: 5000, WebSocketImpl: Socket });
  const failing = other.open();
  sockets[1].open();
  await pause(5);
  sockets[1].frame(["AUTH", "x"]);
  await slow.fail();
  await assert.rejects(failing, { message: "could not sign the login" });
  other.close();
});

// ---- the real programs, with a signer that takes a while

/** NODE_OPTIONS for a program whose signer waits `ms` before each signature and each encryption. */
function slowly(ms) {
  const file = join(tempDir("slow-signer"), "slow.mjs");
  writeFileSync(
    file,
    `import { registerHooks } from "node:module";
registerHooks({
  load(url, context, next) {
    const r = next(url, context);
    if (!url.endsWith("/src/signer.mjs")) return r;
    const source = String(r.source).replace(/async (sign|encrypt)\\((.*)\\) \\{/g, "async $1($2) { await new Promise((r) => setTimeout(r, ${ms}));");
    if (source.split("setTimeout(r, ${ms})").length !== 3) throw new Error("the signer's two calls were not found");
    return { ...r, source };
  },
});
`,
  );
  return `--import=${file}`;
}

test("the real channel with a slow signer: it logs in, delivers, tells the turn in order, and its last words are out before it goes", async () => {
  const relay = await startFakeRelay();
  relays.push(relay);
  const id = randomUUID();
  relay.metadata(id, { type: "stream", visibility: "public", members: [] });
  relay.roster(id, [agent.pubkey, partner.pubkey]);
  const dir = tempDir("slow-channel");
  const inst = join(dir, "xdg", "ghost-protocol", "t-agent");
  mkdirSync(inst, { recursive: true });
  const ch = await startChannel({
    relayUrl: relay.url,
    key: agent,
    env: {
      NODE_OPTIONS: slowly(60),
      BUZZ_CHANNELS: "*",
      BUZZ_STATE_DIR: join(dir, "state"),
      BUZZ_LOG_FILE: join(dir, "channel.log"),
      XDG_STATE_HOME: join(dir, "xdg"),
      GP_INSTANCE_NAME: "t-agent",
      BUZZ_AUTH_TAG: JSON.stringify(["auth", owner.pubkey, "created_at<4294967295", bytesToHex(randomBytes(64))]),
      BUZZ_STATUS_POLL_MS: "50",
    },
  });
  writeFileSync(join(inst, "pane-pid"), `${ch.pid}\n`);
  const mine = () => relay.stats.events.filter((e) => e.pubkey === agent.pubkey && [20001, KIND_TYPING, KIND_OBSERVER].includes(e.kind));
  const read = (e) => (e.kind === KIND_OBSERVER ? JSON.parse(decrypt(e.content, getConversationKey(owner.secret, agent.pubkey))).kind : e.kind === KIND_TYPING ? "dots" : e.content);
  await waitFor(() => mine().some((e) => e.content === "online"), { what: "online", timeout: 10_000 });
  relay.publish(message(partner.secret, { channel: id, mention: agent.pubkey, content: "hello" }));
  await waitFor(() => ch.received.length === 1, { what: "the message" });
  writeFileSync(join(inst, "turn"), "busy p-1\n");
  await waitFor(() => mine().some((e) => read(e) === "turn_started"), { what: "the turn" });
  process.kill(ch.pid, "SIGTERM");
  await waitFor(() => mine().map(read).includes("turn_completed"), { what: "the last words" });
  const said = mine().map(read).filter((w) => w !== "dots");
  assert.deepEqual(said, ["online", "turn_started", "offline", "turn_completed"]);
});
