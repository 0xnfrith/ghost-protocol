// A relay that gates the WebSocket upgrade with Nostr HTTP auth: it answers an
// upgrade with no credentials `401` and `www-authenticate: Nostr`, and lets in
// one with a valid NIP-98 `Authorization` (kind 27235, a GET of its own
// address). The relay socket (src/socket.mjs) dials once more with that header,
// signed by the agent's key, and every connection that opens one (the channel,
// the one-shot send, the task tools' client) gets in; NIP-42 follows as before.
// A relay that refuses the header too is named as a refusal at the handshake,
// never as a relay that cannot be reached, and the channel joins it within the
// backoff's ceiling once it admits the agent.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { after, test } from "node:test";
import { verifyEvent } from "nostr-tools/pure";
import { message, startFakeRelay } from "./fake-relay.mjs";
import { closeAll, filesUnder, identity, keyAbsent, LAUNCH, startChannel, tempDir, waitFor } from "./helpers.mjs";
import { RelaySocket, NOSTR_CHALLENGE, isRefusal, needsNostrHttpAuth } from "../src/socket.mjs";
import { RelayClient } from "../src/client.mjs";
import { BACKOFF_CEILING_MS, RelayListener } from "../src/relay.mjs";

const agent = identity();
const watch = identity();
const sender = identity();
const relays = [];
const dirs = [];
const texts = [];

after(async () => {
  await closeAll();
  for (const r of relays) await r.close();
  for (const dir of dirs) for (const f of filesUnder(dir)) texts.push(f.text);
  assert.ok(keyAbsent(agent, texts), "the private key leaked into output, a log or the state");
});

async function gatedRelay() {
  const r = await startFakeRelay();
  relays.push(r);
  r.setHandshake("nostr-auth");
  return r;
}

function setup(label) {
  const dir = tempDir(label);
  dirs.push(dir);
  const chan = randomUUID();
  return {
    chan,
    env: { BUZZ_CHANNELS: chan, BUZZ_WATCH_PUBKEY: watch.pubkey, BUZZ_STATE_DIR: join(dir, "state"), BUZZ_LOG_FILE: join(dir, "channel.log") },
  };
}

/** Opens a relay socket and waits for its first event: open, or the error of a failed handshake. Its frames go to `frames`. */
function dial(url, o) {
  return new Promise((resolve) => {
    const ws = new RelaySocket(url, o);
    const frames = [];
    ws.onmessage = (m) => frames.push(JSON.parse(m.data));
    ws.onopen = () => resolve({ ws, opened: true, frames });
    ws.onerror = (e) => resolve({ ws, opened: false, error: e });
  });
}

test("the socket answers a 401 www-authenticate: Nostr with one NIP-98 upgrade, signed by its key, for a GET of the relay's address", async (t) => {
  const r = await gatedRelay();
  const { ws, opened, frames } = await dial(r.url, { secret: agent.secret });
  t.after(() => ws.close());
  assert.equal(opened, true, "the second upgrade, with the header, is let in");
  assert.equal(ws.httpAuth, true);
  assert.equal(ws.refused, null);
  assert.deepEqual(
    r.stats.upgrades.map((u) => [u.authorization, u.valid, u.admitted, u.pubkey]),
    [
      [false, false, false, null],
      [true, true, true, agent.pubkey],
    ],
    "first without Authorization (401), then once with a valid one by the agent's key (101)",
  );
  // NIP-42 stays: the relay's challenge comes after the upgrade, and the socket carries it.
  await waitFor(() => frames.length > 0, { what: "the relay's NIP-42 challenge" });
  assert.equal(frames[0][0], "AUTH");
});

test("the header the socket sends is a valid kind 27235 for GET and the relay's own address", async (t) => {
  const r = await startFakeRelay();
  relays.push(r);
  let header = null;
  r.setHandshake("nostr-auth");
  const { ws } = await dial(r.url, {
    secret: agent.secret,
    WebSocketImpl: class extends (await import("ws")).default {
      constructor(url, opts) {
        super(url, opts);
        if (opts?.headers?.authorization) header = opts.headers.authorization;
      }
    },
  });
  t.after(() => ws.close());
  assert.match(header, /^Nostr [A-Za-z0-9+/]+=*$/);
  const event = JSON.parse(Buffer.from(header.slice(6), "base64").toString("utf8"));
  assert.equal(event.kind, 27235);
  assert.ok(verifyEvent(event));
  assert.equal(event.pubkey, agent.pubkey);
  assert.deepEqual(event.tags.find((tag) => tag[0] === "method"), ["method", "GET"]);
  assert.equal(new URL(event.tags.find((tag) => tag[0] === "u")[1]).href, new URL(r.url).href);
  assert.ok(Math.abs(event.created_at - Date.now() / 1000) < 60);
});

