// The answer mark in the real channel, against the fake relay: a message, a turn in a made-up transcript, the agent's
// own words, and one mark that names both; a restart in the middle of a turn; and the key service's way, over the pipe's
// lines. The parts alone are test/turns.test.mjs and test/marks.test.mjs.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { appendFileSync, mkdirSync, readFileSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, test } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { TURN_END_METHOD, ADVICE_METHOD } from "../src/session.mjs";
import { message, startFakeRelay } from "./fake-relay.mjs";
import { ADAPTER, closeAll, identity, startChannel, tempDir, waitFor } from "./helpers.mjs";
import * as t from "./transcript.mjs";

const agent = identity();
const asker = identity();
const relays = [];
const closers = [];
after(async () => {
  await closeAll();
  for (const c of closers) await c();
  for (const r of relays) await r.close();
});
const pause = (ms) => new Promise((r) => setTimeout(r, ms));

async function world() {
  const relay = await startFakeRelay();
  relays.push(relay);
  const room = randomUUID();
  relay.metadata(room, { type: "stream", visibility: "public", members: [] });
  relay.roster(room, [agent.pubkey, asker.pubkey]);
  const dir = tempDir("answer-mark");
  const inst = join(dir, "xdg", "ghost-protocol", "t-agent");
  mkdirSync(inst, { recursive: true });
  const transcript = join(dir, "session.jsonl");
  writeFileSync(transcript, "");
  writeFileSync(join(inst, "transcript"), `${transcript}\n`);
  const env = { BUZZ_CHANNELS: "*", BUZZ_STATE_DIR: join(dir, "state"), BUZZ_LOG_FILE: join(dir, "channel.log"), XDG_STATE_HOME: join(dir, "xdg"), GP_INSTANCE_NAME: "t-agent", BUZZ_ROOMS_REFRESH_MS: "300" };
  const w = { relay, room, env, inst, log: () => readFileSync(env.BUZZ_LOG_FILE, "utf8"), write: (...lines) => appendFileSync(transcript, lines.join("")) };
  w.marks = () => relay.stats.events.filter((e) => e.kind === 45010);
  w.start = async ({ own = true } = {}) => {
    const ch = await startChannel({ relayUrl: relay.url, key: agent, env });
    if (own) writeFileSync(join(inst, "pane-pid"), `${ch.pid}\n`);
    await waitFor(() => relay.latestSubscription()?.mentions.includes(room), { what: "the room" });
    return ch;
  };
  w.ask = async (ch, over = {}) => {
    const m = message(asker.secret, { channel: room, mention: agent.pubkey, content: "please look zebra-canary", ...over });
    relay.publish(m);
    await waitFor(() => ch.received.some((x) => x.meta.event_id === m.id), { what: "the delivery" });
    return m;
  };
  w.answer = (root, content = "the answer") => {
    const e = message(agent.secret, { channel: room, content, createdAt: Math.floor(Date.now() / 1000), tags: [["e", root, "", "root"], ["e", root, "", "reply"]] });
    relay.publish(e);
    return e;
  };
  return w;
}
const outcome = (e) => e.tags.find((x) => x[0] === "outcome")[1];

test("a message, an answer, the turn's end: one mark, found by the message, that names both", async () => {
  const w = await world();
  const ch = await w.start();
  const m = await w.ask(ch);
  w.write(t.starts(m.id, "p1"));
  w.answer(m.id, "I am on it");
  const answer = await (await pause(1100), w.answer(m.id));
  w.write(t.stopSummary());
  await pause(1500);
  assert.equal(w.marks().length, 0, "not before the turn is over");
  w.write(t.over());
  await waitFor(() => w.marks().length, { what: "the mark" });
  const [mark] = w.marks();
  assert.equal(mark.pubkey, agent.pubkey);
  assert.deepEqual(mark.tags.filter((x) => x[0] !== "d"), [["ar", "1"], ["h", w.room], ["type", "ghost-protocol.answer"], ["title", "Answer"], ["op", "create"], ["e", m.id, "", "request"], ["e", answer.id, "", "answer"], ["outcome", "answered"]]);
  // The next turn: it wrote nothing. And one that an API error ended.
  const m2 = await w.ask(ch);
  w.write(t.starts(m2.id, "p2"), t.over());
  await waitFor(() => w.marks().length === 2, { what: "the second mark" });
  const m3 = await w.ask(ch);
  w.write(t.starts(m3.id, "p3"), t.apiError());
  await waitFor(() => w.marks().length === 3, { timeout: 8000, what: "the third mark" });
  assert.deepEqual(w.marks().map((e) => [e.tags.find((x) => x[3] === "request")[1], outcome(e)]), [[m.id, "answered"], [m2.id, "none"], [m3.id, "failed"]]);
  assert.ok(!w.marks().some((e) => JSON.stringify(e).includes("zebra-canary")));
});

