// Unit tests of what a delivery carries besides the text (src/extras.mjs, src/media.mjs, and the parts of
// src/relay.mjs, src/state.mjs and src/notify.mjs that use them): every rule on its own, with no relay.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { npubEncode } from "nostr-tools/nip19";
import { finalizeEvent } from "nostr-tools/pure";
import { attachmentsOf, attributeLabel, label, MAX_REACTIONS, mentionsOf, overlaysFor, profileNames } from "../src/extras.mjs";
import { fetchMedia, MediaError, pruneMedia } from "../src/media.mjs";
import { changeNotification, detailsBlock, messageNotification, threadBlock } from "../src/notify.mjs";
import { changeRejectReason, latestRevisions, threadContext } from "../src/relay.mjs";
import { keySigner } from "../src/signer.mjs";
import { MAX_THREADS, State } from "../src/state.mjs";
import { identity, tempDir } from "./helpers.mjs";

const CH = "room-1";
const a = identity();
const b = identity();
const c = identity();
const agent = identity();
const T = 1_800_000_000;

// A copy changed after signing. Through JSON, as events come from a relay: nostr-tools marks the events it
// signs as verified, and an object spread would carry that mark to the copy.
const forged = (event, change) => ({ ...JSON.parse(JSON.stringify(event)), ...change });
const sign = (who, kind, content, tags, at = T) => finalizeEvent({ kind, created_at: at, content, tags }, who.secret);
const msg = (who, content, at, tags = []) => sign(who, 9, content, [["h", CH], ...tags], at);
const reply = (who, root, content, at, parent) =>
  msg(who, content, at, parent ? [["e", root.id, "", "root"], ["e", parent.id, "", "reply"]] : [["e", root.id, "", "reply"]]);

test("overlays: only a message's author edits or deletes it, the newest edit wins, and a reaction counts once per person", () => {
  const m = msg(a, "original", T);
  const n = msg(b, "other", T + 1);
  const events = [
    sign(a, 40003, "older edit", [["h", CH], ["e", m.id]], T + 2),
    sign(a, 40003, "newest edit", [["h", CH], ["e", m.id]], T + 5),
    sign(a, 40003, "an edit in another room", [["h", "room-2"], ["e", m.id]], T + 9),
    sign(b, 40003, "not the author's", [["h", CH], ["e", m.id]], T + 8),
    sign(c, 5, "", [["e", n.id]], T + 3), // not the author's deletion
    sign(b, 7, "👍", [["e", m.id]], T + 3),
    sign(b, 7, "👍", [["e", m.id]], T + 4),
    sign(c, 7, "", [["e", "f".repeat(64)], ["e", m.id]], T + 4), // NIP-25: the last e tag is the target; empty is "+"
    forged(sign(c, 7, "🎉", [["e", m.id]], T + 6), { content: "forged" }),
  ];
  const removedReaction = sign(a, 7, "😢", [["e", n.id]], T + 2);
  events.push(removedReaction, sign(a, 5, "", [["e", removedReaction.id]], T + 3));
  const out = overlaysFor([m, n], events, { channel: CH });
  assert.deepEqual(out.get(m.id).edit, { content: "newest edit", at: T + 5 });
  assert.deepEqual(out.get(m.id).reactions, [
    { emoji: "👍", by: b.pubkey },
    { emoji: "+", by: c.pubkey },
  ]);
  assert.equal(out.get(n.id).deleted, false);
  assert.deepEqual(out.get(n.id).reactions, []);
  assert.equal(overlaysFor([n], [sign(b, 9005, "", [["h", CH], ["e", n.id]])]).get(n.id).deleted, true);
});

test("overlays: at most MAX_REACTIONS reactions, the rest counted", () => {
  const m = msg(a, "popular", T);
  const reactions = Array.from({ length: MAX_REACTIONS + 3 }, (_, i) => sign(identity(), 7, `r${i}`, [["e", m.id]], T + i));
  const o = overlaysFor([m], reactions).get(m.id);
  assert.equal(o.reactions.length, MAX_REACTIONS);
  assert.equal(o.reactions[0].emoji, "r0");
  assert.equal(o.moreReactions, 3);
});

