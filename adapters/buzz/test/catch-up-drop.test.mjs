// A connection that drops in the middle of a catch-up: each missed message is still handed to the agent once.
// The real listener and the real state file, against a scripted socket and the messages a relay holds.
//
// What the customer sees when this is wrong: the agent was off for a while, comes back, and does the same job
// twice: it answers an old message again, or sends or posts something a second time.
//
// The promise: the README, "Reconnect and catch-up": "It remembers the ids it delivered, so the overlap and
// any replays are never delivered twice, across reconnects and restarts."
//
// The sequence: three messages waited, 100, 60 and 2 minutes old; fetching the first one's file takes a moment;
// the connection drops and comes back meanwhile. The cursor has not moved yet, so the new connection asks for
// all three again (src/relay.mjs, subscribe), and they wait behind the first three. Recording the newest one
// must not forget the ids of the first two (src/state.mjs, floor), though they are older than twice the overlap:
// when the second three have their turn, "already delivered" (src/relay.mjs, enqueue) has to know them.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { test } from "node:test";
import { matchFilter } from "nostr-tools/filter";
import { messageNotification } from "../src/notify.mjs";
import { RelayListener } from "../src/relay.mjs";
import { State } from "../src/state.mjs";
import { message } from "./fake-relay.mjs";
import { identity, tempDir, waitFor } from "./helpers.mjs";
import { keySigner } from "../src/signer.mjs";

const CHAN = "11111111-1111-4111-8111-111111111111";
const MINUTE = 60;
const SLACK = 15 * MINUTE; // what src/channel.mjs gives the state
const now = () => Math.floor(Date.now() / 1000);

/** A relay's socket, as Node's WebSocket shows it: it takes the login and answers each REQ from `stored`. */
function relaySockets(stored) {
  const sockets = [];
  class Socket {
    constructor() {
      this.readyState = 0;
      sockets.push(this);
    }
    send(data) {
      const [type, a, ...filters] = JSON.parse(data);
      if (type === "AUTH") this.answer(["OK", a.id, true, ""]);
      if (type !== "REQ") return;
      for (const e of stored.filter((e) => filters.some((f) => matchFilter(f, e)))) this.answer(["EVENT", a, e]);
      this.answer(["EOSE", a]);
    }
    answer(frame) {
      queueMicrotask(() => this.readyState === 1 && this.onmessage?.({ data: JSON.stringify(frame) }));
    }
    open() {
      this.readyState = 1;
      this.onopen?.();
      this.answer(["AUTH", "challenge"]);
    }
    drop() {
      this.readyState = 3;
      this.onclose?.({ code: 1006, reason: "" });
    }
    close() {}
  }
  return { Socket, sockets };
}

/** What the agent is handed of three messages that waited, `minutes` old, the first with a file; `during` happens while that file is fetched. */
async function handedIn(minutes, during) {
  const agent = identity();
  const sender = identity();
  const file = Buffer.from("a photo");
  const sha256 = createHash("sha256").update(file).digest("hex");
  const imeta = ["imeta", `url http://relay.example.com/media/${sha256}.png`, "m image/png", `x ${sha256}`, `size ${file.length}`];
  const stored = minutes.map((m, i) =>
    message(sender.secret, { channel: CHAN, mention: agent.pubkey, content: `job ${i + 1}`, createdAt: now() - m * MINUTE, tags: i === 0 ? [imeta] : [] }),
  );

  const dir = tempDir("catch-up-drop");
  const stateFile = join(dir, "cursor.json");
  new State(stateFile, { slack: SLACK, now: () => now() - 120 * MINUTE }).load(); // the agent last ran two hours ago
  const got = [];
  const log = [];
  const { Socket, sockets } = relaySockets(stored);
  let fetching = false;
  let sendFile;
  const fileSent = new Promise((resolve) => (sendFile = resolve));
  const listener = new RelayListener({
    relayUrl: "ws://relay.example.com",
    signer: await keySigner(agent.secret),
    channels: [CHAN],
    watchPubkey: agent.pubkey,
    ownPubkey: agent.pubkey,
    state: new State(stateFile, { slack: SLACK, now }).load(),
    format: (event, info) => messageNotification(event, { ...info, watchPubkey: agent.pubkey }),
    deliver: async (notification) => void got.push(notification.params.content.split("\n")[0]),
    onDeliveryError: () => {},
    log: (line) => log.push(line),
    media: { dir: join(dir, "media"), maxBytes: 1024 },
    fetchImpl: async (url) => {
      if (!String(url).includes("/media/")) return Response.json({});
      fetching = true;
      await fileSent;
      return new Response(file);
    },
    catchupMaxAge: 24 * 60 * MINUTE,
    backoffMs: 10,
    backoffMaxMs: 40,
    heartbeatMs: 30_000,
    WebSocketImpl: Socket,
  });
  const caughtUp = () => log.filter((line) => line.startsWith("caught up")).length;
  listener.start();
  try {
    sockets[0].open();
    await waitFor(() => fetching, { timeout: 30_000, what: "the first message's file to be asked for" });
    assert.equal(caughtUp(), 1);
    await during({ sockets, caughtUp });
    sendFile();
    await listener.queue;
    return got;
  } finally {
    listener.stop();
  }
}

/** The connection drops, and the channel is back and has caught up again before the file is there. */
async function dropAndReturn({ sockets, caughtUp }) {
  sockets[0].drop();
  await waitFor(() => sockets.length === 2, { timeout: 30_000, what: "the second connection" });
  sockets[1].open();
  await waitFor(() => caughtUp() === 2, { timeout: 30_000, what: "the second catch-up" });
}

test("three messages that waited are handed in once each, in order, when the connection holds", async () => {
  assert.deepEqual(await handedIn([100, 60, 2], async () => {}), ["job 1", "job 2", "job 3"]);
});

test("the same after a drop during the catch-up, when they were sent within a few minutes of each other", async () => {
  assert.deepEqual(await handedIn([4, 3, 2], dropAndReturn), ["job 1", "job 2", "job 3"]);
});

test("the same after a drop during the catch-up, when they were sent over a longer time", async () => {
  const got = await handedIn([100, 60, 2], dropAndReturn);
  assert.deepEqual(got, ["job 1", "job 2", "job 3"], `the agent is handed old messages a second time, and does those jobs twice: ${got.join(", ")}`);
});
