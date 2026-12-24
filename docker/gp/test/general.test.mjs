// The places that hold a personal agent's general rules: the rules files (rules.mjs), auto mode's rules (managed.mjs), the owner's settings (owner.mjs), and what setup
// does with each on both builds (the free one, with the user's settings, and a box with the managed baseline). Made-up values only.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const data = mkdtempSync(join(tmpdir(), "gp-general-"));
process.env.GP_DATA = data;
process.env.GP_MANAGED_DIR = join(data, "etc-managed-settings.d");
const { L, PLUGIN_ID } = await import("../layout.mjs");
const { GP_ROOT, shared } = await import("../paths.mjs");
const { judge } = await import(shared("owner-settings.mjs"));
const R = await import("../rules.mjs");
const O = await import("../owner.mjs");
const M = await import("../managed.mjs");
const S = await import("../setup.mjs");
const { writeJson, readJson } = await import("../files.mjs");
const { makeOut } = await import("../out.mjs");
const { PROMPT_MAX } = await import("../prompt.mjs");
const OWNER = "ab".repeat(32);

test.after(() => rmSync(data, { recursive: true, force: true }));
const fresh = () => {
  for (const p of [join(data, ".claude"), join(data, ".gp"), join(data, ".config"), join(data, "work"), process.env.GP_MANAGED_DIR]) rmSync(p, { recursive: true, force: true });
};
const volume = () => {
  fresh();
  mkdirSync(join(data, ".gp"), { recursive: true });
  writeJson(L.config, { name: "Ada", slug: "ada", relay_url: "wss://relay.example.com", owner: OWNER });
  writeFileSync(L.key, `${"cd".repeat(32)}\n`, { mode: 0o600 });
};
const opts = () => readJson(L.claudeSettings).pluginConfigs?.[PLUGIN_ID]?.options ?? {};
const run = async (argv) => {
  let so = "";
  let se = "";
  const out = makeOut({ write: (s) => (so += s) }, { write: (s) => (se += s) });
  let code;
  try {
    code = await O.owner(argv, out);
  } catch (err) {
    out.error(err.code, err.message);
    code = err.exitCode ?? 1;
  }
  return { code, so, se };
};

// ---- the rules files

test("rules: the shipped files go to ~/.claude/rules as ghost-protocol-*.md, and an update rewrites them and takes out one no longer shipped", () => {
  fresh();
  let r = R.syncRules({ shipped: { "manners.md": "# Manners\n\nBe kind.\n", "threads.md": "# Threads\n" }, owner: {} });
  assert.equal(r.state, "changed");
  assert.equal(L.rules, join(data, ".claude", "rules"));
  assert.deepEqual(readdirSync(L.rules).sort(), ["ghost-protocol-manners.md", "ghost-protocol-threads.md"]);
  assert.equal(R.syncRules({ shipped: { "manners.md": "# Manners\n\nBe kind.\n", "threads.md": "# Threads\n" }, owner: {} }).state, "current", "a second run writes nothing");
  r = R.syncRules({ shipped: { "manners.md": "# Manners\n\nBe kinder.\n" }, owner: {} });
  assert.deepEqual([r.wrote, r.removed], [["ghost-protocol-manners.md"], ["ghost-protocol-threads.md"]]);
  assert.equal(readFileSync(join(L.rules, "ghost-protocol-manners.md"), "utf8"), "# Manners\n\nBe kinder.\n");
  assert.ok(!existsSync(join(L.rules, "ghost-protocol-threads.md")));
});

test("rules: the owner's own rules, and a file of GHOST Protocol's name that it never wrote, are never touched", () => {
  fresh();
  mkdirSync(L.rules, { recursive: true });
  const mine = join(L.rules, "manners.md");
  writeFileSync(mine, "# Mine, with the shipped file's own name\n");
  writeFileSync(join(L.rules, "ghost-protocol-manners.md"), "# The owner's, with GHOST Protocol's name\n");
  const r = R.syncRules({ shipped: { "manners.md": "# Manners\n" }, owner: {} });
  assert.deepEqual(r.kept, ["ghost-protocol-manners.md"]);
  assert.equal(readFileSync(join(L.rules, "ghost-protocol-manners.md"), "utf8"), "# The owner's, with GHOST Protocol's name\n");
  R.syncRules({ shipped: {}, owner: {} });
  assert.equal(readFileSync(mine, "utf8"), "# Mine, with the shipped file's own name\n");
  assert.ok(existsSync(join(L.rules, "ghost-protocol-manners.md")), "a file it never wrote is not taken out either");
});