test("labels: one line, bounded, and an attribute label has no quote or angle bracket", () => {
  assert.equal(label("a\nb c\u0000d   e"), "a b c d e");
  assert.equal([...label("é".repeat(100))].length, 64);
  assert.equal(attributeLabel('x" y=<z>&'), "x y=z");
  assert.equal(label(7), "");
});

test("attachments: each imeta tag with an http URL, its name, type, size and sha256; at most ten", () => {
  const sha = "a".repeat(64);
  const event = msg(a, "files", T, [
    ["imeta", `url https://relay.example/media/${sha}.png`, "m image/PNG", `x ${sha}`, "size 12", "filename shot.png"],
    ["imeta", "url https://relay.example/media/b%20c.txt", "size -1"],
    ["imeta", "url javascript:alert(1)", "filename bad"],
    ["imeta", "m image/png"],
    ...Array.from({ length: 10 }, (_, i) => ["imeta", `url https://relay.example/media/${i}.bin`]),
  ]);
  const { files, more } = attachmentsOf(event);
  assert.equal(files.length, 10);
  assert.equal(more, 2);
  assert.deepEqual(files[0], { url: `https://relay.example/media/${sha}.png`, name: "shot.png", type: "image/png", size: 12, sha256: sha });
  assert.deepEqual(files[1], { url: "https://relay.example/media/b%20c.txt", name: "b c.txt", type: "application/octet-stream" });
});

test("mentions: the other people's keys once each, not the workflow owner's tag, not the ones left out", () => {
  const event = msg(a, "hi", T, [["p", b.pubkey], ["p", c.pubkey, "", "owner"], ["p", b.pubkey], ["p", agent.pubkey], ["p", "nope"]]);
  assert.deepEqual(mentionsOf(event, [agent.pubkey]), [b.pubkey]);
});

test("names: the newest correctly signed profile decides, display_name before name", () => {
  const names = profileNames([
    sign(a, 0, JSON.stringify({ name: "old" }), [], T),
    sign(a, 0, JSON.stringify({ display_name: "  Ada  ", name: "ada" }), [], T + 1),
    sign(b, 0, JSON.stringify({ name: "Bea" }), [], T),
    sign(c, 0, "not json", [], T),
    forged(sign(agent, 0, JSON.stringify({ name: "Agent" }), [], T), { content: JSON.stringify({ name: "Forged" }) }),
  ]);
  assert.deepEqual([...names], [
    [a.pubkey, "Ada"],
    [b.pubkey, "Bea"],
  ]);
});

const base = (delivered, extra = {}) => ({ thread: extra.thread, channel: CH, delivered, agents: [agent.pubkey], watchPubkey: agent.pubkey, now: T + 10_000, ...extra });

test("thread context: the unseen count starts after the later of the seen point and the agent's own post", () => {
  const root = msg(a, "root", T);
  const r = [1, 2, 4, 5].map((i) => reply(b, root, `r${i}`, T + i));
  const delivered = reply(a, root, "now", T + 10);
  const events = [root, ...r];
  const ctx = (opts) => threadContext(events, base(delivered, { thread: root.id, ...opts }));
  assert.equal(ctx({}).unseen, 5, "never seen: all of them");
  assert.equal(ctx({ seen: { at: r[1].created_at, id: r[1].id } }).unseen, 2);
  assert.equal(ctx({ seen: { at: T + 9, id: "0".repeat(64) } }).unseen, 0);
  const own = reply(agent, root, "mine", T + 3);
  assert.equal(threadContext([...events, own], base(delivered, { thread: root.id, seen: { at: T + 1, id: r[0].id } })).unseen, 2, "the agent's own post is later");
  // A full page without the root and without the seen point: a lower bound.
  const partial = threadContext(r, base(delivered, { thread: root.id, full: true, seen: { at: T - 5, id: "0".repeat(64) } }));
  assert.equal(partial.unseenPartial, true);
  assert.match(threadBlock({ thread: root.id, ...partial }), /unseen="4\+"/);
});

