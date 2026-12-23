// The `senders` tool end to end: the real launcher and channel as a child process, over MCP stdio, against the fake relay, as a hosted
// agent runs it (GP_GUARD_OWNER and an allowlist file). The checks one by one are in senders-unit.test.mjs.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { npubEncode } from "nostr-tools/nip19";
import { message, startFakeRelay } from "./fake-relay.mjs";
import { closeAll, identity, startChannel, tempDir, waitFor } from "./helpers.mjs";

const agent = identity();
const owner = identity();
const alice = identity();
const bob = identity();
let relay;
let DM;
let ROOM;
before(async () => {
  relay = await startFakeRelay();
  DM = randomUUID();
  ROOM = randomUUID();
  relay.metadata(DM, { type: "dm", members: [agent.pubkey, owner.pubkey] });
  relay.roster(DM, [agent.pubkey, owner.pubkey]);
  relay.metadata(ROOM);
  relay.roster(ROOM, [agent.pubkey, owner.pubkey, alice.pubkey, bob.pubkey]);
});
after(async () => {
  await closeAll();
  await relay.close();
});

/** A hosted agent's channel, with its allowlist file (empty, as setup makes it, unless given). */
async function open({ dir = tempDir("senders"), hosted = true, noOwner = false, file } = {}) {
  const allowlist = join(dir, "allowlist.json");
  if (file !== false) writeFileSync(allowlist, JSON.stringify(file ?? { entries: [] }));
  const ch = await startChannel({
    relayUrl: relay.url,
    key: agent,
    env: {
      BUZZ_CHANNELS: "*",
      BUZZ_DM_MESSAGES: "all",
      BUZZ_TRUSTED_PUBKEYS: owner.pubkey,
      BUZZ_ALLOWED_PUBKEYS: owner.pubkey,
      BUZZ_ALLOWLIST_FILE: allowlist,
      BUZZ_STATE_DIR: join(dir, "state"),
      BUZZ_LOG_FILE: join(dir, "channel.log"),
      BUZZ_ROOMS_REFRESH_MS: "300",
      ...(hosted ? { GP_GUARD_FILE: join(dir, "guard.json"), ...(noOwner ? {} : { GP_GUARD_OWNER: owner.npub }) } : {}),
    },
  });
  await waitFor(() => readFileSync(join(dir, "channel.log"), "utf8").includes("rooms: "), { what: "the rooms" });
  return { ch, dir, allowlist, file: () => JSON.parse(readFileSync(allowlist, "utf8")) };
}

const call = (ch, args) => ch.client.callTool({ name: "senders", arguments: args });
const text = (r) => r.content.map((c) => c.text).join("\n");
const said = (who, channel, content, { mentions = [], createdAt } = {}) => {
  const e = message(who.secret, { channel, content, createdAt, tags: mentions.map((p) => ["p", p]) });
  relay.publish(e);
  return e;
};
const noticesTo = (channel) => relay.stored().filter((e) => e.kind === 9 && e.pubkey === agent.pubkey && e.tags.some((t) => t[0] === "h" && t[1] === channel));

test("listed only on a hosted agent with an allowlist file", async () => {
  const hosted = await open();
  assert.ok((await hosted.ch.client.listTools()).tools.some((t) => t.name === "senders"));
  await hosted.ch.close();
  const local = await open({ hosted: false });
  assert.ok(!(await local.ch.client.listTools()).tools.some((t) => t.name === "senders"));
  await local.ch.close();
});

/** The list as an owner left it while the tool took adds: each of `people` with the owner's signed message that added them. */
function addedBefore(...people) {
  const file = { entries: [], used: [] };
  for (const p of people) {
    const event = message(owner.secret, { channel: DM, content: "let them talk to you", tags: [["p", p.pubkey], ["p", agent.pubkey]], createdAt: Math.floor(Date.now() / 1000) - 86_400 });
    file.entries.push({ pubkey: p.pubkey, source: "owner", event });
    file.used.push(`${event.id}:add:${p.pubkey}`);
  }
  return file;
}

