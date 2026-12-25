// A mention from someone whose computer's clock is a few minutes slow still reaches the agent. The real launcher and channel as a
// child process, against the fake relay.
//
// What the customer sees when this is wrong: a colleague mentions the agent while it is restarting, or shortly after, and gets no
// answer, while everybody else does. Nobody can see why: the message is there in Buzz, and the agent looks healthy.
//
// The promise: adapters/buzz/README.md, "Reconnect and catch-up" ("on every connection and restart it asks the relay for everything
// since the cursor ... it delivers the missed messages"). The relay itself takes a message dated up to 15 minutes from its own clock.
//
// The sequence: a message carries its sender's own time. The channel asks for what is dated after the newest message it delivered,
// less an overlap (src/state.mjs, `since`; SLACK_SECONDS), and the relay holds back, stored or live, whatever is dated
// before that. So the overlap is those 15 minutes. A state file from before it was that long knows only the ids of the last few minutes:
// its first start keeps the old overlap, or the agent would be handed what it answered already.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { message, startFakeRelay } from "./fake-relay.mjs";
import { closeAll, identity, startChannel, tempDir, waitFor } from "./helpers.mjs";
import { State, stateFileFor } from "../src/state.mjs";

const SLOW_S = 5 * 60;
const WAIT = { timeout: 60_000 };
const agent = identity();
const owner = identity();
const carol = identity(); // her computer's clock is five minutes slow
const ROOM = randomUUID();
const mention = (who, content, createdAt) => message(who.secret, { channel: ROOM, mention: agent.pubkey, content, createdAt });
let relay;
before(async () => {
  relay = await startFakeRelay();
});
after(async () => {
  await closeAll();
  await relay.close();
});

test("a colleague's mention reaches the agent though her clock is five minutes slow", async (t) => {
  const dir = tempDir("slow-clock");
  const env = { BUZZ_CHANNELS: ROOM, BUZZ_STATE_DIR: join(dir, "state"), BUZZ_LOG_FILE: join(dir, "channel.log") };
  const open = async () => {
    const reqs = relay.stats.reqs.length;
    const ch = await startChannel({ relayUrl: relay.url, key: agent, env });
    await waitFor(() => relay.stats.reqs.slice(reqs).some((r) => r.subId.startsWith("buzz-channel-sub-")), { ...WAIT, what: "the subscription" });
    return ch;
  };
  const has = (ch, e) => ch.received.some((r) => r.meta.event_id === e.id);
  // An agent that has run for an hour: right after its very first start the overlap is still short, since an agent whose folder was lost may
  // have answered what is older.
  new State(stateFileFor(env.BUZZ_STATE_DIR, relay.url, agent.pubkey), { now: () => Math.floor(Date.now() / 1000) - 3600 }).load();

  // The agent takes a message of its owner's, then it stops for a moment (an update, a restart of the computer).
  const first = await open();
  const before = mention(owner, "good morning");
  relay.publish(before);
  await waitFor(() => has(first, before), { ...WAIT, what: "the owner's first message" });
  await first.close();

  // Meanwhile both write; the messages wait on the relay.
  const hers = before.created_at - SLOW_S; // what her clock says now, give or take a few seconds
  const missed = mention(carol, "can you send me the offer?", hers);
  const missedToo = mention(owner, "and the invoice to me");
  relay.publish(missed);
  relay.publish(missedToo);
  const ch = await open();

  await t.test("the control: the owner's message from that time is caught up, and the one from before is not handed in again", async () => {
    await waitFor(() => has(ch, missedToo), { ...WAIT, what: "the owner's missed message" });
    assert.ok(!has(ch, before));
  });
  // The catch-up is delivered oldest first, so hers would have come before the owner's.
  await t.test("one she wrote while the agent was away", () => {
    assert.ok(has(ch, missed), "Carol mentioned the agent while it restarted and never gets an answer; the owner, who wrote at the same moment, does. Her computer's clock is five minutes slow");
  });
  await t.test("one she writes now that the agent is back", async () => {
    const live = mention(carol, "are you there?", hers);
    const next = mention(owner, "thank you");
    relay.publish(live);
    relay.publish(next);
    await waitFor(() => has(ch, next), { ...WAIT, what: "the owner's next message" });
    assert.ok(has(ch, live), "Carol mentions the agent while it is online and gets no answer; the owner, right after her, does. Her computer's clock is five minutes slow");
  });
});

test("the first start after the update from the shorter overlap hands in nothing twice, nor does the one after it", async () => {
  const room = randomUUID();
  const stateDir = join(tempDir("slow-clock-update"), "state");
  const now = Math.floor(Date.now() / 1000);
  const say = (content, createdAt) => {
    const e = message(owner.secret, { channel: room, mention: agent.pubkey, content, createdAt });
    relay.publish(e);
    return e;
  };
  // Four messages the agent answered before the update, and the file the version before left: it had forgotten what is more than four
  // minutes older than the newest.
  const answered = [12, 8, 3, 1].map((minutes) => say(`answered ${minutes} minutes ago`, now - minutes * 60));
  const newest = answered.at(-1);
  mkdirSync(stateDir, { recursive: true });
  writeFileSync(
    stateFileFor(stateDir, relay.url, agent.pubkey),
    JSON.stringify({ version: 1, cursor: { id: newest.id, created_at: newest.created_at }, seen: answered.slice(2).map((e) => [e.id, e.created_at]), refused: [], threads: [], agentTimes: [] }),
  );
  for (const start of ["first", "second"]) {
    const waiting = say(`written before the ${start} start`);
    const ch = await startChannel({ relayUrl: relay.url, key: agent, env: { BUZZ_CHANNELS: room, BUZZ_STATE_DIR: stateDir } });
    await waitFor(() => ch.received.some((r) => r.meta.event_id === waiting.id), { ...WAIT, what: `the message before the ${start} start` });
    // A catch-up is delivered oldest first, so an answered one would have come before it.
    assert.deepEqual(ch.received.map((r) => r.meta.event_id), [waiting.id], `the ${start} start hands in an answered message again`);
    await ch.close();
  }
});