test("thread context: depth needs the chain up to the root; more than ten levels above are counted", () => {
  const root = msg(a, "root", T);
  let parent = root;
  const chain = [];
  for (let i = 1; i <= 13; i++) {
    parent = reply(b, root, `level ${i}`, T + i, parent === root ? undefined : parent);
    chain.push(parent);
  }
  const delivered = reply(a, root, "deepest", T + 20, chain.at(-1));
  const own = reply(agent, root, "the agent posted after all of them", T + 15);
  const ctx = threadContext([root, ...chain, own], base(delivered, { thread: root.id }));
  assert.equal(ctx.parent.id, chain.at(-1).id);
  assert.equal(ctx.parent.depth, 13);
  assert.equal(ctx.ancestors.length, 10);
  assert.equal(ctx.levelsOmitted, 3, "the root and the two levels below it");
  assert.equal(ctx.ancestors[0].id, chain[2].id, "the nearest ten are kept, highest first");
  assert.equal(ctx.levelsMissing, false);
  // Without level 5, the levels below it have no depth, and the walk up stops there.
  const gap = threadContext([root, ...chain.filter((e) => e !== chain[4]), own], base(delivered, { thread: root.id }));
  assert.equal(gap.parent.depth, undefined);
  assert.equal(gap.levelsMissing, true);
  assert.match(threadBlock({ thread: root.id, ...gap }), / levels_omitted="0\+"/);
});

test("thread context: a deleted message is left out and counted, an edited one shows its new text, and extras count against the cap", () => {
  const root = msg(a, "root", T);
  const gone = reply(b, root, "gone", T + 1);
  const changed = reply(b, root, "before", T + 2);
  const big = reply(c, root, "x".repeat(7990), T + 3);
  const delivered = reply(a, root, "now", T + 10);
  const events = [root, gone, changed, big, sign(b, 5, "", [["e", gone.id]], T + 4), sign(b, 40003, "after", [["h", CH], ["e", changed.id]], T + 5)];
  const names = new Map([[c.pubkey, "C".repeat(64)]]);
  const ctx = threadContext(events, base(delivered, { thread: root.id, names }));
  assert.equal(ctx.deleted, 1);
  assert.ok(!ctx.entries.some((e) => e.id === gone.id));
  // The long one is newest: cut so that its text and its author's name fit in 8000; the older ones no longer fit.
  assert.equal(ctx.entries.length, 1);
  assert.equal(ctx.entries[0].id, big.id);
  assert.equal(ctx.entries[0].text.length, 8000 - 64);
  assert.equal(ctx.entries[0].truncated, true);
  assert.equal(ctx.omitted, 2);
  const small = threadContext(events.filter((e) => e !== big), base(delivered, { thread: root.id }));
  assert.deepEqual(small.entries.map((e) => [e.text, e.edited]), [["root", undefined], ["after", true]]);
});

test("the notification: names and mentions as attributes, the details block before the thread context, nothing extra for a plain message", () => {
  const plain = msg(a, "hello", T, [["p", agent.pubkey]]);
  const n = messageNotification(plain, { channel: CH, watchPubkey: agent.pubkey });
  assert.equal(n.params.content, "hello");
  assert.deepEqual(Object.keys(n.params.meta), ["channel_id", "event_id", "author", "sent_at"]);
  const rich = msg(a, "hello", T, [["p", agent.pubkey], ["p", b.pubkey]]);
  const names = new Map([[a.pubkey, 'A "x"'], [b.pubkey, "B<"]]);
  const out = messageNotification(rich, {
    channel: CH,
    watchPubkey: agent.pubkey,
    context: { thread: "e".repeat(64), since: "thread_root", entries: [], omitted: 0, unseen: 0 },
    details: { names, channelName: "general", overlay: { reactions: [{ emoji: "<3", by: b.pubkey }], moreReactions: 0, edit: { content: "hello!", at: T + 1 } } },
  });
  assert.equal(out.params.meta.author_name, "A x");
  assert.equal(out.params.meta.channel_name, "general");
  assert.equal(out.params.meta.mentions, b.pubkey);
  assert.equal(out.params.meta.edited, "true");
  assert.equal(
    out.params.content,
    `hello!\n\n<message_details>\n<mention pubkey="${b.pubkey}" name="B&lt;"/>\n<reaction emoji="&lt;3" by="${b.pubkey}" by_name="B&lt;"/>\n</message_details>\n\n<thread_context thread_id="${"e".repeat(64)}" since="thread_root" omitted="0" unseen="0">\n</thread_context>`,
  );
  assert.equal(detailsBlock({}), "");
});

