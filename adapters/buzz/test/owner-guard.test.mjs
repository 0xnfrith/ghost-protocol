// Tests of the owner's guard on a hosted agent's Buzz tools (src/owner-guard.mjs): the lists, the `/allow` words, and the check of the owner's signed message that is kept in a file. Real signatures throughout:
// an event the owner signed is believed, and one that is edited, signed by someone else, of another kind or kept in a file that is not JSON allows nothing. Nothing touches a relay or a model.
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, test } from "node:test";
import { finalizeEvent, generateSecretKey, getPublicKey } from "nostr-tools/pure";
import { DESTRUCTIVE, OFF, SAFE, allowedTools, allows, answer, classify, keptEvent, parseAllow, refusal, serverToolKind } from "../src/owner-guard.mjs";
import { tempDir } from "./helpers.mjs";

const WORK = tempDir("owner-guard");
after(() => rmSync(WORK, { recursive: true, force: true }));

const ownerKey = generateSecretKey();
const OWNER = getPublicKey(ownerKey);
const otherKey = generateSecretKey();
const sign = (content, { key = ownerKey, kind = 9, created_at = 1_800_000_000 } = {}) => JSON.parse(JSON.stringify(finalizeEvent({ kind, created_at, content, tags: [["h", "room-1"]] }, key)));
let files = 0;
const keep = (event) => {
  const file = join(WORK, `guard${++files}.json`);
  writeFileSync(file, JSON.stringify({ event }));
  return file;
};
const allowed = (event, owner = OWNER) => [...allowedTools(keep(event), owner)].sort();

test("the three lists name every tool once, and the destructive ones are destructive-deny's and `repo`", () => {
  const all = [...DESTRUCTIVE, ...SAFE, ...OFF];
  assert.deepEqual(all, [...new Set(all)], "no tool on two lists");
  const hook = readFileSync(join(import.meta.dirname, "..", "hooks", "destructive-deny.py"), "utf8").match(/^DESTRUCTIVE = \(([^)]*)\)/m)[1].match(/"([a-z_]+)"/g).map((q) => q.slice(1, -1));
  assert.deepEqual([...DESTRUCTIVE].sort(), [...hook, "repo"].sort());
  for (const tool of DESTRUCTIVE) assert.equal(classify(tool), "destructive", tool);
  for (const tool of SAFE) assert.equal(classify(tool), "safe", tool);
  for (const tool of [...OFF, "a_tool_a_newer_build_adds", "", "Delete"]) assert.equal(classify(tool), "off", tool);
});

test("`/allow` words: the list, none, all, names, and what is not a tool", () => {
  assert.deepEqual(parseAllow("/allow"), { show: true });
  assert.deepEqual(parseAllow("  /ALLOW  "), { show: true });
  assert.deepEqual(parseAllow("/allow none"), { tools: [], unknown: [] });
  assert.deepEqual(parseAllow("/allow all"), { tools: DESTRUCTIVE, unknown: [] });
  assert.deepEqual(parseAllow("/allow ALL"), { tools: DESTRUCTIVE, unknown: [] });
  assert.deepEqual(parseAllow("/allow all."), { tools: DESTRUCTIVE, unknown: [] });
  assert.deepEqual(parseAllow("/allow delete, `channel_archive`; delete"), { tools: ["delete", "channel_archive"], unknown: [] });
  assert.deepEqual(parseAllow("/allow `delete`."), { tools: ["delete"], unknown: [] });
  assert.deepEqual(parseAllow("/allow repo!"), { tools: ["repo"], unknown: [] });
  assert.deepEqual(parseAllow("@Agent nostr:npub1abc123 /allow repo"), { tools: ["repo"], unknown: [] });
  assert.deepEqual(parseAllow("/allow\nrepo"), { tools: ["repo"], unknown: [] });
  for (const not of ["allow delete", "please /allow delete", "/allowed delete", "/allowdelete", "", "/stop", null, undefined, 7]) assert.equal(parseAllow(not), null, String(not));
});

test("an `/allow` is a tool, `all` alone or `none` alone and nothing else: a word that is none of them refuses the whole message and is named", () => {
  // What a sentence makes of the words: the probes of the review, which an earlier reading took for every tool, eleven, and two tools.
  assert.deepEqual(parseAllow("/allow nothing at all"), { tools: [], unknown: ["nothing", "at", "all"] });
  assert.deepEqual(parseAllow("/allow only delete, not all of them"), { tools: [], unknown: ["only", "not", "all", "of", "them"] });
  assert.deepEqual(parseAllow("/allow delete but never channel_delete"), { tools: [], unknown: ["but", "never"] });
  assert.deepEqual(parseAllow("/allow none of the above"), { tools: [], unknown: ["none", "of", "the", "above"] });
  assert.deepEqual(parseAllow("/allow all frob"), { tools: [], unknown: ["all", "frob"] });
  assert.deepEqual(parseAllow("/allow all delete"), { tools: [], unknown: ["all"] });
  assert.deepEqual(parseAllow("/allow none delete"), { tools: [], unknown: ["none"] });
  assert.deepEqual(parseAllow("/allow frobnicate"), { tools: [], unknown: ["frobnicate"] });
  assert.deepEqual(parseAllow("/allow delete frob frob"), { tools: [], unknown: ["frob"] });
  for (const text of ["/allow nothing at all", "/allow only delete, not all of them", "/allow delete but never channel_delete", "/allow all frob"]) {
    assert.deepEqual(allowed(sign(text)), [], `${text} allows nothing`);
  }
});

