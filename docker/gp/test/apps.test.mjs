// gp apps (apps.mjs): the owner's switch for the apps they connected at claude.ai. The choice is one key of Claude Code's user settings; the owner's `/apps` reaches it through gp guard's watch, here on a
// virtual clock with real signatures, and a start keeps it.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { finalizeEvent, generateSecretKey, getPublicKey } from "nostr-tools/pure";

const data = mkdtempSync(join(tmpdir(), "gp-apps-"));
const etc = mkdtempSync(join(tmpdir(), "gp-apps-etc-"));
process.env.GP_DATA = data;
process.env.GP_MANAGED_DIR = join(etc, "managed-settings.d");
delete process.env.ENABLE_CLAUDEAI_MCP_SERVERS;
const { L } = await import("../layout.mjs");
const { apps, appsState, parseApps, setApps, takeApps } = await import("../apps.mjs");
const { APPS_KEY: KEY, settleApps } = await import("../claudesettings.mjs");
const { AHEAD_S, watch } = await import("../guard.mjs");
const { inList } = await import("../backup.mjs");
const { makeOut } = await import("../out.mjs");
const { readJson, writeJson } = await import("../files.mjs");
test.after(() => [data, etc].forEach((d) => rmSync(d, { recursive: true, force: true })));

const reset = () => [data, etc].forEach((d) => readdirSync(d).forEach((f) => rmSync(join(d, f), { recursive: true, force: true })));
const settings = () => readJson(L.claudeSettings);
const write = (p, text) => (mkdirSync(dirname(p), { recursive: true }), writeFileSync(p, text));
const MINE = { model: "claude-made-up-1", permissions: { allow: ["a"] } };

const T0 = 1_800_000_000_000;
const keys = { owner: generateSecretKey(), sender: generateSecretKey(), stranger: generateSecretKey() };
const OWNER = getPublicKey(keys.owner);
const sign = (content, { by = "owner", at = T0, room = "dm-1", ms = 0 } = {}) =>
  JSON.parse(JSON.stringify(finalizeEvent({ kind: 9, created_at: Math.floor(at / 1000), content, tags: [["h", room], ["ms", String(ms)]] }, keys[by])));

/** Runs the watch over looks of messages, one list a look, and gives its answers and how often the session was restarted. */
async function looks(lists, { store = { saved: {}, load() { return this.saved; }, save(v) { this.saved = JSON.parse(JSON.stringify(v)); } }, restarted = true, phase = () => "running" } = {}) {
  const r = { said: [], restarts: 0, store };
  let i = 0;
  const tools = { since: async () => lists[i] ?? [], post: async (m, text) => void r.said.push(text) };
  const take = (asked) => takeApps(asked, { phase, restart: async () => (r.restarts++, restarted) });
  const sleep = async () => {
    if (++i >= lists.length) throw Object.assign(new Error("end"), { end: true });
  };
  await watch({ tools, owner: OWNER, channel: "dm-1", apps: take, store, now: () => T0, sleep }).catch((err) => {
    if (!err.end) throw err;
  });
  return r;
}

test("the words: /apps, /apps on and /apps off alone, in any case, with a mention or not; other words after /apps are named as not taken, and anything else is none", () => {
  for (const s of ["/apps", "!apps", " /Apps ", "@Agent /apps"]) assert.deepEqual(parseApps(s), { show: true }, s);
  for (const s of ["/apps on", "!APPS On", "/apps on."]) assert.deepEqual(parseApps(s), { on: true }, s);
  for (const s of ["/apps off", "/apps  off\n", "@Agent /apps off!"]) assert.deepEqual(parseApps(s), { on: false }, s);
  for (const s of ["/apps offline", "/apps off please", "/apps true", "/apps on off"]) assert.deepEqual(parseApps(s), { unknown: true }, s);
  for (const s of ["/application", "turn /apps off", "apps off", "/appson", "", null]) assert.equal(parseApps(s), null, String(s));
});

test("unset is on, off is the one key set to true, on takes it out again and writes no false, and every other setting stays", () => {
  reset();
  assert.deepEqual(appsState({}), { on: true, by: "default" });
  assert.equal(setApps(true), false, "on is there already: nothing is written");
  assert.equal(existsSync(L.claudeSettings), false);
  writeJson(L.claudeSettings, MINE);
  assert.equal(setApps(false), true);
  assert.deepEqual(settings(), { ...MINE, [KEY]: true });
  assert.deepEqual(appsState({}), { on: false, by: "owner" });
  assert.equal(setApps(false), false);
  assert.equal(setApps(true), true);
  assert.deepEqual(settings(), MINE);
  writeJson(L.claudeSettings, { ...MINE, [KEY]: false });
  assert.deepEqual(appsState({}), { on: true, by: "default" });
});

