// The activity (src/activity.mjs) and the presence beat (src/status.mjs) alone, on a clock that moves only
// when told: the working dots, the telemetry the owner reads, and when each goes out. What Buzz's app
// accepts is held in the checks below, written from its source (src/features/relay/typing-protocol.ts and
// src/features/agents/activity.ts in block/buzz-app): a pulse or a frame that fails them shows nothing
// there. test/activity.test.mjs runs the real channel against the fake relay.
import assert from "node:assert/strict";
import { test } from "node:test";
import { decrypt, getConversationKey } from "nostr-tools/nip44";
import { verifyEvent, finalizeEvent } from "nostr-tools/pure";
import { Activity, activitySettings, KIND_OBSERVER, KIND_TYPING, observerTemplate, typingTemplate } from "../src/activity.mjs";
import { keySigner } from "../src/signer.mjs";
import { Presence } from "../src/status.mjs";
import { fakeClock, identity } from "./helpers.mjs";

const agent = identity();
const signer = await keySigner(agent.secret);
const owner = identity();
const CH = "e4e4e4e4-0000-4000-8000-000000000002";
const CH2 = "f5f5f5f5-0000-4000-8000-000000000003";
const E1 = "11".repeat(32);
const E2 = "22".repeat(32);
const R1 = "aa".repeat(32);
const settle = () => new Promise((r) => setImmediate(r));

/** Buzz's validTypingTemplate (typing-protocol.ts): what the app takes for a typing pulse. */
function appTakesTyping(event) {
  if (event.kind !== 20002 || event.content !== "" || !Array.isArray(event.tags)) return false;
  const [channel, ...references] = event.tags;
  return (
    !!channel &&
    channel.length === 2 &&
    channel[0] === "h" &&
    /^[a-zA-Z0-9_-]{1,128}$/.test(channel[1] ?? "") &&
    references.length <= 2 &&
    references.every(
      (tag, index) => tag.length === 4 && tag[0] === "e" && /^[0-9a-f]{64}$/.test(tag[1] ?? "") && tag[2] === "" && tag[3] === (references.length === 2 && index === 0 ? "root" : "reply"),
    )
  );
}

/** The frame as the app's fold() reads it (activity.ts): kind, turnId, channelId, timestamp, and a trigger list that is admitted whole. */
function appTakesFrame(frame, now) {
  const text = (v) => typeof v === "string" && v.length > 0 && v.length <= 256;
  if (!text(frame.kind) || !text(frame.turnId) || !(frame.channelId === null || text(frame.channelId)) || typeof frame.timestamp !== "string") return false;
  if (!["turn_started", "turn_steered", "turn_liveness", "turn_completed", "turn_error"].includes(frame.kind)) return false;
  const t = Date.parse(frame.timestamp);
  if (!Number.isFinite(t) || t > now + 5000) return false;
  const ids = frame.payload?.triggeringEventIds;
  return ids === undefined || (Array.isArray(ids) && ids.length <= 64 && ids.every((id) => /^[0-9a-f]{64}$/.test(id)));
}

function harness({ owner: ownerKey = owner.pubkey, typing = true, telemetry = true, own = true, live = true } = {}) {
  const clock = fakeClock();
  const sent = [];
  const logs = [];
  const h = { clock, sent, logs, own };
  let n = 0;
  h.activity = new Activity({
    // A telemetry frame comes as a promise: it is being encrypted. A pulse comes as it is.
    send: (template) => {
      const at = clock.now();
      const publish = (t) => {
        sent.push({ event: finalizeEvent(t, agent.secret), at });
        return true;
      };
      return template instanceof Promise ? template.then(publish) : publish(template);
    },
    signer,
    agent: agent.pubkey,
    owner: ownerKey,
    typing,
    telemetry,
    own: () => h.own,
    log: (m) => logs.push(m),
    clock,
    ids: () => `turn-${(n += 1)}`,
  });
  if (live) h.activity.connected();
  h.pulses = () => sent.filter((s) => s.event.kind === KIND_TYPING).map((s) => s.event);
  /** The frames the owner reads, with the time each was sent. */
  h.frames = () =>
    sent
      .filter((s) => s.event.kind === KIND_OBSERVER)
      .map((s) => ({ at: s.at, event: s.event, frame: JSON.parse(decrypt(s.event.content, getConversationKey(owner.secret, agent.pubkey))) }));
  h.kinds = () => h.frames().map((f) => f.frame.kind);
  return h;
}

