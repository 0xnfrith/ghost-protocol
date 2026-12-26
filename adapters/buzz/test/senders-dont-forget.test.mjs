// The owner asks to let someone in and adds "don't forget to ...": that is still a yes. The `senders` tool end to end, with the real
// launcher and channel, as a hosted agent runs them, against the fake relay (as senders-tool.test.mjs).
//
// What the customer sees when this is wrong: they write "please add @Ann and don't forget to greet her". The agent answers that the
// message does not ask for this and that they should say it in other words. Ann stays shut out.
//
// The promise: docs/hosted.md:111 ("the owner asks the agent in plain words"). The rule on words is there "so that 'don't listen to
// @Alice' never adds her" (the same line, and adapters/buzz/README.md), and that must stay so: the last test holds it.
//
// The sequence: the agent calls `senders` with the owner's message; askedFor finds "add", but also "don't" and "forget", which are
// both on the list of words to stop wherever they stand (src/senders.mjs:115, 122); applyChange refuses with "not-asked" (:197).
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, test } from "node:test";
import { message, startFakeRelay } from "./fake-relay.mjs";
import { closeAll, identity } from "./helpers.mjs";
import { cleanUp, heardNow, hostedAgent, switchOff } from "./with-service.mjs";

const DM = randomUUID();
let relay;
let ch;
let a;

before(async () => {
  relay = await startFakeRelay();
  a = await hostedAgent(relay, { others: switchOff({ on: true }) });
  relay.metadata(DM, { type: "dm", members: [a.agent.pubkey, a.owner.pubkey] });
  relay.roster(DM, [a.agent.pubkey, a.owner.pubkey]);
  ch = await a.start();
});
after(async () => {
  await closeAll();
  await relay.close();
  await a.order.close();
  cleanUp();
});

/** The owner writes `content` about a person, and the agent takes it for a yes. Returns whether they are on the list then, and what the tool said. */
async function told(content) {
  const person = identity().pubkey;
  const said = message(a.owner.secret, { channel: DM, content, tags: [["p", person]] });
  relay.publish(said);
  const r = await ch.client.callTool({ name: "senders", arguments: { action: "add", people: [person], said: said.id } });
  return { in: heardNow().includes(person), answer: r.content.map((c) => c.text).join("\n") };
}

test("a plain yes lets the person in", async () => {
  const r = await told("please add @Ann and greet her");
  assert.ok(r.in, r.answer);
});

for (const yes of ["please add @Ann and don't forget to greet her", "Do not forget to let @Ann talk to you"])
  test(`"${yes}" lets her in too`, async () => {
    const r = await told(yes);
    assert.ok(r.in, `the owner wrote "${yes}", and Ann stays shut out. The agent is told: "${r.answer}"`);
  });

test("a no stays a no", async () => {
  for (const no of ["don't add @Ann", "do not let @Ann talk to you", "stop listening to @Ann, and let me know", "never let @Ann in", "forget @Ann, she doesn't need an answer", "don't forget: never add @Ann", "don't forget: @Ann is not allowed to talk to you"]) {
    const r = await told(no);
    assert.ok(!r.in, `"${no}" let her in`);
    assert.match(r.answer, /does not ask for this/);
  }
});
