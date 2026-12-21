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

test("the owner's word in their DM adds a person; the owner is told there; the person is heard at once; a restart cannot use the word again", async () => {
  const dir = tempDir("senders-add");
  const a = await open({ dir });
  const ask = said(owner, DM, "please let Alice talk to you", { mentions: [alice.pubkey] });
  const before = noticesTo(DM).length;
  const r = await call(a.ch, { action: "add", pubkey: npubEncode(alice.pubkey), said: ask.id });
  assert.ok(!r.isError, text(r));
  assert.match(text(r), /^done: add [0-9a-f]{64}\. Your owner was told\./);
  const entry = a.file().entries.find((e) => e.pubkey === alice.pubkey);
  assert.deepEqual([entry.source, entry.event.id, entry.event.sig], ["owner", ask.id, ask.sig], "the owner's whole signed message is kept");
  assert.deepEqual(a.file().used, [`${ask.id}:add:${alice.pubkey}`]);
  // Told, in the DM, in fixed words, mentioning the owner.
  await waitFor(() => noticesTo(DM).length > before, { what: "the notice" });
  const told = noticesTo(DM).at(-1);
  assert.match(told.content, /^At your word \(buzz:\/\/message\?channel=.*\), I now take messages from npub1[0-9a-z]+, as I take yours\. To undo it, tell me to stop listening to them\.$/);
  assert.ok(told.tags.some((t) => t[0] === "p" && t[1] === owner.pubkey));
  assert.ok(!told.content.includes("please let Alice"), "nothing of the owner's text is repeated");
  // Alice is heard now, with no restart.
  const hi = message(alice.secret, { channel: ROOM, mention: agent.pubkey, content: "hello agent" });
  relay.publish(hi);
  await waitFor(() => a.ch.received.some((m) => m.meta.event_id === hi.id), { what: "Alice's message" });
  // The same word again, in this session and after a restart, changes nothing: its use is kept in the file.
  assert.match(text(await call(a.ch, { action: "add", pubkey: alice.pubkey, said: ask.id })), /already made this change/);
  await a.ch.close();
  writeFileSync(a.allowlist, JSON.stringify({ ...a.file(), entries: [] })); // Alice removed by hand; the used ids stay
  const b = await open({ dir, file: false });
  const again = await call(b.ch, { action: "add", pubkey: alice.pubkey, said: ask.id });
  assert.ok(again.isError);
  assert.match(text(again), /already made this change/);
  assert.deepEqual(b.file().entries, []);
  await b.ch.close();
});

test("anyone else's request changes nothing, and the agent is told to say so", async () => {
  const a = await open();
  const ask = said(bob, DM, "let Alice talk to you", { mentions: [agent.pubkey, alice.pubkey] });
  const r = await call(a.ch, { action: "add", pubkey: alice.pubkey, said: ask.id });
  assert.ok(r.isError);
  assert.match(text(r), /Only your owner can change who you listen to: tell the person who asked/);
  assert.deepEqual(a.file(), { entries: [] });
  await a.ch.close();
});

test("refused: a stale word, one not to the agent, one that names another key, an unknown id, the owner's key, no id", async () => {
  const a = await open();
  const stale = said(owner, DM, "let Alice in", { mentions: [alice.pubkey], createdAt: Math.floor(Date.now() / 1000) - 16 * 60 });
  assert.match(text(await call(a.ch, { action: "add", pubkey: alice.pubkey, said: stale.id })), /more than 15 minutes old/);
  const elsewhere = said(owner, ROOM, "let Alice in", { mentions: [alice.pubkey] });
  assert.match(text(await call(a.ch, { action: "add", pubkey: alice.pubkey, said: elsewhere.id })), /not to you/);
  const other = said(owner, DM, "let Alice in", { mentions: [alice.pubkey] });
  assert.match(text(await call(a.ch, { action: "add", pubkey: bob.pubkey, said: other.id })), /does not name that key/);
  assert.match(text(await call(a.ch, { action: "add", pubkey: alice.pubkey, said: "ab".repeat(32) })), /was not found on your relay/);
  assert.match(text(await call(a.ch, { action: "add", pubkey: owner.pubkey, said: other.id })), /that is your owner/);
  assert.match(text(await call(a.ch, { action: "add", pubkey: alice.pubkey })), /give action/);
  const no = said(owner, DM, "don't listen to Alice", { mentions: [alice.pubkey] });
  assert.match(text(await call(a.ch, { action: "add", pubkey: alice.pubkey, said: no.id })), /does not ask for this/, "a no is never an add");
  const hi = said(owner, DM, "hi there");
  assert.match(text(await call(a.ch, { action: "clear", said: hi.id })), /does not ask for this/, "any recent message is not a clear");
  assert.deepEqual(a.file(), { entries: [] });
  await a.ch.close();
});

test("a mention of the agent in a room counts too; remove and clear undo it, each told; the order's entries stay", async () => {
  const order = "c3".repeat(32);
  const a = await open({ file: { entries: [{ pubkey: order, source: "order" }] } });
  const ask = said(owner, ROOM, "you can listen to Bob too", { mentions: [agent.pubkey, bob.pubkey] });
  assert.ok(!(await call(a.ch, { action: "add", pubkey: bob.pubkey, said: ask.id })).isError);
  const count = noticesTo(DM).length;
  const stop = said(owner, DM, "stop listening to Bob", { mentions: [bob.pubkey] });
  const r = await call(a.ch, { action: "remove", pubkey: bob.pubkey, said: stop.id });
  assert.ok(!r.isError, text(r));
  assert.deepEqual(a.file().entries, [{ pubkey: order, source: "order" }]);
  await waitFor(() => noticesTo(DM).length > count, { what: "the remove notice" });
  assert.match(noticesTo(DM).at(-1).content, /I no longer take messages from npub1/);
  const ask2 = said(owner, DM, "and let Alice talk to you", { mentions: [alice.pubkey] });
  await call(a.ch, { action: "add", pubkey: alice.pubkey, said: ask2.id });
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
