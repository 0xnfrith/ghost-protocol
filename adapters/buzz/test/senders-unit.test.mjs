// The owner-proven senders (src/senders.mjs): the check of the owner's message, the change it allows, the file, and the allowlist that
// counts only proven entries on a hosted agent (src/allowlist.mjs). The tool itself, end to end, is in senders-tool.test.mjs.
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { finalizeEvent, generateSecretKey, getPublicKey } from "nostr-tools/pure";
import { npubEncode } from "nostr-tools/nip19";
import { parseAllowlistFile, SenderAllowlist } from "../src/allowlist.mjs";
import { applyChange, askedFor, keyArg, keysNamed, notice, ownerEntry, proofHolds, readDoc, saidRefusal, SAID_LIFE_S, useOf, writeDoc } from "../src/senders.mjs";

const person = () => {
  const secret = generateSecretKey();
  return { secret, pubkey: getPublicKey(secret) };
};
const owner = person();
const agent = person();
const alice = person();
const bob = person();
const NOW = 1_800_000_000;
const said = (who, { content = "let her talk to you", tags = [["h", "dm-1"], ["p", alice.pubkey]], at = NOW - 10, kind = 9 } = {}) =>
  finalizeEvent({ kind, created_at: at, content, tags }, who.secret);

test("keysNamed: the p tags and each hex key or npub1 in the text", () => {
  const e = said(owner, { content: `also ${npubEncode(bob.pubkey)} and ${"AB".repeat(32)}, not ${"ab".repeat(31)}`, tags: [["h", "x"], ["p", alice.pubkey], ["p", "nope"]] });
  assert.deepEqual([...keysNamed(e)].sort(), [alice.pubkey, bob.pubkey, "ab".repeat(32)].sort());
  assert.deepEqual([...keysNamed({ content: 5 })], []);
});

test("proofHolds: the owner's signed chat message that names the key, and nothing else", () => {
  const e = said(owner);
  assert.equal(proofHolds(e, owner.pubkey, alice.pubkey), true);
  assert.equal(proofHolds(e, owner.pubkey, bob.pubkey), false, "a key the message does not name");
  assert.equal(proofHolds(said(bob), owner.pubkey, alice.pubkey), false, "someone else's message");
  assert.equal(proofHolds({ ...e, content: `${e.content}!` }, owner.pubkey, alice.pubkey), false, "an edited message");
  assert.equal(proofHolds({ ...e, tags: [...e.tags, ["p", bob.pubkey]] }, owner.pubkey, bob.pubkey), false, "a tag added after signing");
  assert.equal(proofHolds(said(owner, { kind: 1 }), owner.pubkey, alice.pubkey), false, "not a chat message");
  assert.equal(proofHolds(e, undefined, alice.pubkey), false, "no owner");
  assert.equal(proofHolds(null, owner.pubkey, alice.pubkey), false);
});

test("saidRefusal: found, signed, a chat message in a room, the owner's, not ahead, at most 15 minutes old, addressed", () => {
  const ok = { owner: owner.pubkey, now: NOW, addressed: true };
  assert.equal(saidRefusal(said(owner), ok), null);
  assert.equal(saidRefusal(undefined, ok), "not-found");
  assert.equal(saidRefusal({ ...said(owner), sig: "00".repeat(64) }, ok), "not-signed");
  assert.equal(saidRefusal(said(owner, { kind: 7 }), ok), "not-a-message");
  assert.equal(saidRefusal(said(owner, { tags: [["p", alice.pubkey]] }), ok), "not-a-message", "no room");
  assert.equal(saidRefusal(said(bob), ok), "not-the-owner");
  assert.equal(saidRefusal(said(owner, { at: NOW + 301 }), ok), "dated-ahead");
  assert.equal(saidRefusal(said(owner, { at: NOW + 300 }), ok), null);
  assert.equal(saidRefusal(said(owner, { at: NOW - SAID_LIFE_S - 1 }), ok), "too-old");
  assert.equal(saidRefusal(said(owner, { at: NOW - SAID_LIFE_S }), ok), null);
  assert.equal(saidRefusal(said(owner), { ...ok, addressed: false }), "not-addressed");
});

