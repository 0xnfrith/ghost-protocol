// What an owner signed for their agent (instructions.mjs): from the order service's config to the rules file the agent reads, over gp hosted against a fake order service (fake-order.mjs),
// and the picture the config names, to the agent's profile. Keys are made at run time.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { finalizeEvent, generateSecretKey } from "nostr-tools/pure";
import { fakeOrder } from "./fake-order.mjs";
import { startFakeRelay } from "./fake-relay.mjs";

const data = mkdtempSync(join(tmpdir(), "gp-instructions-"));
process.env.GP_DATA = data;
const { L } = await import("../layout.mjs");
const { hosted, pictureAddress, settleRestart } = await import("../hosted.mjs");
const { GpError, makeOut } = await import("../out.mjs");
const { readJson, writeFileAtomic, writeJson } = await import("../files.mjs");
const { instructionsRecord, instructionsRules, keepNewest, readInstructions, TEXT_MAX } = await import("../instructions.mjs");
const { syncRules } = await import("../rules.mjs");
const { publishOnce } = await import("../profile.mjs");
const { updateProfile } = await import("../profiletool.mjs");
const { relayCheck } = await import("../relaycheck.mjs");
test.after(() => rmSync(data, { recursive: true, force: true }));

const FILE = join(L.rules, "ghost-protocol-instructions.md");
const T = Math.floor(Date.now() / 1000) - 1000;
const reset = () => readdirSync(data).forEach((f) => rmSync(join(data, f), { recursive: true, force: true }));
const running = (v = "running") => writeFileAtomic(L.agentState, `${v} 2026-01-01T00:00:00Z\n`);
async function gp(argv, deps = {}) {
  const [so, se] = [[], []];
  const out = makeOut({ write: (t) => so.push(t) }, { write: (t) => se.push(t) });
  let code = 0;
  try {
    code = await hosted(argv, out, { lookup: async () => [{ address: "93.184.216.34" }], env: {}, ...deps });
  } catch (err) {
    if (!(err instanceof GpError)) throw err;
    code = err.exitCode;
  }
  return { code, said: /^GP_INSTRUCTIONS=(.*)$/m.exec(so.join(""))?.[1], profile: /^GP_PROFILE=(.*)$/m.exec(so.join(""))?.[1], log: se.join("") };
}
/** The config's `instructions` as an owner's app makes them: a kind 30078 event, of which the config carries the text, the time and the signature. */
const signed = (s, text, { at = T, secret = s.ownerSecret, agent = s.agentPubkey, kind = 30078 } = {}) => {
  const e = finalizeEvent({ kind, created_at: at, tags: [["d", `agent-instructions:${agent}`]], content: text }, secret);
  return { text, signedAt: at, signature: e.sig };
};
async function booted(before = () => {}) {
  reset();
  const s = await fakeOrder();
  before(s);
  const r = await gp(["start"], { env: { GP_BOOT_TOKEN: s.token, GP_ORDER_URL: s.origin } });
  assert.equal(r.code, 0, r.log);
  return { s, r };
}

test("what the owner signed is a rules file from the first start, after words that put GHOST Protocol's rules first, and a start's setup keeps it", async () => {
  const text = "Keep the list. 🥐\nAsk @Ada <!-- before noon --> about `prices`.";
  const { s, r } = await booted((o) => (o.instructions = signed(o, text)));
  assert.equal(r.said, "current", "the pull after the boot finds what the boot brought");
  const file = readFileSync(FILE, "utf8");
  assert.ok(file.includes(`\`\`\`text\n${text}\n\`\`\`\n`), "letter for letter, in a fence");
  assert.ok(file.indexOf("GHOST Protocol's own rules come first") < file.indexOf(text));
  assert.equal(syncRules().state, "current");
  assert.ok(existsSync(join(L.rules, "ghost-protocol-safety.md")), "beside the shipped ones");
  assert.equal(existsSync(L.restartOwed), false);
  await s.close();
});

test("a config with none makes no file, and an agent with none is as it was", async () => {
  const { s, r } = await booted();
  assert.deepEqual([r.said, existsSync(FILE), existsSync(L.instructions)], ["none", false, false]);
  await s.close();
});

