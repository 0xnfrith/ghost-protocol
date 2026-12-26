// gp hosted others (others.mjs) against a fake order service: the light pull, what the owner gives and takes away, what is owed while the service does not answer, the hand-over of the people from before the
// switch, and what every status and the profile say of it.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { fakeOrder } from "./fake-order.mjs";

const data = mkdtempSync(join(tmpdir(), "gp-others-"));
process.env.GP_DATA = data;
const { L } = await import("../layout.mjs");
const { hosted, reportStatus } = await import("../hosted.mjs");
const { accountOf, changeOthers, keepOthers } = await import("../others.mjs");
const { profileTags } = await import("../profile.mjs");
const { makeOut, GpError } = await import("../out.mjs");
const { readJson, writeJson } = await import("../files.mjs");
const { finalizeEvent, generateSecretKey } = await import("nostr-tools/pure");
test.after(() => rmSync(data, { recursive: true, force: true }));

const [A, B] = ["a1".repeat(32), "b2".repeat(32)];
const state = (more = {}) => ({ on: true, people: [A], open: [], rev: 3, available: true, imported: true, ...more });
const heard = () => readJson(L.allowlist).entries.map((e) => e.pubkey);
async function gp(argv, deps = {}) {
  const so = [];
  try {
    await hosted(argv, makeOut({ write: (t) => so.push(t) }, { write: () => {} }), { lookup: async () => [{ address: "93.184.216.34" }], publish: async () => "published", ...deps });
  } catch (err) {
    if (!(err instanceof GpError)) throw err;
    so.push(`GP_ERROR=${err.code}\n`);
  }
  return so.join("");
}
const change = (c) => gp(["others", "change"], { stdin: Readable.from([JSON.stringify(c)]) });
async function booted(others) {
  for (const f of readdirSync(data)) rmSync(join(data, f), { recursive: true, force: true });
  const s = await fakeOrder();
  s.others = others;
  await gp(["start"], { env: { GP_BOOT_TOKEN: s.token, GP_ORDER_URL: s.origin } });
  s.says = (content, tags = [], created_at = Math.floor(Date.now() / 1000)) => JSON.parse(JSON.stringify(finalizeEvent({ kind: 9, created_at, content, tags: [["h", "dm"], ...tags] }, s.ownerSecret)));
  return s;
}

test("the light pull takes the list alone; a service with no switch leaves things as they were", async () => {
  const s = await booted(state());
  assert.deepEqual([heard(), readJson(L.others).on], [[A], true]);
  Object.assign(s.others, { on: false, rev: 4 });
  s.name = "Another name";
  assert.match(await gp(["others"]), /^GP_OTHERS=ok$/m);
  assert.deepEqual([heard(), readJson(L.others).on, readJson(L.others).people], [[], false, [A]]);
  assert.notEqual(readJson(L.config).name, "Another name");
  s.others = undefined;
  s.senders = [s.ownerPubkey, B];
  await gp(["others"]);
  assert.deepEqual([heard(), existsSync(L.others)], [[B], false]);
  s.configStatus = 503;
  assert.match(await gp(["others"]), /^GP_ERROR=order-unreachable$/m);
  assert.deepEqual(heard(), [B]);
  await s.close();
});

test("with a service that has no switch, what the owner takes away changes nothing, and is said to be refused", async () => {
  const s = await booted(undefined);
  s.senders = [s.ownerPubkey, A];
  const event = s.says("let them talk to you", [["p", B], ["p", s.agentPubkey]]);
  await gp(["others"]);
  writeJson(L.allowlist, { ...readJson(L.allowlist), entries: [...readJson(L.allowlist).entries, { pubkey: B, source: "owner", event }] });
  for (const c of [{ remove: [A] }, { on: false }, { close: ["x"] }]) {
    assert.match(await change({ event: s.says("stop"), ...c }), /GP_OTHERS=refused\nGP_REASON=no_switch/);
    assert.deepEqual([heard(), existsSync(L.others), existsSync(L.othersOwed)], [[A, B], false, false], "also whom the owner let in by a message stays");
  }
  assert.equal(s.othersAsks, undefined);
  // The machine did not know the switch yet, and the service has one: it is asked first.
  s.others = state({ rev: 1 });
  assert.match(await change({ event: s.says("stop now"), remove: [A] }), /GP_OTHERS=done/);
  assert.deepEqual(s.others.people, []);
  await s.close();
});

