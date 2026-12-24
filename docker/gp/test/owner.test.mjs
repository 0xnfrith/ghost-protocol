// The owner's settings (owner.mjs, and their one reader, hooks/lib/owner-settings.mjs) when something is wrong with the file: a broken or an unknown entry, a file
// that is no JSON, an older or a newer schema, many changes at once, and a checkout in a folder with an odd name. Made-up values only.
import { test } from "node:test";
import assert from "node:assert/strict";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { spawn, spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const data = mkdtempSync(join(tmpdir(), "gp-owner-"));
process.env.GP_DATA = data;
process.env.GP_MANAGED_DIR = join(data, "etc-managed-settings.d");
const { GPDIR, L, PLUGIN_ID } = await import("../layout.mjs");
const { GP_ROOT, shared } = await import("../paths.mjs");
const O = await import("../owner.mjs");
const S = await import("../setup.mjs");
const M = await import("../managed.mjs");
const { confirm, offer, take } = await import("../notes.mjs");
const { readJson, writeJson } = await import("../files.mjs");
const { INCLUDE } = await import("../backup.mjs");
const { ENTRIES, lastPath, readSettings } = await import(shared("owner-settings.mjs"));
const GP_DIR = fileURLToPath(new URL("..", import.meta.url));
const LAST = lastPath(L.owner);
const OWNER = "ab".repeat(32);
test.after(() => rmSync(data, { recursive: true, force: true }));

const GOOD = { schema: 1, keeps: ["spending money"], reading: { phone: true, colours: "red-green" }, ids: ["TK"], guards: { agent_marker: "[Ada]", approval_kinds: ["money"] } };
const SECRET = "a-value-nobody-may-repeat";
function fresh(file, last) {
  for (const p of [join(data, ".claude"), GPDIR, join(data, ".config"), join(data, "work"), process.env.GP_MANAGED_DIR]) rmSync(p, { recursive: true, force: true });
  mkdirSync(GPDIR, { recursive: true });
  writeJson(L.config, { name: "Ada", slug: "ada", relay_url: "wss://relay.example.com", owner: OWNER });
  writeFileSync(L.key, `${"cd".repeat(32)}\n`, { mode: 0o600 });
  if (file !== undefined) writeFileSync(L.owner, typeof file === "string" ? file : JSON.stringify(file));
  if (last !== undefined) writeFileSync(LAST, JSON.stringify(last));
}
const cli = (argv, gp = join(GP_DIR, "gp.mjs"), env = {}) => spawnSync(process.execPath, [gp, "owner", ...argv], { encoding: "utf8", env: { ...process.env, ...env } });
const value = (r, k) => r.stdout.match(new RegExp(`^GP_${k}=(.*)$`, "m"))?.[1];
const rulesText = () => readFileSync(join(L.rules, "ghost-protocol-owner.md"), "utf8");
const keptFiles = () => readdirSync(GPDIR).filter((n) => n.startsWith("owner.broken-"));
const leftovers = () => readdirSync(GPDIR).filter((n) => n.includes(".lock") || n.includes(".tmp-"));

test("one broken and one unknown entry leave all the others in force: the broken one is its last good value", () => {
  fresh({ ...GOOD, future: { a: 1 }, ids: [SECRET, 7], guards: { ...GOOD.guards, colour: "x" } }, { ...GOOD, ids: ["OPS"] });
  const r = readSettings(L.owner);
  assert.deepEqual(r.settings, { ...GOOD, ids: ["OPS"] });
  assert.deepEqual(r.broken.map(({ key, used }) => [key, used]), [["ids", "last"]]);
  assert.deepEqual(r.unknown, ["guards.colour", "future"]);
  const s = cli(["show"]);
  assert.equal(s.status, 0);
  assert.deepEqual(JSON.parse(value(s, "OWNER")), { ...GOOD, ids: ["OPS"] });
  assert.equal(value(s, "OWNER_BROKEN"), '{"ids":"last"}');
  assert.equal(value(s, "OWNER_UNKNOWN"), '["guards.colour","future"]');
  assert.ok(!(s.stdout + s.stderr).includes(SECRET));
});

test("every entry, broken alone, leaves each other one as it is, with a copy and without one", () => {
  const all = { ...GOOD, guards: { agent_marker: "[a]", owner_marker: "[b]", approval_marker: "C:", approval_kinds: ["d"], secret_shapes: [{ what: "a door code", pattern: "door-\\d{6}" }] } };
  const at = (o, key) => key.split(".").reduce((x, k) => x?.[k], o);
  for (const key of Object.keys(ENTRIES)) {
    const file = structuredClone(all);
    const [top, sub] = key.split(".");
    if (sub) file[top][sub] = { bad: SECRET };
    else file[top] = { bad: SECRET };
    for (const last of [undefined, all]) {
      fresh(file, last);
      const { settings } = readSettings(L.owner);
      for (const k of Object.keys(ENTRIES)) assert.deepEqual(at(settings, k), k === key && !last ? undefined : at(all, k), `${key} broken, ${k} read, ${last ? "a" : "no"} copy`);
    }
  }
});

test("a group that is no object, a file that is no JSON and an empty one are read from the copy; with no copy, the defaults count", () => {
  fresh({ ...GOOD, guards: "on" }, GOOD);
  assert.deepEqual(readSettings(L.owner).settings, GOOD);
  for (const text of ["{ not json", "", "[]", "null"]) {
    fresh(text, GOOD);
    assert.deepEqual(readSettings(L.owner).settings, GOOD, text);
    fresh(text);
    assert.deepEqual(readSettings(L.owner).settings, { schema: 1 }, text);
  }
  fresh();
  assert.deepEqual(readSettings(L.owner).settings, {});
  assert.deepEqual(readSettings(L.owner).broken, [], "no file is no fault");
});

test("a change keeps what this version does not know, and unset of a group takes out only what it knows", () => {
  fresh({ ...GOOD, future: 1, guards: { ...GOOD.guards, colour: "x" } });
  assert.equal(cli(["add", "ids", "ops"]).status, 0);
  assert.deepEqual(readJson(L.owner), { ...GOOD, ids: ["TK", "OPS"], future: 1, guards: { ...GOOD.guards, colour: "x" } });
  assert.deepEqual(readJson(LAST), readJson(L.owner), "a good write keeps the copy");
  assert.equal(cli(["unset", "guards"]).status, 0);
  assert.deepEqual(readJson(L.owner).guards, { colour: "x" });
  assert.equal(readJson(L.owner).future, 1);
});

test("no change writes to a broken file, and the refusal names the entry and the way to repair it", () => {
  for (const file of [{ ...GOOD, ids: SECRET }, { ...GOOD, schema: SECRET }, `{ "ids": ["${SECRET}"`]) {
    fresh(file, GOOD);
    const before = readFileSync(L.owner, "utf8");
    for (const argv of [["add", "ids", "ops"], ["set", "reading.phone", "no"], ["unset", "ids"], ["unset", "keeps"]]) {
      const r = cli(argv);
      assert.equal(r.status, 1, r.stdout);
      assert.equal(value(r, "ERROR"), "broken-owner");
      assert.match(value(r, "ERROR_MESSAGE"), /(ids must be a list|schema must be a whole number|the file is not a JSON object).*gp owner repair/);
      assert.ok(!(r.stdout + r.stderr).includes(SECRET));
    }
    assert.equal(readFileSync(L.owner, "utf8"), before);
    assert.deepEqual(readJson(LAST), GOOD);
    assert.deepEqual(leftovers(), []);
  }
});

test("gp owner repair puts the last good entries back, keeps the broken file, and the next change goes through", () => {
  for (const [file, want] of [
    [{ ...GOOD, keeps: ["b"], ids: SECRET, future: 1 }, { ...GOOD, keeps: ["b"], future: 1 }],
    [{ ...GOOD, guards: SECRET }, GOOD],
    ["{ not json", GOOD],
  ]) {
    fresh(file, GOOD);
    const before = readFileSync(L.owner, "utf8");
    const r = cli(["repair"]);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.equal(value(r, "OWNER_REPAIR"), "repaired");
    assert.deepEqual(readJson(L.owner), want);
    assert.equal(readFileSync(value(r, "OWNER_KEPT"), "utf8"), before);
    assert.equal(cli(["add", "ids", "ops"]).status, 0);
    assert.equal(value(cli(["repair"]), "OWNER_REPAIR"), "nothing-broken");
    assert.equal(keptFiles().length, 1);
  }
  fresh({ ...GOOD, ids: SECRET });
  assert.equal(cli(["repair"]).status, 0);
  const { ids: _ids, ...rest } = GOOD;
  assert.deepEqual(readJson(L.owner), rest, "with no last good value the entry goes, and the rest stay");
  mkdirSync(join(GPDIR, "x"));
  rmSync(L.owner);
  mkdirSync(L.owner);
  assert.equal(cli(["repair"]).status, 0, "a file that cannot be read is moved aside");
  assert.deepEqual(readJson(L.owner), rest);
});

test("a repair keeps the good secret shapes of a broken list, beside the last good ones and within the limit", () => {
  const shape = (n) => ({ what: `code ${n}`, pattern: `code-${n}-\\d{6}` });
  const shapes = () => readJson(L.owner).guards.secret_shapes;
  const file = { schema: 1, guards: { secret_shapes: [shape(1), shape(2), { what: "x", pattern: "(" }] } };
  fresh(file);
  assert.equal(cli(["repair"]).status, 0);
  assert.deepEqual(shapes(), [shape(1), shape(2)]);
  fresh(file, { schema: 1, guards: { secret_shapes: [shape(0), shape(1)] } });
  assert.equal(cli(["repair"]).status, 0);
  assert.deepEqual(shapes(), [shape(0), shape(1), shape(2)]);
  assert.deepEqual(readSettings(L.owner).broken, []);
  fresh({ schema: 1, guards: { secret_shapes: Array.from({ length: 23 }, (_, i) => shape(i)) } });
  const r = cli(["repair"]);
  assert.equal(shapes().length, 20);
  assert.match(r.stderr, /^3 secret shapes are left out/m);
});

test("an older and a newer schema are both read; the older is saved as today's at the next change, and the newer is never written", () => {
  for (const schema of [0, undefined]) {
    fresh({ ...GOOD, schema });
    assert.deepEqual(readSettings(L.owner).settings, GOOD);
    assert.equal(cli(["add", "ids", "ops"]).status, 0);
    assert.equal(readJson(L.owner).schema, 1);
  }
  for (const more of [{}, { ids: { TK: true } }]) {
    fresh({ ...GOOD, schema: 2, future: 1, ...more }, GOOD);
    const before = readFileSync(L.owner, "utf8");
    assert.deepEqual(readSettings(L.owner).settings, GOOD, "what this version knows counts");
    assert.equal(value(cli(["show"]), "OWNER_NEWER"), "yes");
    for (const argv of [["add", "ids", "ops"], ["unset", "keeps"], ["repair"]]) {
      const r = cli(argv);
      assert.equal(r.status, 1);
      assert.equal(value(r, "ERROR"), "newer-owner");
      assert.match(value(r, "ERROR_MESSAGE"), /a newer version of GHOST Protocol made these settings/);
    }
    assert.equal(readFileSync(L.owner, "utf8"), before);
    assert.deepEqual(keptFiles(), []);
  }
});

test("twenty changes at once all land, in the file, its copy and the rules file", async () => {
  fresh(GOOD);
  const ids = Array.from({ length: 19 }, (_, i) => `N${i}`);
  const jobs = [...ids.map((i) => ["add", "ids", i]), ["add", "keeps", "sending mail"]];
  const codes = await Promise.all(jobs.map((argv) => new Promise((done) => spawn(process.execPath, [join(GP_DIR, "gp.mjs"), "owner", ...argv], { stdio: "ignore", env: process.env }).on("close", done))));
  assert.deepEqual(codes, jobs.map(() => 0));
  const got = readJson(L.owner);
  assert.deepEqual([...got.ids].sort(), ["TK", ...ids].sort());
  assert.deepEqual(got.keeps, ["spending money", "sending mail"]);
  assert.deepEqual(readJson(LAST), got);
  for (const i of ids) assert.ok(rulesText().includes(`${i}-`), i);
  assert.deepEqual(leftovers(), []);
});

test("the first setting of all makes the folder it needs", () => {
  fresh();
  rmSync(GPDIR, { recursive: true });
  assert.equal(cli(["add", "ids", "ops"]).status, 0);
  assert.deepEqual(readJson(L.owner), { ids: ["OPS"], schema: 1 });
});

test("the lock: a live one is waited for, one a dead process left is taken over, and a holder that lost it writes nothing and starts again", async () => {
  fresh(GOOD);
  const lock = `${L.owner}.lock`;
  writeFileSync(lock, "another\n");
  await assert.rejects(O.withLock(() => assert.fail("ran beside a live holder"), { waitMs: 80 }), (e) => e.code === "owner-busy");
  assert.equal(readFileSync(lock, "utf8"), "another\n", "another's lock is left");
  const long = new Date(Date.now() - O.STALE_MS - 5_000);
  utimesSync(lock, long, long);
  assert.equal(await O.withLock(() => "ran"), "ran");
  let runs = 0;
  await O.withLock((sure) => {
    runs += 1;
    if (runs === 1) {
      writeFileSync(lock, "another\n");
      utimesSync(lock, long, long);
    }
    sure();
  });
  assert.equal(runs, 2);
  await assert.rejects(O.withLock(() => { throw new Error("no"); }), /no/);
  assert.deepEqual(leftovers(), [], "released after a failure too");
});

test("a start, on both builds: a broken and an unknown entry change nothing of the rest of the rules file, nor of the plugin's options", () => {
  for (const env of [{}, { GP_MANAGED_BASELINE: "1" }]) {
    const options = () => (env.GP_MANAGED_BASELINE ? JSON.parse(readFileSync(M.candidatePath(), "utf8")) : readJson(L.claudeSettings)).pluginConfigs[PLUGIN_ID].options;
    fresh(GOOD);
    assert.equal(S.setup(env), "ok");
    const [rules, had] = [rulesText(), options()];
    fresh({ ...GOOD, ids: SECRET, future: SECRET }, GOOD);
    assert.equal(S.setup(env), "ok");
    assert.equal(rulesText(), rules);
    assert.deepEqual(options(), had);
    assert.equal(had.buzz_operator_pubkeys, OWNER);
  }
});

test("a start keeps a copy of good settings that have none, and leaves it alone for a broken file and a newer version's", async () => {
  fresh(GOOD);
  assert.equal(await O.keepLast(), "kept");
  assert.deepEqual(readJson(LAST), GOOD);
  assert.equal(await O.keepLast(), "current");
  for (const file of [{ ...GOOD, ids: 1 }, "{", { ...GOOD, schema: 2, keeps: ["other"] }]) {
    fresh(file, GOOD);
    assert.equal(await O.keepLast(), "left");
    assert.deepEqual(readJson(LAST), GOOD);
  }
  fresh();
  assert.equal(await O.keepLast(), "none");
  assert.ok(!existsSync(LAST) && INCLUDE.includes(".gp/owner.last.json"));
});

test("the owner is told once, which entries and what counts instead, and never the value", () => {
  fresh({ ...GOOD, ids: SECRET, keeps: { a: SECRET }, future: SECRET, [`odd ${SECRET}`]: 1 }, { ids: ["OPS"] });
  // Offered and not confirmed, it is offered again; confirmed, never.
  assert.equal(offer().length, 1);
  const [text] = offer();
  assert.equal(confirm(), 1);
  assert.match(text, /^\[GHOST Protocol\] /);
  assert.ok(text.includes(OWNER), "it names the owner");
  assert.match(text, /ids \(the id prefixes of their own systems\): broken, and what counts instead is the last good value\./);
  assert.match(text, /keeps \(the decisions they keep for themselves\): broken, and what counts instead is none/);
  assert.match(text, /future, an entry with an odd name: this version does not know it/);
  assert.match(text, /gp owner repair/);
  assert.ok(!text.includes(SECRET) && !readFileSync(L.ownerTold, "utf8").replace(`odd ${SECRET}`, "").includes(SECRET));
  assert.deepEqual(take(), []);
  // Repaired, it is quiet but for nothing new; broken again, it is said again.
  assert.equal(cli(["repair"]).status, 0);
  assert.deepEqual(take(), []);
  writeJson(L.owner, { ...readJson(L.owner), ids: SECRET });
  assert.equal(take().length, 1);
  assert.deepEqual(take(), []);
  fresh(GOOD);
  assert.deepEqual(take(), [], "nothing is wrong, nothing is said");
  fresh({ ...GOOD, schema: 2, future: 1 });
  assert.match(take()[0], /A newer version of GHOST Protocol made these settings/);
});

test("from a folder with a space and an accent in its path, a guard refuses and gp owner answers", () => {
  const odd = join(data, "un été", "gp's copy");
  const own = (p) => !/[/\\](node_modules|test)([/\\]|$)/.test(p.slice(GP_DIR.length - 1));
  cpSync(GP_DIR, join(odd, "docker", "gp"), { recursive: true, filter: own });
  for (const d of ["hooks", "rules", "install/lib"]) cpSync(join(GP_ROOT, d), join(odd, d), { recursive: true });
  mkdirSync(join(odd, "adapters/buzz/src"), { recursive: true });
  cpSync(join(GP_ROOT, "adapters/buzz/src/signer.mjs"), join(odd, "adapters/buzz/src/signer.mjs"));
  fresh(GOOD);
  const { GP_ROOT: _root, ...env } = process.env;
  const at = (...p) => join(odd, ...p);
  const s = spawnSync(process.execPath, [at("docker/gp/gp.mjs"), "owner", "add", "ids", "ops"], { encoding: "utf8", env });
  assert.equal(s.status, 0, s.stderr);
  assert.deepEqual(JSON.parse(value(s, "OWNER")).ids, ["TK", "OPS"]);
  const setup = spawnSync(process.execPath, [at("docker/gp/setup.mjs")], { encoding: "utf8", env: { ...env, GP_DATA: join(data, "nothing here") } });
  assert.match(setup.stdout, /^error not set up/m, "setup runs too");
  const g = spawnSync(at("hooks/guards"), [], { encoding: "utf8", env: { PATH: process.env.PATH, HOME: data, CLAUDE_PLUGIN_DATA: join(data, "plugin") }, input: JSON.stringify({ tool_name: "Bash", tool_input: { command: "env" } }) });
  assert.equal(JSON.parse(g.stdout).hookSpecificOutput.permissionDecision, "deny");
});