const msg = (event = E1, channel = CH, root = undefined) => ({ channel, event, root });

// --- the dots -----------------------------------------------------------------------

test("dots: a message starts them at once, then one pulse every 3 s, in the message's thread, until the turn ends", async () => {
  const h = harness();
  h.activity.delivered(msg(E1, CH, R1));
  await settle();
  assert.equal(h.pulses().length, 1, "at once");
  h.activity.turnMarker("busy");
  await h.clock.advance(9000);
  assert.equal(h.pulses().length, 4, "one at once, then each 3 s");
  h.activity.turnMarker("idle");
  await h.clock.advance(20_000);
  assert.equal(h.pulses().length, 4, "none after the turn");
  for (const e of h.pulses()) {
    assert.ok(verifyEvent(e) && e.pubkey === agent.pubkey);
    assert.ok(appTakesTyping(e), JSON.stringify(e.tags));
    assert.deepEqual(e.tags, [["h", CH], ["e", R1, "", "root"], ["e", E1, "", "reply"]]);
  }
});

test("dots: a message outside a thread names no thread; a pulse for a thread's root itself has only the reply tag", async () => {
  const h = harness();
  h.activity.delivered(msg(E1));
  assert.deepEqual(h.pulses()[0].tags, [["h", CH]]);
  assert.ok(appTakesTyping(h.pulses()[0]));
  assert.deepEqual(typingTemplate({ channel: CH, root: R1, parent: R1, at: 1 }).tags, [["h", CH], ["e", R1, "", "reply"]]);
  assert.deepEqual(typingTemplate({ channel: CH, at: 1 }).tags, [["h", CH]], "a pulse for the channel only, the form Buzz's harness sends with no message");
  assert.ok(appTakesTyping({ ...typingTemplate({ channel: CH, at: 1 }) }));
});

test("dots: no turn within the grace stops them: the message did not start work", async () => {
  const h = harness();
  h.activity.delivered(msg());
  await h.clock.advance(29_000);
  const before = h.pulses().length;
  assert.ok(before >= 9);
  await h.clock.advance(5000);
  const after = h.pulses().length;
  await h.clock.advance(20_000);
  assert.equal(h.pulses().length, after, "none once the grace has passed");
  assert.ok(after <= before + 1);
  assert.deepEqual(h.frames(), [], "and no turn was told");
});

test("dots: an idle marker with no turn (an earlier turn's end, seen late) does not stop a message's dots", async () => {
  const h = harness();
  h.activity.delivered(msg());
  h.activity.turnMarker("idle");
  await h.clock.advance(6500);
  assert.ok(h.pulses().length >= 3, `${h.pulses().length} pulses`);
});

test("dots: a message that joins a running turn moves them to where it is; a bad id or channel is no message", async () => {
  const h = harness();
  h.activity.delivered(msg(E1, CH, R1));
  h.activity.turnMarker("busy");
  h.activity.delivered(msg(E2, CH2));
  const last = h.pulses().at(-1);
  assert.deepEqual(last.tags, [["h", CH2]]);
  const n = h.sent.length;
  for (const bad of [msg("zz"), msg(E1, "has space"), msg(E1, ""), { channel: CH }, { channel: CH, event: undefined, root: undefined }, { event: E1 }]) h.activity.delivered(bad);
  assert.equal(h.sent.length, n, "nothing is sent for a message that is not one");
});

test("dots: off with typing off; only while connected; none when this is not the instance's own claude, said once", async () => {
  const quiet = harness({ typing: false });
  quiet.activity.delivered(msg());
  quiet.activity.turnMarker("busy");
  await quiet.clock.advance(7000);
  assert.deepEqual(quiet.pulses(), []);
  assert.ok(quiet.frames().length > 0, "the telemetry goes on");

  const down = harness({ live: false });
  down.activity.delivered(msg());
  await down.clock.advance(7000);
  assert.deepEqual(down.sent, []);
  down.activity.connected();
  assert.equal(down.pulses().length, 1, "the dots show again at the login");

  const stranger = harness({ own: false });
  stranger.activity.delivered(msg());
  stranger.activity.turnMarker("busy");
  await stranger.clock.advance(70_000);
  assert.deepEqual(stranger.sent, []);
  assert.equal(stranger.logs.filter((m) => m.includes("not the instance's own claude")).length, 1);
});