test("while something is owed, a pull brings nobody back and still takes off whom the service no longer lists", async () => {
  const s = await booted(state({ people: [A, B] }));
  s.others = undefined;
  s.senders = [s.ownerPubkey, A, B];
  assert.match(await change({ event: s.says("stop"), remove: [A] }), /GP_OTHERS=owed/);
  assert.deepEqual(heard(), [B]);
  s.senders = [s.ownerPubkey, A];
  await gp(["others"]);
  assert.deepEqual(heard(), []);
  await s.close();
});

test("while something is owed, a connector that the owner closed in the tab closes here too, and nothing opens", async () => {
  const s = await booted(state({ people: [A, B], open: ["claude_ai_Calendar", "claude_ai_Mail"] }));
  s.othersStatus = 503;
  assert.match(await change({ event: s.says("stop"), remove: [A] }), /GP_OTHERS=owed/);
  Object.assign(s.others, { open: ["claude_ai_Mail", "claude_ai_Files"], rev: s.others.rev + 1 });
  await gp(["others"]);
  const { people, open } = readJson(L.others);
  assert.deepEqual([people, open, heard()], [[B], ["claude_ai_Mail"], [B]]);
  await s.close();
});

test("a take-away waits for the hand-over of the people from before, and drops nobody it does not name", async () => {
  const s = await booted(undefined);
  const event = s.says("let them talk to you", [["p", A], ["p", B], ["p", s.agentPubkey]]);
  writeJson(L.allowlist, { entries: [A, B].map((pubkey) => ({ pubkey, source: "owner", event })), used: [A, B].map((k) => `${event.id}:add:${k}`) });
  s.others = state({ on: false, people: [], imported: false, available: false, reason: "update" });
  s.othersStatus = 503;
  await gp(["others"]);
  assert.match(await change({ event: s.says("stop"), remove: [A] }), /GP_OTHERS=refused\nGP_REASON=not_ready/);
  assert.deepEqual([heard(), existsSync(L.othersOwed)], [[A, B], false]);
  s.othersStatus = undefined;
  assert.match(await change({ event: s.says("stop"), remove: [A] }), /GP_OTHERS=done/);
  assert.deepEqual([heard(), s.others.people], [[B], [B]]);
  await s.close();
});

test("one person let in after the service got the switch does not hold up the hand-over of the others, nor a take-away", async () => {
  const s = await booted(undefined);
  const say = (key, at) => ({ pubkey: key, source: "owner", event: s.says("let them talk to you", [["p", key], ["p", s.agentPubkey]], at) });
  const now = Math.floor(Date.now() / 1000);
  const entries = [say(B, now - 10), say(A, now - 1000)];
  writeJson(L.allowlist, { entries, used: entries.map((e) => `${e.event.id}:add:${e.pubkey}`) });
  s.others = state({ on: false, people: [], imported: false, available: false, reason: "update" });
  s.othersUntil = now - 500;
  await gp(["others"]);
  assert.deepEqual([heard(), s.others.people], [[A], [A]]);
  assert.match(await change({ event: s.says("stop"), remove: [A] }), /GP_OTHERS=done/);
  assert.deepEqual(heard(), []);
  await s.close();
});

test("a list of another shape is refused whole", async () => {
  const s = await booted(state());
  for (const bad of [{ on: "yes" }, { people: ["x"] }, { open: ["a b"] }, { rev: "1" }, { people: Array.from({ length: 8 }, (_, i) => String(i).repeat(64)) }]) {
    s.others = state(bad);
    s.senders = [s.ownerPubkey];
    assert.match(await gp(["others"]), /^GP_ERROR=bad-config$/m, JSON.stringify(bad));
  }
  assert.deepEqual(heard(), [A]);
  await s.close();
});

