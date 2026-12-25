// The owner's /stop from a computer whose clock is behind: the real watch with its real relay tools (stop.mjs), on a virtual clock, against a stand-in relay that answers a look as a relay does: the messages dated
// `since` or later, the newest first.
//
// What the owner sees when this is wrong: they write /stop, no reaction appears on it, and the agent works on. A colleague's /stop, or their own from the phone, would have worked.
//
// The promise: "a message of the owner's ... that is `!cancel` or `/stop` and nothing else ... stops the agent", and "it answers with a reaction on that message" (docs/hosted.md:150); "a stop that is missed is what this
// exists to prevent" (stop.mjs:16). Nothing there says that the owner's clock must be right.
//
// The sequence: a message carries its sender's own time. The watch reads a message from someone whose clock is right, and from then on asks only for what is dated from one minute before it (stop.mjs:142-144). The owner's /stop,
// written after it on a computer that is three minutes slow, is dated before that, so no look ever brings it.
import { test } from "node:test";
import assert from "node:assert/strict";
import { finalizeEvent, generateSecretKey, getPublicKey } from "nostr-tools/pure";
import { watch, stopTools } from "../stop.mjs";

const MINUTE = 60_000;
const T0 = Date.UTC(2027, 0, 4, 9);
const owner = generateSecretKey();
const colleague = generateSecretKey(); // one of the senders the owner allowed

/** Fifteen minutes of the watch, from its start. Each message is { at, by, text, slow }: when it was sent, and how far its sender's clock is behind. Returns the texts of the messages that were stopped for and reacted to. */
async function quarter(messages) {
  let now = T0;
  let stops = 0;
  const onRelay = [];
  const reactedTo = [];
  class Relay {
    async open() { return this; }
    close() {}
    async query([f]) {
      const found = onRelay.filter((e) => f.kinds.includes(e.kind) && f.authors.includes(e.pubkey) && e.created_at >= f.since);
      return found.sort((a, b) => b.created_at - a.created_at).slice(0, f.limit);
    }
    async publish(reaction) {
      const id = reaction.tags.find((x) => x[0] === "e")[1];
      reactedTo.push(onRelay.find((e) => e.id === id).content);
    }
  }
  const over = new Error("over");
  const sleep = async (ms) => {
    const before = now;
    now += ms;
    for (const { at, by, text, slow = 0 } of messages.filter((m) => T0 + m.at > before && T0 + m.at <= now)) {
      const event = finalizeEvent({ kind: 9, created_at: Math.floor((T0 + at - slow) / 1000), content: text, tags: [["h", "room-1"]] }, by);
      onRelay.push(JSON.parse(JSON.stringify(event)));
    }
    if (now > T0 + 15 * MINUTE) throw over;
  };
  const kept = {};
  const watching = watch({
    tools: stopTools({ url: "wss://relay.example.com", secret: new Uint8Array(32).fill(2), authTag: null, Client: Relay }),
    who: () => [getPublicKey(owner), getPublicKey(colleague)],
    owner: getPublicKey(owner),
    stop: async () => (stops++, { turn: true, jobs: 0 }),
    store: { load: () => kept, save: (v) => Object.assign(kept, v) },
    now: () => now,
    sleep,
  });
  await assert.rejects(watching, (e) => e === over);
  assert.equal(stops, reactedTo.length, "each stop is answered with one reaction");
  return reactedTo;
}

const asks = { at: 5 * MINUTE, by: colleague, text: "please make the long version too" };
const stopWord = { at: 5 * MINUTE + 20_000, by: owner, text: "/stop" };

test("the owner's /stop right after a colleague's message stops the agent, once", async () => {
  assert.deepEqual(await quarter([asks, stopWord]), ["/stop"]);
});

test("the owner's /stop from a computer that is three minutes slow stops the agent, once, when nobody wrote just before", async () => {
  assert.deepEqual(await quarter([{ ...stopWord, slow: 3 * MINUTE }]), ["/stop"]);
});

test("the owner's /stop from a computer that is three minutes slow stops the agent, once, right after a colleague's message", async () => {
  assert.deepEqual(await quarter([asks, { ...stopWord, slow: 3 * MINUTE }]), ["/stop"], "the owner wrote /stop twenty seconds after a colleague's message, on a computer that is three minutes slow. Ten minutes later the agent still works, and nothing was put on their message");
});