// --- the telemetry ------------------------------------------------------------------------

test("telemetry: a turn for a message outside a thread names no root, in its start and in a steer", async () => {
  const h = harness();
  h.activity.delivered(msg(E1));
  h.activity.turnMarker("busy");
  h.activity.delivered(msg(E2));
  await settle();
  assert.deepEqual(h.frames().map((f) => f.frame.payload), [{ triggeringEventIds: [E1] }, { triggeringEventIds: [E2] }]);
  assert.ok(h.frames().every((f) => f.frame.channelId === CH && appTakesFrame(f.frame, f.at)));
});

test("telemetry: a steer names a thread of the turn's own channel, and never another room's", async () => {
  const h = harness();
  h.activity.delivered(msg(E1));
  h.activity.turnMarker("busy");
  h.activity.delivered(msg(E2, CH2, R1));
  const E3 = "33".repeat(32);
  h.activity.delivered(msg(E3, CH, R1));
  await settle();
  assert.deepEqual(h.frames()[1].frame.payload, { triggeringEventIds: [E2] }, "the turn stays where its owner sees it");
  assert.deepEqual(h.frames()[2].frame.payload, { triggeringEventIds: [E3], threadRootEventId: R1 });
});

test("telemetry: turn_started names the messages and the thread, liveness every 10 s, and turn_completed at the end", async () => {
  const h = harness();
  h.activity.delivered(msg(E1, CH, R1));
  await h.clock.advance(1500);
  h.activity.turnMarker("busy");
  await h.clock.advance(25_000);
  h.activity.turnMarker("idle");
  await settle();
  assert.deepEqual(h.kinds(), ["turn_started", "turn_liveness", "turn_liveness", "turn_completed"]);
  const [started, , , completed] = h.frames();
  assert.deepEqual(started.frame.payload, { triggeringEventIds: [E1], threadRootEventId: R1 });
  assert.equal(started.frame.channelId, CH);
  assert.deepEqual(completed.frame.payload, { outcome: "completed" });
  const id = started.frame.turnId;
  for (const { frame, event, at } of h.frames()) {
    assert.equal(frame.turnId, id, "one turn id for the turn");
    assert.ok(appTakesFrame(frame, at), JSON.stringify(frame));
    assert.ok(verifyEvent(event) && event.pubkey === agent.pubkey);
  }
  assert.deepEqual(h.frames().map((f) => f.at - started.at), [0, 10_000, 20_000, 25_000]);
  assert.deepEqual(h.frames().map((f) => f.frame.seq), [1, 2, 3, 4]);
});

test("telemetry: the event Buzz's relay routes: kind 24200, p the owner, agent, frame telemetry, NIP-44 content only the owner reads", async () => {
  const h = harness();
  h.activity.delivered(msg());
  h.activity.turnMarker("busy");
  await settle();
  const { event } = h.frames()[0];
  assert.equal(event.kind, 24200);
  assert.deepEqual(event.tags, [["p", owner.pubkey], ["agent", agent.pubkey], ["frame", "telemetry"]]);
  assert.ok(event.content.length >= 132 && event.content.length <= 87_472, "a NIP-44 v2 ciphertext of the length Buzz accepts");
  assert.ok(!event.content.includes(E1) && !event.content.includes("turn_started"), "nothing in the clear");
  const other = identity();
  assert.throws(() => decrypt(event.content, getConversationKey(other.secret, agent.pubkey)), "another key cannot read it");
  assert.equal(JSON.parse(decrypt(event.content, getConversationKey(agent.secret, owner.pubkey))).kind, "turn_started", "the agent's own key reads it too, as NIP-44 is symmetric");
});

test("telemetry: a turn the marker starts with no message behind it has no channel and no triggers", async () => {
  const h = harness();
  h.activity.turnMarker("busy");
  await settle();
  const [started] = h.frames();
  assert.equal(started.frame.channelId, null);
  assert.deepEqual(started.frame.payload, { triggeringEventIds: [] });
  assert.ok(appTakesFrame(started.frame, started.at));
  assert.deepEqual(h.pulses(), [], "and no dots: there is no thread");
  h.activity.turnMarker("idle");
  await settle();
  assert.deepEqual(h.kinds(), ["turn_started", "turn_completed"]);
});

