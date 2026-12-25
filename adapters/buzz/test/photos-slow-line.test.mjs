// Several photos in one message, over a slow line: the agent shows at once that it is on it, and what anyone writes
// meanwhile does not wait for minutes behind the photos.
//
// What the customer sees when this is wrong: their agent runs on their own computer, at the end of a slow line. They send it
// ten photos, and for up to 200 seconds there are no working dots and no answer, not even to "are you there?" in another room.
//
// The promise: adapters/buzz/README.md, "Presence and activity" (the agent sends its working dots "so it does not look
// offline or idle"), and docs/quick-start.md:25 (it is running: mention it, and it answers).
//
// Why it can happen: the channel fetches a message's files one after another and hands the message in only after the last
// (src/relay.mjs, filesOf), and all rooms share one queue (enqueue). So the files of a message have one limit together, and
// the dots start before the first is asked for (src/channel.mjs, fetchingDots).
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { subscribe, unsubscribe } from "node:diagnostics_channel";
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, test } from "node:test";
import { finalizeEvent } from "nostr-tools/pure";
import { messageNotification } from "../src/notify.mjs";
import { RelayListener } from "../src/relay.mjs";
import { State } from "../src/state.mjs";
import { message, startFakeRelay } from "./fake-relay.mjs";
import { closeAll, fakeClock, identity, startChannel, tempDir, waitFor } from "./helpers.mjs";
import { keySigner } from "../src/signer.mjs";

const FAMILY = "11111111-1111-4111-8111-111111111111";
const WORK = "22222222-2222-4222-8222-222222222222";
const agent = identity();
const owner = identity();
const now = () => Math.floor(Date.now() / 1000);
const pause = (ms) => new Promise((r) => setTimeout(r, ms));

after(closeAll);

/** A relay's socket, as Node's WebSocket shows it: it takes the login, holds no old messages, and says() a new one to the subscription. */
function relaySocket() {
  const relay = { sub: null };
  relay.Socket = class {
    readyState = 0;
    constructor() {
      relay.says = (event) => this.answer(["EVENT", relay.sub, event]);
      setImmediate(() => {
        this.readyState = 1;
        this.onopen?.();
        this.answer(["AUTH", "challenge"]);
      });
    }
    send(data) {
      const [type, a] = JSON.parse(data);
      if (type === "AUTH") this.answer(["OK", a.id, true, ""]);
      if (type !== "REQ") return;
      this.answer(["EOSE", a]);
      if (a.startsWith("buzz-channel-sub-")) relay.sub = a;
    }
    answer(frame) {
      queueMicrotask(() => this.readyState === 1 && this.onmessage?.({ data: JSON.stringify(frame) }));
    }
    close() {
      this.readyState = 3;
    }
  };
  return relay;
}

/**
 * The owner sends ten photos in one room, and right after it asks something in another. `photo(signal)` is the
 * relay's answer to a photo's GET. Returns what the session was handed, each with the seconds that had passed; time passes
 * only while a photo is on its way.
 */