test("applyChange: add, remove and clear; each use of a message once; the order's entries are the order's", () => {
  const e = said(owner, { tags: [["h", "dm-1"], ["p", alice.pubkey], ["p", bob.pubkey]] });
  let doc = { entries: [{ pubkey: "c3".repeat(32), source: "order" }], used: [] };
  let r = applyChange(doc, { action: "add", pubkey: alice.pubkey, event: e });
  assert.deepEqual([r.changed, r.refusal, r.doc.entries.at(-1)], [true, null, { pubkey: alice.pubkey, source: "owner", event: e }]);
  assert.deepEqual(r.doc.used, [useOf(e.id, "add", alice.pubkey)]);
  doc = r.doc;
  assert.equal(applyChange(doc, { action: "add", pubkey: alice.pubkey, event: e }).refusal, "used", "the same change twice");
  r = applyChange(doc, { action: "add", pubkey: bob.pubkey, event: e });
  assert.equal(r.changed, true, "one message may add two people it names");
  doc = r.doc;
  assert.equal(applyChange(doc, { action: "add", pubkey: "d4".repeat(32), event: e }).refusal, "not-named");
  assert.equal(applyChange(doc, { action: "remove", pubkey: "c3".repeat(32), event: said(owner, { content: "remove them", tags: [["h", "x"], ["p", "c3".repeat(32)]] }) }).refusal, "order-managed");
  assert.equal(applyChange(doc, { action: "remove", pubkey: "e5".repeat(32), event: said(owner, { content: "remove them", tags: [["h", "x"], ["p", "e5".repeat(32)]] }) }).refusal, "not-listed");
  const stop = said(owner, { content: "stop listening to her", tags: [["h", "dm-1"], ["p", alice.pubkey]], at: NOW - 5 });
  r = applyChange(doc, { action: "remove", pubkey: alice.pubkey, event: stop });
  assert.deepEqual([r.changed, r.doc.entries.map((x) => x.pubkey)], [true, ["c3".repeat(32), bob.pubkey]]);
  const clear = said(owner, { content: "only me from now on", tags: [["h", "dm-1"]] });
  r = applyChange(r.doc, { action: "clear", event: clear });
  assert.deepEqual([r.changed, r.doc.entries], [true, [{ pubkey: "c3".repeat(32), source: "order" }]]);
  assert.equal(applyChange(r.doc, { action: "clear", event: said(owner, { content: "clear it again", tags: [["h", "dm-1"]] }) }).changed, false, "nothing left to clear");
  const full = { entries: Array.from({ length: 64 }, (_, i) => ({ pubkey: i.toString(16).padStart(64, "0"), source: "order" })), used: [] };
  assert.equal(applyChange(full, { action: "add", pubkey: alice.pubkey, event: e }).refusal, "too-many");
});

test("askedFor: the owner's words must ask for the action; a word to stop is never an add", () => {
  const m = (content) => said(owner, { content });
  for (const t of ["let @Alice talk to you", "you can listen to Alice too", "Please ADD her", "allow her in", "take messages from her"]) assert.equal(askedFor(m(t), "add"), true, t);
  for (const t of ["don't listen to @Alice", "Don\u2019t listen to her", "stop listening to her", "never let her in", "and Alice", ""]) assert.equal(askedFor(m(t), "add"), false, t);
  for (const t of ["stop listening to her", "remove her", "don't listen to @Alice", "no longer take her messages", "block her"]) assert.equal(askedFor(m(t), "remove"), true, t);
  for (const t of ["let her talk to you", "hello", "she is fine"]) assert.equal(askedFor(m(t), "remove"), false, t);
  for (const t of ["clear the list", "only me from now on", "stop listening to everyone", "nobody but me"]) assert.equal(askedFor(m(t), "clear"), true, t);
  for (const t of ["hi", "thanks for that", "remove her"]) assert.equal(askedFor(m(t), "clear"), false, t);
  assert.equal(askedFor(m("let her in"), "list"), false);
});

test("applyChange: a message that does not ask for the action changes nothing; one message makes one kind of change", () => {
  let doc = { entries: [], used: [] };
  const no = said(owner, { content: "don't listen to her", tags: [["h", "dm-1"], ["p", alice.pubkey]] });
  assert.deepEqual([applyChange(doc, { action: "add", pubkey: alice.pubkey, event: no }).refusal], ["not-asked"], "a no is never an add");
  const hello = said(owner, { content: "hello", tags: [["h", "dm-1"]] });
  assert.equal(applyChange({ entries: [{ pubkey: alice.pubkey, source: "owner", event: said(owner) }], used: [] }, { action: "clear", event: hello }).refusal, "not-asked", "any message is not a clear");
  const both = said(owner, { content: "let her talk to you, and stop listening to Bob later", tags: [["h", "dm-1"], ["p", alice.pubkey], ["p", bob.pubkey]] });
  const yes = said(owner, { content: "let her and Bob talk to you", tags: [["h", "dm-1"], ["p", alice.pubkey], ["p", bob.pubkey]] });
  let r = applyChange(doc, { action: "add", pubkey: alice.pubkey, event: yes });
  assert.equal(r.changed, true);
  doc = r.doc;
  assert.equal(applyChange(doc, { action: "add", pubkey: bob.pubkey, event: yes }).changed, true, "the same kind of change for a second key it names");
  assert.equal(applyChange(doc, { action: "remove", pubkey: alice.pubkey, event: yes }).refusal, "used", "the add's message is not a remove's");
  assert.equal(applyChange(doc, { action: "clear", event: yes }).refusal, "used", "nor a clear's");
  assert.equal(applyChange(doc, { action: "add", pubkey: alice.pubkey, event: both }).refusal, "not-asked", "an add with a word to stop in it is refused");
});