test("telemetry: messages that arrive before the turn starts are its triggers, and one that arrives in it is a steer", async () => {
  const h = harness();
  h.activity.delivered(msg(E1, CH, R1));
  h.activity.delivered(msg(E2, CH, R1));
  h.activity.turnMarker("busy");
  const E3 = "33".repeat(32);
  h.activity.delivered(msg(E3, CH, R1));
  h.activity.delivered(msg(E3, CH, R1));
  await settle();
  assert.deepEqual(h.kinds(), ["turn_started", "turn_steered"], "the same message twice is one steer");
  assert.deepEqual(h.frames()[0].frame.payload.triggeringEventIds, [E1, E2]);
  assert.deepEqual(h.frames()[1].frame.payload, { triggeringEventIds: [E3], threadRootEventId: R1 });
  assert.ok(h.frames().every((f) => appTakesFrame(f.frame, f.at)));
});

test("telemetry: sixteen triggers at most; none without an owner or with telemetry off; a stop ends the turn as cancelled", async () => {
  const many = harness();
  for (let i = 1; i <= 20; i += 1) many.activity.delivered(msg(i.toString(16).padStart(2, "0").repeat(32)));
  many.activity.turnMarker("busy");
  await settle();
  assert.equal(many.frames()[0].frame.payload.triggeringEventIds.length, 16);

  for (const options of [{ owner: null }, { telemetry: false }]) {
    const none = harness(options);
    none.activity.delivered(msg());
    none.activity.turnMarker("busy");
    await none.clock.advance(15_000);
    none.activity.turnMarker("idle");
    await settle();
    assert.deepEqual(none.frames(), [], JSON.stringify(options));
    assert.ok(none.pulses().length > 0, "the dots do not need an owner");
  }

  const h = harness();
  h.activity.delivered(msg());
  h.activity.turnMarker("busy");
  h.activity.stop();
  await h.clock.advance(60_000);
  assert.deepEqual(h.kinds(), ["turn_started", "turn_completed"]);
  assert.deepEqual(h.frames().at(-1).frame.payload, { outcome: "cancelled" });
  assert.ok(appTakesFrame(h.frames().at(-1).frame, h.frames().at(-1).at));
  const n = h.sent.length;
  h.activity.delivered(msg(E2));
  h.activity.turnMarker("busy");
  await h.clock.advance(30_000);
  assert.equal(h.sent.length, n, "nothing after the stop");
});

test("telemetry: a turn that runs past the longest is ended as terminated; a dropped connection is caught up at the login", async () => {
  const h = harness();
  h.activity.turnMarker("busy");
  await h.clock.advance(6 * 3600_000 + 1000);
  assert.equal(h.kinds().at(-1), "turn_completed");
  assert.deepEqual(h.frames().at(-1).frame.payload, { outcome: "terminated" });

  const g = harness();
  g.activity.turnMarker("busy");
  await settle();
  g.activity.disconnected();
  await g.clock.advance(35_000);
  assert.deepEqual(g.kinds(), ["turn_started"], "nothing while the connection is down");
  g.activity.connected();
  await settle();
  assert.deepEqual(g.kinds(), ["turn_started", "turn_liveness"], "a liveness frame at the login keeps the turn working");
});

test("telemetry: the frame is built from ids, times and fixed words only; a message's text has no way in", async () => {
  const h = harness();
  h.activity.delivered({ channel: CH, event: E1, root: R1, text: "zebra-canary", content: "zebra-canary" });
  h.activity.turnMarker("busy");
  await h.clock.advance(11_000);
  h.activity.turnMarker("idle");
  await settle();
  for (const { frame, event } of h.frames()) assert.ok(!JSON.stringify(frame).includes("zebra") && !JSON.stringify(event).includes("zebra"));
  assert.deepEqual(Object.keys(h.frames()[0].frame).sort(), ["channelId", "kind", "payload", "seq", "startedAt", "timestamp", "turnId"]);
  assert.ok(!JSON.stringify(h.pulses()).includes("zebra"));
});