async function tenPhotosThenAQuestion(t, photo) {
  const clock = fakeClock();
  t.mock.method(AbortSignal, "timeout", (ms) => {
    const c = new AbortController();
    clock.setTimeout(() => c.abort(new DOMException("The operation was aborted due to timeout", "TimeoutError")), ms);
    return c.signal;
  });
  const start = clock.now();
  const got = [];
  let onTheirWay = 0;
  const relay = relaySocket();
  const dir = tempDir("photos");
  const listener = new RelayListener({
    relayUrl: "ws://relay.example.com",
    signer: await keySigner(agent.secret),
    channels: [FAMILY, WORK],
    watchPubkey: agent.pubkey,
    ownPubkey: agent.pubkey,
    state: new State(join(dir, "cursor.json"), { slack: 120, now }).load(),
    format: (event, info) => messageNotification(event, { ...info, watchPubkey: agent.pubkey }),
    deliver: async (n) => void got.push({ text: n.params.content.split("\n")[0], after: (clock.now() - start) / 1000 }),
    onDeliveryError: () => {},
    log: () => {},
    media: { dir: join(dir, "media"), maxBytes: 25 * 1024 * 1024 },
    fetchImpl: async (url, { signal } = {}) => {
      if (!String(url).includes("/media/")) return Response.json({});
      onTheirWay += 1;
      signal.addEventListener("abort", () => (onTheirWay -= 1), { once: true });
      if (signal.aborted) onTheirWay -= 1;
      return photo(signal, () => (onTheirWay -= 1));
    },
    catchupMaxAge: 3600,
    backoffMs: 10,
    backoffMaxMs: 40,
    heartbeatMs: 600_000,
    WebSocketImpl: relay.Socket,
  });
  listener.start();
  try {
    await waitFor(() => relay.sub, { timeout: 60_000, what: "the subscription" });
    const photos = Array.from({ length: 10 }, (_, i) => {
      const sha256 = String(i).repeat(64);
      return ["imeta", `url http://relay.example.com/media/${sha256}.jpg`, "m image/jpeg", `x ${sha256}`, "size 12000000", `filename photo-${i + 1}.jpg`];
    });
    relay.says(message(owner.secret, { channel: FAMILY, mention: agent.pubkey, content: "Which of these is best?", tags: photos }));
    relay.says(message(owner.secret, { channel: WORK, mention: agent.pubkey, content: "Are you there?" }));
    const giveUp = Date.now() + 60_000;
    while (got.length < 2 && Date.now() < giveUp) {
      if (onTheirWay > 0) await clock.advance(1000);
      await pause(1);
    }
    return got;
  } finally {
    listener.stop();
  }
}

test("ten photos that the relay answers at once: both messages are handed in, and no time is lost", async (t) => {
  const got = await tenPhotosThenAQuestion(t, (_signal, done) => (done(), new Response("a photo")));
  assert.deepEqual(got, [{ text: "Which of these is best?", after: 0 }, { text: "Are you there?", after: 0 }]);
});

test("ten photos over a line too slow for them: the question behind them, in another room, waits a minute at most", async (t) => {
  const got = await tenPhotosThenAQuestion(
    t,
    // The answer begins, and its bytes do not all come before the channel gives up on them.
    (signal) => new Response(new ReadableStream({ start: (c) => signal.addEventListener("abort", () => c.error(signal.reason), { once: true }) })),
  );
  assert.equal(got.length, 2, "both are handed in");
  const { after: seconds } = got.find((m) => m.text === "Are you there?");
  assert.ok(seconds <= 60, `"Are you there?" reached the agent only after ${seconds} seconds, because the ten photos in another room came first`);
});

test("the working dots show while a photo is still on its way", async (t) => {
  const relay = await startFakeRelay();
  t.after(() => relay.close());
  // The relay's answer to a photo's GET stays on the line until the test lets it through.
  let letThrough;
  const line = new Promise((resolve) => (letThrough = resolve));
  const slow = ({ request, response }) => {
    if (!request.url.startsWith("/media/")) return;
    const end = response.end.bind(response);
    response.end = (...a) => (line.then(() => end(...a)), response);
  };
  subscribe("http.server.request.start", slow);
  t.after(() => unsubscribe("http.server.request.start", slow));

  relay.metadata(FAMILY);
  relay.roster(FAMILY, [agent.pubkey, owner.pubkey]);
  // The channel as the instance's own session, which alone shows dots (as in activity.test.mjs).
  const dir = tempDir("photos-dots");
  const inst = join(dir, "xdg", "ghost-protocol", "t-agent");
  mkdirSync(inst, { recursive: true });
  const ch = await startChannel({
    relayUrl: relay.url,
    key: agent,
    env: { BUZZ_CHANNELS: "*", BUZZ_STATE_DIR: join(dir, "state"), BUZZ_LOG_FILE: join(dir, "channel.log"), XDG_STATE_HOME: join(dir, "xdg"), GP_INSTANCE_NAME: "t-agent" },
  });
  writeFileSync(join(inst, "pane-pid"), `${ch.pid}\n`);
  await waitFor(() => relay.latestSubscription()?.mentions.includes(FAMILY), { timeout: 60_000, what: "the room" });
  const dotsFor = (e) => relay.stats.events.some((d) => d.kind === 20002 && d.pubkey === agent.pubkey && d.tags.some((tag) => tag[0] === "e" && tag[1] === e.id));

  // Both in a thread, where a pulse names the message it is for; outside one it names only the room.
  const root = message(owner.secret, { channel: FAMILY, content: "Today" });
  const inThread = ["e", root.id, "", "reply"];
  const plain = message(owner.secret, { channel: FAMILY, mention: agent.pubkey, content: "Good morning", tags: [inThread] });
  relay.publish(plain);
  await waitFor(() => dotsFor(plain), { timeout: 60_000, what: "the dots for a message without a photo" });

  const photo = relay.addMedia(Buffer.from("a photo"), "image/jpeg", "jpg");
  const imeta = ["imeta", `url ${photo.url}`, "m image/jpeg", `x ${photo.sha256}`, `size ${photo.size}`, "filename photo.jpg"];
  const withPhoto = message(owner.secret, { channel: FAMILY, mention: agent.pubkey, content: "What is this?", tags: [inThread, imeta] });
  relay.publish(withPhoto);
  await waitFor(() => relay.stats.mediaGets.length > 0, { timeout: 60_000, what: "the photo to be asked for" });
  await waitFor(() => dotsFor(withPhoto), { timeout: 5_000 }).catch(() => {});
  const shown = dotsFor(withPhoto);
  letThrough();
  await waitFor(() => ch.received.some((r) => r.meta.event_id === withPhoto.id), { timeout: 60_000, what: "the message with the photo" });
  await waitFor(() => dotsFor(withPhoto), { timeout: 60_000, what: "the dots once it is handed in" });
  assert.ok(shown, "while the photo is on its way the agent shows no sign of work: the dots start only once the photo is there");
});