test("a value that does not read counts as off, and a start makes it so; true, false and none are left as they are", () => {
  reset();
  for (const v of ["yes", "false", 0, null, {}]) {
    writeJson(L.claudeSettings, { ...MINE, [KEY]: v });
    assert.deepEqual(appsState({}), { on: false, by: "owner" }, JSON.stringify(v));
    const s = settings();
    assert.match(settleApps(s), /are off/);
    assert.deepEqual(s, { ...MINE, [KEY]: true });
  }
  for (const s of [{ ...MINE, [KEY]: true }, { ...MINE, [KEY]: false }, MINE]) {
    const kept = structuredClone(s);
    writeJson(L.claudeSettings, s);
    assert.equal(settleApps(kept), "");
    assert.deepEqual(kept, s);
  }
  // a file that is no JSON is read as empty by a start: an off in it is carried over, an on is not made an off
  for (const [text, off] of [[`{"${KEY}": true, "model": }`, true], [`{"${KEY}": false,`, false], ["{", false]]) {
    write(L.claudeSettings, text);
    const s = readJson(L.claudeSettings);
    settleApps(s);
    assert.deepEqual(s, off ? { [KEY]: true } : {}, text);
  }
});

test("the owner's /apps off and /apps on change it, restart the session once each, and say when it holds; the same again changes and restarts nothing", async () => {
  reset();
  writeJson(L.claudeSettings, MINE);
  const off = await looks([[sign("/apps off")]]);
  assert.deepEqual(settings(), { ...MINE, [KEY]: true });
  assert.equal(off.restarts, 1);
  assert.match(off.said[0], /are off for me and for my helpers\. I'm restarting my session now, and it holds from then on, and after every restart and update\. The tools I came with stay\./);
  const again = await looks([[sign("/apps off", { at: T0 + 1000 })]]);
  assert.equal(again.restarts, 0);
  assert.match(again.said[0], /^Nothing to change\. .*are off for me/);
  const on = await looks([[sign("/apps on")]]);
  assert.deepEqual(settings(), MINE);
  assert.equal(on.restarts, 1);
  assert.match(on.said[0], /are on for me again\. .*later shows up only after a restart\./);
});

test("nobody else's message counts, nor the owner's in a room, nor one with a changed text: nothing is written, restarted or answered", async () => {
  reset();
  const forged = { ...sign("/apps"), content: "/apps off" };
  const r = await looks([[sign("/apps off", { by: "sender" }), sign("/apps off", { by: "stranger" }), sign("/apps off", { room: "room-2" }), forged, { ...sign("/apps off", { by: "stranger" }), pubkey: OWNER }]]);
  assert.deepEqual([r.said, r.restarts, existsSync(L.claudeSettings)], [[], 0, false]);
});

test("each message is done once, also after a restart of the watch; an older one never undoes a newer one, and of several in one look the newest counts, by its milliseconds too", async () => {
  reset();
  const off = sign("/apps off");
  const first = await looks([[off], [off]]);
  assert.equal(first.restarts, 1);
  const later = await looks([[off], [sign("/apps on", { at: T0 - 60_000 }), off]], { store: first.store });
  assert.equal(later.restarts, 0);
  assert.match(later.said[0], /already have a newer/);
  assert.equal(settings()[KEY], true);
  const many = await looks([[sign("/apps on", { ms: 900 }), sign("/apps off", { ms: 500 }), sign("/apps on", { ms: 100 })]]);
  assert.deepEqual([many.restarts, many.said.length, KEY in settings()], [1, 1, false]);
});

test("one dated ahead of the clock is not taken, is told why, and does not hold back the owner's next word", async () => {
  reset();
  const r = await looks([[sign("/apps off", { at: T0 + (AHEAD_S + 600) * 1000 }), sign("/apps off")]]);
  assert.equal(r.said.length, 2);
  assert.ok(r.said.some((s) => /did not take that `\/apps`: it is dated 15 minutes ahead/.test(s)));
  assert.deepEqual([r.restarts, settings()[KEY]], [1, true]);
});

test("/apps alone is left to the running agent, and is answered here while none runs; other words change nothing and are told what is taken", async () => {
  reset();
  assert.deepEqual((await looks([[sign("/apps")]])).said, []);
  assert.match((await looks([[sign("/apps")]], { phase: () => "needs-claude" })).said[0], /are on for me\..*send `\/apps off`/);
  const r = await looks([[sign("/apps offline")]]);
  assert.match(r.said[0], /^I didn't change anything: I take `\/apps off`, `\/apps on`, or `\/apps` alone\./);
  assert.deepEqual([r.restarts, existsSync(L.claudeSettings)], [0, false]);
});

test("an agent with no session to restart keeps the choice for its next start, and a settings file that cannot be read is left as it is and said", async () => {
  reset();
  assert.match((await looks([[sign("/apps off")]], { restarted: false })).said[0], /It holds from my next start on/);
  assert.equal(settings()[KEY], true);
  write(L.claudeSettings, "{ no");
  const r = await looks([[sign("/apps on")]]);
  assert.match(r.said[0], /^I couldn't change that/);
  assert.deepEqual([r.restarts, readFileSync(L.claudeSettings, "utf8")], [0, "{ no"]);
});

test("a box that turned them off, by the variable or a managed file, says so and takes no choice; a file in the agent's own folder is said too", async () => {
  reset();
  const ask = (on, env = {}) => takeApps({ on }, { env, restart: async () => assert.fail("no restart") });
  for (const v of ["false", "0", "FALSE"]) assert.deepEqual(appsState({ ENABLE_CLAUDEAI_MCP_SERVERS: v }), { on: false, by: "box" });
  assert.equal(appsState({ ENABLE_CLAUDEAI_MCP_SERVERS: "true" }).on, true);
  assert.match(await ask(true, { ENABLE_CLAUDEAI_MCP_SERVERS: "false" }), /Whoever runs this machine turned them off/);
  for (const f of ["managed-settings.json", "managed-settings.d/50-made-up.json"]) {
    reset();
    write(join(etc, f), JSON.stringify({ [KEY]: true }));
    const env = { GP_MANAGED_DIR: process.env.GP_MANAGED_DIR };
    assert.deepEqual(appsState(env), { on: false, by: "box" }, f);
    assert.match(await ask(true, env), /Whoever runs this machine/);
  }
  assert.equal(existsSync(L.claudeSettings), false);
  reset();
  write(join(L.home, ".claude", "settings.local.json"), JSON.stringify({ [KEY]: true }));
  assert.deepEqual(appsState({}), { on: false, by: "folder" });
});

test("on a setup token or a Console account the answer to on says that no app loads with it", async () => {
  for (const [file, text, words] of [[L.token, "made-up-token\n", /setup token/], [L.claudeJson, '{"primaryApiKey":"made-up"}', /Claude Console account/]]) {
    reset();
    writeJson(L.claudeSettings, { [KEY]: true });
    write(file, text);
    const said = await takeApps({ on: true }, { env: {}, restart: async () => true });
    assert.match(said, words);
    assert.ok(!said.includes("made-up"));
  }
});

test("gp apps shows it to anyone, changes it for a person with the container, and is refused on a hosted agent, whose owner's message is the one way", () => {
  reset();
  const run = (argv, hosted, env = {}) => {
    let text = "";
    let restarts = 0;
    const code = apps(argv, makeOut({ write: (t) => (text += t) }, { write() {} }), { env, restart: () => (restarts++, true), hosted: () => hosted });
    return { text, restarts, code };
  };
  assert.match(run([], true).text, /^GP_APPS=on\nGP_APPS_BY=default\nGP_APPS_SAY=.*send `\/apps off`/m);
  assert.throws(() => run(["on"], true), (e) => e.code === "owner-only");
  assert.throws(() => run(["off"], true), (e) => e.code === "owner-only");
  assert.equal(existsSync(L.claudeSettings), false);
  const off = run(["off"], false);
  assert.match(off.text, /^GP_APPS=off\nGP_APPS_BY=owner\nGP_APPS_SAY=.*gp apps on/m);
  assert.equal(off.restarts, 1);
  assert.equal(run(["off"], false).restarts, 0);
  assert.throws(() => run(["on"], false, { CLAUDECODE: "1" }), (e) => e.code === "owner-only", "the agent's own session never turns them on");
  assert.equal(settings()[KEY], true);
  assert.match(run(["on"], false).text, /^GP_APPS=on$/m);
  assert.match(run(["off"], false, { CLAUDECODE: "1" }).text, /^GP_APPS=off$/m);
  assert.match(run(["on"], false).text, /^GP_APPS=on$/m);
  for (const argv of [["maybe"], ["on", "now"]]) assert.throws(() => run(argv, false), (e) => e.code === "usage");
});

test("the backup carries the choice and what of the owner's words was read", () => {
  for (const f of [".claude/settings.json", ".gp/guard-state.json"]) assert.equal(inList(f), true, f);
});
