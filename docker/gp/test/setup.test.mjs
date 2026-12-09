import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, readFileSync, statSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const data = mkdtempSync(join(tmpdir(), "gp-setup-"));
process.env.GP_DATA = data;
const { L } = await import("../layout.mjs");
const { setup, slugOf, readJson, personaText } = await import("../setup.mjs");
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
