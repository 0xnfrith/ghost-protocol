// Presence, the working dots and the owner's telemetry in the real channel, against the fake relay: on by
// default for the instance's own session, with the status line off; the dots in the thread of the message
// that started the work, or in the conversation itself when it stands in none; the turn's frames, which only the owner can read; no telemetry without an owner
// attestation; and nothing from a session that is not the instance's own, or with a setting off. The parts
// alone are test/activity-unit.test.mjs.
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, test } from "node:test";
import { decrypt, getConversationKey } from "nostr-tools/nip44";
import { bytesToHex } from "nostr-tools/utils";
import { message, startFakeRelay } from "./fake-relay.mjs";
import { closeAll, identity, startChannel, tempDir, waitFor } from "./helpers.mjs";

const agent = identity();
const partner = identity();
const owner = identity();
const pause = (ms) => new Promise((r) => setTimeout(r, ms));
const relays = [];
after(async () => {
  await closeAll();
  for (const r of relays) await r.close();
});

async function relayWith(options) {
  const relay = await startFakeRelay(options);
  relays.push(relay);
  return relay;
}

const FAST = {
  BUZZ_STATUS_PRESENCE_MS: "200",
  BUZZ_STATUS_POLL_MS: "50",
  BUZZ_ACTIVITY_TYPING_MS: "100",
  BUZZ_ACTIVITY_LIVENESS_MS: "250",
  BUZZ_ACTIVITY_GRACE_MS: "1500",
  BUZZ_ROOMS_REFRESH_MS: "300",
};
const authTag = () => JSON.stringify(["auth", owner.pubkey, "created_at<4294967295", bytesToHex(randomBytes(64))]);

/** The agent's channel as an instance's session, with the owner's attestation unless `tag` is null. */
async function agentChannel(relay, { env = {}, own = true, tag = authTag() } = {}) {
  const dir = tempDir("activity");
  const xdg = join(dir, "xdg");
  const inst = join(xdg, "ghost-protocol", "t-agent");
  mkdirSync(inst, { recursive: true });
  const full = {
    BUZZ_CHANNELS: "*",
    BUZZ_STATE_DIR: join(dir, "state"),
    BUZZ_LOG_FILE: join(dir, "channel.log"),
    XDG_STATE_HOME: xdg,
    GP_INSTANCE_NAME: "t-agent",
    ...(tag ? { BUZZ_AUTH_TAG: tag } : {}),
    ...FAST,
    ...env,
  };
  const ch = await startChannel({ relayUrl: relay.url, key: agent, env: full });
  if (own) writeFileSync(join(inst, "pane-pid"), `${ch.pid}\n`);
  return { ch, log: () => readFileSync(full.BUZZ_LOG_FILE, "utf8"), turn: (word) => writeFileSync(join(inst, "turn"), `${word} p-${randomUUID()}\n`) };
}

function room(relay) {
  const id = randomUUID();
  const members = [agent.pubkey, partner.pubkey];
  relay.metadata(id, { type: "stream", visibility: "public", members: [] });
  relay.roster(id, members);
  return id;
}

const ofAgent = (relay, kind) => relay.stats.events.filter((e) => e.pubkey === agent.pubkey && e.kind === kind);
const frames = (relay) => ofAgent(relay, 24200).map((e) => ({ event: e, frame: JSON.parse(decrypt(e.content, getConversationKey(owner.secret, agent.pubkey))) }));

test("a mention: presence online, the dots in its channel at once, then the turn's frames to the owner, and an end", async () => {
  const relay = await relayWith();
  const C = room(relay);
  const a = await agentChannel(relay);
  await waitFor(() => relay.presence().get(agent.pubkey) === "online", { what: "presence online" });
  assert.equal(ofAgent(relay, 30315).length, 0, "no status line: it is off, and presence does not need it");
  await waitFor(() => relay.latestSubscription()?.mentions.includes(C), { what: "the room" });
  const m = message(partner.secret, { channel: C, mention: agent.pubkey, content: "please look zebra-canary" });
  relay.publish(m);
  await waitFor(() => ofAgent(relay, 20002).length > 0, { what: "the dots" });
  assert.deepEqual(ofAgent(relay, 20002)[0].tags, [["h", C]], "no thread: the message is in none");
  assert.equal(ofAgent(relay, 20002)[0].content, "");
  a.turn("busy");
  await waitFor(() => frames(relay).filter((f) => f.frame.kind === "turn_liveness").length >= 2, { what: "two liveness frames" });
  const [started] = frames(relay);
  assert.equal(started.frame.kind, "turn_started");
  assert.equal(started.frame.channelId, C);
  assert.deepEqual(started.frame.payload, { triggeringEventIds: [m.id] });
  assert.deepEqual(started.event.tags, [["p", owner.pubkey], ["agent", agent.pubkey], ["frame", "telemetry"]]);
  a.turn("idle");
  await waitFor(() => frames(relay).at(-1)?.frame.kind === "turn_completed", { what: "the end" });
  const dots = ofAgent(relay, 20002).length;
  await pause(500);
  assert.equal(ofAgent(relay, 20002).length, dots, "no dots after the turn");
  const turnIds = new Set(frames(relay).map((f) => f.frame.turnId));
  assert.equal(turnIds.size, 1);
  assert.ok(!relay.stats.events.some((e) => JSON.stringify(e).includes("zebra-canary")), "no message text in anything the agent published");
  assert.match(a.log(), /presence on/);
  assert.match(a.log(), /activity on/);
  assert.doesNotMatch(a.log(), /status line on/);
});

