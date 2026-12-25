// The owner's `/allow` from a computer whose clock is ahead: the real `gp guard watch` with its real relay client, over a relay on 127.0.0.1, and signed messages of the owner's.
//
// What the customer sees when this is wrong: they send their agent `/allow delete`, as it asked them to. The list that answers it does not come and nothing changes: the agent goes on saying that it is not allowed, and asks for `/allow delete` again.
// They can send it as often as they like. Nothing says that their computer's clock is the reason. (More than ten minutes ahead, the agent does not hear them at all: adapters/buzz/src/relay.mjs:157.)
//
// The promise: `gp guard watch` "answers it in its thread with the list as it now stands" (docs/hosted.md:158). That one dated more than five minutes ahead is not taken is meant so (the same place); that the owner is not told
// is written nowhere, and the tool for who may talk to the agent does say it ("that message is dated ahead of the clock", adapters/buzz/src/senders.mjs:141).
//
// The sequence: the watch sees that the message is dated ahead, writes a line to a log inside the box and gives no words to answer with (docker/gp/guard.mjs:44-47). It marks the message as handled and posts nothing (:65-67), so
// the message is never looked at again.
// Made-up values only.
import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const data = mkdtempSync(join(tmpdir(), "gp-allow-ahead-"));
process.env.GP_DATA = data;
const { L } = await import("../layout.mjs");
const { keySigner } = await import("../signer.mjs");
const { guard } = await import("../guard.mjs");
const { adapter } = await import("../paths.mjs");
const { allowedTools } = await import(adapter("src/owner-guard.mjs"));
const { message, startFakeRelay } = await import(adapter("test/fake-relay.mjs"));
const { identity } = await import(adapter("test/helpers.mjs"));
test.after(() => rmSync(data, { recursive: true, force: true }));

/** The owner sends `/allow delete` twice from a computer whose clock is `minutes` ahead, and the watch looks a few times after each. Returns the answers in the threads of the two, and what is allowed now. */
async function allow(t, minutes) {
  [L.guard, L.guardState].forEach((f) => rmSync(f, { force: true }));
  const relay = await startFakeRelay();
  t.after(() => relay.close());
  const [agent, owner, dm] = [identity(), identity(), randomUUID()];
  const sent = [];
  let looks = 0;
  const over = new Error("over");
  const sleep = async () => {
    if (++looks === 1 || looks === 4) {
      sent.push(message(owner.secret, { channel: dm, content: "/allow delete", createdAt: Math.floor(Date.now() / 1000) + minutes * 60 + looks }));
      relay.publish(sent.at(-1));
    }
    if (looks === 7) throw over;
  };
  const settings = async () => ({ owner: owner.pubkey, relay: relay.url, signer: await keySigner(agent.secret), agent: agent.pubkey, authTag: null });
  await assert.rejects(guard(["watch"], { header() {} }, { settings, openDm: async () => dm, timing: { sleep } }), (e) => e === over);
  const answers = sent.map((m) => relay.stats.events.filter((e) => e.kind === 9 && e.pubkey === agent.pubkey && e.tags.some((g) => g[0] === "e" && g[1] === m.id)).map((e) => e.content));
  return { answers, allowed: [...allowedTools(L.guard, owner.pubkey)] };
}

test("an `/allow` from a computer whose clock is right is taken and answered", async (t) => {
  const { answers, allowed } = await allow(t, 0);
  assert.deepEqual(allowed, ["delete"]);
  assert.match(answers[0].join(), /^You've allowed me to use: `delete`\./);
});

test("an `/allow` from a computer whose clock is six minutes ahead is answered: the owner is told why it is not taken", async (t) => {
  const { answers } = await allow(t, 6);
  assert.notDeepEqual(answers, [[], []], "the owner sent `/allow delete` twice, nothing changed, and their machine answered neither: the only word of the reason is in a log inside the box");
  assert.match(answers.flat()[0], /clock/, "the answer names the clock");
});