test("canvas and note changes: delivered when they concern the agent, by mode, never the agent's own, and the catch-up keeps the newest", () => {
  const npub = npubEncode(agent.pubkey);
  const opts = { channels: [CH], watchPubkey: agent.pubkey, watchNpub: npub, ownPubkey: agent.pubkey, mode: "mentions", now: T + 10 };
  const canvas = (who, text, at = T, tags = [["h", CH]]) => sign(who, 40100, text, tags, at);
  assert.equal(changeRejectReason(canvas(a, "nothing for you"), opts), "no mention");
  assert.equal(changeRejectReason(canvas(a, `hey nostr:${npub}`), opts), null);
  assert.equal(changeRejectReason(canvas(a, "tagged", T, [["h", CH], ["p", agent.pubkey]]), opts), null);
  assert.equal(changeRejectReason(canvas(a, "anything"), { ...opts, mode: "all" }), null);
  assert.equal(changeRejectReason(canvas(a, "anything"), { ...opts, mode: "off" }), "changes of this kind are off");
  assert.equal(changeRejectReason(canvas(agent, `mine nostr:${npub}`), opts), "own message");
  assert.equal(changeRejectReason(canvas(a, "elsewhere", T, [["h", "room-9"]]), { ...opts, mode: "all" }), "channel not allowlisted");
  assert.equal(changeRejectReason(forged(canvas(a, `x nostr:${npub}`), { content: `y nostr:${npub}` }), opts), "bad signature");
  assert.match(changeRejectReason(canvas(a, `x nostr:${npub}`), { ...opts, allows: () => false }), /sender allowlist/);
  const note = (who, d, text, at, tags = []) => sign(who, 30023, text, [...(d ? [["d", d]] : []), ["p", agent.pubkey], ...tags], at);
  assert.equal(changeRejectReason(note(a, "", "no name", T), opts), "a note without a name");
  assert.equal(changeRejectReason(note(a, "plan", "named", T), opts), null);
  const older = note(a, "plan", "v1", T);
  const newer = note(a, "plan", "v2", T + 1);
  const otherAuthor = note(b, "plan", "theirs", T);
  const c1 = canvas(a, "c1", T);
  const c2 = canvas(b, "c2", T + 2);
  const chat = msg(a, "chat", T);
  assert.deepEqual(latestRevisions([older, c1, chat, newer, otherAuthor, c2]), [chat, newer, otherAuthor, c2]);
  const n = changeNotification(newer, { change: "note", details: { names: new Map([[a.pubkey, "Ada"]]) } });
  assert.deepEqual(n.params.meta, { change: "note", event_id: newer.id, author: a.pubkey, author_name: "Ada", sent_at: new Date((T + 1) * 1000).toISOString(), note_name: "plan" });
});

test("state: a thread's seen point never moves back, survives a restart, and at most MAX_THREADS are kept", () => {
  const file = join(tempDir("seen-state"), "cursor.json");
  const s = new State(file, { slack: 120, now: () => T }).load();
  const id = (ch) => ch.repeat(64);
  s.saw(id("a"), { id: id("1"), created_at: T + 5 });
  s.saw(id("a"), { id: id("2"), created_at: T + 4 });
  s.record({ id: id("3"), created_at: T });
  const again = new State(file, { slack: 120, now: () => T }).load();
  assert.deepEqual(again.seenIn(id("a")), { at: T + 5, id: id("1") });
  assert.equal(again.seenIn(id("b")), undefined);
  for (let i = 0; i < MAX_THREADS + 5; i++) again.saw(i.toString(16).padStart(64, "0"), { id: id("4"), created_at: T + i });
  assert.equal(again.threads.size, MAX_THREADS);
  assert.equal(again.seenIn("0".repeat(64)), undefined, "the ones seen longest ago go first");
});