test("a reply in a thread: the dots carry the thread's root and the message", async () => {
  const relay = await relayWith();
  const C = room(relay);
  const a = await agentChannel(relay);
  await waitFor(() => relay.latestSubscription()?.mentions.includes(C), { what: "the room" });
  const root = message(partner.secret, { channel: C, content: "the root" });
  const m = message(partner.secret, { channel: C, mention: agent.pubkey, content: "in the thread", tags: [["e", root.id, "", "root"], ["e", root.id, "", "reply"]] });
  relay.publish(m);
  await waitFor(() => ofAgent(relay, 20002).length > 0, { what: "the dots" });
  assert.deepEqual(ofAgent(relay, 20002)[0].tags, [["h", C], ["e", root.id, "", "root"], ["e", m.id, "", "reply"]], "the thread's root, and the message the work is for");
  const nested = message(partner.secret, { channel: C, mention: agent.pubkey, content: "nested", tags: [["e", root.id, "", "root"], ["e", m.id, "", "reply"]] });
  relay.publish(nested);
  await waitFor(() => ofAgent(relay, 20002).some((e) => e.tags[2]?.[1] === nested.id), { what: "the nested dots" });
  const last = ofAgent(relay, 20002).findLast((e) => e.tags[2]?.[1] === nested.id);
  assert.deepEqual(last.tags, [["h", C], ["e", root.id, "", "root"], ["e", nested.id, "", "reply"]]);
  a.turn("busy");
  await waitFor(() => frames(relay).some((f) => f.frame.kind === "turn_started"), { what: "the start" });
  const started = frames(relay).find((f) => f.frame.kind === "turn_started");
  assert.deepEqual(started.frame.payload.triggeringEventIds.sort(), [m.id, nested.id].sort());
  assert.equal(started.frame.payload.threadRootEventId, root.id);
});

test("no dots after the grace when no turn followed the message", async () => {
  const relay = await relayWith();
  const C = room(relay);
  await agentChannel(relay);
  await waitFor(() => relay.latestSubscription()?.mentions.includes(C), { what: "the room" });
  relay.publish(message(partner.secret, { channel: C, mention: agent.pubkey }));
  await waitFor(() => ofAgent(relay, 20002).length > 0, { what: "the dots" });
  await pause(2300);
  const n = ofAgent(relay, 20002).length;
  await pause(600);
  assert.equal(ofAgent(relay, 20002).length, n);
  assert.deepEqual(frames(relay), []);
});

test("no owner attestation: the dots, and no telemetry, said once at the start", async () => {
  const relay = await relayWith();
  const C = room(relay);
  const a = await agentChannel(relay, { tag: null });
  await waitFor(() => relay.latestSubscription()?.mentions.includes(C), { what: "the room" });
  relay.publish(message(partner.secret, { channel: C, mention: agent.pubkey }));
  a.turn("busy");
  await waitFor(() => ofAgent(relay, 20002).length > 0, { what: "the dots" });
  await pause(700);
  assert.equal(ofAgent(relay, 24200).length, 0);
  assert.equal(a.log().split("carries no owner attestation").length - 1, 1);
});

test("presence off, activity off: neither goes out; each setting is its own", async () => {
  const relay = await relayWith();
  const C = room(relay);
  const a = await agentChannel(relay, { env: { BUZZ_PRESENCE: "off", BUZZ_ACTIVITY: "off" } });
  await waitFor(() => relay.latestSubscription()?.mentions.includes(C), { what: "the room" });
  relay.publish(message(partner.secret, { channel: C, mention: agent.pubkey }));
  await waitFor(() => a.ch.received.length === 1, { what: "the message" });
  a.turn("busy");
  await pause(900);
  assert.deepEqual([relay.presence().size, ofAgent(relay, 20002).length, ofAgent(relay, 24200).length], [0, 0, 0]);

  const relay2 = await relayWith();
  const C2 = room(relay2);
  const b = await agentChannel(relay2, { env: { BUZZ_ACTIVITY: "off" } });
  await waitFor(() => relay2.latestSubscription()?.mentions.includes(C2), { what: "the room" });
  relay2.publish(message(partner.secret, { channel: C2, mention: agent.pubkey }));
  b.turn("busy");
  await waitFor(() => relay2.presence().get(agent.pubkey) === "online", { what: "presence" });
  await pause(600);
  assert.deepEqual([ofAgent(relay2, 20002).length, ofAgent(relay2, 24200).length], [0, 0]);
});

test("a session that is not the instance's own claude publishes nothing, and says so", async () => {
  const relay = await relayWith();
  const C = room(relay);
  const a = await agentChannel(relay, { own: false });
  await waitFor(() => relay.latestSubscription()?.mentions.includes(C), { what: "the room" });
  relay.publish(message(partner.secret, { channel: C, mention: agent.pubkey }));
  a.turn("busy");
  await pause(1200);
  assert.deepEqual([relay.presence().size, ofAgent(relay, 20002).length, ofAgent(relay, 24200).length], [0, 0, 0]);
  assert.match(a.log(), /not the instance's own claude/);
});

test("a clean stop ends the turn as cancelled and takes presence offline", async () => {
  const relay = await relayWith();
  const C = room(relay);
  const a = await agentChannel(relay);
  await waitFor(() => relay.latestSubscription()?.mentions.includes(C), { what: "the room" });
  relay.publish(message(partner.secret, { channel: C, mention: agent.pubkey }));
  a.turn("busy");
  await waitFor(() => frames(relay).some((f) => f.frame.kind === "turn_started"), { what: "the start" });
  await a.ch.close();
  await waitFor(() => frames(relay).at(-1)?.frame.kind === "turn_completed", { what: "the end" });
  assert.deepEqual(frames(relay).at(-1).frame.payload, { outcome: "cancelled" });
  await waitFor(() => ofAgent(relay, 20001).some((e) => e.content === "offline"), { what: "offline" });
});
