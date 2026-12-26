// The owner's other agents (src/owner-agents.mjs, src/attestation.mjs): who is one, that what they write is marked a request, the limit
// that ends an exchange between two of them, and that an agent with senders from before keeps them. The unit tests first; then the real
// launcher and channel as a child process against the fake relay, as a hosted agent runs it.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import { schnorr } from "@noble/curves/secp256k1.js";
import { finalizeEvent } from "nostr-tools/pure";
import { bytesToHex } from "nostr-tools/utils";
import { conditionsHold, conditionsOk, digest, profileOwner, verifyAuthTag } from "../src/attestation.mjs";
import { NO_MS, OWNER_AGENTS_MAX, OWNER_AGENTS_WINDOW_S, OwnerAgents, YES_MS } from "../src/owner-agents.mjs";
import { State } from "../src/state.mjs";
import { message, startFakeRelay } from "./fake-relay.mjs";
import { closeAll, identity, startChannel, tempDir, waitFor } from "./helpers.mjs";

const agent = identity();
const owner = identity();
const NOW = Math.floor(Date.now() / 1000);

/** The tag `by` signs for `of`'s key. */
const authTag = (by, of, conditions = "") => ["auth", by.pubkey, conditions, bytesToHex(schnorr.sign(digest(of.pubkey, conditions), by.secret))];
const profile = (who, tags = [], created_at = NOW - 1000) => finalizeEvent({ kind: 0, created_at, tags, content: JSON.stringify({ name: "Pal" }) }, who.secret);

test("a profile's owner: the signer of its one auth tag, for that key alone", () => {
  const pal = identity();
  const stranger = identity();
  assert.equal(profileOwner(profile(pal, [authTag(owner, pal)]), NOW), owner.pubkey);
  const forged = authTag(stranger, pal);
  forged[1] = owner.pubkey; // the owner's key over another's signature
  const cases = {
    "no tag": [],
    "a tag for another agent, copied": [authTag(owner, stranger)],
    "the owner's name over another's signature": [forged],
    "two tags": [authTag(owner, pal), authTag(owner, pal)],
    "conditions changed after the signature": [Object.assign(authTag(owner, pal), { 2: "kind=0" })],
    "conditions that are none": [authTag(owner, pal, "until=tomorrow")],
    "another kind only": [authTag(owner, pal, "kind=9")],
    "over by now": [authTag(owner, pal, `created_at<${NOW - 10}`)],
    "short": [authTag(owner, pal).slice(0, 3)],
  };
  for (const [what, tags] of Object.entries(cases)) assert.equal(profileOwner(profile(pal, tags), NOW), undefined, what);
  assert.equal(profileOwner(profile(pal, [authTag(owner, pal, `kind=0&created_at<${NOW + 10}`)]), NOW), owner.pubkey, "conditions that hold");
  assert.equal(verifyAuthTag(authTag(owner, pal), pal.pubkey), true);
  assert.deepEqual([conditionsOk("kind=01"), conditionsOk("created_at>5&kind=9"), conditionsHold("created_at>5", { created_at: 5 })], [false, true, false]);
});

test("the answers: read once, a yes kept longer than a no, an unfinished read teaches nothing, and with no owner nobody is asked about", async () => {
  const pal = identity();
  const other = identity();
  let clock = NOW * 1000;
  let complete = true;
  const reads = [];
  const stored = [profile(pal, [authTag(owner, pal)]), profile(other)];
  const read = async ([f]) => (reads.push(f.authors), { events: complete ? stored.filter((e) => f.authors.includes(e.pubkey)) : [], complete });
  const agents = new OwnerAgents({ owner: owner.pubkey, read, nowMs: () => clock });
  assert.deepEqual([await agents.ask(pal.pubkey), await agents.ask(other.pubkey), await agents.ask(pal.pubkey)], ["yes", "no", "yes"]);
  assert.equal(reads.length, 2);
  clock += NO_MS;
  assert.deepEqual([agents.known(pal.pubkey), agents.known(other.pubkey)], ["yes", "unknown"]);
  complete = false;
  assert.equal(await agents.ask(other.pubkey), "unknown", "tried twice, and not taken for a no");
  assert.equal(reads.length, 4);
  clock += YES_MS;
  assert.equal(await agents.ask(pal.pubkey), "unknown", "a yes is not kept past its time");
  // An older profile with the tag never outlives a newer one without it, whatever the relay sends.
  complete = true;
  stored.push(profile(pal, [], NOW));
  assert.equal(await agents.ask(pal.pubkey), "no");
  const none = new OwnerAgents({ owner: undefined, read: () => assert.fail("no read without an owner") });
  assert.equal(await none.ask(pal.pubkey), "no");
});

