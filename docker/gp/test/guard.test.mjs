// gp guard (guard.mjs): the owner's `/allow` from Buzz decides which Buzz tools that delete something a hosted agent may use. The watch runs on a virtual clock against fakes of the relay's tools, with real
// signatures: what the owner signed is kept and answered, and what is edited, signed by another key, older than what is kept, or dated ahead of the clock changes nothing.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, readFileSync, writeFileSync, mkdirSync, readdirSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { finalizeEvent, generateSecretKey, getPublicKey } from "nostr-tools/pure";

const data = mkdtempSync(join(tmpdir(), "gp-guard-"));
process.env.GP_DATA = data;
const { L } = await import("../layout.mjs");
const { watch, guardTools, guard, AHEAD_S, PAGE } = await import("../guard.mjs");
const DM = "chan-1";
const { adapter } = await import("../paths.mjs");
const { allowedTools, DESTRUCTIVE } = await import(adapter("src/owner-guard.mjs"));
const { readJson, writeJson } = await import("../files.mjs");
test.after(() => rmSync(data, { recursive: true, force: true }));

const T0 = 1_800_000_000_000;
const keys = { owner: generateSecretKey(), sender: generateSecretKey(), stranger: generateSecretKey() };
const pub = Object.fromEntries(Object.entries(keys).map(([k, v]) => [k, getPublicKey(v)]));
const OWNER = pub.owner;
/** An event as a relay sends it: the JSON of it, with none of the marks nostr-tools keeps on an event it made. */
const plain = (event) => JSON.parse(JSON.stringify(event));
const sign = (content, { by = "owner", at = T0, tags = [["h", "chan-1"]], kind = 9 } = {}) => plain(finalizeEvent({ kind, created_at: Math.floor(at / 1000), content, tags }, keys[by]));
const reset = () => readdirSync(data).forEach((f) => rmSync(join(data, f), { recursive: true, force: true }));
const kept = () => readJson(L.guard).event;
const allowedNow = () => [...allowedTools(L.guard, OWNER)].sort();

function harness({ store } = {}) {
  const h = { t: T0, ticks: 0, inbox: [], posts: [], sinceCalls: [], plan: [], logs: [], store: store ?? { saved: {}, load() { return this.saved; }, save(v) { this.saved = JSON.parse(JSON.stringify(v)); } } };
  /** Puts a signed message in the relay's inbox, dated now (or `at`). */
  h.say = (content, over = {}) => {
    const m = sign(content, { at: h.t, ...over });
    h.inbox.push(m);
    return m;
  };
  h.at = (ms, fn) => h.plan.push({ when: T0 + ms, fn });
  h.tools = {
    since: async (authors, seconds) => (h.sinceCalls.push([authors, seconds]), h.inbox.filter((m) => m.created_at >= seconds && authors.includes(m.pubkey)).map(plain)),
    post: async (m, text) => h.posts.push([m.id, text]),
  };
  h.sleep = async (ms) => {
    h.t += ms;
    if (++h.ticks > 200) throw new Error("the watch did not end");
    for (const p of h.plan.filter((x) => x.when <= h.t && !x.ran)) {
      p.ran = true;
      p.fn();
    }
    if (h.plan.every((x) => x.ran)) h.allRanAt ??= h.ticks;
    if (h.allRanAt !== undefined && h.ticks >= h.allRanAt + 3) throw Object.assign(new Error("end"), { end: true });
  };
  h.run = async (extra = {}) => {
    try {
      await watch({ tools: h.tools, owner: OWNER, channel: DM, store: h.store, now: () => h.t, sleep: h.sleep, log: (l) => h.logs.push(l), ...extra });
    } catch (err) {
      if (!err.end) throw err;
    }
  };
  return h;
}

