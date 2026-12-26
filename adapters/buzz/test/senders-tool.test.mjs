// The `senders` tool end to end: the real launcher and channel as a child process, over MCP stdio, as a hosted agent runs them, with the container's own `gp`, a fake relay and a fake order service. The checks
// one by one are in senders-unit.test.mjs.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { after, before, test } from "node:test";
import { npubEncode } from "nostr-tools/nip19";
import { message, startFakeRelay } from "./fake-relay.mjs";
import { closeAll, identity, startChannel, tempDir, waitFor } from "./helpers.mjs";
import { cleanUp, heardNow, hostedAgent, L, others, pull, switchOff } from "./with-service.mjs";

const [alice, bob] = [identity(), identity()];
const CALENDAR = "claude_ai_Google_Calendar";
let relay;
before(async () => (relay = await startFakeRelay()));
after(async () => {
  await closeAll();
  await relay.close();
  cleanUp();
});

const text = (r) => r.content.map((c) => c.text).join("\n");
const now = () => Math.floor(Date.now() / 1000);

async function open(state) {
  const a = await hostedAgent(relay, { others: state });
  const [dm, room] = [randomUUID(), randomUUID()];
  relay.metadata(dm, { type: "dm", members: [a.agent.pubkey, a.owner.pubkey] });
  relay.roster(dm, [a.agent.pubkey, a.owner.pubkey]);
  relay.metadata(room);
  relay.roster(room, [a.agent.pubkey, a.owner.pubkey, alice.pubkey, bob.pubkey]);
  const ch = await a.start({ BUZZ_ROOMS_REFRESH_MS: "300" });
  const say = (who, channel, content, { mentions = [], at, tags = [] } = {}) => {
    const e = message(who.secret, { channel, content, createdAt: at, tags: [...mentions.map((p) => ["p", p]), ...tags] });
    relay.publish(e);
    return e;
  };
  return {
    ...a, ch, dm, room,
    owns: (content, o) => say(a.owner, dm, content, o),
    say,
    call: (args) => ch.client.callTool({ name: "senders", arguments: args }),
    told: () => relay.stored().filter((e) => e.kind === 9 && e.pubkey === a.agent.pubkey && e.tags.some((t) => t[0] === "h" && t[1] === dm)),
    hears: async (who, content = `hello ${randomUUID()}`) => { // two with the same words in one second would be one message
      const e = say(who, room, content, { mentions: [a.agent.pubkey] });
      const last = say(a.owner, room, `and? ${randomUUID()}`, { mentions: [a.agent.pubkey] });
      await waitFor(() => ch.received.some((m) => m.meta.event_id === last.id), { timeout: 60_000, what: "the owner's message after it" });
      return ch.received.some((m) => m.meta.event_id === e.id);
    },
    end: async () => {
      await ch.close();
      await a.order.close();
    },
  };
}

/** An agent whose service has no switch and lists Alice among its senders. */
async function hostedAgentWithout() {
  const a = await open(null);
  a.order.senders = [a.order.ownerPubkey, alice.pubkey];
  await pull();
  return a;
}

test("listed only on a hosted agent", async () => {
  const a = await open();
  assert.ok((await a.ch.client.listTools()).tools.some((t) => t.name === "senders"));
  await a.end();
  const local = await startChannel({ relayUrl: relay.url, key: identity(), env: { BUZZ_CHANNELS: "*", BUZZ_STATE_DIR: tempDir("local"), BUZZ_ALLOWED_PUBKEYS: alice.pubkey } });
  assert.ok(!(await local.client.listTools()).tools.some((t) => t.name === "senders"));
  await local.close();
});