test("a tool of the agent's own server that deletes is known by its name, and can be allowed by it", () => {
  for (const tool of ["delete", "repo", "delete_note", "removeMember", "purge-all", "channel_leave", "cancel_order", "APIDelete", "RMKey"]) assert.equal(serverToolKind(tool), "destructive", tool);
  for (const tool of ["send_request", "list_posts", "undeleted", "removed_list", "buy_relay", "downloadStorage", ""]) assert.equal(serverToolKind(tool), "safe", tool);
  assert.deepEqual(parseAllow("/allow delete_note"), { tools: ["delete_note"], unknown: [] });
  for (const word of ["list_posts", "remove", "delete-note", "undelete_note", "delete__note", "_delete_"]) assert.deepEqual(parseAllow(`/allow ${word}`).unknown, [word], word);
  assert.equal(allows(new Set(["delete_note"]), "delete_note"), true);
  assert.equal(allows(new Set(["delete_note"]), "delete_post"), false);
  assert.equal(allows(new Set(DESTRUCTIVE), "delete_post"), true, "`/allow all`");
  assert.equal(allows(new Set(DESTRUCTIVE.slice(1)), "delete_post"), false);
});

test("the owner's signed `/allow` allows what it names, and nothing else", () => {
  assert.deepEqual(allowed(sign("/allow delete repo")), ["delete", "repo"]);
  assert.deepEqual(allowed(sign("/allow all")), [...DESTRUCTIVE].sort());
  assert.deepEqual(allowed(sign("/allow none")), []);
  assert.deepEqual(allowed(sign("/allow")), [], "a message that only asks for the list allows nothing");
  assert.deepEqual(allowed(sign("/allow frobnicate")), []);
});

test("a message that does not check allows nothing: edited, another author, another kind, another owner", () => {
  const good = sign("/allow delete");
  assert.deepEqual(allowed(good), ["delete"]);
  assert.deepEqual(allowed({ ...good, content: "/allow all" }), [], "its words were changed after it was signed");
  assert.deepEqual(allowed({ ...good, sig: "0".repeat(128) }), [], "a signature that is not its own");
  assert.deepEqual(allowed({ ...good, id: "0".repeat(64) }), [], "an id that is not its own");
  assert.deepEqual(allowed({ ...good, created_at: good.created_at + 1 }), [], "a time that was changed");
  assert.deepEqual(allowed(sign("/allow all", { key: otherKey })), [], "signed by another key");
  assert.deepEqual(allowed(sign("/allow all", { kind: 1 })), [], "not a message");
  assert.deepEqual(allowed(good, getPublicKey(otherKey)), [], "another owner");
  assert.deepEqual(allowed(good, ""), [], "no owner");
  assert.deepEqual(allowed({ pubkey: OWNER, kind: 9, content: "/allow all" }), [], "an event that was never signed");
  assert.deepEqual(allowed(null), []);
  assert.deepEqual(allowed("text"), []);
  assert.deepEqual(allowed([good]), []);
});

test("a file that is missing, not JSON, empty, a link to nothing or without an event allows nothing", () => {
  assert.deepEqual([...allowedTools(join(WORK, "nope.json"), OWNER)], []);
  assert.deepEqual([...allowedTools("", OWNER)], []);
  const bad = join(WORK, "bad.json");
  for (const text of ["", "not json", "[]", "null", "{}", '{"event":5}', '{"event":null}']) {
    writeFileSync(bad, text);
    assert.deepEqual([...allowedTools(bad, OWNER)], [], JSON.stringify(text));
  }
  const dangling = join(WORK, "dangling.json");
  symlinkSync(join(WORK, "gone.json"), dangling);
  assert.deepEqual([...allowedTools(dangling, OWNER)], []);
  mkdirSync(join(WORK, "a-folder.json"));
  assert.deepEqual([...allowedTools(join(WORK, "a-folder.json"), OWNER)], []);
});

test("keptEvent gives the event only when it checks and names tools: an `/allow` that only asks for the list is none", () => {
  const good = sign("/allow delete");
  assert.deepEqual(JSON.parse(JSON.stringify(keptEvent(keep(good), OWNER))), good);
  assert.equal(keptEvent(keep(sign("/allow")), OWNER), null);
  assert.equal(keptEvent(keep(sign("hello")), OWNER), null);
  assert.equal(keptEvent(keep({ ...good, content: "/allow all" }), OWNER), null);
  assert.equal(keptEvent(keep(good), getPublicKey(otherKey)), null);
  assert.deepEqual(keptEvent(keep(sign("/allow none")), OWNER)?.content, "/allow none", "none is kept: an older all must not come back over it");
});

test("what is said: the refusal names the tool and how to allow it, never an argument; the answer is the list as it stands", () => {
  for (const tool of DESTRUCTIVE) {
    const r = refusal(tool);
    assert.ok(r.includes(`\`${tool}\``) && r.includes(`/allow ${tool}`) && r.includes("direct message") && r.includes("Nothing was changed"), r);
  }
  for (const tool of [...OFF, "something_new"]) {
    const r = refusal(tool);
    assert.ok(r.includes(`\`${tool}\``) && !r.includes("/allow") && r.includes("Don't retry"), r);
  }
  assert.match(answer([]), /^I can't delete, archive, leave or remove anything in Buzz/);
  assert.match(answer(["delete", "repo"]), /^You've allowed me to use: `delete`, `repo`\. Every other delete, archive, leave or remove is still refused\./);
  assert.match(answer(DESTRUCTIVE), /^You've allowed me to use every tool that deletes/);
  assert.match(answer(["delete"], ["frob"]), /^You've allowed me to use: `delete`\..* I didn't change anything: I take `\/allow` with tool names, or `all` alone, or `none` alone, and I didn't recognise `frob`\./);
  assert.match(answer([], ["a", "b"]), /I didn't recognise `a`, `b`\./);
  assert.match(answer([]), /\/allow all`, or `\/allow none`\.$/);
});