test("the owner's `/allow delete` is kept as it came, in a file only the agent can read, and answered with the list", async () => {
  reset();
  const h = harness();
  h.at(5_000, () => h.say("/allow delete"));
  await h.run();
  assert.deepEqual(allowedNow(), ["delete"]);
  assert.equal(kept().pubkey, OWNER);
  assert.equal(kept().content, "/allow delete");
  assert.equal(statSync(L.guard).mode & 0o777, 0o600);
  assert.equal(h.posts.length, 1);
  assert.match(h.posts[0][1], /^You've allowed me to use: `delete`\. Every other delete, archive, leave or remove is still refused\./);
  assert.equal(h.posts[0][0], kept().id, "the answer is to the message that was kept");
});

test("a sender the owner allowed, or a stranger, changes nothing and is not answered, though a relay gave their `/allow`: the owner's key is held here too", async () => {
  reset();
  const h = harness();
  h.tools.since = async (authors) => (h.sinceCalls.push([authors]), h.inbox.map(plain));
  h.at(5_000, () => h.say("/allow all", { by: "sender" }));
  h.at(6_000, () => h.say("/allow all", { by: "stranger" }));
  await h.run();
  assert.deepEqual(allowedNow(), []);
  assert.equal(readJson(L.guard).event, undefined, "nothing was kept");
  assert.deepEqual(h.posts, []);
  assert.deepEqual(h.sinceCalls[0][0], [OWNER], "only the owner's messages are asked for");
});

test("only the owner's direct message counts: the same words in a room, though a relay gave them, change nothing and are not answered", async () => {
  reset();
  const h = harness();
  h.tools.since = async () => h.inbox.map(plain);
  h.at(5_000, () => h.say("/allow all", { tags: [["h", "room-2"]] }));
  h.at(6_000, () => h.say("/allow all", { tags: [] }));
  h.at(7_000, () => h.say("/allow delete"));
  await h.run();
  assert.deepEqual(allowedNow(), ["delete"], "the one in the direct message");
  assert.equal(h.posts.length, 1);
});

test("words that name no tool change nothing, and `/allow` alone shows the list; `/allow none` closes it", async () => {
  reset();
  const h = harness();
  h.at(5_000, () => h.say("/allow repo delete"));
  h.at(10_000, () => h.say("/allow frobnicate"));
  h.at(15_000, () => h.say("/allow"));
  h.at(20_000, () => h.say("/allow none"));
  await h.run();
  assert.equal(h.posts.length, 4);
  assert.match(h.posts[0][1], /`repo`, `delete`|`delete`, `repo`/);
  assert.match(h.posts[1][1], /I didn't change anything: .* I didn't recognise `frobnicate`\./);
  assert.match(h.posts[1][1], /You've allowed me to use: `repo`, `delete`/, "what still holds");
  assert.match(h.posts[2][1], /^You've allowed me to use: /);
  assert.match(h.posts[3][1], /^I can't delete, archive, leave or remove anything in Buzz/);
  assert.deepEqual(allowedNow(), []);
  assert.equal(kept().content, "/allow none", "the none is what is kept: an older all cannot come back over it");
});

test("a sentence is not a list: `/allow nothing at all` and `/allow delete but never channel_delete` change nothing, and the answer names the words", async () => {
  reset();
  const h = harness();
  h.at(5_000, () => h.say("/allow delete"));
  h.at(10_000, () => h.say("/allow nothing at all"));
  h.at(15_000, () => h.say("/allow only repo, not all of them"));
  h.at(20_000, () => h.say("/allow delete but never channel_delete"));
  await h.run();
  assert.deepEqual(allowedNow(), ["delete"], "none of the three was taken");
  assert.equal(kept().content, "/allow delete");
  assert.equal(h.posts.length, 4);
  assert.match(h.posts[1][1], /I didn't recognise `nothing`, `at`, `all`\./);
  assert.match(h.posts[2][1], /I didn't recognise `only`, `not`, `all`, `of`, `them`\./);
  assert.match(h.posts[3][1], /I didn't recognise `but`, `never`\./);
  for (const p of h.posts.slice(1)) assert.match(p[1], /^You've allowed me to use: `delete`\./);
});

test("an older message never replaces a newer one: a catch-up of an earlier `/allow` after a later one", async () => {
  reset();
  const h = harness();
  const early = sign("/allow all", { at: T0 + 1_000 });
  h.at(5_000, () => h.say("/allow none"));
  h.at(10_000, () => h.inbox.push(early));
  await h.run();
  assert.deepEqual(allowedNow(), []);
  assert.equal(kept().content, "/allow none");
  assert.equal(h.posts.length, 2);
  assert.match(h.posts[1][1], /^I can't delete/, "the answer says what still holds");
});

test("a message dated ahead of the clock is not taken, and does not hold back the owner's next word, whoever dated it", async () => {
  reset();
  const h = harness();
  h.at(5_000, () => h.say("/allow all", { at: h.t + (AHEAD_S + 60) * 1000 }));
  h.at(10_000, () => h.say("/allow delete"));
  await h.run();
  assert.deepEqual(allowedNow(), ["delete"], "the real word counts");
  assert.ok(h.logs.some((l) => /dated ahead/.test(l)));
  assert.equal(h.posts.length, 2);
  assert.match(h.posts[0][1], /^I did not take that `\/allow`: it is dated 6 minutes ahead of my clock, .*clock.*send it again\.$/, "and the owner is told why");
  // A file the agent wrote, with an event of its own key dated far ahead, holds nothing back either.
  reset();
  writeJson(L.guard, { event: sign("/allow all", { by: "stranger", at: T0 + 10 * 365 * 86_400_000 }) });
  const g = harness();
  g.at(5_000, () => g.say("/allow repo"));
  await g.run();
  assert.deepEqual(allowedNow(), ["repo"]);
});

test("an event whose signature does not check is not acted on, though the tools gave it", async () => {
  reset();
  const h = harness();
  h.tools.since = async () => h.inbox.map(plain);
  const good = sign("/allow delete", { at: T0 + 5_000 });
  h.at(5_000, () => h.inbox.push({ ...good, content: "/allow all" }));
  h.at(6_000, () => h.inbox.push({ ...sign("/allow all", { at: T0 + 6_000 }), sig: "0".repeat(128) }));
  h.at(7_000, () => h.inbox.push({ pubkey: OWNER, kind: 9, content: "/allow all", created_at: Math.floor(T0 / 1000) + 7, tags: [["h", "chan-1"]], id: "0".repeat(64), sig: "0".repeat(128) }));
  await h.run();
  assert.deepEqual(allowedNow(), []);
  assert.deepEqual(h.posts, []);
});

test("another kind of event, and a message that is not an `/allow`, change nothing and are not answered", async () => {
  reset();
  const h = harness();
  h.at(5_000, () => h.say("/allow all", { kind: 7 }));
  h.at(6_000, () => h.say("please /allow delete"));
  h.at(7_000, () => h.say("/allowed delete"));
  h.at(8_000, () => h.say("hello"));
  await h.run();
  assert.deepEqual(allowedNow(), []);
  assert.deepEqual(h.posts, []);
});

test("a restart answers nothing twice, and a message from before the watch began is not taken", async () => {
  reset();
  const h = harness();
  h.say("/allow all"); // said before the watch: it began a moment later
  h.t += 120_000;
  h.at(10_000, () => h.say("/allow delete"));
  await h.run();
  assert.deepEqual(allowedNow(), ["delete"], "the old one was not taken");
  assert.equal(h.posts.length, 1);
  const again = harness({ store: h.store });
  again.inbox = h.inbox;
  again.t = h.t;
  await again.run();
  assert.equal(again.posts.length, 0, "the message is handled once");
  assert.deepEqual(allowedNow(), ["delete"]);
});

test("several messages in one look are taken in the order they were sent", async () => {
  reset();
  const h = harness();
  h.at(5_000, () => {
    h.inbox.push(sign("/allow none", { at: h.t + 2_000 }), sign("/allow repo", { at: h.t + 1_000 }), sign("/allow all", { at: h.t }));
  });
  await h.run();
  assert.deepEqual(allowedNow(), [], "the newest, whatever order the relay gave them in");
  assert.equal(h.posts.length, 3);
  assert.match(h.posts[0][1], /^You've allowed me to use every tool/, "the first sent is answered first");
  assert.match(h.posts[1][1], /^You've allowed me to use: `repo`\./);
  assert.match(h.posts[2][1], /^I can't delete/);
});

test("a look that fails is told once and tried again; an answer that is not posted does not undo what was kept", async () => {
  reset();
  const h = harness();
  let calls = 0;
  const since = h.tools.since;
  h.tools.since = async (...a) => {
    if (++calls <= 3) throw new Error("the relay does not answer");
    return since(...a);
  };
  h.tools.post = async () => {
    throw new Error("the relay took no post");
  };
  h.at(30_000, () => h.say("/allow delete"));
  await h.run();
  assert.equal(h.logs.filter((l) => l === "the relay does not answer").length, 1);
  assert.deepEqual(allowedNow(), ["delete"]);
  assert.ok(h.logs.some((l) => /the answer was not posted: the relay took no post/.test(l)));
});

test("the answer goes into the thread of the message it answers, as the agent's own replies do", async () => {
  const published = [];
  class FakeClient {
    constructor() {
      this.events = [];
    }
    async open() {
      return this;
    }
    async query() {
      return FakeClient.events;
    }
    async publish(t) {
      published.push(t);
    }
    close() {}
  }
  const tools = guardTools({ url: "wss://relay.invalid", signer: {}, authTag: null, Client: FakeClient });
  const top = sign("/allow", { tags: [["h", "chan-1"]] });
  const inThread = sign("/allow", { tags: [["h", "chan-1"], ["e", "r".repeat(64), "", "root"], ["e", "p".repeat(64), "", "reply"]] });
  const replyOnly = sign("/allow", { tags: [["h", "chan-1"], ["e", "p".repeat(64), "", "reply"]] });
  await tools.post(top, "one");
  await tools.post(inThread, "two");
  await tools.post(replyOnly, "three");
  await tools.post({ ...top, tags: [] }, "no channel");
  assert.equal(published.length, 3, "a message with no channel gets no answer");
  assert.deepEqual(published.map((p) => p.tags.find((t) => t[0] === "e")), [["e", top.id, "", "reply"], ["e", "r".repeat(64), "", "reply"], ["e", "p".repeat(64), "", "reply"]]);
  for (const [i, p] of published.entries()) {
    assert.equal(p.kind, 9);
    assert.deepEqual(p.tags.find((t) => t[0] === "h"), ["h", "chan-1"]);
    assert.deepEqual(p.tags.find((t) => t[0] === "p"), ["p", [top, inThread, replyOnly][i].pubkey]);
    assert.ok(p.tags.some((t) => t[0] === "ms" && /^\d{1,3}$/.test(t[1])));
  }
  assert.deepEqual(published.map((p) => p.content), ["one", "two", "three"]);
});

test("what a relay answers is believed only when it checks: the tools keep the events whose signature holds", async () => {
  const good = sign("/allow delete");
  const bad = [{ ...good, content: "/allow all" }, { ...good, sig: "1".repeat(128) }, { ...good, pubkey: pub.stranger }, null, "text", 7, {}];
  class FakeClient {
    async open() {
      return this;
    }
    async query() {
      return [...bad, good];
    }
    close() {}
  }
  const tools = guardTools({ url: "wss://relay.invalid", signer: {}, authTag: null, channel: DM, Client: FakeClient });
  assert.deepEqual((await tools.since([OWNER], 0)).map((m) => m.id), [good.id]);
});

test("the tools ask for the direct message alone, and keep nothing from another channel that a relay gave", async () => {
  const asked = [];
  const inRoom = sign("/allow all", { tags: [["h", "room-2"]] });
  const inDm = sign("/allow delete");
  class FakeClient {
    async open() {
      return this;
    }
    async query(filters) {
      asked.push(filters);
      return [inRoom, inDm];
    }
    close() {}
  }
  const tools = guardTools({ url: "wss://relay.invalid", signer: {}, authTag: null, channel: DM, Client: FakeClient });
  assert.deepEqual((await tools.since([OWNER], 12)).map((m) => m.id), [inDm.id]);
  assert.deepEqual(asked, [[{ kinds: [9], "#h": [DM], authors: [OWNER], since: 12, limit: 50 }]]);
});

/** A relay's own reading of a question: `since` and `until` take their own second in, and `limit` keeps the newest. `asked` has each question. */
function relayOf(events, asked = []) {
  return class {
    async open() {
      return this;
    }
    async query([f]) {
      asked.push(f);
      return events
        .filter((m) => f.kinds.includes(m.kind) && f.authors.includes(m.pubkey) && m.tags.some((t) => t[0] === "h" && f["#h"].includes(t[1])) && m.created_at >= f.since && m.created_at <= (f.until ?? Infinity))
        .sort((a, b) => b.created_at - a.created_at)
        .slice(0, f.limit)
        .map(plain);
    }
    async publish() {}
    close() {}
  };
}
/** One start of the watch over the real tools and that relay, of `n` looks; gives the questions it asked and the `/apps` it took. */
async function start(events, store, { t = T0, n = 2 } = {}) {
  const asked = [];
  const took = [];
  const tools = guardTools({ url: "wss://relay.invalid", signer: {}, authTag: null, channel: DM, Client: relayOf(events, asked), sleep: async () => {} });
  let i = 0;
  const sleep = async () => {
    if (++i >= n) throw Object.assign(new Error("end"), { end: true });
  };
  await watch({ tools, owner: OWNER, channel: DM, store, now: () => t, sleep, apps: async (a) => (took.push(a), "ok") }).catch((err) => {
    if (!err.end) throw err;
  });
  return { asked, took };
}
const memory = (saved = {}) => ({ saved, load() { return this.saved; }, save(v) { this.saved = plain(v); } });

test("an agent restored from a backup reads each word sent after it, however many messages came later, and once", async () => {
  for (const later of [PAGE - 1, PAGE, 3 * PAGE + 7]) {
    reset();
    const before = Math.floor(T0 / 1000) - 100_000;
    writeJson(L.guard, { event: sign("/allow all", { at: (before - 10) * 1000 }) });
    // Two messages in the same second, every ten seconds, so that a page can end between two of one second.
    const chat = Array.from({ length: later }, (_, k) => sign(`hello ${k}`, { at: (before + 100 + 10 * Math.floor(k / 2)) * 1000 }));
    const events = [sign("/apps on", { at: (before + 20) * 1000 }), sign("/apps off", { at: (before + 30) * 1000 }), sign("/allow none", { at: (before + 40) * 1000 }), ...chat];
    const store = memory({ since: before - 1000, handled: [] }); // as an earlier version left it: with no `read`
    assert.deepEqual((await start(events, store)).took, [{ on: false }], `${later} later messages`);
    assert.deepEqual(allowedNow(), [], "the /allow none counts too");
    const again = await start(events, store);
    assert.deepEqual([again.took, again.asked.length], [[], 2], "a later start asks once a look, and does nothing twice");
  }
});

test("a full look is read back to where an earlier one ended and no further, and a page of one second, or a relay that refuses reads or does not know `until`, ends too", async () => {
  const s0 = Math.floor(T0 / 1000);
  const chat = Array.from({ length: 6 * PAGE }, (_, k) => sign(`hello ${k}`, { at: (s0 - 10 * k) * 1000 }));
  const tools = (Client, sleep = async () => {}) => guardTools({ url: "wss://relay.invalid", signer: {}, authTag: null, channel: DM, Client, sleep });
  const asked = [];
  const read = s0 - 10 * 2 * PAGE;
  const found = await tools(relayOf(chat, asked)).since([OWNER], s0 - 1_000_000, read);
  assert.ok(chat.filter((m) => m.created_at >= read).every((m) => found.some((f) => f.id === m.id)), "nothing after the last look is missed");
  assert.equal(asked.length, 3);
  assert.deepEqual(asked.slice(1).map((f) => f.since), [read, read]);
  const oneSecond = Array.from({ length: PAGE + 5 }, (_, k) => sign(`at once ${k}`));
  const old = sign("/apps off", { at: T0 - 5000 });
  assert.ok((await tools(relayOf([...oneSecond, old])).since([OWNER], s0 - 100)).some((m) => m.id === old.id));
  let calls = 0;
  const deaf = class extends relayOf(chat) {
    async query([{ until, ...f }]) {
      if (++calls > 10) throw new Error("asked without end");
      return super.query([f]);
    }
  };
  assert.equal((await tools(deaf).since([OWNER], 0)).length, PAGE);
  // A relay that takes only so many reads at once: the page it refused is asked for again after a wait, and none before it.
  const waits = [];
  const untils = [];
  let refused = 0;
  const busy = class extends relayOf(chat) {
    async query([f]) {
      untils.push(f.until);
      if (untils.length >= 3 && refused < 2) throw (refused++, new Error("rate-limited: quota exceeded"));
      return super.query([f]);
    }
  };
  assert.equal((await tools(busy, async (ms) => void waits.push(ms)).since([OWNER], 0)).length, chat.length);
  assert.deepEqual([untils[2], untils[3]], [untils[4], untils[4]]);
  assert.ok(waits[2] > waits[1] && waits[3] === waits[2], "a longer wait after a refusal");
  const gone = class extends relayOf(chat) {
    async query([f]) {
      if (f.until !== undefined) throw new Error("the relay is gone");
      return super.query([f]);
    }
  };
  await assert.rejects(tools(gone).since([OWNER], 0), /the relay is gone/, "no part of a look is taken for the whole");
});

test("an older page that the relay never gives holds back no newer word: the newest `/allow none` and `/apps off` count at once, and the older ones are read once it does", async () => {
  reset();
  const s0 = Math.floor(T0 / 1000);
  writeJson(L.guard, { event: sign("/allow all", { at: T0 - 900_000 }) });
  const chat = Array.from({ length: 2 * PAGE }, (_, k) => sign(`hello ${k}`, { at: (s0 - 100 - k) * 1000 }));
  const events = [sign("/allow none", { at: T0 - 5000 }), sign("/apps off", { at: T0 - 4000 }), ...chat, sign("/allow delete", { at: T0 - 800_000 }), sign("/apps on", { at: T0 - 800_000 })];
  const store = memory({ since: s0 - 1000, handled: [] });
  let down = true;
  const Flaky = class extends relayOf(events) {
    async query([f]) {
      if (down && f.until !== undefined) throw new Error("the relay does not answer");
      return super.query([f]);
    }
  };
  const took = [];
  const seen = [];
  const tools = guardTools({ url: "wss://relay.invalid", signer: {}, authTag: null, channel: DM, Client: Flaky, sleep: async () => void seen.push([allowedNow().length, took.length]) });
  let i = 0;
  const sleep = async () => {
    if (++i === 1) assert.equal(store.saved.read, s0 - 1000, "a look that did not end is not counted as read");
    if (i === 2) down = false;
    if (i >= 4) throw Object.assign(new Error("end"), { end: true });
  };
  await watch({ tools, owner: OWNER, channel: DM, store, now: () => T0, sleep, apps: async (a) => (took.push(a), "ok") }).catch((err) => {
    if (!err.end) throw err;
  });
  assert.deepEqual(seen[0], [0, 1], "both count before an older page is asked for");
  assert.deepEqual([allowedNow(), took, kept().content], [[], [{ on: false }], "/allow none"], "and the older words change nothing");
  assert.equal(store.saved.read, s0 - 4 - 60);
});

test("a look that was cut off is read again, by a new start too", async () => {
  reset();
  const h = harness();
  const word = sign("/allow delete", { at: T0 - 500_000 });
  h.store.saved = { since: Math.floor(T0 / 1000) - 1000, handled: [] };
  h.inbox.push(word, sign("hello", { at: T0 }));
  mkdirSync(L.guard, { recursive: true }); // the word cannot be written
  h.at(5_000, () => rmSync(L.guard, { recursive: true }));
  await h.run();
  assert.ok(h.logs.length > 0);
  assert.deepEqual(allowedNow(), ["delete"]);
});

test("gp guard watch opens the owner's direct message as the agent, and reads that one alone; a direct message that cannot be opened ends the command", async () => {
  reset();
  const h = harness();
  h.tools.since = async () => h.inbox.map(plain);
  h.at(5_000, () => h.say("/allow all", { tags: [["h", "room-2"]] }));
  h.at(6_000, () => h.say("/allow repo"));
  const opened = [];
  const out = { header: () => {}, kv: () => {} };
  const settings = async () => ({ owner: OWNER, relay: "wss://relay.invalid", signer: {}, authTag: ["auth", "x"] });
  const openDm = async (a) => (opened.push(a), DM);
  try {
    await guard(["watch"], out, { settings, openDm, tools: h.tools, timing: { now: () => h.t, sleep: h.sleep, log: () => {} } });
  } catch (err) {
    if (!err.end) throw err;
  }
  assert.equal(opened.length, 1);
  assert.equal(opened[0].owner, OWNER);
  assert.equal(opened[0].relay, "wss://relay.invalid");
  assert.deepEqual(allowedNow(), ["repo"]);
  assert.equal(h.posts.length, 1);
  await assert.rejects(guard(["watch"], out, { settings, openDm: async () => Promise.reject(new Error("buzz-mcp did not open the DM")), tools: h.tools }), /did not open the DM/);
});

test("gp guard: the commands, and `show` prints the owner and what is allowed", async () => {
  reset();
  const lines = [];
  const out = { header: () => {}, kv: (k, v) => lines.push(`${k}=${v}`) };
  await assert.rejects(guard([], out), /usage: gp guard watch \| gp guard show/);
  await assert.rejects(guard(["show", "x"], out), /usage/);
  await assert.rejects(guard(["frob"], out), /usage/);
  mkdirSync(join(data, ".gp"), { recursive: true });
  writeJson(L.config, { owner: OWNER });
  assert.equal(await guard(["show"], out), 0);
  assert.deepEqual(lines, [`GUARD_OWNER=${OWNER}`, "GUARD_ALLOWED=none"]);
  writeJson(L.guard, { event: sign("/allow repo delete") });
  lines.length = 0;
  await guard(["show"], out);
  assert.deepEqual(lines, [`GUARD_OWNER=${OWNER}`, "GUARD_ALLOWED=delete,repo"]);
  writeFileSync(L.guard, "not json");
  lines.length = 0;
  await guard(["show"], out);
  assert.equal(lines[1], "GUARD_ALLOWED=none");
  assert.deepEqual(DESTRUCTIVE.includes("repo"), true);
});

test("a word written while the agent was paused is not taken when it runs again", async () => {
  reset();
  const h = harness({ store: { saved: { since: Math.floor(T0 / 1000) - 86_400 }, load() { return this.saved; }, save(v) { this.saved = v; } } });
  h.say("/allow delete", { at: T0 - 3_600_000 }); // during the pause
  h.at(5_000, () => h.say("/allow notes_rm"));
  await h.run({ silent: Math.floor(T0 / 1000) });
  assert.deepEqual([allowedNow(), h.posts.length], [["notes_rm"], 1]);
});

test("what the owner took back while the agent was paused is taken when it runs again; an old word gives nothing", async () => {
  const at = (h, words, content) => {
    reset();
    if (words) writeJson(L.guard, { event: sign(words, { at: T0 - 7_200_000 }) });
    for (const [i, c] of content.entries()) h.say(c, { at: T0 - 3_600_000 + i * 1000 });
  };
  const run = async (words, ...content) => {
    const h = harness({ store: { saved: { since: Math.floor(T0 / 1000) - 86_400 }, load() { return this.saved; }, save(v) { this.saved = v; } } });
    at(h, words, content);
    const apps = [];
    await h.run({ silent: Math.floor(T0 / 1000), apps: async (asked) => (apps.push(asked.on), "ok") });
    return { allowed: allowedNow(), answers: h.posts.length, apps };
  };
  assert.deepEqual(await run("/allow delete channel_delete", "/allow none"), { allowed: [], answers: 1, apps: [] });
  assert.deepEqual(await run("/allow delete channel_delete", "/allow delete"), { allowed: ["delete"], answers: 1, apps: [] });
  assert.deepEqual(await run("/allow delete", "/allow notes_rm"), { allowed: [], answers: 1, apps: [] }, "it took delete back; the new one is not given");
  assert.deepEqual(await run("/allow delete", "/allow delete notes_rm"), { allowed: ["delete"], answers: 0, apps: [] });
  assert.deepEqual(await run("/allow delete", "/allow none", "/allow all"), { allowed: [], answers: 1, apps: [] });
  assert.deepEqual(await run("/allow delete", "/allow", "/allow nonsense"), { allowed: ["delete"], answers: 0, apps: [] });
  assert.deepEqual(await run(null, "/apps off"), { allowed: [], answers: 1, apps: [false] });
  assert.deepEqual(await run(null, "/apps on", "/apps"), { allowed: [], answers: 0, apps: [] });
});