test("observerTemplate: the ciphertext is new each time", async () => {
  const a = await observerTemplate({ signer, agent: agent.pubkey, owner: owner.pubkey, frame: { kind: "turn_liveness" }, at: 5 });
  const b = await observerTemplate({ signer, agent: agent.pubkey, owner: owner.pubkey, frame: { kind: "turn_liveness" }, at: 5 });
  assert.notEqual(a.content, b.content);
});

// --- settings ------------------------------------------------------------------------

test("settings: on unless off; an unfilled plugin value is on; a bad one is off and said; timings are numbers from 10 to 3,600,000", () => {
  assert.deepEqual(
    [activitySettings({}).presence, activitySettings({}).activity, activitySettings({ BUZZ_PRESENCE: "${user_config.presence}" }).presence, activitySettings({ BUZZ_ACTIVITY: " ON " }).activity],
    [true, true, true, true],
  );
  const off = activitySettings({ BUZZ_PRESENCE: "off", BUZZ_ACTIVITY: "OFF" });
  assert.deepEqual([off.presence, off.activity, off.problems], [false, false, []]);
  const bad = activitySettings({ BUZZ_PRESENCE: "maybe", BUZZ_ACTIVITY_TYPING_MS: "3", BUZZ_ACTIVITY_GRACE_MS: "abc", BUZZ_ACTIVITY_LIVENESS_MS: "250" });
  assert.deepEqual([bad.presence, bad.activity], [false, true]);
  assert.deepEqual(bad.timings, { typingMs: 3000, livenessMs: 250, graceMs: 30_000 });
  assert.equal(bad.problems.length, 3);
});

// --- presence, on its own -------------------------------------------------------------------

function presenceHarness({ own = true } = {}) {
  const clock = fakeClock();
  const values = [];
  const logs = [];
  const h = { clock, values, logs, own, beats: 0 };
  h.presence = new Presence({ send: (v) => values.push({ v, at: clock.now() }), own: () => h.own, log: (m) => logs.push(m), clock, onBeat: () => (h.beats += 1) });
  return h;
}

test("presence: online at the login and every 60 s, nothing while the connection is down, offline at a clean stop", async () => {
  const h = presenceHarness();
  h.presence.connected();
  await h.clock.advance(125_000);
  assert.deepEqual(h.values.map((p) => p.v), ["online", "online", "online"]);
  assert.deepEqual(h.values.map((p) => p.at - h.values[0].at), [0, 60_000, 120_000]);
  h.presence.disconnected();
  await h.clock.advance(180_000);
  assert.equal(h.values.length, 3);
  h.presence.connected();
  await h.clock.advance(1000);
  assert.equal(h.values.length, 4);
  h.presence.stop();
  await h.clock.advance(300_000);
  assert.deepEqual(h.values.map((p) => p.v), ["online", "online", "online", "online", "offline"]);
});

test("presence: a session that is not the instance's own says nothing, takes nobody offline, and says why once", async () => {
  const h = presenceHarness({ own: false });
  h.presence.connected();
  await h.clock.advance(200_000);
  h.presence.stop();
  assert.deepEqual(h.values, []);
  assert.equal(h.logs.filter((m) => m.includes("not the instance's own claude")).length, 1);
  assert.equal(h.beats, 0);
});

test("presence: a session known as the instance's own a little after the login says online within 2 s of that, and after half a minute waits for the next beat", async () => {
  const h = presenceHarness({ own: false });
  h.presence.connected();
  await h.clock.advance(5000);
  assert.deepEqual(h.values, []);
  h.own = true;
  await h.clock.advance(2000);
  assert.deepEqual(h.values.map((p) => p.v), ["online"]);
  assert.equal(h.beats, 1);

  const late = presenceHarness({ own: false });
  late.presence.connected();
  await late.clock.advance(40_000);
  late.own = true;
  await late.clock.advance(1000);
  assert.deepEqual(late.values, [], "the retries are over: only the beat each minute looks now");
  await late.clock.advance(20_000);
  assert.deepEqual(late.values.map((p) => p.v), ["online"]);
});

test("presence: a stop before any login, or a second stop, sends nothing", () => {
  const h = presenceHarness();
  h.presence.stop();
  h.presence.stop();
  assert.deepEqual(h.values, []);
});