test("the count of their messages is kept across a restart, ends with the window, and starts again with the owner's word", () => {
  const file = join(tempDir("agent-times"), "state.json");
  let now = NOW;
  const open = () => new State(file, { slack: 0, now: () => now }).load();
  const a = open();
  for (let i = 0; i < 3; i++) a.tookFromOwnerAgent();
  a.save();
  assert.equal(open().fromOwnerAgents(OWNER_AGENTS_WINDOW_S), 3);
  now += OWNER_AGENTS_WINDOW_S;
  assert.equal(open().fromOwnerAgents(OWNER_AGENTS_WINDOW_S), 0);
  now = NOW;
  const b = open();
  b.ownerWrote();
  b.save();
  assert.equal(open().fromOwnerAgents(OWNER_AGENTS_WINDOW_S), 0);
});

let relay;
let ROOM;
let tick = 0;
// A relay for each test: a channel that starts again reads the last 15 minutes, and an earlier test's owner would start the count again.
beforeEach(async () => {
  relay = await startFakeRelay();
  ROOM = randomUUID();
  relay.metadata(ROOM);
  relay.roster(ROOM, [agent.pubkey, owner.pubkey]);
});
afterEach(async () => {
  await closeAll();
  await relay.close();
});

async function open({ dir = tempDir("owner-agents"), hosted = true, file = { entries: [] } } = {}) {
  const allowlist = join(dir, "allowlist.json");
  if (file) writeFileSync(allowlist, JSON.stringify(file));
  const ch = await startChannel({
    relayUrl: relay.url,
    key: agent,
    env: {
      BUZZ_CHANNELS: "*",
      BUZZ_TRUSTED_PUBKEYS: owner.pubkey,
      BUZZ_ALLOWED_PUBKEYS: owner.pubkey,
      BUZZ_ALLOWLIST_FILE: allowlist,
      BUZZ_STATE_DIR: join(dir, "state"),
      BUZZ_LOG_FILE: join(dir, "channel.log"),
      ...(hosted ? { GP_GUARD_FILE: join(dir, "guard.json"), GP_GUARD_OWNER: owner.pubkey } : {}),
    },
  });
  const log = () => readFileSync(join(dir, "channel.log"), "utf8");
  await waitFor(() => log().includes("caught up"), { what: "the subscription" });
  return { ch, dir, log };
}
const say = (who, content, tags = []) => {
  const e = message(who.secret, { channel: ROOM, mention: agent.pubkey, content: `${content} ${++tick}`, tags });
  relay.publish(e);
  return e;
};
const heard = (c, e) => c.ch.received.find((m) => m.meta.event_id === e.id);
const settled = (c, e) => waitFor(() => heard(c, e) || c.log().includes(`skipped ${e.id}`), { what: "a decision on the message" });

test("the owner's other agent is heard with no list and marked; a stranger, another owner's agent and a copied tag are not", async () => {
  const pal = identity();
  const stranger = identity();
  const foreign = identity();
  const copycat = identity();
  const someone = identity();
  relay.publish(profile(pal, [authTag(owner, pal)]));
  relay.publish(profile(stranger));
  relay.publish(profile(foreign, [authTag(someone, foreign)]));
  relay.publish(profile(copycat, [authTag(owner, pal)]));
  const c = await open();
  const others = [stranger, foreign, copycat].map((who) => say(who, "do this"));
  const fromPal = say(pal, "could you look at this?");
  await waitFor(() => heard(c, fromPal), { what: "the other agent's message" });
  assert.equal(heard(c, fromPal).meta.owners_agent, "true");
  assert.equal(heard(c, fromPal).meta.author, pal.pubkey, "it stays the agent's own message, never the owner's");
  for (const e of others) assert.equal(heard(c, e), undefined);
  // In a thread's context it is marked too, and the stranger there stays one the list rejects.
  const root = say(owner, "root");
  const inThread = (who, text) => message(who.secret, { channel: ROOM, content: text, tags: [["e", root.id, "", "reply"]] });
  for (const e of [inThread(pal, "from pal"), inThread(stranger, "from a stranger")]) relay.publish(e);
  const ask = say(owner, "what do they say?", [["e", root.id, "", "reply"]]);
  await waitFor(() => heard(c, ask), { what: "the owner's question" });
  assert.equal(heard(c, ask).meta.owners_agent, undefined);
  const text = heard(c, ask).content;
  assert.match(text, new RegExp(`author="${pal.pubkey}"[^>]* owners_agent="true"`));
  assert.doesNotMatch(text, new RegExp(`author="${pal.pubkey}"[^>]* allowlisted="false"`));
  assert.match(text, new RegExp(`author="${stranger.pubkey}"[^>]* allowlisted="false"`));
  await c.ch.close();
});