/** A listener with nothing behind it but `fetchImpl`, for its files alone; `dots` is told when they start and end. */
async function filesListener({ fetchImpl, dir, dots = [], ...rest }) {
  return new RelayListener({
    relayUrl: "ws://relay.example.com",
    signer: await keySigner(agent.secret),
    channels: [FAMILY],
    watchPubkey: agent.pubkey,
    ownPubkey: agent.pubkey,
    media: { dir, maxBytes: 1000 },
    onFetching: (place) => (dots.push(place), () => dots.push("end")),
    log: () => {},
    fetchImpl,
    ...rest,
  });
}

const attached = (data, name) => {
  const sha256 = createHash("sha256").update(data).digest("hex");
  return ["imeta", `url http://relay.example.com/media/${sha256}.jpg`, "m image/jpeg", `x ${sha256}`, `size ${data.length}`, `filename ${name}`];
};

test("the files that came in time are kept; the one the limit cut off and those after it say to use media_get, and leave nothing behind", async (t) => {
  const limits = [];
  t.mock.method(AbortSignal, "timeout", (ms) => {
    limits.push({ ms, end: new AbortController() });
    return limits.at(-1).end.signal;
  });
  const dir = tempDir("photos-cut");
  const asked = [];
  const dots = [];
  const listener = await filesListener({
    dir,
    dots,
    fetchImpl: async (url, { signal }) => {
      asked.push(url);
      if (asked.length === 1) return new Response("one");
      // Half of the second is here when the time is over.
      return new Response(
        new ReadableStream({
          start(c) {
            c.enqueue(new TextEncoder().encode("tw"));
            signal.addEventListener("abort", () => c.error(signal.reason), { once: true });
            setImmediate(() => limits[0].end.abort());
          },
        }),
      );
    },
  });
  const event = message(owner.secret, { channel: FAMILY, content: "three", tags: [attached("one", "1.jpg"), attached("two", "2.jpg"), attached("three", "3.jpg"), attached("one", "1 again.jpg")] });
  const { files } = await listener.filesOf(event, FAMILY);
  assert.deepEqual(limits.map((l) => l.ms), [20_000], "one limit for all of them");
  assert.equal(asked.length, 2, "nothing is asked for once the time is over");
  assert.equal(readFileSync(files[0].path, "utf8"), "one");
  for (const late of files.slice(1, 3)) {
    assert.equal(late.path, undefined);
    assert.match(late.note, /20 seconds; fetch it with media_get$/);
  }
  assert.equal(files[3].path, files[0].path, "a file that is here already needs no time");
  assert.deepEqual(readdirSync(dir).length, 1, "only the whole file is in the folder");
  assert.deepEqual(dots, [{ channel: FAMILY, event: event.id, root: undefined }, "end"]);
});