test("nobody can be added, by the owner's own word either: one plain sentence, the list as it was, and nothing posted", async () => {
  const a = await open({ file: addedBefore(bob) });
  const before = a.file();
  const count = noticesTo(DM).length;
  const ask = said(owner, DM, "please let Alice talk to you", { mentions: [alice.pubkey] });
  for (const args of [{ action: "add", pubkey: npubEncode(alice.pubkey), said: ask.id }, { action: "add" }]) {
    const r = await call(a.ch, args);
    assert.ok(r.isError);
    assert.equal(
      text(r),
      "refused, nothing changed: nobody can be added to the people you take messages from: they are your owner, your owner's own agents, and anyone who is on the list already",
    );
  }
  assert.deepEqual(a.file(), before);
  assert.equal(noticesTo(DM).length, count);
  const hi = message(alice.secret, { channel: ROOM, mention: agent.pubkey, content: "hello agent" });
  const fromBob = message(bob.secret, { channel: ROOM, mention: agent.pubkey, content: "hello again" });
  for (const e of [hi, fromBob]) relay.publish(e);
  await waitFor(() => a.ch.received.some((m) => m.meta.event_id === fromBob.id), { what: "Bob, who was added before" });
  assert.ok(!a.ch.received.some((m) => m.meta.event_id === hi.id));
  await a.ch.close();
});

