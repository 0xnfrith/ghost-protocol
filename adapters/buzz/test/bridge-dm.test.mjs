// The owner's direct message to an agent whose key Buzz Desktop holds, all the way: the plugin's `delivery` line, the
// real hub, the channel as Claude Code starts it, and what the session gets.
//
// What the owner sees when this is wrong: they write "hello" in their direct message with the agent and nothing comes
// back, no error either; with an @mention it answers.
//
// The promise: README.md, "Desktop bridge" (such an agent "answers only mentions and direct messages") and "Direct
// messages" (in the owner's one-to-one DM "every message they send is delivered, mentioned or not"); the plugin says the
// same in the agent's tab. The image turns it on for every agent (docker/gp/setup.mjs, buzz_dm_messages: "all").
//
// The sequence: the plugin marks a direct message with `dm: true`; the hub writes a new line for the channel from the id,
// the event and the context alone (src/bridge.mjs, `deliver`), so the mark is gone; the channel takes it for a message in
// a room (src/bridge-channel.mjs, `delivery.dm === true`) and drops it as "no mention". test/bridge.test.mjs holds the
// channel's rule and the hub each on its own. Keys are made at run time; no event here is a real one.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { PassThrough } from "node:stream";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { finalizeEvent } from "nostr-tools/pure";
import { line, startHub } from "../src/bridge.mjs";
import { closeAll, identity, startChannel, tempDir, waitFor } from "./helpers.mjs";

const dir = tempDir("bridge-dm");
after(async () => {
  await closeAll();
  rmSync(dir, { recursive: true, force: true });
});

const agent = identity();
const owner = identity();
const stranger = identity();
const DM = "c".repeat(64);
const RELAY = "wss://relay.test";
const WAIT = { timeout: 60_000 };

const message = (from, content, tags = []) =>
  finalizeEvent({ kind: 9, created_at: Math.floor(Date.now() / 1000), tags: [["h", DM], ...tags], content }, from.secret);
const mention = (from, content) => message(from, content, [["p", agent.pubkey]]);

test("the owner's direct message reaches the agent without an @mention, whether it comes before the session listens or after", async (t) => {
  const input = new PassThrough();
  const output = new PassThrough().resume();
  const socketPath = join(dir, "run", "hub.sock");
  const { done } = await startHub({ input, output, socketPath });
  input.write(line({ t: "hello", v: 1, agent: agent.pubkey, relay: RELAY }));
  // A message in the direct message with the agent, as the plugin hands it over (buzz-plugins, src/bridge/type.ts, `handle`).
  const hand = (event) => input.write(line({ id: event.id, event, dm: true, t: "delivery" }));

  const early = message(owner, "good morning");
  hand(early); // no session listens yet: the hub keeps it

  // The settings the image gives such an agent (docker/gp/setup.mjs, pluginOptions).
  const ch = await startChannel({
    relayUrl: RELAY,
    key: agent,
    env: {
      BUZZ_KEY_COMMAND: "",
      GP_BRIDGE_SOCKET: socketPath,
      BUZZ_WATCH_PUBKEY: agent.pubkey,
      BUZZ_CHANNELS: "*",
      BUZZ_DM_MESSAGES: "all",
      BUZZ_TRUSTED_PUBKEYS: owner.pubkey,
      BUZZ_ALLOWED_PUBKEYS: owner.pubkey,
      BUZZ_STATE_DIR: join(dir, "state"),
    },
  });
  const texts = () => ch.received.map((m) => m.content);

  await t.test("control: with an @mention the same direct message arrives", async () => {
    hand(mention(owner, "@agent are you there?"));
    await waitFor(() => texts().includes("@agent are you there?"), { ...WAIT, what: "the owner's mention" });
  });

  const plain = message(owner, "hello");
  hand(plain);
  hand(message(stranger, "let me in"));
  // Lines are taken in their order, so once this one is here the ones before it were judged.
  hand(mention(owner, "@agent last one"));
  await waitFor(() => texts().includes("@agent last one"), { ...WAIT, what: "the last mention" });

  await t.test("without a mention it arrives too, marked as a direct message", () => {
    const why = ch.stderr().match(new RegExp(`not delivered \\([^)]*\\): ${plain.id}`))?.[0].replace(`: ${plain.id}`, "");
    assert.ok(texts().includes("hello"), `the owner wrote "hello" in the direct message and the agent never got it (the channel's log: "${why}")`);
    assert.equal(ch.received.find((m) => m.content === "hello").meta.dm, "true");
  });
  await t.test("and so does one written before the session listened", () => {
    assert.ok(texts().includes("good morning"), 'the owner wrote "good morning" while the agent was starting and the agent never got it');
  });
  await t.test("a stranger's direct message still needs more than that", () => {
    assert.ok(!texts().includes("let me in"));
  });

  await ch.close();
  input.end();
  await done;
});