test("keyArg: hex or npub1; the owner's key and the agent's own are refused", () => {
  const ctx = { owner: owner.pubkey, self: agent.pubkey };
  assert.deepEqual(keyArg(npubEncode(alice.pubkey), ctx), { key: alice.pubkey });
  assert.deepEqual(keyArg("nope", ctx), { refusal: "bad-key" });
  assert.deepEqual(keyArg(undefined, ctx), { refusal: "bad-key" });
  assert.deepEqual(keyArg(owner.pubkey, ctx), { refusal: "owner-key" });
  assert.deepEqual(keyArg(agent.pubkey, ctx), { refusal: "own-key" });
});

test("notice: fixed words with the key as an npub and the owner's own message; nothing of the message's text", () => {
  const n = notice({ action: "add", pubkey: alice.pubkey, link: "LINK" });
  assert.equal(n, `At your word (LINK), I now take messages from ${npubEncode(alice.pubkey)}, as I take yours. To undo it, tell me to stop listening to them.`);
  assert.match(notice({ action: "remove", pubkey: alice.pubkey, link: "L" }), /^At your word \(L\), I no longer take messages from npub1[0-9a-z]+, unless it is one of your own agents\.$/);
  assert.match(notice({ action: "clear", link: "L" }), /from you and your own agents alone now/);
});

test("the file: written in one step, 0644, keeping its other fields and the last 500 uses; a missing one reads as empty", () => {
  const dir = mkdtempSync(join(tmpdir(), "senders-"));
  const file = join(dir, "allowlist.json");
  assert.deepEqual(readDoc(file), { entries: [], used: [] });
  writeDoc(file, { entries: [{ pubkey: alice.pubkey, source: "local" }], used: Array.from({ length: 600 }, (_, i) => String(i)), other: 1 });
  const back = readDoc(file);
  assert.deepEqual([back.entries.length, back.used.length, back.used[0], back.other], [1, 500, "100", 1]);
  assert.equal(statSync(file).mode & 0o777, 0o644);
  writeFileSync(file, "not json");
  assert.throws(() => readDoc(file));
});

// A hosted agent's file as the tool writes it: each `owner` entry's message mentions the agent (addressed) and its add is in `used`.
const addOf = (key, opts = {}) => said(owner, { tags: [["h", "dm-1"], ["p", key], ...(opts.mention === false ? [] : [["p", agent.pubkey]])], at: opts.at ?? NOW - 10, content: opts.content ?? "let them talk to you" });
const fileWith = (entries, used, removed) => JSON.stringify({ entries, used, ...(removed ? { removed } : {}) });

test("hosted (an owner given): the file counts the order's entries and the owner's proven ones, never a hand-written or a forged one", () => {
  const proof = addOf(alice.pubkey);
  const text = fileWith(
    [
      { pubkey: "c3".repeat(32), source: "order" },
      { pubkey: alice.pubkey, source: "owner", event: proof },
      { pubkey: bob.pubkey, source: "owner", event: proof }, // the proof names Alice, not Bob
      { pubkey: "d4".repeat(32), source: "local" },
      { pubkey: "e5".repeat(32) },
      { pubkey: "f6".repeat(32), source: "owner", event: said(bob, { tags: [["h", "x"], ["p", "f6".repeat(32)], ["p", agent.pubkey]] }) },
    ],
    [useOf(proof.id, "add", alice.pubkey)],
  );
  const hosted = parseAllowlistFile(text, { owner: owner.pubkey, self: agent.pubkey, ownerDms: () => new Set() });
  assert.deepEqual([[...hosted.keys], [...hosted.owned.keys()], hosted.uncounted], [["c3".repeat(32)], [alice.pubkey], 4]);
  const plain = parseAllowlistFile(text);
  assert.equal(plain.keys.size, 6, "without an owner (not hosted) every entry counts, as before");
});