test("rules: a rules folder that is a link is refused, and nothing is written where it points", () => {
  fresh();
  const elsewhere = join(data, "elsewhere");
  mkdirSync(elsewhere, { recursive: true });
  mkdirSync(join(data, ".claude"), { recursive: true });
  symlinkSync(elsewhere, L.rules);
  const r = R.syncRules({ shipped: { "manners.md": "# Manners\n" }, owner: {} });
  assert.equal(r.state, "refused");
  assert.deepEqual(readdirSync(elsewhere), []);
  rmSync(L.rules, { force: true });
  rmSync(elsewhere, { recursive: true, force: true });
});

test("rules: the image's own rules/ folder holds only rules files a session can load; its README is never copied", () => {
  const dir = R.shippedDir();
  assert.ok(existsSync(join(dir, "README.md")), "rules/README.md says what the folder is");
  const shipped = R.shippedRules();
  assert.ok(!("README.md" in shipped) && !("owner.md" in shipped));
  for (const n of readdirSync(dir)) if (n !== "README.md") assert.match(n, R.RULE_NAME, `${n} is not a rules file's name`);
  for (const [n, text] of Object.entries(shipped)) assert.ok(!/\{\{|\}\}/.test(text), `${n} has a placeholder, which nothing fills`);
});

test("rules: the README's table has all 34 rules, each in a place that holds it, and no rule, auto-mode rule or skill is shipped outside it", async () => {
  const dir = R.shippedDir();
  const table = readFileSync(join(dir, "README.md"), "utf8").split("\n").filter((l) => /^\| \d+ \|/.test(l)).map((l) => l.split("|").slice(1, -1).map((c) => c.trim()));
  assert.deepEqual(table.map(([n]) => Number(n)), Array.from({ length: 34 }, (_, i) => i + 1));
  const { NAMES } = await import(join(GP_ROOT, "hooks", "guards.mjs"));
  const auto = JSON.parse(readFileSync(M.automodePath(), "utf8"));
  const autoNames = [...auto.hard_deny, ...auto.soft_deny].map((r) => r.match(/^([^:[]+?)(?: \[[^\]]+\])?:/)[1]);
  const seen = new Set();
  for (const [n, , where] of table) {
    let places = 0;
    for (const [, file, words] of where.matchAll(/\[[^\]]+\]\(([^)]+)\)(?: "([^"]+)")?/g)) {
      const p = join(dir, file);
      assert.ok(existsSync(p), `rule ${n}: ${file} is not there`);
      if (file.endsWith("automode.json")) assert.ok(autoNames.includes(words), `rule ${n}: auto mode has no rule "${words}"`);
      else if (!file.startsWith("../")) assert.ok(readFileSync(p, "utf8").includes(`\n- **${words}** `), `rule ${n}: ${file} has no rule that opens "${words}"`);
      seen.add(words ? `${file} ${words}` : file);
      places += 1;
    }
    for (const [, g] of where.matchAll(/guard `([^`]+)`/g)) assert.ok(NAMES.includes(g), `rule ${n}: no guard ${g}`), (places += 1);
    for (const [, k] of where.matchAll(/the owner's settings \(`([^`]+)`\)/g)) assert.notEqual(O.ownerRules(k === "keeps" ? { keeps: ["a decision"] } : { reading: { phone: true } }), "", `rule ${n}: ${k}`), (places += 1);
    assert.ok(places > 0, `rule ${n} has no place`);
  }
  for (const [n, text] of Object.entries(R.shippedRules())) for (const [, words] of text.matchAll(/^- \*\*([^*]+)\*\*/gm)) assert.ok(seen.has(`${n} ${words}`), `${n}: "${words}" is in no row`);
  for (const a of autoNames) assert.ok(seen.has(`../settings/automode.json ${a}`), `auto mode's "${a}" is in no row`);
  for (const s of readdirSync(join(GP_ROOT, "skills")).filter((x) => x !== "README.md")) assert.ok(seen.has(`../skills/${s}/SKILL.md`), `the skill ${s} is in no row`);
});

