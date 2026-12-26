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
import { askedFor, keyArg, keysNamed, namesConnector, ownerEntry, proofHolds, saidRefusal, SAID_LIFE_S, saysYes, useOf } from "../src/senders.mjs";
import { listText, notice } from "../src/senders-tool.mjs";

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

test("askedFor: the owner's words must ask for the action; a word to stop never gives anything, and \"don't forget to\" is none", () => {
  const cases = {
    add: [["let @Alice talk to you", "you can listen to Alice too", "Please ADD her", "allow her in", "take messages from her", "add her and don't forget to greet her", "I'm off today, so let her talk to you"],
      ["don't listen to @Alice", "Don\u2019t listen to her", "stop listening to her", "never let her in", "and Alice", "", "don't forget: never add her", "don't forget: @Alice is not allowed to talk to you", "forget her, she needs no answer", "let me know what @Alice wrote", "answer @Alice", "let's reply to @Alice", "let\u2019s write to @Alice", "let\nme see what @Alice said", "let us thank @Alice", "what is the address of @Alice", "additional work for @Alice"]],
    remove: [["stop listening to her", "remove her", "don't listen to @Alice", "no longer take her messages", "block her", "she is not allowed to talk to you"], ["let her talk to you", "hello", "she is fine", "don't forget to greet her"]],
    on: [["yes", "ok, @Alice", "turn it on", "let @Alice talk to you"], ["don't turn it on", "hello", "not yet", "do not allow that"]],
    off: [["turn it off", "only me from now on", "stop listening to everyone", "nobody but me", "clear the list", "don't let other people talk to you"], ["hi", "everyone can talk to you", "remove her", "thanks for that"]],
    open: [["they may see my calendar", "open the calendar for them", "let the others use my calendar"], ["don't show them my calendar", "what is in my calendar?", "can you look at my calendar and tell him?", "let me know when they come, it is in my calendar", "give me their dates from my calendar", "open my calendar", "yes, the calendar too", "he opened my calendar", "let's check my calendar and tell them", "they shared a calendar"]],
    close: [["close the calendar for them", "don't share my calendar", "no longer the calendar"], ["let them see my calendar"]],
  };
  for (const [action, [yes, no]] of Object.entries(cases)) {
    for (const t of yes) assert.equal(askedFor(said(owner, { content: t }), action), true, `${action}: ${t}`);
    for (const t of no) assert.equal(askedFor(said(owner, { content: t }), action), false, `${action}: ${t}`);
  }
  assert.equal(askedFor(said(owner), "list"), false);
  for (const [t, expected] of [["yes, @Alice", true], ["ok", true], ["turn it on", true], ["let Bob talk to you too", false], ["yes, but not yet", false], ["no, rather not turn it on", false], ["ok, later", false], ["No! I won\u2019t switch it on", false], ["hold on, sure about it?", false]]) assert.equal(saysYes(said(owner, { content: t })), expected, t);
});

test("namesConnector: by a word of the connector's own name", () => {
  const m = (content) => said(owner, { content });
  for (const [t, c, expected] of [
    ["they may see my calendar", "claude_ai_Google_Calendar", true], ["open my mail", "claude_ai_Gmail", true], ["open Gmail", "claude_ai_Gmail", true], ["share the drive", "claude_ai_Google_Drive", true],
    ["they may see my calendar", "claude_ai_Gmail", false], ["open google for them", "claude_ai_Google_Drive", false], ["yes", "notion", false], ["notion is fine", "notion", true],
  ]) assert.equal(namesConnector(m(t), c), expected, `${t}: ${c}`);
});

test("notice and list: fixed words, keys as npubs, and that a person let in can't wake the agent and has to mention it", () => {
  const npub = npubEncode(alice.pubkey);
  const state = { on: true, people: [alice.pubkey], open: ["cal"], seen: ["cal", "mail"], available: true };
  for (const action of ["on", "add"]) assert.match(notice({ action, people: [alice.pubkey], link: "LINK", state }), new RegExp(`^At your word \\(LINK\\), .*${npub}.*can't wake me.*mention me with @, also in a direct message`));
  assert.match(notice({ action: "remove", people: [alice.pubkey], link: "L" }), new RegExp(`no longer take messages from ${npub}, unless it is one of your own agents\\.$`));
  assert.match(notice({ action: "off", link: "L" }), /from you and your own agents alone now.*kept for the next time/);
  assert.match(notice({ action: "open", connectors: ["cal"], link: "L" }), /now use cal for the other people/);
  assert.match(notice({ action: "close", connectors: ["cal"], link: "L" }), /no longer use cal for other people/);
  const shown = listText(state);
  assert.match(shown, /talk to you: on\..*1 of 7.*open for them: cal\. Connectors you have used, all shut for them: mail\.\nThey can't wake you while you sleep, and they have to mention you with @, also in a direct message with you\./s);
  assert.match(listText({ on: false, paused: true, reason: "plan", people: [alice.pubkey], open: [] }), /paused, because I work on your Claude plan/);
  assert.match(listText(null), /has no switch for other people yet.*may still be heard/);
});

test("keyArg: hex or npub1; the owner's key and the agent's own are refused", () => {
  const ctx = { owner: owner.pubkey, self: agent.pubkey };
  assert.deepEqual(keyArg(npubEncode(alice.pubkey), ctx), { key: alice.pubkey });
  assert.deepEqual(keyArg("nope", ctx), { refusal: "bad-key" });
  assert.deepEqual(keyArg(undefined, ctx), { refusal: "bad-key" });
  assert.deepEqual(keyArg(owner.pubkey, ctx), { refusal: "owner-key" });
  assert.deepEqual(keyArg(agent.pubkey, ctx), { refusal: "own-key" });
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