test("ownerEntry (a): the proof must be addressed to the agent, a mention of it or the owner's DM as the relay says, and recorded as that add (c)", () => {
  const base = { key: alice.pubkey, owner: owner.pubkey, self: agent.pubkey, ownerDms: new Set(["dm-1"]) };
  const mention = addOf(alice.pubkey);
  assert.equal(ownerEntry({ ...base, event: mention, used: [useOf(mention.id, "add", alice.pubkey)] }), "yes");
  const inDm = addOf(alice.pubkey, { mention: false });
  assert.equal(ownerEntry({ ...base, event: inDm, used: [useOf(inDm.id, "add", alice.pubkey)] }), "yes", "in the owner's DM");
  assert.equal(ownerEntry({ ...base, ownerDms: new Set(["room-9"]), event: inDm, used: [useOf(inDm.id, "add", alice.pubkey)] }), "no", "not addressed: a room, no mention");
  assert.equal(ownerEntry({ ...base, ownerDms: undefined, event: inDm, used: [useOf(inDm.id, "add", alice.pubkey)] }), "pending", "the owner's DM not known yet");
  // (c): a real owner's message naming the key, but not recorded as that add (a hand-copied message, or one that was a remove)
  assert.equal(ownerEntry({ ...base, event: mention, used: [] }), "no");
  assert.equal(ownerEntry({ ...base, event: mention, used: [useOf(mention.id, "remove", alice.pubkey)] }), "no", "a remove's message is no add");
  assert.equal(ownerEntry({ ...base, event: mention, used: [useOf(mention.id, "add", bob.pubkey)] }), "no", "the add of another key");
});

test("ownerEntry (b): an owner's later remove, or clear, beats an older add, so a hand-copied old add stays removed; a newer add counts again", () => {
  const base = { key: alice.pubkey, owner: owner.pubkey, self: agent.pubkey, ownerDms: new Set(["dm-1"]) };
  const add = addOf(alice.pubkey, { at: NOW - 300 });
  const remove = said(owner, { content: "stop listening to her", tags: [["h", "dm-1"], ["p", alice.pubkey]], at: NOW - 200 });
  const used = [useOf(add.id, "add", alice.pubkey), useOf(remove.id, "remove", alice.pubkey)];
  assert.equal(ownerEntry({ ...base, event: add, used, removed: [{ pubkey: alice.pubkey, event: remove }] }), "no");
  const clear = said(owner, { content: "only me", tags: [["h", "dm-1"]], at: NOW - 200 });
  assert.equal(ownerEntry({ ...base, event: add, used: [useOf(add.id, "add", alice.pubkey), useOf(clear.id, "clear")], removed: [{ pubkey: "*", event: clear }] }), "no");
  // a remove that is not the owner's, not recorded, or of another key, removes nothing
  const fake = said(bob, { content: "stop", tags: [["h", "dm-1"], ["p", alice.pubkey]], at: NOW - 200 });
  assert.equal(ownerEntry({ ...base, event: add, used: [...used, useOf(fake.id, "remove", alice.pubkey)], removed: [{ pubkey: alice.pubkey, event: fake }] }), "yes");
  assert.equal(ownerEntry({ ...base, event: add, used: [useOf(add.id, "add", alice.pubkey)], removed: [{ pubkey: alice.pubkey, event: remove }] }), "yes", "a remove not recorded in used");
  // a newer add after the remove counts
  const again = addOf(alice.pubkey, { at: NOW - 100 });
  assert.equal(ownerEntry({ ...base, event: again, used: [...used, useOf(again.id, "add", alice.pubkey)], removed: [{ pubkey: alice.pubkey, event: remove }] }), "yes");
});

test("applyChange keeps each remove and clear with the owner's message", () => {
  const add = addOf(alice.pubkey);
  let doc = applyChange({ entries: [], used: [] }, { action: "add", pubkey: alice.pubkey, event: add }).doc;
  assert.equal(doc.removed, undefined);
  const remove = said(owner, { content: "stop", tags: [["h", "dm-1"], ["p", alice.pubkey]], at: NOW - 5 });
  doc = applyChange(doc, { action: "remove", pubkey: alice.pubkey, event: remove }).doc;
  assert.deepEqual(doc.removed, [{ pubkey: alice.pubkey, event: remove }]);
});