test("media: only the community's own files, never larger than the cap, and only when they match their sha256", async () => {
  const dir = tempDir("media-unit");
  const data = Buffer.from("hello file");
  const sha = createHash("sha256").update(data).digest("hex");
  const base = "https://relay.example";
  const asked = [];
  const fetchImpl = async (url, init) => {
    asked.push({ url, init });
    return new Response(data, { status: 200, headers: { "content-type": "text/plain; charset=utf-8" } });
  };
  const opts = { relayHttpUrl: base, signer: await keySigner(agent.secret), authTag: ["auth", b.pubkey, "", "s"], dir, fetchImpl };
  const got = await fetchMedia({ url: `${base}/media/${sha}.txt`, type: "text/plain" }, opts);
  assert.equal(readFileSync(got.path, "utf8"), "hello file");
  assert.equal(got.type, "text/plain");
  assert.equal(statSync(got.path).mode & 0o777, 0o600);
  assert.equal(asked[0].init.redirect, "error");
  assert.equal(asked[0].init.headers["x-auth-tag"], JSON.stringify(opts.authTag));
  const proof = JSON.parse(Buffer.from(asked[0].init.headers.authorization.replace(/^Nostr /, ""), "base64url").toString());
  assert.equal(proof.kind, 24242);
  assert.deepEqual(proof.tags.slice(0, 1), [["t", "get"]]);
  assert.deepEqual(proof.tags.at(-1), ["server", "relay.example"]);
  // Fetched once: the same file again is not asked for.
  await fetchMedia({ url: `${base}/media/${sha}.txt`, type: "text/plain" }, opts);
  assert.equal(asked.length, 1);
  const fails = async (file, extra, message) => {
    await assert.rejects(fetchMedia(file, { ...opts, ...extra }), (err) => err instanceof MediaError && err.message === message);
  };
  await fails({ url: `https://elsewhere.example/media/${sha}.txt` }, {}, "not this community's media; not fetched");
  await fails({ url: `${base}/media/../secret` }, {}, "not this community's media; not fetched");
  await fails({ url: `${base}/media/${"0".repeat(64)}.txt` }, { dir: tempDir("media-unit-2") }, "did not match its sha256; not kept");
  await fails({ url: `${base}/media/${sha}.txt`, size: 50 }, { dir: tempDir("media-unit-3"), maxBytes: 5 }, "larger than 5 bytes; not fetched");
  await fails({ url: `${base}/media/${sha}.txt` }, { dir: tempDir("media-unit-4"), maxBytes: 5 }, "larger than 5 bytes; not fetched");
  await fails({ url: `${base}/media/${sha}.txt` }, { dir: tempDir("media-unit-5"), fetchImpl: async () => new Response("no", { status: 403 }) }, "could not be fetched (HTTP 403)");
  await fails({ url: `${base}/media/${sha}.txt` }, { dir: tempDir("media-unit-6"), fetchImpl: async () => { throw new TypeError("redirect"); } }, "could not be fetched");
});

test("media: the folder is kept under its cap, the files fetched longest ago going first, never the new one", () => {
  const dir = tempDir("media-prune");
  const name = (ch) => `${ch.repeat(64)}.bin`;
  ["a", "b", "c"].forEach((ch, i) => {
    writeFileSync(join(dir, name(ch)), Buffer.alloc(100));
    utimesSync(join(dir, name(ch)), 1000 + i, 1000 + i);
  });
  writeFileSync(join(dir, "notes.txt"), "not media: never counted or removed");
  pruneMedia(dir, 150, name("a"));
  assert.deepEqual(["a", "b", "c"].map((ch) => existsSync(join(dir, name(ch)))), [true, false, false]);
  assert.ok(existsSync(join(dir, "notes.txt")));
});

test("media: a half-written file that a killed process left goes with the next fetch, one being written now stays", () => {
  const dir = tempDir("media-partial");
  const partial = (id) => join(dir, `.${"a".repeat(64)}.jpg.${id}`);
  const left = partial("11111111-1111-4111-8111-111111111111");
  const current = partial("22222222-2222-4222-8222-222222222222");
  for (const path of [left, current]) writeFileSync(path, "half");
  utimesSync(left, 1000, 1000);
  pruneMedia(dir, 150, "");
  assert.deepEqual([existsSync(left), existsSync(current)], [false, true]);
});
