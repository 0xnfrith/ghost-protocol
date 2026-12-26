// The reminder tools end to end: the real channel as a child process, over MCP stdio, against the fake relay.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { finalizeEvent } from "nostr-tools/pure";
import { message, startFakeRelay } from "./fake-relay.mjs";
import { closeAll, identity, startChannel, tempDir, waitFor } from "./helpers.mjs";

let relay;
before(async () => {
  relay = await startFakeRelay();
});
after(async () => {
  await closeAll();
  await relay.close();
});

async function open({ hosted = true, name = "Rem" } = {}) {
  const [agent, owner, ann] = [identity(), identity(), identity()];
  const dir = tempDir("reminders");
  const DM = randomUUID();
  relay.metadata(DM, { type: "dm", members: [agent.pubkey, owner.pubkey] });
  relay.roster(DM, [agent.pubkey, owner.pubkey]);
  const profile = (who, n, createdAt) => relay.publish(finalizeEvent({ kind: 0, created_at: createdAt ?? Math.floor(Date.now() / 1000), tags: [], content: JSON.stringify({ display_name: n }) }, who.secret));
  profile(agent, name);
  profile(ann, "Ann");
  const start = () =>
    startChannel({
      relayUrl: relay.url,
      key: agent,
      env: {
        BUZZ_CHANNELS: "*", BUZZ_DM_MESSAGES: "all", BUZZ_TRUSTED_PUBKEYS: owner.pubkey, BUZZ_ALLOWED_PUBKEYS: owner.pubkey,
        BUZZ_STATE_DIR: join(dir, "state"), BUZZ_LOG_FILE: join(dir, "channel.log"),
        ...(hosted ? { GP_GUARD_FILE: join(dir, "guard.json"), GP_GUARD_OWNER: owner.npub } : {}),
      },
    });
  const ch = await start();
  const ask = (who = owner, { content = "remind me", channel = DM, mention, createdAt } = {}) => {
    const e = message(who.secret, { channel, content, mention, createdAt });
    relay.publish(e);
    return e.id;
  };
  const call = async (tool, args = {}, on = ch) => {
    const r = await on.client.callTool({ name: tool, arguments: args });
    return { text: r.content[0].text, refused: r.isError === true };
  };
  const kept = () => relay.stored().filter((e) => e.kind === 30620 && e.pubkey === agent.pubkey);
  return { agent, owner, ann, DM, ch, start, ask, call, kept, profile };
}
const monday = { what: "go through this list", repeat: "weekly", days: ["mon"], time: "09:00", zone: "Europe/Berlin" };

test("set, list and take off: the owner's words, day, hour and time zone back, kept on the relay in the room where the owner asked", async () => {
  const w = await open();
  const said = w.ask();
  const set = await w.call("set_reminder", { said, ...monday });
  assert.ok(!set.refused, set.text);
  assert.match(set.text, /^set, id [0-9a-f]{8}: "go through this list", every Monday at 09:00 \(Europe\/Berlin\)\. It comes first on Monday .* 09:00 \(Europe\/Berlin\)/);
  assert.equal(w.kept().length, 2, "a part for each of the zone's two offsets");
  for (const e of w.kept()) {
    assert.deepEqual(e.tags.find((t) => t[0] === "h"), ["h", w.DM]);
    assert.ok(e.content.includes("@Rem: reminder: go through this list") && e.content.includes(said));
  }
  const again = await w.call("set_reminder", { said, ...monday });
  assert.match(again.text, /set already/);
  assert.equal(w.kept().length, 2, "a call made twice sets one");
  const id = /id ([0-9a-f]{8})/.exec(set.text)[1];
  assert.match((await w.call("list_reminders")).text, new RegExp(`^1 of at most 20:\\n${id}: "go through this list", every Monday`));
  assert.match((await w.call("remove_reminder", { id })).text, /^off: "go through this list"/);
  assert.equal(w.kept().length, 0);
  assert.equal((await w.call("list_reminders")).text, "no reminders are set");
  assert.ok((await w.call("remove_reminder", { id })).refused);
  await w.ch.close();
});