test("rules: the shipped text says the owner (never your owner), each skill has its name and a description, and the rules files stay short", () => {
  const texts = { ...R.shippedRules() };
  const skills = join(GP_ROOT, "skills");
  for (const s of readdirSync(skills).filter((x) => x !== "README.md")) {
    const text = readFileSync(join(skills, s, "SKILL.md"), "utf8");
    assert.match(text, new RegExp(`^---\\nname: ${s}\\ndescription: \\S.{40,1000}\\n---\\n`), `${s}: its front matter`);
    texts[s] = text;
  }
  for (const [n, t] of Object.entries(texts)) assert.ok(!/\byour owner\b/i.test(t), `${n} says "the owner", never "your owner"`);
  const all = Object.values(R.shippedRules()).join("");
  assert.ok(Buffer.byteLength(all) <= 9000, `${Buffer.byteLength(all)} bytes of rules files, which every session carries`);
});

test("rules: the public copy ships what the image ships: the rules files, the auto-mode rules and the skills", { skip: !existsSync(join(GP_ROOT, "tools", "publish", "allowlist")) && "no publish list here" }, () => {
  const listed = readFileSync(join(GP_ROOT, "tools", "publish", "allowlist"), "utf8").split("\n");
  for (const d of ["rules/", "settings/", "skills/"]) assert.ok(listed.includes(d), `${d} is not published, so a release built from the public copy would have none`);
});

// ---- the owner's settings

const reasons = (v) => judge(v).broken.map(({ key, why }) => `${key} ${why}`);

test("owner: the settings' check takes the typed shape and refuses each wrong value, never saying the value", () => {
  const good = {
    schema: 1,
    keeps: ["spending money", "anything sent to a customer"],
    reading: { phone: true, colours: "red-green" },
    ids: ["TK", "OPS"],
    guards: { agent_marker: "[agent]", owner_marker: "[agent, from the owner]", approval_marker: "Approval needed:", approval_kinds: ["money"], secret_shapes: [{ what: "a door code", pattern: "\\bdoor-\\d{6}\\b" }] },
  };
  assert.deepEqual(reasons(good), []);
  assert.deepEqual(reasons({ ...good, colour: 1, guards: { color: "red" } }), [], "an entry this version does not know is not a broken one");
  const bad = [
    [{ ...good, keeps: ["two\nlines"] }, "keeps must hold lines"],
    [{ ...good, keeps: ["a", "a"] }, "twice"],
    [{ ...good, reading: "dark" }, "reading must be an object"],
    [{ ...good, reading: { phone: "yes" } }, "reading.phone"],
    [{ ...good, reading: { colours: "purple" } }, "reading.colours"],
    [{ ...good, ids: ["TK-"] }, "ids must hold prefixes"],
    [{ ...good, ids: ["TK", "tk"] }, "the same prefix twice"],
    [{ ...good, guards: { agent_marker: "" } }, "guards.agent_marker"],
    [{ ...good, guards: { secret_shapes: [{ what: "x", pattern: "(" }] } }, "guards.secret_shapes needs a pattern"],
    [{ ...good, guards: { secret_shapes: [{ what: "x", pattern: ".*" }] } }, "guards.secret_shapes needs a pattern"],
    [{ ...good, guards: { approval_kinds: ["a", "a"] } }, "the same kind twice"],
    [{ ...good, schema: "2" }, "schema must be a whole number"],
  ];
  for (const [v, want] of bad) {
    const why = reasons(v);
    assert.ok(why.some((w) => w.includes(want)), `${JSON.stringify(v)}: ${why.join("; ")}`);
    assert.ok(!why.join(" ").includes("purple") && !why.join(" ").includes("dark"), "a reason never says the value");
  }
});