test("turning it on: the owner is told first what it means, and only their yes after that turns it on, for the people it names", async () => {
  const a = await open();
  const first = a.owns("please let @Alice talk to you", { mentions: [alice.pubkey] });
  assert.match(text(await a.call({ action: "add", people: [alice.pubkey], said: first.id })), /^refused, nothing changed: .*switch is off/);
  let r = await a.call({ action: "on", people: [alice.pubkey], said: first.id });
  assert.match(text(r), /^not turned on yet/);
  assert.equal(a.told().length, 1);
  assert.match(a.told()[0].content, /on your Claude account.*may tell them what I know from you.*connectors \(mail, calendar, files\) stay shut.*can't wake me while I sleep.*mention me with @, also in a direct message/s);
  assert.deepEqual(a.order.othersAsks ?? [], [], "the service is asked for nothing yet");
  assert.equal(await a.hears(alice), false);
  // The same message again is no yes, and says nothing twice.
  assert.match(text(await a.call({ action: "on", people: [alice.pubkey], said: first.id })), /^not turned on yet/);
  assert.equal(a.told().length, 1);
  const older = a.owns("yes, let @Alice in", { mentions: [alice.pubkey], at: now() - 60 });
  assert.match(text(await a.call({ action: "on", people: [alice.pubkey], said: older.id })), /^not turned on yet/, "a yes from before it was told");
  const wish = a.owns("and let @Bob talk to you too", { mentions: [bob.pubkey], at: now() + 5 });
  assert.match(text(await a.call({ action: "on", people: [bob.pubkey], said: wish.id })), /^not turned on yet/, "one more wish is no yes");
  assert.equal(a.told().length, 1);
  const toldId = a.told()[0].id;
  const yes = a.owns("yes, @Alice", { mentions: [alice.pubkey], tags: [["e", toldId, "", "reply"]] });
  r = await a.call({ action: "on", people: [npubEncode(alice.pubkey)], said: yes.id });
  assert.ok(!r.isError, text(r));
  assert.match(text(r), /^done: on\. Your owner was told\.\nOther people may talk to you: on\.\nHeard besides your owner \(1 of 7\): /);
  assert.deepEqual(a.order.othersAsks.map(({ event, ...c }) => [event.id, c]), [[yes.id, { on: true, add: [alice.pubkey] }]]);
  assert.match(a.told().at(-1).content, /^At your word \(buzz:\/\/message\?channel=.*\), other people may talk to me now: npub1[0-9a-z]+\. They can't wake me/);
  assert.deepEqual([heardNow(), others().on], [[alice.pubkey], true]);
  assert.equal(await a.hears(alice), true);
  assert.equal(await a.hears(bob), false);
  await a.end();
});

test("off holds at once and for everybody, and keeps the list; also while the service does not answer, which is told later", async () => {
  const a = await open(switchOff({ on: true, people: [alice.pubkey], open: [CALENDAR] }));
  assert.equal(await a.hears(alice), true);
  a.order.othersStatus = 503;
  const stop = a.owns("turn it off, only me from now on");
  const r = await a.call({ action: "off", said: stop.id });
  assert.match(text(r), /^done: off\. Your owner was told\. The service that hosts you did not answer and is told later/);
  assert.deepEqual([heardNow(), others().on, others().people], [[], false, [alice.pubkey]]);
  assert.equal(await a.hears(alice), false, "the service still says on, and is not believed before it has the owner's word");
  a.order.othersStatus = undefined;
  assert.match(text(await a.call({ action: "list" })), /^Other people may talk to you: off\.\nPicked before, and not heard now \(1 of 7\)/);
  assert.deepEqual([a.order.others.on, a.order.others.people], [false, [alice.pubkey]]);
  await a.end();
});

test("the owner's tab holds at once too: a person taken off there is not heard, with no pull in between", async () => {
  const a = await open(switchOff({ on: true, people: [alice.pubkey] }));
  Object.assign(a.order.others, { on: false, rev: 5 });
  assert.equal(await a.hears(alice), false);
  await a.end();
});

test("people and connectors, one message a change: added, taken off, opened, closed", async () => {
  const a = await open(switchOff({ on: true, people: [alice.pubkey] }));
  const both = a.owns("add @Bob, he can talk to you", { mentions: [bob.pubkey] });
  assert.match(text(await a.call({ action: "add", people: [bob.pubkey], said: both.id })), /^done: add/);
  assert.deepEqual(heardNow(), [alice.pubkey, bob.pubkey]);
  const off = a.owns("stop listening to @Alice", { mentions: [alice.pubkey] });
  assert.match(text(await a.call({ action: "remove", people: [alice.pubkey], said: off.id })), /^done: remove/);
  assert.deepEqual([heardNow(), a.order.others.people], [[bob.pubkey], [bob.pubkey]]);
  assert.match(text(await a.call({ action: "remove", people: [alice.pubkey], said: off.id })), /not on the list/);
  const cal = a.owns("they may see my calendar");
  assert.match(text(await a.call({ action: "open", connectors: ["claude_ai_Gmail"], said: cal.id })), /does not name/);
  assert.match(text(await a.call({ action: "open", connectors: [CALENDAR], said: cal.id })), /^done: open/);
  assert.deepEqual(others().open, [CALENDAR]);
  const shut = a.owns("close the calendar for them again");
  assert.match(text(await a.call({ action: "close", connectors: [CALENDAR], said: shut.id })), /^done: close/);
  assert.deepEqual(others().open, []);
  // A message that the service has had already: what it did not do is not said to be done.
  const again = a.owns("add @Alice and @Bob", { mentions: [alice.pubkey, bob.pubkey] });
  a.order.othersWord = again.id;
  assert.match(text(await a.call({ action: "add", people: [alice.pubkey], said: again.id })), /^refused, nothing changed: that message was used already/);
  await a.end();
});

test("with a service that has no switch, nothing is taken away, and nobody is told that it was", async () => {
  const a = await hostedAgentWithout();
  assert.equal(await a.hears(alice), true);
  for (const [args, words, o] of [
    [{ action: "remove", people: [alice.pubkey] }, "stop listening to @Alice", { mentions: [alice.pubkey] }],
    [{ action: "off" }, "turn it off, only me from now on"],
    [{ action: "close", connectors: [CALENDAR] }, "close the calendar for them"],
  ]) {
    const r = await a.call({ ...args, said: a.owns(words, o).id });
    assert.ok(r.isError);
    assert.match(text(r), /^refused, nothing changed: .*has no switch.*still heard.*nobody was taken off/);
    assert.deepEqual(heardNow(), [alice.pubkey]);
  }
  assert.deepEqual([a.told(), a.order.othersAsks], [[], undefined], "the owner is told nothing, and the service is asked nothing");
  assert.match(text(await a.call({ action: "list" })), /has no switch for other people yet.*may still be heard/);
  assert.equal(await a.hears(alice), true);
  await a.end();
});

test("a service put back to one with no switch does not bring back whom the owner took off", async () => {
  const a = await open(switchOff({ on: true, people: [alice.pubkey] }));
  a.order.others = undefined;
  a.order.senders = [a.owner.pubkey, alice.pubkey];
  const r = await a.call({ action: "remove", people: [alice.pubkey], said: a.owns("stop listening to @Alice", { mentions: [alice.pubkey] }).id });
  assert.match(text(r), /^done: remove\. .*did not answer and is told later/);
  assert.deepEqual(heardNow(), []);
  assert.equal(await a.hears(alice), false, "also after the next pull");
  await a.end();
});

test("a yes that the service takes and answers late is not said to have changed nothing: the owner is told", async () => {
  const a = await open(switchOff({ on: true, people: [alice.pubkey] }));
  a.order.othersSlow = 5_400;
  const r = await a.call({ action: "add", people: [bob.pubkey], said: a.owns("add @Bob, he can talk to you", { mentions: [bob.pubkey] }).id });
  assert.match(text(r), /^done: add\. Your owner was told\./);
  assert.deepEqual([heardNow(), a.told().length], [[alice.pubkey, bob.pubkey], 1]);
  assert.match(a.told()[0].content, /I now take messages from npub1/);
  a.order.othersSlow = 0;
  a.order.othersStatus = 503;
  const lost = await a.call({ action: "open", connectors: [CALENDAR], said: a.owns("they may see my calendar").id });
  assert.ok(lost.isError);
  assert.match(text(lost), /^not known whether it was done/);
  assert.equal(a.told().length, 1);
  await a.end();
});

test("before the people from earlier are handed over, a word to take away hands them over first, or changes nothing and says so", async () => {
  const a = await open();
  const add = (who) => JSON.parse(JSON.stringify(message(a.owner.secret, { channel: a.dm, content: "let them talk to you", tags: [["p", who.pubkey], ["p", a.agent.pubkey]] })));
  const entries = [alice, bob].map((who) => ({ pubkey: who.pubkey, source: "owner", event: add(who) }));
  writeFileSync(L.allowlist, JSON.stringify({ entries, used: entries.map((e) => `${e.event.id}:add:${e.pubkey}`) }));
  a.order.othersStatus = 503;
  a.order.others = switchOff({ available: false, reason: "update", imported: false });
  await pull();
  const stop = a.owns("stop listening to @Alice", { mentions: [alice.pubkey] });
  assert.match(text(await a.call({ action: "remove", people: [alice.pubkey], said: stop.id })), /^refused, nothing changed: .*all still heard.*nobody was taken off/);
  assert.deepEqual(heardNow(), [alice.pubkey, bob.pubkey]);
  assert.match(text(await a.call({ action: "list" })), /let in by a message before are still heard/);
  a.order.othersStatus = undefined;
  assert.match(text(await a.call({ action: "remove", people: [alice.pubkey], said: stop.id })), /^done: remove/);
  assert.deepEqual([heardNow(), a.order.others.people], [[bob.pubkey], [bob.pubkey]], "the one named goes, and the other stays");
  assert.match(text(await a.call({ action: "off", said: a.owns("turn it off now, only me").id })), /^done: off/);
  assert.deepEqual(heardNow(), []);
  await a.end();
});

test("turning it off never waits: the people from before are not heard from then on, also while the service does not answer", async () => {
  const a = await open();
  const word = JSON.parse(JSON.stringify(message(a.owner.secret, { channel: a.dm, content: "let them talk to you", tags: [["p", alice.pubkey], ["p", a.agent.pubkey]] })));
  writeFileSync(L.allowlist, JSON.stringify({ entries: [{ pubkey: alice.pubkey, source: "owner", event: word }], used: [`${word.id}:add:${alice.pubkey}`] }));
  a.order.othersStatus = 503;
  a.order.others = switchOff({ available: false, reason: "update", imported: false });
  await pull();
  assert.deepEqual(heardNow(), [alice.pubkey]);
  assert.match(text(await a.call({ action: "off", said: a.owns("turn it off, only me from now on").id })), /^done: off/);
  assert.deepEqual(heardNow(), []);
  a.order.othersStatus = undefined;
  await pull();
  await pull();
  assert.deepEqual([heardNow(), a.order.others.on, a.order.others.people], [[], false, []], "and nobody is brought back when it answers again");
  await a.end();
});

test("a change stands when the owner can't be told of it, and the agent is told to say so", async () => {
  const a = await open(switchOff({ on: true, people: [alice.pubkey] }));
  relay.hooks.refuseEvents = "blocked: not now";
  const off = a.owns("stop listening to @Alice", { mentions: [alice.pubkey] });
  const r = await a.call({ action: "remove", people: [alice.pubkey], said: off.id });
  relay.hooks.refuseEvents = "";
  assert.match(text(r), /^done: remove\. It holds now, but your owner could not be told: tell them yourself/);
  assert.ok(!r.isError);
  assert.deepEqual(heardNow(), []);
  assert.equal(await a.hears(alice), false);
  await a.end();
});

test("where it can't be turned on, the owner is told why and is asked nothing", async () => {
  for (const [reason, words] of [["plan", /not use me on a plan for now.*Console account/], ["sign_in", /sign it in first/], ["update", /has to report to its service first/]]) {
    const a = await open(switchOff({ available: false, reason }));
    const ask = a.owns("let @Alice talk to you", { mentions: [alice.pubkey] });
    assert.match(text(await a.call({ action: "on", people: [alice.pubkey], said: ask.id })), words);
    assert.equal(a.told().length, 0);
    assert.match(text(await a.call({ action: "list" })), words);
    await a.end();
  }
});

test("refused: somebody else's word, a stale one, one not to the agent, one that names another, an unknown id, a word that does not ask, too many", async () => {
  const seven = Array.from({ length: 7 }, () => identity().pubkey);
  const a = await open(switchOff({ on: true, people: seven }));
  const refused = async (args, words) => {
    const r = await a.call(args);
    assert.ok(r.isError);
    assert.match(text(r), words);
  };
  const add = (e) => ({ action: "add", people: [alice.pubkey], said: e.id });
  await refused(add(a.say(bob, a.room, "add @Alice", { mentions: [a.agent.pubkey, alice.pubkey] })), /Only your owner can change who you listen to: tell the person who asked/);
  await refused(add(a.owns("add @Alice", { mentions: [alice.pubkey], at: now() - 16 * 60 })), /more than 15 minutes old/);
  await refused(add(a.say(a.owner, a.room, "add @Alice", { mentions: [alice.pubkey] })), /not to you/);
  await refused(add(a.owns("add @Bob", { mentions: [bob.pubkey] })), /does not name everybody/);
  await refused({ action: "off", said: "ab".repeat(32) }, /was not found on your relay/);
  await refused({ action: "off", said: a.owns("hi there").id }, /does not ask for this/);
  await refused(add(a.owns("add @Alice", { mentions: [alice.pubkey] })), /7 people at most/);
  await refused({ action: "add", people: [a.owner.pubkey], said: "ab".repeat(32) }, /that is your owner/);
  for (const args of [{ action: "add", people: [alice.pubkey] }, { action: "clear" }, { action: "add", said: "ab".repeat(32) }]) await refused(args, /give action/);
  assert.equal(a.order.othersAsks, undefined);
  await a.end();
});

test("a message is noted as somebody else's before the agent gets it, and the owner's is not", async () => {
  const a = await open(switchOff({ on: true, people: [alice.pubkey] }));
  assert.equal(await a.hears(alice), true);
  const { ids } = JSON.parse(readFileSync(L.guard.replace("guard.json", "others-heard.json"), "utf8"));
  assert.deepEqual(ids.map((h) => h.id), a.ch.received.filter((m) => m.meta.author === alice.pubkey).map((m) => m.meta.event_id));
  await a.end();
});

test("a hosted agent whose owner's key is not known changes nothing, and says why", async () => {
  const a = await hostedAgent(relay);
  const room = randomUUID();
  relay.metadata(room);
  relay.roster(room, [a.agent.pubkey]);
  const ch = await a.start({ GP_GUARD_OWNER: "" });
  const r = await ch.client.callTool({ name: "senders", arguments: { action: "list" } });
  assert.ok(r.isError);
  assert.match(text(r), /does not know your owner's key/);
  await ch.close();
  await a.order.close();
});
