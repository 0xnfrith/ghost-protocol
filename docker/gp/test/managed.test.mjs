import { test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, symlinkSync, writeFileSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";

const data = mkdtempSync(join(tmpdir(), "gp-managed-"));
const etc = join(data, "etc-managed-settings.d");
process.env.GP_DATA = data;
process.env.GP_MANAGED_DIR = etc;
const { L, ROOT, PLUGIN_ID } = await import("../layout.mjs");
const M = await import("../managed.mjs");
const M_SETUP = await import("../setup.mjs");
const { setup, pluginOptions } = M_SETUP;
const { writeJson, readJson } = await import("../files.mjs");
const OWNER = "ab".repeat(32);
const sha = (b) => createHash("sha256").update(b).digest("hex");
const cfg = { relay_url: "wss://relay.example.com", owner: OWNER, name: "Ada" };
const options = () => pluginOptions(cfg);
const mode = (p) => statSync(p).mode & 0o777;

test.after(() => rmSync(data, { recursive: true, force: true }));
test.beforeEach(() => {
  rmSync(etc, { recursive: true, force: true });
  rmSync(M.candidateDir(), { recursive: true, force: true });
});

// A candidate in the agent's folder, as the agent writes it.
const writeCandidate = (obj, text = M.textOf(obj)) => {
  mkdirSync(M.candidateDir(), { recursive: true });
  writeFileSync(M.candidatePath(), text, { mode: 0o644 });
};

test("the baseline for the agent's own options passes its check, and holds only the one plugin's options", () => {
  const b = M.baseline(options());
  assert.deepEqual(M.checkBaseline(b), []);
  assert.deepEqual(Object.keys(b).sort(), ["allowedChannelPlugins", "autoMode", "channelsEnabled", "permissions", "pluginConfigs", "skillOverrides", "switchModelsOnFlag"]);
  assert.deepEqual(Object.keys(b.pluginConfigs), [PLUGIN_ID]);
  assert.deepEqual(b.permissions.additionalDirectories, [ROOT]);
  assert.deepEqual(b.permissions.allow, ["mcp__plugin_ghost-protocol_buzz", "mcp__plugin_ghost-protocol_buzz-channel"]);
  assert.deepEqual(b.allowedChannelPlugins, [{ marketplace: "ghost-protocol", plugin: "ghost-protocol" }]);
  // What unattended mode needs, so that no hook and no settings file of start's has to: a call that would wait at a prompt is denied (Claude Code 2.1.319), and the two dialogs that key does not cover are off.
  assert.equal(b.permissions.denyInsteadOfPrompting, true);
  assert.deepEqual(b.skillOverrides, { "auto-mode-setup": "off" });
  assert.equal(b.switchModelsOnFlag, true);
  assert.equal(M.baseline(options()).pluginConfigs[PLUGIN_ID].options.unattended, "on");
  // a desktop-bridge agent's options have a watched key and no key command
  const bridged = { ...options(), buzz_key_command: "", buzz_watch_pubkey: "cd".repeat(32) };
  assert.deepEqual(M.checkBaseline(M.baseline(bridged)), []);
});

// Every shape the root helper must refuse, one mutant each: the check is what stops an agent that writes the candidate from putting anything else in managed settings.
const mutants = {
  "another top-level key (hooks)": (b) => ({ ...b, hooks: { PreToolUse: [] } }),
  "another top-level key (env)": (b) => ({ ...b, env: { X: "1" } }),
  "channelsEnabled false": (b) => ({ ...b, channelsEnabled: false }),
  "a second channel plugin": (b) => ({ ...b, allowedChannelPlugins: [...b.allowedChannelPlugins, { marketplace: "x", plugin: "y" }] }),
  "another plugin's options": (b) => ({ ...b, pluginConfigs: { ...b.pluginConfigs, "other@m": { options: {} } } }),
  "a key beside the options": (b) => ({ ...b, pluginConfigs: { [PLUGIN_ID]: { options: b.pluginConfigs[PLUGIN_ID].options, extra: 1 } } }),
  "an option that is not the plugin's": (b) => withOption(b, "buzz_extra", "x"),
  "a relay with a space in it": (b) => withOption(b, "buzz_relay_url", "wss://relay.example.com x"),
  "a relay with a newline": (b) => withOption(b, "buzz_relay_url", "wss://relay.example.com\n"),
  "a relay that is not a URL": (b) => withOption(b, "buzz_relay_url", "file:///etc/shadow"),
  "another key command": (b) => withOption(b, "buzz_key_command", "cat /etc/shadow"),
  "a key socket": (b) => withOption(b, "buzz_key_socket", "/run/x"),
  "a key socket beside the key process's": (b) => withOption(b, "buzz_key_socket", "/run/gp-key/x"),
  "another workspace root": (b) => withOption(b, "buzz_mcp_root", "/"),
  "another allowlist file": (b) => withOption(b, "buzz_allowlist_file", "/etc/passwd"),
  "an owner that is not a key": (b) => withOption(b, "buzz_allowed_pubkeys", "owner"),
  "unattended off": (b) => withOption(b, "unattended", "off"),
  "load_proof on": (b) => withOption(b, "load_proof", "on"),
  "a missing relay": (b) => withoutOption(b, "buzz_relay_url"),
  "a missing owner": (b) => withoutOption(b, "buzz_allowed_pubkeys"),
  "an allow rule for everything": (b) => ({ ...b, permissions: { ...b.permissions, allow: [...b.permissions.allow, "Bash"] } }),
  "an allow rule short of one tool": (b) => ({ ...b, permissions: { ...b.permissions, allow: b.permissions.allow.slice(1) } }),
  "a deny list": (b) => ({ ...b, permissions: { ...b.permissions, deny: [] } }),
  "a default mode": (b) => ({ ...b, permissions: { ...b.permissions, defaultMode: "bypassPermissions" } }),
  "another folder": (b) => ({ ...b, permissions: { ...b.permissions, additionalDirectories: [ROOT, "/"] } }),
  "denyInsteadOfPrompting false": (b) => ({ ...b, permissions: { ...b.permissions, denyInsteadOfPrompting: false } }),
  "denyInsteadOfPrompting missing": (b) => ({ ...b, permissions: { allow: b.permissions.allow, additionalDirectories: b.permissions.additionalDirectories } }),
  "switchModelsOnFlag false": (b) => ({ ...b, switchModelsOnFlag: false }),
  "switchModelsOnFlag missing": (b) => { const { switchModelsOnFlag: _x, ...rest } = b; return rest; },
  "skillOverrides missing": (b) => { const { skillOverrides: _x, ...rest } = b; return rest; },
  "the auto-mode-setup skill on": (b) => ({ ...b, skillOverrides: { "auto-mode-setup": "on" } }),
  "another skill hidden": (b) => ({ ...b, skillOverrides: { "auto-mode-setup": "off", "skill-creator": "off" } }),
  "skillOverrides that is a list": (b) => ({ ...b, skillOverrides: ["auto-mode-setup"] }),
  "an array, not an object": () => [],
  "null": () => null,
};
function withOption(b, k, v) {
  return { ...b, pluginConfigs: { [PLUGIN_ID]: { options: { ...b.pluginConfigs[PLUGIN_ID].options, [k]: v } } } };
}
function withoutOption(b, k) {
  const o = { ...b.pluginConfigs[PLUGIN_ID].options };
  delete o[k];
  return { ...b, pluginConfigs: { [PLUGIN_ID]: { options: o } } };
}
for (const [name, mutate] of Object.entries(mutants)) {
  test(`the check refuses ${name}`, () => {
    const bad = M.checkBaseline(mutate(M.baseline(options())));
    assert.ok(bad.length > 0, `${name} passed the check`);
    // the reasons never carry a value
    assert.ok(!bad.join("\n").includes("shadow") && !bad.join("\n").includes("example.com"), "a reason named a value");
  });
}

test("the root helper puts a good candidate in place, by a rename, mode 0644, and writes nothing in the agent's folder", () => {
  writeCandidate(M.baseline(options()));
  assert.equal(M.install(), "installed");
  const f = join(etc, M.NAME);
  assert.equal(mode(f), 0o644);
  assert.deepEqual(readdirSync(etc), [M.NAME], "no temporary file is left");
  assert.deepEqual(JSON.parse(readFileSync(f, "utf8")), M.baseline(options()));
  assert.equal(M.installedSha(), sha(readFileSync(f)), "the agent reads what is installed from the drop-in itself");
  assert.deepEqual(readdirSync(M.candidateDir()), [M.NAME], "root wrote nothing next to the candidate");
  // the same candidate again installs nothing
  assert.equal(M.install(), "unchanged");
});

test("what goes in is the checked object's own text: a comment or a duplicate key in the candidate does not ride along", () => {
  const b = M.baseline(options());
  writeCandidate(b, `${JSON.stringify(b)}\n`.replace("{", '{"channelsEnabled":true,'));
  assert.equal(M.install(), "installed");
  assert.equal(readFileSync(join(etc, M.NAME), "utf8"), M.textOf(b));
});

test("a candidate that fails any rule changes nothing: the installed file stays", () => {
  writeCandidate(M.baseline(options()));
  M.install();
  const before = readFileSync(join(etc, M.NAME));
  const bad = [
    ["a candidate that is not JSON", () => writeCandidate(null, "{not json")],
    ["a candidate with a key it may not have", () => writeCandidate(null, JSON.stringify({ ...M.baseline(options()), hooks: {} }))],
    ["a candidate over 64 KiB that is otherwise a good baseline", () => writeCandidate(null, `${JSON.stringify(M.baseline({ ...options(), buzz_channels: "other" }))}${" ".repeat(70000)}\n`)],
    ["a candidate that is a link", () => {
      writeCandidate(M.baseline(options()));
      const real = join(M.candidateDir(), "real.json");
      writeFileSync(real, M.textOf(M.baseline(options())));
      rmSync(M.candidatePath());
      symlinkSync(real, M.candidatePath());
    }],
    ["a candidate that is a folder", () => {
      rmSync(M.candidatePath(), { force: true });
      mkdirSync(M.candidatePath());
    }],
  ];
  for (const [name, make] of bad) {
    rmSync(M.candidatePath(), { recursive: true, force: true });
    make();
    assert.throws(() => M.install(), (e) => /candidate/.test(e.message) && ["bad-candidate", "no-candidate"].includes(e.code), name);
    assert.deepEqual(readFileSync(join(etc, M.NAME)), before, `${name}: the installed file changed`);
    assert.deepEqual(readdirSync(etc), [M.NAME], `${name}: a temporary file is left`);
  }
});

test("with no candidate the helper says so and writes nothing", () => {
  assert.throws(() => M.install(), (e) => e.code === "no-candidate");
  assert.ok(!existsSync(etc));
});

test("the agent's folder swapped for a link after the check: root writes nothing through it", () => {
  writeCandidate(M.baseline(options()));
  const victim = join(data, "victim");
  mkdirSync(victim);
  writeFileSync(join(victim, "keep"), "keep");
  const moved = join(data, "moved-managed");
  assert.equal(
    M.install({
      afterCheck: () => {
        // the agent's move between root's check and root's writes
        renameSync(M.candidateDir(), moved);
        symlinkSync(victim, M.candidateDir());
      },
    }),
    "installed",
  );
  assert.deepEqual(readdirSync(victim), ["keep"], "root wrote into the folder the link points at");
  assert.equal(readFileSync(join(victim, "keep"), "utf8"), "keep");
  assert.equal(M.installedSha(), sha(Buffer.from(M.textOf(M.baseline(options())))), "the drop-in is in place all the same");
  assert.deepEqual(readdirSync(moved), [M.NAME], "and nothing was added where the folder went");
});

test("a link where the candidate's folder was before the helper looks is refused, and nothing is written", () => {
  writeCandidate(M.baseline(options()));
  const victim = join(data, "victim2");
  mkdirSync(victim);
  const moved = join(data, "moved-managed2");
  renameSync(M.candidateDir(), moved);
  symlinkSync(victim, M.candidateDir());
  assert.throws(() => M.install(), (e) => e.code === "bad-candidate");
  assert.deepEqual(readdirSync(victim), []);
  assert.ok(!existsSync(etc) || readdirSync(etc).length === 0, "nothing installed");
});

test("the agent's side: nothing is written when the installed file is already these bytes, and the candidate is written otherwise", async () => {
  const st = M.stage(options());
  assert.equal(st.state, "staged");
  assert.equal(mode(M.candidatePath()), 0o644);
  assert.equal(sha(readFileSync(M.candidatePath())), st.want);
  // nobody installs it: the wait ends as pending, quickly when told to
  assert.equal(await M.waitInstalled(st.want, { waitMs: 30, pollMs: 5 }), "pending");
  M.install();
  assert.equal(await M.waitInstalled(st.want, { waitMs: 30, pollMs: 5 }), "installed");
  rmSync(M.candidateDir(), { recursive: true, force: true });
  assert.deepEqual(M.stage(options()), { state: "unchanged", want: st.want });
  assert.ok(!existsSync(M.candidatePath()), "an unchanged baseline wrote a candidate");
});

test("the wait ends when the helper installs while the agent waits", async () => {
  const st = M.stage(options());
  const waiting = M.waitInstalled(st.want, { waitMs: 2000, pollMs: 5 });
  setTimeout(() => M.install(), 40);
  assert.equal(await waiting, "installed");
});

test("options the check refuses are an error of the agent's own setup, and nothing is written", () => {
  assert.throws(() => M.stage({ ...options(), unattended: "off" }), (e) => e.code === "managed-baseline");
  assert.ok(!existsSync(M.candidatePath()));
});

test("setup on a box with the baseline: the options and the Buzz allow are in the candidate and nowhere else, and the folder list is not added to the user's settings", () => {
  rmSync(L.claudeSettings, { force: true });
  rmSync(L.settings, { force: true });
  writeJson(L.config, { name: "Ada", slug: "ada", relay_url: cfg.relay_url, owner: OWNER });
  writeFileSync(L.key, "cd".repeat(32) + "\n", { mode: 0o600 });
  assert.equal(setup({ GP_MANAGED_BASELINE: "1" }), "ok");
  const cand = JSON.parse(readFileSync(M.candidatePath(), "utf8"));
  assert.deepEqual(M.checkBaseline(cand), []);
  assert.equal(cand.pluginConfigs[PLUGIN_ID].options.buzz_relay_url, cfg.relay_url);
  const user = readJson(L.claudeSettings);
  assert.equal(user.pluginConfigs, undefined, "the options are in the user's settings too");
  assert.equal(user.permissions?.allow, undefined, "the Buzz allow is in the user's settings too");
  assert.ok(!(user.permissions?.additionalDirectories ?? []).includes(join(ROOT, "repos")), "the layout step added the folders to the user's settings");
  assert.ok(!existsSync(L.settings), "the instance's settings file is made: start would pass it as --settings");
  // one a start before the baseline made is taken away: it holds the options, and start would pass it
  writeJson(L.settings, { pluginConfigs: { [PLUGIN_ID]: { options: { unattended: "on" } } } });
  assert.equal(setup({ GP_MANAGED_BASELINE: "1" }), "ok");
  assert.ok(!existsSync(L.settings), "an instance's settings file from before the baseline is still there");
});

test("setup on any other box is as before: the options are in the user's settings and the instance's file, and no candidate is written", () => {
  rmSync(L.claudeSettings, { force: true });
  rmSync(L.settings, { force: true });
  assert.equal(setup({}), "ok");
  const user = readJson(L.claudeSettings);
  assert.equal(user.pluginConfigs[PLUGIN_ID].options.buzz_relay_url, cfg.relay_url);
  assert.ok(user.permissions.allow.includes("mcp__plugin_ghost-protocol_buzz"));
  assert.equal(readJson(L.settings).pluginConfigs[PLUGIN_ID].options.unattended, "on");
  assert.ok(user.permissions.additionalDirectories.includes(join(ROOT, "repos")), "the layout step's folder list is missing from the user's settings");
  assert.ok(!existsSync(M.candidatePath()));
});

test("the permission modes of the files: an owner-readable candidate folder the agent owns, and a drop-in the agent can read", () => {
  writeCandidate(M.baseline(options()));
  chmodSync(M.candidateDir(), 0o755);
  M.install();
  assert.equal(mode(join(etc, M.NAME)) & 0o444, 0o444, "Claude Code must be able to read the drop-in as the agent's user");
});

// The pull's side (#18): a changed baseline reaches the helper and the session, and never ends a turn.
const { refreshBaseline } = await import("../hosted.mjs");
const owed = () => join(M.candidateDir(), "restart-owed");
const state = (s) => writeFileSync(L.agentState, `${s} 2026-12-11T00:00:00Z\n`);

test("a box without the baseline does nothing on a pull", async () => {
  assert.equal(await refreshBaseline({ env: {} }), "off");
  assert.ok(!existsSync(M.candidatePath()));
});

test("a pull that changes the baseline restarts the session once the helper has it, and not twice", async () => {
  mkdirSync(join(L.agentState, ".."), { recursive: true });
  writeJson(L.config, { name: "Ada", slug: "ada", relay_url: cfg.relay_url, owner: OWNER });
  state("running");
  const env = { GP_MANAGED_BASELINE: "1", GP_MANAGED_WAIT_S: "0.05", GP_MANAGED_DIR: etc };
  let restarts = 0;
  const restart = () => (restarts += 1);
  // nobody installs it in time: the candidate is written, and no restart happens, because the session still has what it loaded
  assert.match(await refreshBaseline({ env, restart, busy: () => [] }), /^pending$/);
  assert.equal(restarts, 0);
  M.install();
  // the unchanged baseline after the helper took it: nothing owed
  assert.equal(await refreshBaseline({ env, restart, busy: () => [] }), "unchanged");
  assert.equal(restarts, 0);
  // a change of the relay: staged, installed by the helper while the pull waits, then the restart
  writeJson(L.config, { name: "Ada", slug: "ada", relay_url: "wss://other.example.com", owner: OWNER });
  env.GP_MANAGED_WAIT_S = "2";
  setTimeout(() => M.install(), 40);
  assert.equal(await refreshBaseline({ env, restart, busy: () => [] }), "installed, restarted");
  assert.equal(restarts, 1);
  assert.ok(!existsSync(owed()));
  assert.equal(await refreshBaseline({ env, restart, busy: () => [] }), "unchanged");
  assert.equal(restarts, 1, "the same baseline restarted the session again");
});

test("a session in a turn is not restarted: the restart stays owed until it is quiet", async () => {
  writeJson(L.config, { name: "Ada", slug: "ada", relay_url: "wss://third.example.com", owner: OWNER });
  state("running");
  const env = { GP_MANAGED_BASELINE: "1", GP_MANAGED_WAIT_S: "2", GP_MANAGED_DIR: etc };
  let restarts = 0;
  const restart = () => (restarts += 1);
  setTimeout(() => M.install(), 40);
  assert.equal(await refreshBaseline({ env, restart, busy: () => ["turn"] }), "installed, restart owed (busy)");
  assert.equal(restarts, 0);
  assert.ok(existsSync(owed()));
  // still busy at the next look: still owed, and nothing is staged again
  assert.equal(await refreshBaseline({ env, restart, busy: () => ["turn"] }), "unchanged, restart owed (busy)");
  assert.equal(restarts, 0);
  assert.equal(await refreshBaseline({ env, restart, busy: () => [] }), "unchanged, restarted");
  assert.equal(restarts, 1);
  assert.ok(!existsSync(owed()));
});

test("an agent that is not running yet is not restarted, and the restart is not owed", async () => {
  writeJson(L.config, { name: "Ada", slug: "ada", relay_url: "wss://fourth.example.com", owner: OWNER });
  state("needs-claude");
  const env = { GP_MANAGED_BASELINE: "1", GP_MANAGED_WAIT_S: "2", GP_MANAGED_DIR: etc };
  let restarts = 0;
  setTimeout(() => M.install(), 40);
  assert.equal(await refreshBaseline({ env, restart: () => (restarts += 1), busy: () => [] }), "installed");
  assert.equal(restarts, 0);
  assert.ok(!existsSync(owed()));
});

test("a restart that is owed waits while the agent is not running, and is not made", async () => {
  writeJson(L.config, { name: "Ada", slug: "ada", relay_url: "wss://fifth.example.com", owner: OWNER });
  state("running");
  const env = { GP_MANAGED_BASELINE: "1", GP_MANAGED_WAIT_S: "2", GP_MANAGED_DIR: etc };
  let restarts = 0;
  setTimeout(() => M.install(), 40);
  await refreshBaseline({ env, restart: () => (restarts += 1), busy: () => ["turn"] });
  assert.ok(existsSync(owed()));
  state("needs-claude");
  assert.equal(await refreshBaseline({ env, restart: () => (restarts += 1), busy: () => [] }), "unchanged, restart owed");
  assert.equal(restarts, 0);
  assert.ok(existsSync(owed()), "the owed restart was forgotten");
});

// Migration: a box that had the plugin's options in the user's settings (setup wrote them there before the baseline) has them in one file, once the baseline is in place.
const { settleBaseline, dropOldCopies } = await import("../setup.mjs");

const ours = () => ({
  pluginConfigs: { [PLUGIN_ID]: { options: { ...options() } } },
  permissions: { allow: ["mcp__plugin_ghost-protocol_buzz", "mcp__plugin_ghost-protocol_buzz-channel"] },
});

test("dropCopies takes out the options the baseline may carry and the two Buzz tools' allow, and nothing else, and says what by name", () => {
  const s = {
    ...ours(),
    model: "claude-opus-5-5",
    pluginConfigs: { [PLUGIN_ID]: { options: { ...options(), time_zone: "Europe/Berlin" }, other: 1 }, "other@m": { options: { unattended: "on" } } },
    permissions: { allow: ["Read", "mcp__plugin_ghost-protocol_buzz", "mcp__other", "mcp__plugin_ghost-protocol_buzz-channel"], additionalDirectories: ["/x"], deny: ["Bash(rm:*)"] },
  };
  const gone = M.dropCopies(s);
  assert.deepEqual(gone, [`${Object.keys(options()).length} plugin options`, "the Buzz tools' allow"]);
  assert.deepEqual(s, {
    model: "claude-opus-5-5",
    pluginConfigs: { [PLUGIN_ID]: { options: { time_zone: "Europe/Berlin" }, other: 1 }, "other@m": { options: { unattended: "on" } } },
    permissions: { allow: ["Read", "mcp__other"], additionalDirectories: ["/x"], deny: ["Bash(rm:*)"] },
  });
  assert.ok(!JSON.stringify(gone).includes(OWNER), "a value is said");
  assert.deepEqual(M.dropCopies(s), [], "a second pass finds nothing");
});

test("dropCopies leaves no empty plugin configuration behind, and touches nothing when there is no copy", () => {
  const s = ours();
  assert.deepEqual(M.dropCopies(s).length, 2);
  assert.deepEqual(s, { permissions: {} }, "the options and the plugin's configuration that held only them are gone, and the allow list; permissions stays, as setup keeps it");
  const t = { statusLine: { type: "command" }, permissions: { allow: ["Read"] }, pluginConfigs: { [PLUGIN_ID]: { options: { time_zone: "UTC" } } } };
  const before = JSON.stringify(t);
  assert.deepEqual(M.dropCopies(t), []);
  assert.equal(JSON.stringify(t), before);
  for (const odd of [{}, { pluginConfigs: null }, { pluginConfigs: [] }, { pluginConfigs: { [PLUGIN_ID]: "x" } }, { pluginConfigs: { [PLUGIN_ID]: { options: [] } } }, { permissions: [] }, { permissions: { allow: "x" } }]) {
    const o = JSON.parse(JSON.stringify(odd));
    assert.deepEqual(M.dropCopies(o), []);
    assert.deepEqual(o, odd);
  }
});

test("once the baseline is in place the old copies leave the user's settings; until it is, they stay, so the agent never starts with no options", async () => {
  const keepers = { time_zone: "Europe/Berlin" };
  const old = () => {
    const s = ours();
    s.pluginConfigs[PLUGIN_ID].options = { ...s.pluginConfigs[PLUGIN_ID].options, ...keepers };
    s.permissions.allow.push("Read");
    s.model = "claude-opus-5-5";
    writeJson(L.claudeSettings, s);
    return JSON.stringify(s);
  };
  const never = () => assert.fail("asked the root helper to wait for a baseline that is in place");
  const st = M.stage(options());
  assert.equal(st.state, "staged");
  // the wait ended with nothing installed
  let before = old();
  await settleBaseline(st, process.env, async () => "pending");
  assert.equal(JSON.stringify(readJson(L.claudeSettings)), before, "the copies went before the baseline was in place");
  // the wait says installed, and the file in place is not this baseline (a refused candidate leaves the old one): the helper's word is not enough
  await settleBaseline(st, process.env, async () => "installed");
  assert.equal(JSON.stringify(readJson(L.claudeSettings)), before, "the copies went for a baseline that is not in place");
  assert.deepEqual(dropOldCopies(st.want), []);
  // the helper installs it
  M.install();
  await settleBaseline(st, process.env, async () => "installed");
  const s = readJson(L.claudeSettings);
  assert.deepEqual(s.pluginConfigs[PLUGIN_ID].options, keepers, "the owner's own option stays");
  assert.deepEqual(s.permissions.allow, ["Read"]);
  assert.equal(s.model, "claude-opus-5-5");
  // an unchanged baseline (already in place) needs no wait, and takes the copies out of a file that has them again; a clean file is not rewritten
  rmSync(M.candidateDir(), { recursive: true, force: true });
  const again = M.stage(options());
  assert.equal(again.state, "unchanged");
  before = old();
  await settleBaseline(again, process.env, never);
  assert.equal(readJson(L.claudeSettings).pluginConfigs[PLUGIN_ID].options.buzz_relay_url, undefined);
  const file = statSync(L.claudeSettings).ino; // a file is written by rename: a new inode says it was written
  await settleBaseline(again, process.env, never);
  assert.equal(statSync(L.claudeSettings).ino, file, "a settings file with no copy was rewritten");
  await settleBaseline(null, process.env, never);
});

// The model and effort are the owner's: a value in managed settings would win over `gp claude model` and `/model` at every launch, so the baseline carries none, and Opus 5.5 at medium stays
// the user's-settings default that setup sets only where the owner set none (claudeDefaults).
const MODEL_KEYS = ["model", "modelSettings", "effortLevel", "availableModels", "modelOverrides", "alwaysThinkingEnabled", "fastMode"];

test("the managed baseline carries no model or effort, and its check refuses each key that would set one", () => {
  const b = M.baseline(options(), { denyInsteadOfPrompting: true });
  for (const k of MODEL_KEYS) assert.ok(!(k in b), `the baseline has ${k}`);
  assert.ok(!JSON.stringify(b).includes("claude-opus"), "a model id is in the baseline");
  for (const k of MODEL_KEYS) {
    const bad = M.checkBaseline({ ...b, [k]: k === "modelSettings" ? { "claude-opus-5-5": { effortLevel: "high" } } : "claude-opus-5-5" });
    assert.deepEqual(bad, [`key ${k} is not allowed`], `${k} is not refused`);
  }
  // inside the blocks the baseline does have
  assert.ok(M.checkBaseline({ ...b, permissions: { ...b.permissions, defaultMode: "plan" } }).length > 0);
  assert.ok(M.checkBaseline({ ...b, pluginConfigs: { [PLUGIN_ID]: { options: { ...options(), model: "x" } } } }).length > 0);
});

test("setup on a box with the baseline sets Opus 5.5 at medium in the user's settings where the owner set none, keeps the owner's pick, and does not set it again once taken out", () => {
  const { CLAUDE_DEFAULTS } = M_SETUP;
  const run = () => setup({ GP_MANAGED_BASELINE: "1" });
  const setupFiles = () => {
    writeJson(L.config, { name: "Ada", slug: "ada", relay_url: cfg.relay_url, owner: OWNER });
    writeFileSync(L.key, "cd".repeat(32) + "\n", { mode: 0o600 });
  };
  setupFiles();
  rmSync(L.claudeDefaults, { force: true });
  rmSync(L.claudeSettings, { force: true });
  assert.equal(run(), "ok");
  let user = readJson(L.claudeSettings);
  assert.equal(user.model, CLAUDE_DEFAULTS.model);
  assert.equal(user.modelSettings[CLAUDE_DEFAULTS.model].effortLevel, CLAUDE_DEFAULTS.effort);
  const cand = JSON.parse(readFileSync(M.candidatePath(), "utf8"));
  for (const k of MODEL_KEYS) assert.ok(!(k in cand), `the candidate has ${k}`);
  // the owner's pick (gp claude model, or /model) is the user's file's, and setup leaves it
  user.model = "claude-sonnet-5-5";
  delete user.modelSettings;
  writeJson(L.claudeSettings, user);
  assert.equal(run(), "ok");
  user = readJson(L.claudeSettings);
  assert.equal(user.model, "claude-sonnet-5-5");
  assert.equal(user.modelSettings, undefined, "the effort the owner took out came back");
  // and one who takes the model out gets Claude Code's own default, not ours again
  delete user.model;
  writeJson(L.claudeSettings, user);
  assert.equal(run(), "ok");
  assert.equal(readJson(L.claudeSettings).model, undefined);
});
