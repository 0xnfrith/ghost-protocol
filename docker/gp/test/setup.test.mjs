import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, readFileSync, statSync, existsSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";

const data = mkdtempSync(join(tmpdir(), "gp-setup-"));
process.env.GP_DATA = data;
const { L } = await import("../layout.mjs");
const { setup, slugOf, readJson, personaText, givenPersona, claudeMdText } = await import("../setup.mjs");
const { CORE_MEMORY_MD, PROMPT_MAX, RULES_MARK } = await import("../prompt.mjs");
const { writeJson } = await import("../files.mjs");
const { GP_ROOT } = await import("../paths.mjs");
const OWNER = "ab".repeat(32);
const mode = (p) => statSync(p).mode & 0o777;

test.after(() => rmSync(data, { recursive: true, force: true }));

test("slugs: lower-case letters, digits and dashes", () => {
  assert.equal(slugOf("Ada Lovelace"), "ada-lovelace");
  assert.equal(slugOf("  Zoë's agent #2 "), "zoe-s-agent-2");
  assert.equal(slugOf("!!!"), "agent");
});

test("a volume with no settings is not set up", () => {
  assert.match(setup({}), /^error not set up/);
});

test("an env file seeds the volume, and setup writes what start needs", () => {
  const env = {
    GP_RELAY_KEY: "cd".repeat(32),
    BUZZ_RELAY_URL: "wss://relay.example.com",
    BUZZ_ALLOWED_PUBKEYS: `${OWNER},${"ef".repeat(32)}`,
    BUZZ_AUTH_TAG: '["auth","x","","y"]',
    CLAUDE_CODE_OAUTH_TOKEN: "token-for-the-test",
    GP_NAME: "Ada Lovelace",
  };
  assert.equal(setup(env), "ok");
  assert.equal(mode(L.key), 0o600);
  assert.equal(mode(L.token), 0o600);
  assert.equal(readFileSync(L.tag, "utf8"), '["auth","x","","y"]\n');
  const cfg = readJson(L.config);
  assert.deepEqual([cfg.name, cfg.slug, cfg.relay_url, cfg.owner], ["Ada Lovelace", "ada-lovelace", "wss://relay.example.com", OWNER]);
  const opts = readJson(L.settings).pluginConfigs["ghost-protocol@ghost-protocol"].options;
  assert.equal(opts.unattended, "on");
  assert.equal(opts.load_proof, "off");
  assert.equal(opts.buzz_allowed_pubkeys, OWNER);
  assert.equal(opts.buzz_key_command, `cat ${L.key}`);
  assert.equal(opts.buzz_channels, "*");
  const s = readJson(L.claudeSettings);
  assert.deepEqual(s.pluginConfigs["ghost-protocol@ghost-protocol"].options, opts);
  assert.ok(s.permissions.allow.includes("mcp__plugin_ghost-protocol_buzz-channel"));
  const cj = readJson(L.claudeJson);
  assert.equal(cj.hasCompletedOnboarding, true);
  assert.equal(cj.projects[L.home].hasTrustDialogAccepted, true);
  assert.ok(existsSync(join(L.home, ".git")));
  assert.match(readFileSync(L.manifest, "utf8"), /^schema = "ghost-protocol\/instance\/v1"$/m);
  const persona = readFileSync(L.persona, "utf8");
  assert.match(persona, /^# Ada Lovelace$/m);
  assert.ok(!persona.includes("{{name}}"));
  assert.match(persona, /You run in a container on your\nowner's machine/);
  assert.match(persona, /^## In this container$/m);
});

test("a hosted agent's persona says it runs on its own virtual machine, and never in a container", () => {
  // The template setup reads itself: under GP_ROOT, which is where the image keeps it (the tests run from /opt/gp/test there).
  const tpl = readFileSync(join(GP_ROOT, "persona", "agent.md"), "utf8");
  const hosted = personaText(tpl, "Pal", true);
  assert.match(hosted, /^You are Pal, a GHOST Protocol agent\. You run on your own virtual\nmachine, with Claude Code, and you reach people only through Buzz\.$/m);
  assert.match(hosted, /^## On this machine$/m);
  assert.doesNotMatch(hosted, /container/i);
  const local = personaText(tpl, "Pal", false);
  assert.match(local, /You run in a container on your\nowner's machine/);
  // The template's sentence is the one the hosted text replaces: a reworded template fails here, not silently on a box.
  assert.notEqual(hosted.split("\n## ")[0], local.split("\n## ")[0]);
});

test("setup writes the hosted persona on a volume an order service booted", () => {
  writeJson(L.hosted, { order_url: "https://orders.example.com", agent_pubkey: "cd".repeat(32), booted_at: "2026-12-09T18:19:00.000Z" });
  try {
    assert.equal(setup({}), "ok");
    const persona = readFileSync(L.persona, "utf8");
    assert.match(persona, /own virtual\nmachine/);
    assert.doesNotMatch(persona, /container/i);
  } finally {
    rmSync(L.hosted, { force: true });
  }
});

test("BUZZ_STATUS in the start's environment reaches the plugin's status_line, which is off without it", () => {
  const opts = () => readJson(L.settings).pluginConfigs["ghost-protocol@ghost-protocol"].options.status_line;
  assert.equal(opts(), "off", "off by default");
  assert.equal(setup({ BUZZ_STATUS: "on" }), "ok");
  assert.equal(opts(), "on");
  assert.equal(readJson(L.claudeSettings).pluginConfigs["ghost-protocol@ghost-protocol"].options.status_line, "on", "Claude Code's settings carry it too");
  assert.equal(setup({}), "ok");
  assert.equal(opts(), "on", "a start without it keeps the last one given");
  assert.equal(setup({ BUZZ_STATUS: "maybe" }), "ok");
  assert.equal(opts(), "on", "a bad value changes nothing");
  assert.equal(setup({ BUZZ_STATUS: " OFF " }), "ok");
  assert.equal(opts(), "off");
});

test("a second start keeps what the first wrote and what Claude Code added", () => {
  const cj = readJson(L.claudeJson);
  assert.equal(setup({}), "ok");
  assert.deepEqual(readJson(L.claudeJson), cj);
  assert.equal(readJson(L.config).name, "Ada Lovelace");
});

// --- a persona the box was given (GP_PERSONA_TEMPLATE): the system prompt, and the core memory in the home's CLAUDE.md ---

const given = join(data, "given-persona.md");
const GIVEN = "# {{name}}\n\nYou are {{name}}, a personal agent.\n\n## How you work\n\n- Coordinate, don't implement.\n";
// setup writes its notes to stderr: what it said while it ran.
function said(fn) {
  const real = process.stderr.write;
  let out = "";
  process.stderr.write = (chunk) => ((out += chunk), true);
  try {
    return { result: fn(), out };
  } finally {
    process.stderr.write = real;
  }
}

test("GP_PROFILE_SERVER names the profile tool's server in Claude's file, and the default entry this image wrote before is taken out, once", () => {
  const servers = () => readJson(L.claudeJson).mcpServers ?? {};
  assert.equal(said(() => setup({})).result, "ok");
  assert.ok("gp-profile" in servers(), "the default name where the box names none");
  const { result, out } = said(() => setup({ GP_PROFILE_SERVER: "buzz-profile" }));
  assert.equal(result, "ok");
  assert.deepEqual(Object.keys(servers()), ["buzz-profile"]);
  assert.deepEqual(servers()["buzz-profile"], { type: "stdio", command: "gp", args: ["profile", "mcp"] });
  assert.doesNotMatch(out, /GP_PROFILE_SERVER is not a name/);
  assert.equal(said(() => setup({ GP_PROFILE_SERVER: "buzz-profile" })).result, "ok");
  assert.deepEqual(Object.keys(servers()), ["buzz-profile"], "a second start changes nothing");
  // a name that is not usable is said, and the default is used (the named entry stays where it was: it is not ours to guess)
  const bad = said(() => setup({ GP_PROFILE_SERVER: "Bad Name" }));
  assert.equal(bad.result, "ok");
  assert.match(bad.out, /GP_PROFILE_SERVER is not a name this image can use/);
  assert.ok("gp-profile" in servers());
  // the persona names no server: the tool is profile_update under any
  assert.doesNotMatch(readFileSync(L.persona, "utf8"), /gp-profile/);
});

test("a persona the box was given becomes the system prompt: it, the layout, the core memory and the Buzz rules", () => {
  writeFileSync(given, GIVEN);
  const { result } = said(() => setup({ GP_PERSONA_TEMPLATE: given }));
  assert.equal(result, "ok");
  const prompt = readFileSync(L.persona, "utf8");
  const at = ["# Ada Lovelace\n", "## How you work", "## Workspace layout", "## Core memory", "# Buzz rules"].map((h) => prompt.indexOf(h));
  assert.ok(at.every((i) => i >= 0) && at.every((v, i) => !i || v > at[i - 1]), `in order: ${at}`);
  assert.ok(!/\{\{|\}\}/.test(prompt));
  assert.ok(prompt.includes(`Your workspace is ${join(data, "work")},`), "the workspace is this volume's");
  assert.ok(prompt.includes(`the CLAUDE.md in your working folder (${L.home}/CLAUDE.md)`));
  assert.ok(prompt.includes(RULES_MARK));
  assert.doesNotMatch(prompt, /container/i, "nothing of the image's own persona");
  assert.ok(!prompt.includes("Updates: a note that starts with"), "the image's persona text is not in it");
  assert.equal(mode(L.persona), 0o644);
  assert.ok(Buffer.byteLength(prompt) <= PROMPT_MAX);
});

test("with that persona the home's CLAUDE.md is the core memory: it replaces the image's own copy, and never a file that was edited", () => {
  // The first test's setup found the layout copy the image wrote earlier (its sha256 in the state file) and replaced it.
  assert.equal(readFileSync(L.claudeMd, "utf8"), CORE_MEMORY_MD);
  assert.equal(readJson(L.claudeMdState).sha256.length, 64);
  assert.notEqual(claudeMdText(), CORE_MEMORY_MD, "the layout text is what the image writes without such a persona");
  // The agent writes its memory there: that is the owner's now, and stays through a start.
  writeFileSync(L.claudeMd, `${CORE_MEMORY_MD}- **Tone** — short answers (2026-12-11) → [leaf](rules/tone.md)\n`);
  const edited = readFileSync(L.claudeMd, "utf8");
  const { result, out } = said(() => setup({ GP_PERSONA_TEMPLATE: given }));
  assert.equal(result, "ok");
  assert.equal(readFileSync(L.claudeMd, "utf8"), edited);
  assert.match(out, /is not the copy GHOST Protocol wrote: kept as it is/);
  // Back to the image's own persona: an edited file is still kept.
  assert.equal(said(() => setup({})).result, "ok");
  assert.equal(readFileSync(L.claudeMd, "utf8"), edited);
  // And one that is the image's copy is replaced by the other: no edit, no loss.
  writeFileSync(L.claudeMd, CORE_MEMORY_MD);
  writeJson(L.claudeMdState, { sha256: createHash("sha256").update(CORE_MEMORY_MD).digest("hex") });
  assert.equal(said(() => setup({})).result, "ok");
  assert.equal(readFileSync(L.claudeMd, "utf8"), claudeMdText(), "the layout text again, the image's copy that was not edited");
});

test("without a persona given, nothing of the system prompt: the image's persona, as before", () => {
  assert.equal(said(() => setup({})).result, "ok");
  const persona = readFileSync(L.persona, "utf8");
  assert.match(persona, /^You are Ada Lovelace, a GHOST Protocol agent\./m);
  assert.ok(!persona.includes("# Buzz rules"), "the hook adds the rules for this one");
  assert.ok(!persona.includes("## Core memory"));
  for (const env of [{ GP_PERSONA_TEMPLATE: "" }, { GP_PERSONA_TEMPLATE: "   " }]) assert.equal(givenPersona(env), null);
});

test("a persona that cannot be read, or has nothing in it, is said in the log and the image's persona is used", () => {
  const empty = join(data, "empty-persona.md");
  writeFileSync(empty, " \n\n");
  for (const [path, why] of [[join(data, "nowhere.md"), /cannot be read \(ENOENT\)/], [data, /cannot be read \(EISDIR\)/], [empty, /is empty/]]) {
    const { result, out } = said(() => setup({ GP_PERSONA_TEMPLATE: path }));
    assert.equal(result, "ok", path);
    assert.match(out, why);
    assert.match(out, /the image's persona is used/);
    assert.match(readFileSync(L.persona, "utf8"), /^You are Ada Lovelace, a GHOST Protocol agent\./m);
  }
});

test("a system prompt over the size start passes as text is said in the log, and is still written", () => {
  writeFileSync(given, `${GIVEN}\n${"A line of the persona that goes on and on.\n".repeat(60)}`);
  const { result, out } = said(() => setup({ GP_PERSONA_TEMPLATE: given }));
  assert.equal(result, "ok");
  assert.match(out, new RegExp(`the system prompt is \\d+ bytes, over ${PROMPT_MAX}`));
  assert.ok(Buffer.byteLength(readFileSync(L.persona, "utf8")) > PROMPT_MAX);
  writeFileSync(given, GIVEN);
  assert.doesNotMatch(said(() => setup({ GP_PERSONA_TEMPLATE: given })).out, /the system prompt is/);
});