test("a challenge with parameters (Nostr realm=...) is answered the same, and kept as the relay sent it in a refusal", async () => {
  const r = await gatedRelay();
  r.hooks.httpAuthChallenge = 'Nostr realm="relay"';
  const { ws, opened } = await dial(r.url, { secret: agent.secret });
  assert.equal(opened, true, "the header is sent for a Nostr challenge with parameters too");
  assert.equal(ws.httpAuth, true);
  ws.close();

  r.hooks.httpAuthAdmits = [identity().pubkey];
  const refused = await dial(r.url, { secret: agent.secret });
  assert.equal(refused.opened, false);
  assert.deepEqual(refused.error.refused, { status: 401, wwwAuthenticate: 'Nostr realm="relay"' });

  // A challenge of another scheme gets no header.
  r.hooks.httpAuthChallenge = 'Basic realm="relay"';
  const before = r.stats.upgrades.length;
  const basic = await dial(r.url, { secret: agent.secret });
  assert.equal(basic.opened, false);
  assert.equal(basic.ws.httpAuth, false);
  assert.equal(r.stats.upgrades.length, before + 1, "one upgrade, no second with a header");
});

test("a relay that refuses the header too is a refusal at the handshake, with the status and www-authenticate, and no second retry", async () => {
  const r = await gatedRelay();
  r.hooks.httpAuthAdmits = [identity().pubkey]; // some other key: the agent is not admitted
  const { ws, opened, error } = await dial(r.url, { secret: agent.secret });
  assert.equal(opened, false);
  assert.deepEqual(error.refused, { status: 401, wwwAuthenticate: "Nostr" });
  assert.deepEqual(ws.refused, { status: 401, wwwAuthenticate: "Nostr" });
  assert.equal(ws.httpAuth, true, "it did send the header");
  assert.equal(ws.readyState, 3);
  assert.equal(r.stats.upgrades.length, 2, "one upgrade without the header, one with it, then it stops");
});

test("without a key, or on a challenge that is not Nostr, the first 401 is the refusal; a 5xx is no refusal", async () => {
  const r = await gatedRelay();
  const keyless = await dial(r.url, {});
  assert.equal(keyless.opened, false);
  assert.deepEqual(keyless.error.refused, { status: 401, wwwAuthenticate: "Nostr" });
  assert.equal(keyless.ws.httpAuth, false);
  assert.equal(r.stats.upgrades.length, 1, "no header is made up without a key");

  const restarting = await startFakeRelay();
  relays.push(restarting);
  restarting.setHandshake("reject");
  const busy = await dial(restarting.url, { secret: agent.secret });
  assert.equal(busy.opened, false);
  assert.equal(busy.error.refused.status, 503);
  assert.equal(isRefusal(busy.error.refused), false, "a 503 is the relay not being there, not its refusal");
  assert.equal(isRefusal({ status: 401 }), true);
  assert.equal(isRefusal({ status: 403 }), true);

  for (const yes of ["Nostr", "nostr", " Nostr realm=\"relay\"", "Nostr, Basic"]) assert.ok(NOSTR_CHALLENGE.test(yes), yes);
  for (const no of ["", "Basic", "Bearer", "NostrX", "Basic, Nostr"]) assert.ok(!NOSTR_CHALLENGE.test(no), no);
  assert.equal(needsNostrHttpAuth({ status: 403, wwwAuthenticate: "Nostr" }), false, "only a 401 asks for credentials");
});

test("the channel joins a relay that gates the upgrade, logs in with NIP-42 after it, and gets the mention", async () => {
  const r = await gatedRelay();
  const { env, chan } = setup("gated");
  const ch = await startChannel({ relayUrl: r.url, key: agent, env });
  await waitFor(() => r.stats.reqs.some((q) => q.subId.startsWith("buzz-channel-sub-")), { what: "the subscription past the gated upgrade" });
  assert.ok(r.stats.auths >= 1, "NIP-42 still runs after the upgrade");
  const e = message(sender.secret, { channel: chan, mention: watch.pubkey, content: "through the gate" });
  r.publish(e);
  await waitFor(() => ch.received.length === 1, { what: "the mention" });
  const log = readFileSync(env.BUZZ_LOG_FILE, "utf8");
  assert.ok(!log.includes("refused the connection"), "a gate the header passes is not logged as a refusal");
  texts.push(ch.stderr());
  await ch.close();
});

test("the channel names a refused upgrade, not an unreachable relay, and joins within the backoff once the relay admits the agent", async () => {
  const r = await gatedRelay();
  r.hooks.httpAuthAdmits = [identity().pubkey];
  const { env, chan } = setup("refused");
  const ch = await startChannel({ relayUrl: r.url, key: agent, env });
  const line = "the relay refused the connection at the handshake (HTTP 401, www-authenticate: Nostr); it refused the agent's Nostr HTTP auth";
  await waitFor(() => readFileSync(env.BUZZ_LOG_FILE, "utf8").includes(line), { what: "the refusal in the log" });
  await waitFor(() => r.stats.upgrades.filter((u) => u.authorization).length >= 2, { what: "a second try after the refusal" });
  assert.ok(!readFileSync(env.BUZZ_LOG_FILE, "utf8").includes("could not connect to the relay"), "a refusal is not said as a relay that cannot be reached");

  r.hooks.httpAuthAdmits = [agent.pubkey]; // the relay admits the agent now
  await waitFor(() => r.stats.reqs.some((q) => q.subId.startsWith("buzz-channel-sub-")), { what: "the join once admitted" });
  const e = message(sender.secret, { channel: chan, mention: watch.pubkey, content: "admitted" });
  r.publish(e);
  await waitFor(() => ch.received.length === 1, { what: "the mention after the admission" });
  assert.match(readFileSync(env.BUZZ_LOG_FILE, "utf8"), /caught up: /);
  texts.push(ch.stderr());
  await ch.close();
});