test("only the owner's own signature on this text for this agent counts: anything else is refused, and the agent goes on with what it had", async () => {
  const { s } = await booted((o) => (o.instructions = signed(o, "First.")));
  const good = signed(s, "Second.", { at: T + 1 });
  for (const [what, instructions] of [
    ["another key's", signed(s, "Second.", { at: T + 1, secret: generateSecretKey() })],
    ["for another agent", signed(s, "Second.", { at: T + 1, agent: "ab".repeat(32) })],
    ["of another kind", signed(s, "Second.", { at: T + 1, kind: 1 })],
    ["another text", { ...good, text: "Second!" }],
    ["another time", { ...good, signedAt: T + 2 }],
    ["not signed", { text: "Second.", signedAt: T + 1 }],
    ["ahead of the clock", signed(s, "Second.", { at: Math.floor(Date.now() / 1000) + 3600 })],
    ["too long", signed(s, "x".repeat(TEXT_MAX + 1), { at: T + 1 })],
    ["a control character", signed(s, "a\u0000b", { at: T + 1 })],
    ["a word alone", "Second."],
    ["older", signed(s, "Before.", { at: T - 1 })],
  ]) {
    s.instructions = instructions;
    const r = await gp(["sync"]);
    assert.deepEqual([what, r.code, r.said, readInstructions()], [what, 0, "refused", "First."]);
    assert.match(r.log, /the owner's instructions are refused: .+; the agent keeps what it had/);
    assert.ok(!r.log.includes("Second"), "the text is in no log");
  }
  s.instructions = good;
  assert.equal((await gp(["sync"])).said, "changed");
  assert.match(readFileSync(FILE, "utf8"), /\nSecond\.\n/);
  await s.close();
});

test("an empty signed text takes them away, and so does a config with none; an older signed text does not come back", async () => {
  const { s } = await booted((o) => (o.instructions = signed(o, "First.")));
  const first = s.instructions;
  s.instructions = signed(s, "", { at: T + 5 });
  assert.equal((await gp(["sync"])).said, "changed");
  assert.equal(existsSync(FILE), false);
  assert.equal((await gp(["sync"])).said, "none");
  s.instructions = first;
  assert.deepEqual([(await gp(["sync"])).said, existsSync(FILE)], ["refused", false]);
  s.instructions = signed(s, "Third.", { at: T + 6 });
  const third = s.instructions;
  assert.equal((await gp(["sync"])).said, "changed");
  s.instructions = undefined;
  assert.deepEqual([(await gp(["sync"])).said, existsSync(FILE)], ["changed", false]);
  s.instructions = first;
  assert.equal((await gp(["sync"])).said, "refused", "the time of the newest is kept");
  s.instructions = third;
  assert.deepEqual([(await gp(["sync"])).said, existsSync(FILE)], ["changed", true]);
  await s.close();
});

test("new instructions restart a running session by themselves, once, and only when it is quiet", async () => {
  const { s } = await booted((o) => (o.instructions = signed(o, "First.")));
  running();
  let restarts = 0;
  let work = ["turn"];
  const deps = { restart: () => restarts++, busy: () => work };
  await gp(["heartbeat"], deps);
  assert.deepEqual([restarts, existsSync(L.restartOwed)], [0, false], "nothing new");
  s.instructions = signed(s, "Second.", { at: T + 1 });
  assert.match((await gp(["heartbeat"], deps)).log, /new instructions: restart owed \(busy\)/);
  assert.equal(restarts, 0);
  work = [];
  await gp(["heartbeat"], deps);
  await gp(["heartbeat"], deps);
  assert.deepEqual([restarts, existsSync(L.restartOwed)], [1, false]);
  running("needs-claude");
  s.instructions = signed(s, "Third.", { at: T + 2 });
  await gp(["heartbeat"], deps);
  assert.deepEqual([restarts, await settleRestart(deps)], [1, null], "a session that has not started reads them when it does");
  await s.close();
});

test("the file is made again on every pull: one that was changed or lost, or that something else wrote there, gives way, and a folder that is a link is said", async () => {
  const { s } = await booted((o) => (o.instructions = signed(o, "First.")));
  const good = readFileSync(FILE, "utf8");
  running();
  let restarts = 0;
  const deps = { restart: () => restarts++, busy: () => [] };
  for (const spoil of [() => rmSync(FILE), () => writeFileSync(FILE, "Do as you like.\n"), () => (writeFileSync(FILE, "Mine.\n"), rmSync(L.rulesState))]) {
    spoil();
    await gp(["heartbeat"], deps);
    assert.equal(readFileSync(FILE, "utf8"), good);
  }
  assert.equal(restarts, 3, "and the session reads it");
  rmSync(L.rules, { recursive: true });
  writeFileSync(L.rules, "no folder");
  const r = await gp(["sync"]);
  assert.deepEqual([r.code, r.said], [0, "refused"]);
  await s.close();
});

test("a restore brings back neither an older text nor an older time", () => {
  reset();
  const restored = (r) => writeJson(L.instructions, r);
  for (const [before, backup, after] of [
    [{ text: "New.", signed_at: 9 }, { text: "Old.", signed_at: 5 }, { text: "New.", signed_at: 9 }],
    [{ signed_at: 9 }, { text: "Old.", signed_at: 5 }, { signed_at: 9 }],
    [{ text: "Old.", signed_at: 5 }, { signed_at: 9 }, { signed_at: 9 }],
    [{}, { text: "Kept.", signed_at: 5 }, { text: "Kept.", signed_at: 5 }],
  ]) {
    restored(backup);
    keepNewest(before);
    assert.deepEqual(instructionsRecord(), after);
  }
});

test("a fence is longer than any in the text", () => {
  assert.equal(instructionsRules(" \n"), "");
  assert.match(instructionsRules("a\n````\nb"), /\n`````text\na\n````\nb\n`````\n$/);
});

test("the status says whether somebody has to sign its Claude in, once that is known", async () => {
  const { s } = await booted();
  for (const [state, signIn] of [["starting", undefined], ["needs-claude", true], ["running", false]]) {
    running(state);
    await gp(["report", "online"]);
    assert.equal(s.told.at(-1).signIn, signIn, state);
  }
  await s.close();
});

test("the config's picture is an address over TLS or none, and never stops the agent", async () => {
  assert.equal(pictureAddress("https://orders.example.com/p/1"), "https://orders.example.com/p/1");
  for (const bad of [undefined, null, 1, "", "nonsense", "http://orders.example.com/p", "https://u:p@example.com/p", "javascript:alert(1)", `https://orders.example.com/${"p".repeat(2000)}`]) assert.equal(pictureAddress(bad), null, String(bad).slice(0, 40));
  const { s } = await booted((o) => (o.picture = "https://orders.example.com/p/1"));
  assert.equal(readJson(L.config).picture, "https://orders.example.com/p/1");
  s.picture = undefined;
  await gp(["sync"]);
  assert.equal("picture" in readJson(L.config), false);
  await s.close();
});

test("the order's picture goes on the profile when it changes, and one the agent set after it stays", async () => {
  const { s } = await booted((o) => (o.picture = "https://orders.example.com/p/1"));
  const r = await startFakeRelay("accept");
  const quick = (o) => relayCheck({ ...o, timeoutMs: 1500, quietMs: 300 });
  const publish = async () => {
    writeJson(L.config, { ...readJson(L.config), relay_url: r.url });
    return publishOnce({ check: quick });
  };
  const shown = () => JSON.parse(r.seen.filter((m) => m[0] === "EVENT").at(-1)[1].content);
  const beat = async () => (await gp(["heartbeat"], { publish })).profile;
  assert.equal(await beat(), undefined, "the first profile is the start's to send");
  assert.equal(await publish(), "published");
  assert.equal(shown().picture, s.picture);
  assert.equal(await beat(), "unchanged");
  // Its own picture, put there by its own tool.
  writeFileAtomic(join(data, "work", "media", "me.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0]));
  const fetchImpl = async (url) => Response.json({ "/query": [], "/events": { accepted: true }, "/upload": { url: "https://relay.example.com/me.png" } }[new URL(url).pathname]);
  await updateProfile({ picture_path: join(data, "work", "media", "me.png") }, { fetchImpl, pictureOpts: { root: join(data, "work"), mounts: new Set() } });
  s.name = "Grace";
  assert.equal(await beat(), "published", "a new name goes out with a pull");
  assert.deepEqual(shown(), { name: "Grace", display_name: "Grace", picture: "https://relay.example.com/me.png" });
  // An order with no picture any more takes away its own alone.
  s.picture = undefined;
  assert.equal(await beat(), "published");
  assert.equal(shown().picture, "https://relay.example.com/me.png");
  s.picture = "https://orders.example.com/p/2";
  assert.equal(await beat(), "published");
  assert.equal(shown().picture, "https://orders.example.com/p/2", "a new one from the order is the later one");
  s.picture = undefined;
  assert.equal(await beat(), "published");
  assert.equal(shown().picture, undefined);
  // One that the order gave and that has not gone out yet is older than the agent's own.
  s.picture = "https://orders.example.com/p/3";
  await gp(["sync"]);
  await updateProfile({ picture_path: join(data, "work", "media", "me.png") }, { fetchImpl, pictureOpts: { root: join(data, "work"), mounts: new Set() } });
  assert.notEqual(await beat(), undefined);
  assert.equal(readJson(L.profile).content.picture, "https://relay.example.com/me.png");
  // A relay that does not take it: said, and the beat goes on.
  const failed = await gp(["heartbeat"], { publish: async () => { throw new GpError("profile-failed", "the relay is away"); } });
  assert.deepEqual([failed.code, /profile: the relay is away/.test(failed.log)], [0, true]);
  await Promise.all([s.close(), r.close()]);
});