test("only the owner's own message sets one, read from the relay by its id, and nothing is set without a time zone", async () => {
  const w = await open();
  for (const said of [w.ask(w.ann), "f".repeat(64), "no id", undefined]) {
    const r = await w.call("set_reminder", { said, ...monday });
    assert.ok(r.refused && /your owner's own message/.test(r.text), r.text);
  }
  // In a room the owner has to name the agent, and an old word of theirs is no request of now.
  const room = randomUUID();
  relay.metadata(room);
  relay.roster(room, [w.agent.pubkey, w.owner.pubkey, w.ann.pubkey]);
  assert.ok((await w.call("set_reminder", { said: w.ask(w.owner, { channel: room }), ...monday })).refused, "said to somebody else");
  const old = await w.call("set_reminder", { said: w.ask(w.owner, { createdAt: Math.floor(Date.now() / 1000) - 2 * 86_400 }), ...monday });
  assert.ok(old.refused && /older than a day/.test(old.text), old.text);
  const inRoom = await w.call("set_reminder", { said: w.ask(w.owner, { channel: room, mention: w.agent.pubkey }), ...monday, what: "in the room" });
  assert.ok(!inRoom.refused, inRoom.text);
  assert.ok(w.kept().every((e) => e.tags[1][1] === room));
  await w.call("remove_reminder", { id: /id ([0-9a-f]{8})/.exec(inRoom.text)[1] });
  const { zone: _, ...none } = monday;
  const r = await w.call("set_reminder", { said: w.ask(), ...none });
  assert.ok(r.refused && /Ask your owner/.test(r.text), r.text);
  assert.equal(w.kept().length, 0);
  await w.ch.close();
});

test("twenty at most and one hourly, also when they are asked for at once", async () => {
  const w = await open();
  const said = w.ask();
  const hourly = (what) => w.call("set_reminder", { said, what, repeat: "hourly", time: "00:05", zone: "UTC" });
  const two = await Promise.all([hourly("a"), hourly("b")]);
  assert.deepEqual(two.map((r) => r.refused), [false, true]);
  const many = await Promise.all(Array.from({ length: 21 }, (_x, i) => w.call("set_reminder", { said, what: `n ${i}`, in_minutes: 30 })));
  assert.equal(many.filter((r) => !r.refused).length, 19);
  assert.match(many.at(-1).text, /20 reminders already/);
  assert.equal(w.kept().length, 20);
  await w.ch.close();
});

test("on the owner's own computer it says why and sets nothing", async () => {
  const w = await open({ hosted: false });
  const r = await w.call("set_reminder", { said: w.ask(), ...monday });
  assert.ok(r.refused && /own computer/.test(r.text) && /promise nothing/.test(r.text));
  assert.equal(w.kept().length, 0);
  await w.ch.close();
});

test("a relay that refuses it, or keeps only a part, leaves nothing set and nothing said to be", async () => {
  const w = await open();
  const said = w.ask();
  const parts = new Set();
  relay.hooks.refuseEventsIf = (e) => (e.kind === 30620 && e.pubkey === w.agent.pubkey && parts.add(e.id).size > 1 ? "blocked: test" : null);
  try {
    const r = await w.call("set_reminder", { said, ...monday });
    assert.ok(r.refused && !/^set, id/.test(r.text), r.text);
    assert.equal(w.kept().length, 0, "the part that was taken is off again");
  } finally {
    relay.hooks.refuseEventsIf = null;
  }
  await w.ch.close();
});

test("a new name of the agent's: its reminders are written again under it at the next start, under the same ids", async () => {
  const w = await open();
  const said = w.ask();
  await w.call("set_reminder", { said, ...monday });
  const before = w.kept().map((e) => e.tags[0][1]).sort();
  await w.ch.close();
  w.profile(w.agent, "Remy", Math.floor(Date.now() / 1000) + 5);
  const ch = await w.start();
  await waitFor(() => w.kept().some((e) => e.content.includes("@Remy: reminder")), { what: "the reminder under the new name" });
  assert.match((await w.call("list_reminders", {}, ch)).text, /^1 of at most 20/);
  assert.deepEqual([...new Set(w.kept().map((e) => e.tags[0][1]))].sort(), before);
  await ch.close();
});

/** While `work` runs the relay takes the agent's first definition and nothing after it, no deletion either: what a connection that drops there leaves. */
async function cutAfterOne(w, work) {
  let taken = null;
  let refusals = 0;
  relay.hooks.refuseEventsIf = (e) => {
    if (e.pubkey !== w.agent.pubkey || (e.kind !== 30620 && e.kind !== 5)) return null;
    if (e.kind === 30620) taken ??= e.id;
    if (e.id === taken) return null;
    refusals += 1;
    return "blocked: test";
  };
  try {
    return await work(() => refusals > 0);
  } finally {
    relay.hooks.refuseEventsIf = null;
  }
}

test("one that was set only halfway is not called set: the list says so, a second try sets it whole, and the next start takes the rest off", async () => {
  const w = await open();
  const said = w.ask();
  // The look after the login is over first, or it would take the half one off before it is listed.
  await waitFor(() => relay.stats.reqs.some((r) => r.filters.some((f) => f.kinds?.includes(30620) && f.authors?.includes(w.agent.pubkey))), { what: "the look after the login" });
  const half = () => cutAfterOne(w, () => w.call("set_reminder", { said, ...monday }));
  const r = await half();
  assert.ok(r.refused && /not certain/.test(r.text), r.text);
  assert.equal(w.kept().length, 1, "one part of two is left");
  assert.match((await w.call("list_reminders")).text, /^0 of at most 20:\n.*NOT SET/);
  const again = await w.call("set_reminder", { said, ...monday });
  assert.match(again.text, /^set, id /);
  assert.equal(w.kept().length, 2, "whole, and the half one is gone");
  assert.match((await w.call("list_reminders")).text, /^1 of at most 20:\n(?!.*NOT SET)/);
  await w.call("remove_reminder", { id: /id ([0-9a-f]{8})/.exec(again.text)[1] });
  await half();
  assert.equal(w.kept().length, 1);
  await w.ch.close();
  const ch = await w.start();
  await waitFor(() => w.kept().length === 0, { what: "the rest of the half one taken off" });
  await ch.close();
});

test("a new name written only halfway is written again, by the next start or by the same call made again", async () => {
  const w = await open();
  const said = w.ask();
  await w.call("set_reminder", { said, ...monday });
  await w.ch.close();
  const named = (n) => w.kept().filter((e) => e.content.includes(`@${n}: reminder`)).length;
  const halfway = async (name, later) => {
    w.profile(w.agent, name, Math.floor(Date.now() / 1000) + later);
    const ch = await cutAfterOne(w, async (stopped) => {
      const c = await w.start();
      await waitFor(() => named(name) === 1 && stopped(), { what: `one part under ${name}, and the next refused` });
      return c;
    });
    assert.deepEqual([w.kept().length, named(name)], [2, 1]);
    return ch;
  };
  let ch = await halfway("Remy", 5);
  await ch.close();
  ch = await w.start();
  await waitFor(() => named("Remy") === 2, { what: "both parts under Remy" });
  await ch.close();
  ch = await halfway("Remus", 10);
  assert.match((await w.call("list_reminders", {}, ch)).text, /^1 of at most 20:\n.*only a part of it has your new name/);
  assert.match((await w.call("set_reminder", { said, ...monday }, ch)).text, /set already/);
  assert.deepEqual([w.kept().length, named("Remus")], [2, 2]);
  assert.equal(new Set(w.kept().map((e) => /cron: (.*)/.exec(e.content)[1])).size, 2, "a part for each offset still");
  await ch.close();
});

test("the list says in which room each was set, the owner's direct message or another", async () => {
  const w = await open();
  const room = randomUUID();
  relay.metadata(room);
  relay.roster(room, [w.agent.pubkey, w.owner.pubkey, w.ann.pubkey]);
  await w.call("set_reminder", { said: w.ask(), ...monday, what: "a private thing" });
  const said = w.ask(w.owner, { channel: room, mention: w.agent.pubkey });
  await w.call("set_reminder", { said, ...monday, what: "a shared thing" });
  const lines = (await w.call("list_reminders")).text.split("\n");
  assert.ok(lines.find((l) => l.includes("a private thing")).includes(`set in your owner's direct message (channel_id ${w.DM})`));
  assert.ok(lines.find((l) => l.includes("a shared thing")).includes(`set in the room with channel_id ${room}`));
  assert.match((await w.call("set_reminder", { said, ...monday, what: "a shared thing" })).text, new RegExp(`set already.*${room}`));
  await w.ch.close();
});