test("the owner's word takes off a person they added before: told in the DM in fixed words, not heard from then on, and the word is used once", async () => {
  const dir = tempDir("senders-remove");
  const a = await open({ dir, file: addedBefore(alice) });
  const before = noticesTo(DM).length;
  const stop = said(owner, DM, "please stop listening to Alice", { mentions: [alice.pubkey] });
  const r = await call(a.ch, { action: "remove", pubkey: npubEncode(alice.pubkey), said: stop.id });
  assert.ok(!r.isError, text(r));
  assert.match(text(r), /^done: remove [0-9a-f]{64}\. Your owner was told\.\nnobody besides your owner and your owner's own agents$/);
  assert.deepEqual(a.file().entries, []);
  await waitFor(() => noticesTo(DM).length > before, { what: "the notice" });
  const told = noticesTo(DM).at(-1);
  assert.match(told.content, /^At your word \(buzz:\/\/message\?channel=.*\), I no longer take messages from npub1[0-9a-z]+, unless it is one of your own agents\.$/);
  assert.ok(told.tags.some((t) => t[0] === "p" && t[1] === owner.pubkey));
  assert.ok(!told.content.includes("please stop"), "nothing of the owner's text is repeated");
  const hi = message(alice.secret, { channel: ROOM, mention: agent.pubkey, content: "am I still heard?" });
  const after = message(owner.secret, { channel: ROOM, mention: agent.pubkey, content: "still there?" });
  for (const e of [hi, after]) relay.publish(e);
  await waitFor(() => a.ch.received.some((m) => m.meta.event_id === after.id), { what: "the owner's message" });
  assert.ok(!a.ch.received.some((m) => m.meta.event_id === hi.id));
  await a.ch.close();
  // The old add copied back in does not count again, and the word is spent after a restart too.
  const b = await open({ dir, file: { ...addedBefore(alice), ...a.file(), entries: addedBefore(alice).entries } });
  assert.match(text(await call(b.ch, { action: "remove", pubkey: alice.pubkey, said: stop.id })), /already made this change/);
  await b.ch.close();
});

test("anyone else's request changes nothing, and the agent is told to say so", async () => {
  const a = await open({ file: addedBefore(alice) });
  const before = a.file();
  const ask = said(bob, DM, "stop listening to Alice", { mentions: [agent.pubkey, alice.pubkey] });
  const r = await call(a.ch, { action: "remove", pubkey: alice.pubkey, said: ask.id });
  assert.ok(r.isError);
  assert.match(text(r), /Only your owner can change who you listen to: tell the person who asked/);
  assert.deepEqual(a.file(), before);
  await a.ch.close();
});

test("refused: a stale word, one not to the agent, one that names another key, an unknown id, the owner's key, no id", async () => {
  const a = await open({ file: addedBefore(alice, bob) });
  const before = a.file();
  const stale = said(owner, DM, "stop listening to Alice", { mentions: [alice.pubkey], createdAt: Math.floor(Date.now() / 1000) - 16 * 60 });
  assert.match(text(await call(a.ch, { action: "remove", pubkey: alice.pubkey, said: stale.id })), /more than 15 minutes old/);
  const elsewhere = said(owner, ROOM, "stop listening to Alice", { mentions: [alice.pubkey] });
  assert.match(text(await call(a.ch, { action: "remove", pubkey: alice.pubkey, said: elsewhere.id })), /not to you/);
  const other = said(owner, DM, "stop listening to Alice", { mentions: [alice.pubkey] });
  assert.match(text(await call(a.ch, { action: "remove", pubkey: bob.pubkey, said: other.id })), /does not name that key/);
  assert.match(text(await call(a.ch, { action: "remove", pubkey: alice.pubkey, said: "ab".repeat(32) })), /was not found on your relay/);
  assert.match(text(await call(a.ch, { action: "remove", pubkey: owner.pubkey, said: other.id })), /that is your owner/);
  assert.match(text(await call(a.ch, { action: "remove", pubkey: alice.pubkey })), /give action/);
  const no = said(owner, DM, "do listen to Alice", { mentions: [alice.pubkey] });
  assert.match(text(await call(a.ch, { action: "remove", pubkey: alice.pubkey, said: no.id })), /does not ask for this/, "a yes is never a remove");
  const hi = said(owner, DM, "hi there");
  assert.match(text(await call(a.ch, { action: "clear", said: hi.id })), /does not ask for this/, "any recent message is not a clear");
  assert.deepEqual(a.file(), before);
  await a.ch.close();
});

test("a mention of the agent in a room counts too; remove and clear, each told; the order's entries stay", async () => {
  const order = "c3".repeat(32);
  const added = addedBefore(alice, bob);
  const a = await open({ file: { ...added, entries: [{ pubkey: order, source: "order" }, ...added.entries] } });
  const count = noticesTo(DM).length;
  const stop = said(owner, ROOM, "stop listening to Bob", { mentions: [agent.pubkey, bob.pubkey] });
  const r = await call(a.ch, { action: "remove", pubkey: bob.pubkey, said: stop.id });
  assert.ok(!r.isError, text(r));
  assert.deepEqual(a.file().entries.map((e) => e.pubkey), [order, alice.pubkey]);
  await waitFor(() => noticesTo(DM).length > count, { what: "the remove notice" });
  assert.match(noticesTo(DM).at(-1).content, /I no longer take messages from npub1/);
  const only = said(owner, DM, "only me from now on");
  assert.ok(!(await call(a.ch, { action: "clear", said: only.id })).isError);
  assert.deepEqual(a.file().entries, [{ pubkey: order, source: "order" }]);
  assert.match(text(await call(a.ch, { action: "remove", pubkey: order, said: said(owner, DM, "remove them", { mentions: [order] }).id })), /order service lists that sender/);
  assert.match(text(await call(a.ch, { action: "list" })), new RegExp(`^${order} \\(order service\\)$`));
  await a.ch.close();
});

test("a hand-written entry, or one the agent forged, is not heard on a hosted agent", async () => {
  const forged = { ...message(bob.secret, { channel: DM, content: "x", tags: [["p", bob.pubkey]] }), pubkey: owner.pubkey };
  const a = await open({ file: { entries: [{ pubkey: bob.pubkey, source: "local" }, { pubkey: alice.pubkey, source: "owner", event: forged }] } });
  const fromBob = message(bob.secret, { channel: ROOM, mention: agent.pubkey, content: "hi from bob" });
  const fromAlice = message(alice.secret, { channel: ROOM, mention: agent.pubkey, content: "hi from alice" });
  const fromOwner = message(owner.secret, { channel: ROOM, mention: agent.pubkey, content: "hi from the owner" });
  for (const e of [fromBob, fromAlice, fromOwner]) relay.publish(e);
  await waitFor(() => a.ch.received.some((m) => m.meta.event_id === fromOwner.id), { what: "the owner's message" });
  assert.deepEqual(a.ch.received.map((m) => m.meta.event_id).filter((id) => id === fromBob.id || id === fromAlice.id), []);
  assert.match(readFileSync(join(a.dir, "channel.log"), "utf8"), /2 entries not counted/);
  await a.ch.close();
});

test("a hosted agent whose owner's key is not known fails closed: the tool refuses and says why, and only the order service's senders are heard", async () => {
  const add = message(owner.secret, { channel: DM, content: "let Alice in", tags: [["p", alice.pubkey], ["p", agent.pubkey]] });
  const order = identity();
  const a = await open({
    noOwner: true,
    file: { entries: [{ pubkey: order.pubkey, source: "order" }, { pubkey: alice.pubkey, source: "owner", event: add }], used: [`${add.id}:add:${alice.pubkey}`] },
  });
  assert.ok((await a.ch.client.listTools()).tools.some((t) => t.name === "senders"), "listed, so that it can say why");
  const r = await call(a.ch, { action: "list" });
  assert.ok(r.isError);
  assert.match(text(r), /does not know your owner's key/);
  const fromAlice = message(alice.secret, { channel: ROOM, mention: agent.pubkey, content: "hi from alice" });
  const fromOrder = message(order.secret, { channel: ROOM, mention: agent.pubkey, content: "hi from the order's sender" });
  for (const e of [fromAlice, fromOrder]) relay.publish(e);
  await waitFor(() => a.ch.received.some((m) => m.meta.event_id === fromOrder.id), { what: "the order's sender" });
  assert.ok(!a.ch.received.some((m) => m.meta.event_id === fromAlice.id), "an owner entry is not heard with no owner known");
  assert.match(readFileSync(join(a.dir, "channel.log"), "utf8"), /no owner key known/);
  await a.ch.close();
});