test("queued messages and a background agent: no mark before the result, and then the result is the answer", async () => {
  const w = await world();
  const ch = await w.start();
  const m = await w.ask(ch);
  const m2 = await w.ask(ch, { content: "and this too" });
  w.write(t.starts(m.id, "p1"), t.starts(m2.id, "p2"));
  await pause(1500);
  assert.equal(w.marks().length, 0, "the agent has said nothing yet");
  w.answer(m.id, "I am on it");
  w.write(t.says("words"), t.over(undefined, { pendingBackgroundAgentCount: 1 }));
  await pause(1500);
  assert.equal(w.marks().length, 0, "its helper still works");
  w.write(t.resultQueued("t1"), t.resultStarts("t1", "p3"));
  const result = w.answer(m.id, "the result");
  w.write(t.says("words"), t.over());
  await waitFor(() => w.marks().length === 2, { what: "the marks" });
  const of = (id) => w.marks().find((e) => e.tags.some((x) => x[1] === id && x[3] === "request"));
  assert.equal(of(m.id).tags.find((x) => x[3] === "answer")[1], result.id);
  assert.equal(outcome(of(m2.id)), "none", "it was asked in a thread of its own, and nothing was written there");
});

test("the machine stops in the middle of a turn: its next start says failed, once, and a restart of the channel alone says nothing", async () => {
  const w = await world();
  const ch = await w.start();
  const m = await w.ask(ch);
  w.write(t.starts(m.id, "p1"));
  await pause(1500);
  process.kill(ch.pid, "SIGKILL");
  // The channel again under the same claude (pane-pid is older than the message): the turn may still end well.
  const old = (Date.now() - 60_000) / 1000;
  const ch2 = await startChannel({ relayUrl: w.relay.url, key: agent, env: w.env });
  writeFileSync(join(w.inst, "pane-pid"), `${ch2.pid}\n`);
  utimesSync(join(w.inst, "pane-pid"), old, old);
  await pause(2000);
  assert.equal(w.marks().length, 0);
  await ch2.close();
  const ch3 = await w.start();
  await waitFor(() => w.marks().length, { what: "the mark" });
  assert.equal(outcome(w.marks()[0]), "failed");
  assert.equal(w.marks()[0].tags.find((x) => x[3] === "request")[1], m.id);
  await ch3.close();
  await w.start();
  await pause(1500);
  assert.equal(w.marks().length, 1);
});

test("a session that is not the instance's own posts no mark", async () => {
  const w = await world();
  const ch = await w.start({ own: false });
  const m = await w.ask(ch);
  w.write(t.starts(m.id, "p1"), t.over());
  await pause(2000);
  assert.equal(w.marks().length, 0);
});

test("in a key service: the pipe's line ends the turn, for messages this channel delivered, and only from the instance's own session", async () => {
  const w = await world();
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [join(ADAPTER, "test", "as-key-service.mjs")],
    env: { BUZZ_PRIVATE_KEY: agent.hex, BUZZ_RELAY_URL: w.relay.url, ...w.env, GP_INSTANCE_NAME: "" },
    stderr: "pipe",
  });
  const client = new Client({ name: "pipe", version: "0" });
  const got = [];
  client.fallbackNotificationHandler = async (x) => void got.push(x.params);
  await client.connect(transport);
  closers.push(() => client.close().catch(() => {}));
  const end = (params) => client.notification({ method: TURN_END_METHOD, params });
  await waitFor(() => w.relay.latestSubscription()?.mentions.includes(w.room), { what: "the room" });
  const m = await w.ask({ received: got });
  w.answer(m.id);
  const at = Date.now() + 1000;
  await end({ outcome: "finished", at, messages: [m.id] });
  await pause(400);
  assert.equal(w.marks().length, 0, "it has not said that it is the instance's own");
  await client.notification({ method: ADVICE_METHOD, params: { own: true, turn: null } });
  for (const bad of [{ outcome: "finished", at, messages: ["x"] }, { outcome: "done", at, messages: [m.id] }, { outcome: "finished", at, messages: [m.id], more: 1 }]) await end(bad);
  await end({ outcome: "finished", at, messages: ["f".repeat(64)] });
  await pause(400);
  assert.equal(w.marks().length, 0, "not these words, and not a message it never delivered");
  await end({ outcome: "finished", at, messages: [m.id] });
  await waitFor(() => w.marks().length, { what: "the mark" });
  assert.equal(outcome(w.marks()[0]), "answered");
});