test("hosted: the allowlist lets in a proven sender, live, and no hand edit of the file adds or re-adds one; a 'no' that waits for the owner's DM is not settled", () => {
  const dir = mkdtempSync(join(tmpdir(), "senders-list-"));
  const file = join(dir, "allowlist.json");
  const add = addOf(alice.pubkey, { at: NOW - 300 });
  writeFileSync(file, fileWith([{ pubkey: alice.pubkey, source: "owner", event: add }], [useOf(add.id, "add", alice.pubkey)]));
  const logs = [];
  let dms;
  const list = new SenderAllowlist({ listed: { keys: [owner.pubkey], skipped: 0 }, file, trusted: [owner.pubkey], owner: owner.pubkey, self: agent.pubkey, ownerDms: () => dms, log: (m) => logs.push(m) });
  assert.deepEqual([list.allows(owner.pubkey), list.allows(alice.pubkey), list.allows(bob.pubkey)], [true, true, false]);
  // Hand edits: a local entry, a forged owner entry, and an owner's real message about Bob that was never an add (not in used, not addressed).
  const aboutBob = said(owner, { content: "bob is annoying", tags: [["h", "room-9"], ["p", bob.pubkey]], at: NOW - 3 * 86400 });
  const doc = JSON.parse(readFileSync(file, "utf8"));
  doc.entries.push({ pubkey: bob.pubkey, source: "owner", event: aboutBob }, { pubkey: "c3".repeat(32), source: "local" }, { pubkey: "d4".repeat(32), source: "owner", event: { ...add, pubkey: "d4".repeat(32) } });
  writeFileSync(file, JSON.stringify(doc));
  assert.deepEqual([list.allows(bob.pubkey), list.allows("c3".repeat(32)), list.allows("d4".repeat(32)), list.allows(alice.pubkey)], [false, false, false, true]);
  // The owner removes Alice (the tool keeps the remove); her old add copied back into the file does not let her in again.
  const remove = said(owner, { content: "stop listening to her", tags: [["h", "dm-1"], ["p", alice.pubkey]], at: NOW - 200 });
  writeFileSync(file, fileWith([{ pubkey: alice.pubkey, source: "owner", event: add }], [useOf(add.id, "add", alice.pubkey), useOf(remove.id, "remove", alice.pubkey)], [{ pubkey: alice.pubkey, event: remove }]));
  assert.equal(list.allows(alice.pubkey), false);
  // An add in the owner's DM (no mention) waits for the relay's word on that DM: no, and not settled, until it is known.
  const inDm = addOf(bob.pubkey, { mention: false });
  writeFileSync(file, fileWith([{ pubkey: bob.pubkey, source: "owner", event: inDm }], [useOf(inDm.id, "add", bob.pubkey)]));
  assert.deepEqual([list.allows(bob.pubkey), list.settled()], [false, false]);
  dms = new Set(["dm-1"]);
  assert.deepEqual([list.allows(bob.pubkey), list.settled()], [true, true]);
  assert.ok(logs.some((m) => /not counted \(on a hosted agent only the order service's and the owner's proven ones count\)/.test(m)), logs.join("\n"));
});

test("hosted with no owner key known (null): it fails closed, only the order service's entries count, never every entry", () => {
  const add = addOf(alice.pubkey);
  const text = fileWith(
    [
      { pubkey: "c3".repeat(32), source: "order" },
      { pubkey: alice.pubkey, source: "owner", event: add },
      { pubkey: bob.pubkey, source: "local" },
      { pubkey: "d4".repeat(32) },
    ],
    [useOf(add.id, "add", alice.pubkey)],
  );
  const closed = parseAllowlistFile(text, { owner: null, self: agent.pubkey, ownerDms: () => new Set(["dm-1"]) });
  assert.deepEqual([[...closed.keys], [...closed.owned.keys()], closed.uncounted], [["c3".repeat(32)], [], 3]);
  const logs = [];
  const dir = mkdtempSync(join(tmpdir(), "senders-noowner-"));
  const file = join(dir, "allowlist.json");
  writeFileSync(file, text);
  const list = new SenderAllowlist({ listed: { keys: [], skipped: 0 }, file, owner: null, self: agent.pubkey, ownerDms: () => new Set(["dm-1"]), log: (m) => logs.push(m) });
  assert.deepEqual([list.allows("c3".repeat(32)), list.allows(alice.pubkey), list.allows(bob.pubkey), list.allows("d4".repeat(32))], [true, false, false, false]);
  assert.ok(logs.some((m) => /no owner key known/.test(m)), logs.join("\n"));
});