test("a message that is not delivered after all: its dots are ended, and one its author deleted never has any", async () => {
  const dots = [];
  const handedIn = [];
  let overlay;
  const state = new State(join(tempDir("photos-not"), "cursor.json"), { slack: 120, now }).load();
  const listener = await filesListener({
    dir: tempDir("photos-not-media"),
    dots,
    fetchImpl: async () => new Response("one"),
    state,
    format: () => {
      throw new Error("cannot be formatted");
    },
    deliver: async (n) => void handedIn.push(n),
  });
  // What the relay would say of the message: nothing, or that its author deleted it.
  listener.query = async (filters) => ({ complete: true, events: filters.some((f) => f.kinds?.includes(overlay?.kind)) ? [overlay] : [] });
  const send = async (content) => {
    const event = message(owner.secret, { channel: FAMILY, mention: agent.pubkey, content, tags: [attached("one", "1.jpg")] });
    if (content === "deleted") overlay = finalizeEvent({ kind: 5, created_at: now(), content: "", tags: [["h", FAMILY], ["e", event.id]] }, owner.secret);
    listener.enqueue([event], false);
    await listener.queue;
    return event;
  };
  const broken = await send("cannot be shown");
  assert.deepEqual(dots, [{ channel: FAMILY, event: broken.id, root: undefined }, "end"]);
  const deleted = await send("deleted");
  assert.equal(dots.length, 2, "no dots for the deleted one");
  assert.ok(state.has(deleted.id));
  assert.deepEqual(handedIn, []);
});

test("the channel is killed while a photo is on its way: the next start hands the message in, once, before the one after it", async (t) => {
  const relay = await startFakeRelay();
  t.after(() => relay.close());
  let holding = true;
  const hold = ({ request, response }) => {
    if (holding && request.url.startsWith("/media/")) response.end = () => response; // the bytes never come
  };
  subscribe("http.server.request.start", hold);
  t.after(() => unsubscribe("http.server.request.start", hold));
  relay.metadata(FAMILY);
  relay.roster(FAMILY, [agent.pubkey, owner.pubkey]);
  const dir = tempDir("photos-killed");
  const open = () => startChannel({ relayUrl: relay.url, key: agent, env: { BUZZ_CHANNELS: "*", BUZZ_STATE_DIR: dir, BUZZ_LOG_FILE: join(dir, "channel.log") } });
  const first = await open();
  await waitFor(() => relay.latestSubscription()?.mentions.includes(FAMILY), { timeout: 60_000, what: "the room" });
  const photo = relay.addMedia(Buffer.from("a photo"), "image/jpeg", "jpg");
  const imeta = ["imeta", `url ${photo.url}`, "m image/jpeg", `x ${photo.sha256}`, `size ${photo.size}`, "filename photo.jpg"];
  const root = message(owner.secret, { channel: FAMILY, content: "Today" });
  const thread = ["e", root.id, "", "reply"];
  const withPhoto = message(owner.secret, { channel: FAMILY, mention: agent.pubkey, content: "What is this?", createdAt: now() + 1, tags: [thread, imeta] });
  const next = message(owner.secret, { channel: FAMILY, mention: agent.pubkey, content: "And is it old?", createdAt: now() + 2, tags: [thread] });
  relay.publish(withPhoto);
  relay.publish(next);
  await waitFor(() => relay.stats.mediaGets.length > 0, { timeout: 60_000, what: "the photo to be asked for" });
  process.kill(first.pid, "SIGKILL");
  await first.close();
  assert.deepEqual(first.received, [], "neither was handed in yet");

  holding = false;
  const second = await open();
  await waitFor(() => second.received.length >= 2, { timeout: 60_000, what: "both messages" });
  await pause(300);
  assert.deepEqual(second.received.map((r) => r.meta.event_id), [withPhoto.id, next.id]);
  assert.deepEqual(readdirSync(join(dir, "media")), [`${photo.sha256}.jpg`]);
});