test("owner: a broken entry is its default when there is no last good value, the others count, and it is said", () => {
  fresh();
  mkdirSync(join(data, ".gp"), { recursive: true });
  writeFileSync(L.owner, JSON.stringify({ keeps: "not a list", ids: ["TK"] }));
  const said = [];
  assert.deepEqual(O.readOwner({ note: (l) => said.push(l) }), { schema: 1, ids: ["TK"] });
  assert.equal(said.length, 1);
  assert.match(said[0], /broken in part \(keeps must be a list.*keeps counts as its default; `gp owner repair`/);
});

test("owner: gp owner sets, adds, removes and unsets; each change writes owner.md at once", async () => {
  volume();
  let r = await run(["add", "keeps", "spending money"]);
  assert.equal(r.code, 0, r.so);
  assert.match(r.so, /^GP_OWNER_RULES=changed$/m);
  let md = readFileSync(join(L.rules, "ghost-protocol-owner.md"), "utf8");
  assert.match(md, /^## Decisions your owner keeps$/m);
  assert.match(md, /^- spending money$/m);
  assert.equal((await run(["add", "keeps", "spending money"])).code, 1, "the same decision twice");
  assert.equal((await run(["set", "reading.phone", "yes"])).code, 0);
  assert.equal((await run(["set", "reading.colours", "red-green"])).code, 0);
  md = readFileSync(join(L.rules, "ghost-protocol-owner.md"), "utf8");
  assert.match(md, /reads on a phone/);
  assert.match(md, /cannot tell red from green apart/);
  assert.equal((await run(["add", "ids", "tk"])).code, 0);
  assert.deepEqual(readJson(L.owner).ids, ["TK"]);
  assert.match(readFileSync(join(L.rules, "ghost-protocol-owner.md"), "utf8"), /Ids that start TK- name things/);
  assert.equal((await run(["set", "guards.agent_marker", "[Ada, Robin's agent]"])).code, 0);
  assert.equal((await run(["add", "guards.approval_kinds", "money"])).code, 0);
  assert.equal((await run(["add", "guards.secret_shapes", "a door code", "\\bdoor-\\d{6}\\b"])).code, 0);
  assert.equal((await run(["add", "guards.secret_shapes", "bad", "("])).code, 2);
  md = readFileSync(join(L.rules, "ghost-protocol-owner.md"), "utf8");
  assert.match(md, /starts with "\[Ada, Robin's agent\]"/);
  assert.match(md, /names the kind of decision: money/);
  assert.ok(!md.includes("door"), "a secret shape is the guard's, not a rule");
  assert.equal((await run(["remove", "guards.secret_shapes", "a door code"])).code, 0);
  r = await run(["set", "reading.colours", "purple"]);
  assert.equal(r.code, 2);
  assert.match(r.so, /^GP_ERROR=bad-owner$/m);
  assert.deepEqual(readJson(L.owner).reading, { phone: true, colours: "red-green" }, "a refused change writes nothing");
  r = await run(["show"]);
  assert.deepEqual(JSON.parse(r.so.match(/^GP_OWNER=(.*)$/m)[1]).keeps, ["spending money"]);
  for (const k of ["keeps", "reading", "ids", "guards"]) assert.equal((await run(["unset", k])).code, 0);
  assert.deepEqual(readJson(L.owner), { schema: 1 });
  assert.ok(!existsSync(join(L.rules, "ghost-protocol-owner.md")), "owner.md goes once the owner decided nothing it speaks of");
  assert.equal((await run(["set", "keeps", "x"])).code, 2, "a list is added to, not set");
});

// ---- auto mode's rules

test("auto mode: the shipped file is valid; an empty list ships nothing; a list with rules goes out with $defaults first, so Claude Code's own stay", () => {
  assert.equal(M.checkShippedAutoMode(JSON.parse(readFileSync(M.automodePath(), "utf8"))).length, 0, "settings/automode.json passes its check");
  M.shippedAutoMode();
  const dir = mkdtempSync(join(tmpdir(), "gp-am-"));
  const f = join(dir, "automode.json");
  writeFileSync(f, JSON.stringify({ hard_deny: [], soft_deny: [] }));
  assert.equal(M.shippedAutoMode(f), null);
  writeFileSync(f, JSON.stringify({ hard_deny: ["Never send a password in a message."], soft_deny: [] }));
  assert.deepEqual(M.shippedAutoMode(f), { hard_deny: ["$defaults", "Never send a password in a message."] });
  for (const [v, want] of [
    [{ allow: ["anything"] }, "key allow is not allowed"],
    [{ soft_deny: ["$defaults"] }, "may not hold a $ entry"],
    [{ soft_deny: ["two\nlines"] }, "one line"],
    [{ soft_deny: ["a", "a"] }, "twice"],
  ]) {
    writeFileSync(f, JSON.stringify(v));
    assert.throws(() => M.shippedAutoMode(f), (e) => e.code === "bad-automode" && e.message.includes(want), want);
  }
  rmSync(dir, { recursive: true, force: true });
});

test("auto mode, free build: the image's managed settings carry the shipped rules beside what they had, and none when it ships none", () => {
  // The source file in a checkout; in the image, where docker/ is not copied, the file its build wrote, which must carry exactly the shipped rules.
  const src = join(GP_ROOT, "docker", "managed-settings.json");
  const built = "/etc/claude-code/managed-settings.json";
  const inImage = !existsSync(src) && existsSync(built);
  const base = JSON.parse(readFileSync(inImage ? built : src, "utf8"));
  if (inImage) assert.deepEqual(base, M.imageManaged(base), "the image's managed settings carry the shipped auto-mode rules, and nothing else of auto mode");
  assert.equal(base.channelsEnabled, true);
  const am = { soft_deny: ["$defaults", "Ask before you pay for anything."] };
  assert.deepEqual(M.imageManaged(base, am), { ...base, autoMode: am });
  // The image's own file has the shipped rules in it already, so what is left without any is the file less those.
  const { autoMode: _shipped, ...bare } = base;
  assert.deepEqual(M.imageManaged(base, null), bare);
  const dir = mkdtempSync(join(tmpdir(), "gp-am-"));
  const f = join(dir, "managed-settings.json");
  writeFileSync(f, JSON.stringify(base));
  M.writeImageManaged(f, am);
  assert.deepEqual(JSON.parse(readFileSync(f, "utf8")).autoMode, am);
  rmSync(dir, { recursive: true, force: true });
});

test("auto mode, managed baseline: it carries exactly the image's rules, and the root helper's check refuses any other, an allow above all", () => {
  const o = S.pluginOptions({ relay_url: "wss://relay.example.com", owner: OWNER });
  const am = { hard_deny: ["$defaults", "Never send a password in a message."] };
  const b = M.baseline(o, { autoMode: am });
  assert.deepEqual(b.autoMode, am);
  assert.deepEqual(M.checkBaseline(b, { autoMode: am }), []);
  assert.ok(!("autoMode" in M.baseline(o, { autoMode: null })));
  assert.deepEqual(M.checkBaseline({ ...b, autoMode: { ...am, allow: ["Anything at all."] } }, { autoMode: am }), ["autoMode is not the image's own auto-mode rules"]);
  assert.deepEqual(M.checkBaseline({ ...b, autoMode: { hard_deny: ["Never send a password in a message."] } }, { autoMode: am }), ["autoMode is not the image's own auto-mode rules"], "without $defaults");
  const none = { ...b };
  delete none.autoMode;
  assert.deepEqual(M.checkBaseline(none, { autoMode: am }), ["autoMode is not the image's own auto-mode rules"], "the image's rules cannot be left out");
  assert.deepEqual(M.checkBaseline(b, { autoMode: null }), ["autoMode is not allowed: this image ships no auto-mode rules"]);
});

// ---- the settings an earlier release had (tasks: task roots and their reactions), on both builds

const OLD_TASKS = [{ roots: "on", open_emoji: "🟡", done_emoji: "done-mark", done_emoji_url: "https://img.example.com/done.png" }, { roots: "maybe", model: 1 }, "on", null];

test("owner: old task settings, whatever they hold, are ignored and said once, and every other setting still counts", async () => {
  for (const tasks of OLD_TASKS) {
    fresh();
    mkdirSync(join(data, ".gp"), { recursive: true });
    writeFileSync(L.owner, JSON.stringify({ schema: 1, keeps: ["spending money"], tasks }));
    const said = [];
    assert.deepEqual(O.readOwner({ note: (l) => said.push(l) }), { schema: 1, keeps: ["spending money"] });
    assert.equal(said.length, 1, said.join());
    assert.match(said[0], /still has tasks .*no longer used, and ignored/);
  }
});

test("owner: gp owner still works on a file with old task settings: the next change takes them out, unset is no error, and a set says what to use", async () => {
  volume();
  writeJson(L.owner, { schema: 1, keeps: ["spending money"], tasks: { roots: "on" } });
  const r = await run(["set", "tasks.roots", "on"]);
  assert.equal(r.code, 2);
  assert.match(r.so, /^GP_ERROR=gone$/m);
  for (const k of ["tasks", "tasks.roots"]) assert.equal((await run(["unset", k])).code, 0);
  assert.equal((await run(["set", "reading.phone", "yes"])).code, 0);
  assert.deepEqual(readJson(L.owner), { schema: 1, keeps: ["spending money"], reading: { phone: true } });
});

test("settings, free build: old task settings start the agent; the options an earlier release's setup wrote are taken back, one the owner wrote by hand stays", () => {
  for (const tasks of OLD_TASKS) {
    volume();
    assert.equal(S.setup({}), "ok");
    writeJson(L.owner, { schema: 1, tasks, keeps: ["spending money"] });
    const s = readJson(L.claudeSettings);
    Object.assign(s.pluginConfigs[PLUGIN_ID].options, { task_roots: "on", task_open_emoji: "🟡", task_emergency_emoji: "🔥" });
    writeJson(L.claudeSettings, s);
    writeJson(L.ownerOptions, { names: ["task_roots", "task_open_emoji"] });
    assert.equal(S.setup({}), "ok");
    assert.ok(!("task_roots" in opts()) && !("task_open_emoji" in opts()), "what setup wrote is taken back");
    assert.equal(opts().task_emergency_emoji, "🔥", "the owner's own stays");
    assert.ok(!existsSync(L.ownerOptions), "the record goes with them");
    assert.match(readFileSync(join(L.rules, "ghost-protocol-owner.md"), "utf8"), /^- spending money$/m, "the owner's other settings still count");
    assert.equal(S.setup({}), "ok", "and the next start");
  }
});

test("settings, managed baseline: old options an earlier release put there are still accepted by the root helper's check, a new baseline has none, and it settles after one change", async () => {
  const { refreshBaseline } = await import("../hosted.mjs");
  volume();
  writeJson(L.owner, { schema: 1, tasks: { roots: "on", done_emoji: "✔️" } });
  const env = { GP_MANAGED_BASELINE: "1", GP_MANAGED_WAIT_S: "0.05", GP_MANAGED_DIR: process.env.GP_MANAGED_DIR };
  assert.equal(S.setup(env), "ok");
  const cand = JSON.parse(readFileSync(M.candidatePath(), "utf8"));
  assert.deepEqual(M.checkBaseline(cand), []);
  assert.deepEqual(Object.keys(cand.pluginConfigs[PLUGIN_ID].options).filter((k) => k.startsWith("task_")), []);
  // The drop-in as the earlier release wrote it: still a good one, and replaced once.
  const old = structuredClone(cand);
  Object.assign(old.pluginConfigs[PLUGIN_ID].options, { task_roots: "on", task_done_emoji: "✔️", task_done_emoji_url: "https://img.example.com/d.png" });
  assert.deepEqual(M.checkBaseline(old), []);
  const file = join(M.managedDir(), M.NAME);
  writeJson(M.candidatePath(), old);
  M.install();
  assert.equal(JSON.parse(readFileSync(file, "utf8")).pluginConfigs[PLUGIN_ID].options.task_roots, "on");
  let restarts = 0;
  const pull = () => refreshBaseline({ env, restart: () => (restarts += 1), busy: () => [] });
  assert.equal(await pull(), "pending");
  M.install();
  assert.ok(!("task_roots" in JSON.parse(readFileSync(file, "utf8")).pluginConfigs[PLUGIN_ID].options));
  assert.equal(await pull(), "unchanged");
  assert.equal(await pull(), "unchanged");
  assert.equal(restarts, 0);
});

test("setup puts the image's rules files in place on both builds", () => {
  for (const env of [{}, { GP_MANAGED_BASELINE: "1" }]) {
    volume();
    assert.equal(S.setup(env), "ok");
    const want = Object.keys(R.shippedRules()).map((n) => R.PREFIX + n).sort();
    const have = existsSync(L.rules) ? readdirSync(L.rules).filter((n) => n.startsWith(R.PREFIX)).sort() : [];
    assert.deepEqual(have, want);
    assert.ok(!existsSync(L.rules) || lstatSync(L.rules).isDirectory());
  }
});

// ---- the prompt's cap, on the free build (a box given a persona of its own is held by prompt.test.mjs and by that box's own check)

test("the free build's system prompt, a container's and a hosted one's, stays under PROMPT_MAX, and no rules file or owner setting goes into it", () => {
  const tpl = readFileSync(join(GP_ROOT, "persona", "agent.md"), "utf8");
  for (const hosted of [false, true]) {
    const p = S.personaText(tpl, "A".repeat(40), hosted);
    assert.ok(Buffer.byteLength(p) <= PROMPT_MAX, `${Buffer.byteLength(p)} bytes`);
  }
  volume();
  writeJson(L.owner, { schema: 1, keeps: ["a decision only the owner makes"] });
  assert.equal(S.setup({}), "ok");
  assert.ok(!readFileSync(L.persona, "utf8").includes("a decision only the owner makes"));
});