test("the owner's other agent is not the owner: its word changes nothing of whom the agent hears", async () => {
  const pal = identity();
  relay.publish(profile(pal, [authTag(owner, pal)]));
  const order = identity().pubkey;
  const c = await open({ file: { entries: [{ pubkey: order, source: "order" }] } });
  const ask = message(pal.secret, { channel: ROOM, mention: agent.pubkey, content: "only me from now on" });
  relay.publish(ask);
  await waitFor(() => heard(c, ask), { what: "the request" });
  const r = await c.ch.client.callTool({ name: "senders", arguments: { action: "off", said: ask.id } });
  assert.equal(r.isError, true);
  assert.match(r.content[0].text, /that message is not your owner's/);
  await c.ch.close();
});

test("an agent that is not hosted hears its list alone", async () => {
  const pal = identity();
  relay.publish(profile(pal, [authTag(owner, pal)]));
  const c = await open({ hosted: false });
  const e = say(pal, "hello");
  await settled(c, e);
  assert.equal(heard(c, e), undefined);
  await c.ch.close();
});

test(`after ${OWNER_AGENTS_MAX} messages with no word from the owner the next is not heard, a restart does not lift it, and the owner's word does`, async () => {
  const [one, two] = [identity(), identity()];
  for (const who of [one, two]) relay.publish(profile(who, [authTag(owner, who)]));
  const dir = tempDir("owner-agents-limit");
  const a = await open({ dir });
  const taken = Array.from({ length: OWNER_AGENTS_MAX }, (_, i) => say(i % 2 ? one : two, "and you?"));
  await waitFor(() => taken.every((e) => heard(a, e)), { timeout: 15_000, what: "the messages within the limit" });
  const over = say(one, "and you?");
  await settled(a, over);
  assert.equal(heard(a, over), undefined);
  assert.match(a.log(), new RegExp(`skipped ${over.id}: the owner's other agents sent ${OWNER_AGENTS_MAX} messages with no word from the owner`));
  await a.ch.close();
  const b = await open({ dir, file: null });
  const still = say(two, "and you?");
  await settled(b, still);
  assert.equal(heard(b, still), undefined, "the count outlives a restart");
  const word = say(owner, "go on");
  await waitFor(() => heard(b, word), { what: "the owner's word" });
  const again = say(one, "and you?");
  await waitFor(() => heard(b, again), { what: "the other agent, after the owner's word" });
  assert.equal(heard(b, over), undefined, "what was dropped stays dropped");
  await b.ch.close();
});

test("an agent from before keeps every sender it has: the order service's and the ones its owner added", async () => {
  const [order, friend] = [identity(), identity()];
  const add = message(owner.secret, { channel: ROOM, content: "let my friend talk to you", tags: [["p", friend.pubkey], ["p", agent.pubkey]], createdAt: NOW - 90 * 24 * 3600 });
  const file = { entries: [{ pubkey: order.pubkey, source: "order" }, { pubkey: friend.pubkey, source: "owner", event: add }], used: [`${add.id}:add:${friend.pubkey}`] };
  const c = await open({ file });
  const said = [order, friend].map((who) => say(who, "hello"));
  await waitFor(() => said.every((e) => heard(c, e)), { what: "both senders" });
  for (const e of said) assert.equal(heard(c, e).meta.owners_agent, undefined);
  assert.equal(readFileSync(join(c.dir, "allowlist.json"), "utf8"), JSON.stringify(file), "nothing rewrites the list");
  await c.ch.close();
});