test("what gives more waits for the service's yes; what takes away holds at once and is owed until the service has it", async () => {
  const s = await booted(state());
  s.othersStatus = 503;
  const add = { event: s.says("add"), add: [B] };
  assert.match(await change(add), /GP_OTHERS=refused\nGP_REASON=unavailable/);
  assert.deepEqual(heard(), [A]);
  const off = { event: s.says("off"), on: false };
  assert.match(await change(off), /GP_OTHERS=owed/);
  assert.deepEqual([heard(), readJson(L.others).on], [[], false]);
  await gp(["sync"]);
  assert.deepEqual([heard(), s.others.on], [[], true], "a pull does not bring back what the owner took away");
  s.othersStatus = undefined;
  await gp(["sync"]);
  assert.deepEqual([heard(), s.others.on, existsSync(L.othersOwed), readJson(L.others).rev], [[], false, false, s.others.rev]);
  // Overtaken by a later word in the tab: the service refuses it, and its own list holds.
  s.othersStatus = 409;
  Object.assign(s.others, { on: true });
  assert.match(await change({ event: s.says("stop"), remove: [A] }), /GP_OTHERS=refused\nGP_REASON=conflict/, "a change the service refused is not said to be done");
  assert.deepEqual([heard(), existsSync(L.othersOwed)], [[A], false]);
  for (const [status, reason] of [[403, "not_allowed"], [409, "conflict"], [400, "bad_request"], [401, "unavailable"]]) {
    s.othersStatus = status;
    assert.deepEqual(await changeOthers(add), { state: "refused", reason });
  }
  await s.close();
});

test("an answer that a later one overtook is passed over; after a minute the service is believed again", async () => {
  const s = await booted(state({ rev: 9 }));
  const old = { owner: s.ownerPubkey, senders: [s.ownerPubkey, A, B], others: state({ people: [A, B], rev: 8 }) };
  assert.equal(keepOthers(old), "older");
  assert.deepEqual(heard(), [A]);
  assert.equal(keepOthers(old, Date.now() + 61_000), "kept");
  assert.deepEqual(heard(), [A, B]);
  await s.close();
});

test("the people the owner had let in by a message are handed over once, each with that message, and one nobody signed for is not", async () => {
  const s = await booted(undefined);
  const event = s.says("let them talk to you", [["p", B], ["p", s.agentPubkey]]);
  writeJson(L.allowlist, { entries: [{ pubkey: B, source: "owner", event }, { pubkey: A, source: "owner", event }], used: [`${event.id}:add:${B}`, `${event.id}:add:${A}`] });
  s.others = state({ on: false, people: [], imported: false, available: false, reason: "update" });
  s.othersStatus = 503;
  await gp(["others"]);
  assert.deepEqual(heard(), [B, A], "until they are taken over, the entries stay, and the allowlist judges each");
  s.othersStatus = undefined;
  await gp(["others"]);
  assert.deepEqual(s.othersAsks.at(-1), { before: [{ key: B, event }] });
  assert.deepEqual([heard(), readJson(L.others).imported, readJson(L.others).on], [[B], true, true]);
  const asked = s.othersAsks.length;
  await gp(["others"]);
  assert.equal(s.othersAsks.length, asked, "once");
  await s.close();
});

test("every status says that the connectors are shut for others, whose account it is, and the connectors seen", async () => {
  const s = await booted(state());
  await reportStatus("online");
  assert.deepEqual(s.told.at(-1).others, { account: null, seen: [] });
  writeJson(L.othersSeen, { names: ["claude_ai_Gmail"] });
  writeJson(L.claudeJson, { primaryApiKey: "made-up" });
  await reportStatus("online");
  assert.deepEqual(s.told.at(-1).others, { account: "console", seen: ["claude_ai_Gmail"] });
  writeJson(L.claudeCredentials, { claudeAiOauth: { accessToken: "made-up" } });
  assert.equal(accountOf(), "plan", "with both, the stricter one");
  rmSync(L.claudeCredentials);
  writeFileSync(L.token, "made-up\n");
  assert.equal(accountOf(), "plan");
  await s.close();
});

test("the profile says when the agent takes work from other people, and is sent again when that changes", async () => {
  const s = await booted(state());
  assert.deepEqual(profileTags(["auth"]), [["auth"], ["shared", "others"]]);
  writeJson(L.profile, { shared: true });
  assert.doesNotMatch(await gp(["others"]), /GP_PROFILE/);
  assert.match(await change({ event: s.says("off"), on: false }), /GP_PROFILE=published/);
  assert.deepEqual(profileTags(["auth"]), [["auth"]]);
  await s.close();
});

test("usage: the change is JSON of the known fields with a message", async () => {
  const s = await booted(state());
  for (const text of ["", "[]", '{"on":true}', JSON.stringify({ event: s.says("x"), senders: [] })]) assert.match(await gp(["others", "change"], { stdin: Readable.from([text]) }), /GP_ERROR=usage/, text);
  assert.match(await gp(["others", "now"]), /GP_ERROR=usage/);
  assert.equal(readFileSync(L.allowlist, "utf8").includes(A), true);
  await s.close();
});