function send({ relayUrl, key, chan }) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [LAUNCH, "send", "--channel", chan], {
      env: { PATH: process.env.PATH, HOME: process.env.HOME, BUZZ_RELAY_URL: relayUrl, BUZZ_KEY_COMMAND: `printf %s ${key.hex}` },
      stdio: ["pipe", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => (stdout += d));
    child.stderr.on("data", (d) => (stderr += d));
    child.on("close", (status) => resolve({ status, stdout, stderr }));
    child.stdin.end("hello through the gate");
  });
}

test("the one-shot send gets through the gated upgrade, and names a refused one", async () => {
  const r = await gatedRelay();
  const chan = randomUUID();
  const ok = await send({ relayUrl: r.url, key: agent, chan });
  texts.push(ok.stdout, ok.stderr);
  assert.equal(ok.status, 0, ok.stderr);
  assert.ok(r.stats.events.some((e) => e.content === "hello through the gate"));

  r.hooks.httpAuthAdmits = [identity().pubkey];
  const refused = await send({ relayUrl: r.url, key: agent, chan });
  texts.push(refused.stdout, refused.stderr);
  assert.equal(refused.status, 1);
  assert.match(refused.stderr, /the relay refused the connection \(HTTP 401, www-authenticate: Nostr\)/);
});

test("the task tools' client gets through the gated upgrade, and names a refused one", async () => {
  const r = await gatedRelay();
  const client = await new RelayClient({ url: r.url, secret: agent.secret, timeoutMs: 5000 }).open();
  client.close();
  assert.equal(r.stats.upgrades.at(-1).admitted, true);

  r.hooks.httpAuthAdmits = [identity().pubkey];
  await assert.rejects(() => new RelayClient({ url: r.url, secret: agent.secret, timeoutMs: 5000 }).open(), {
    message: "the relay refused the connection (HTTP 401, www-authenticate: Nostr)",
  });
});

test("the reconnect delay never passes the ceiling, whatever BUZZ_BACKOFF_MAX_MS says", () => {
  assert.ok(BACKOFF_CEILING_MS <= 60_000, "a fix shows within about a minute, well under 300 s");
  const lines = [];
  const listener = new RelayListener({
    relayUrl: "ws://relay.example.com",
    secret: agent.secret,
    channels: [randomUUID()],
    watchPubkey: watch.pubkey,
    ownPubkey: agent.pubkey,
    state: {},
    format: () => ({}),
    deliver: async () => {},
    onDeliveryError: () => {},
    log: (line) => lines.push(line),
    backoffMs: 1000,
    backoffMaxMs: 3_600_000, // an hour: asked for, never used
    heartbeatMs: 30_000,
    random: () => 1, // the most jitter: +20%
  });
  listener.stopped = false; // as start() leaves it, with no connection made
  try {
    for (let i = 0; i < 40; i += 1) listener.scheduleReconnect();
  } finally {
    listener.stop();
  }
  const delays = lines.map((l) => Number(/reconnecting in (\d+) ms/.exec(l)?.[1])).filter(Number.isFinite);
  assert.equal(delays.length, 40);
  assert.ok(Math.max(...delays) <= BACKOFF_CEILING_MS * 1.2, `the longest delay is ${Math.max(...delays)} ms`);
  assert.equal(delays.at(-1), BACKOFF_CEILING_MS * 1.2);
});

test("a frame that comes in the same tick as the opening still reaches a handler set after awaiting the opening", async () => {
  const { EventEmitter } = await import("node:events");
  // A `ws` that emits the opening and the relay's first frame together, as it can when both are in one TCP read.
  class SameTick extends EventEmitter {
    constructor() {
      super();
      this.readyState = 0;
      setImmediate(() => {
        this.readyState = 1;
        this.emit("open");
        this.emit("message", Buffer.from(JSON.stringify(["AUTH", "challenge-1"])), false);
        this.emit("message", Buffer.from(JSON.stringify(["NOTICE", "second"])), false);
      });
    }
    send() {}
    terminate() {}
  }
  const ws = new RelaySocket("ws://relay.example.com", { secret: agent.secret, WebSocketImpl: SameTick });
  await new Promise((resolve) => (ws.onopen = resolve));
  const frames = [];
  ws.onmessage = (m) => frames.push(JSON.parse(m.data)[0]);
  await waitFor(() => frames.length === 2, { what: "both frames" });
  assert.deepEqual(frames, ["AUTH", "NOTICE"], "in order, none lost");
});
