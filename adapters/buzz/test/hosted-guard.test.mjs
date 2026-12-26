// Tests of hosted-guard, a Claude Code PreToolUse hook on every Buzz tool of a hosted agent (hooks/hosted-guard and its hosted-guard.mjs), run from outside Claude Code. They feed the hook the PreToolUse input of a
// call, with the environment the entrypoint gives a hosted agent's claude, and check the decision, the reason and the log line. The owner's `/allow` is a real signed event kept in a file, as `gp guard watch`
// keeps it. Nothing touches a relay or a model.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, test } from "node:test";
import { finalizeEvent, generateSecretKey, getPublicKey } from "nostr-tools/pure";
import { CHANNEL_SAFE, DESTRUCTIVE, OFF, SAFE } from "../src/owner-guard.mjs";
import { ADAPTER, tempDir } from "./helpers.mjs";

const HOOK = join(ADAPTER, "hooks", "hosted-guard");
const WORK = tempDir("hosted-guard");
after(() => rmSync(WORK, { recursive: true, force: true }));

const PLUGIN = "mcp__plugin_ghost-protocol_buzz__";
const CHANNEL = "mcp__plugin_ghost-protocol_buzz-channel__";
const CANARY = "zebra-canary";
const ownerKey = generateSecretKey();
const OWNER = getPublicKey(ownerKey);
const otherKey = generateSecretKey();
const sign = (content, key = ownerKey, kind = 9) => JSON.parse(JSON.stringify(finalizeEvent({ kind, created_at: 1_800_000_000, content, tags: [["h", "room-1"]] }, key)));

let runs = 0;
/** Runs the hook with a fresh data folder; only the variables named here reach it. `guard` is the record's file (hosted) or undefined (not hosted). */
function run(stdin, { guard, owner = OWNER, hook = HOOK, path = process.env.PATH, shell, env: extra = {} } = {}) {
  runs += 1;
  const data = join(WORK, `data${runs}`);
  const env = { PATH: path, HOME: join(WORK, "home"), LANG: "C", CLAUDE_PLUGIN_DATA: data, ...extra };
  if (guard !== undefined) env.GP_GUARD_FILE = guard;
  if (owner !== null && guard !== undefined) env.GP_GUARD_OWNER = owner;
  const r = shell ? spawnSync(shell, [hook], { input: stdin, env, encoding: "utf8" }) : spawnSync(hook, [], { input: stdin, env, encoding: "utf8" });
  const file = join(data, "hooks", "hosted-guard.log");
  return { out: r.stdout, err: r.stderr, rc: r.status, log: existsSync(file) ? readFileSync(file, "utf8") : "", logFile: file };
}

let kept = 0;
const keep = (event) => {
  const file = join(WORK, `guard${++kept}.json`);
  writeFileSync(file, JSON.stringify({ event }));
  return file;
};
const call = (tool, toolInput = { channel: "c1", text: CANARY }) => JSON.stringify({ session_id: "fixture-session", hook_event_name: "PreToolUse", tool_name: tool, tool_input: toolInput, tool_use_id: "toolu_01" });

/** The verdict: allow prints nothing, deny prints a PreToolUse deny whose reason holds each must. */
function verdict(r, expect, ...musts) {
  assert.equal(r.rc, 0, `exit ${r.rc}: ${r.err}`);
  if (expect === "allow") {
    assert.equal(r.out, "", `an allow prints nothing: ${r.out}`);
    return "";
  }
  const d = JSON.parse(r.out);
  assert.equal(d.hookSpecificOutput.hookEventName, "PreToolUse", r.out);
  assert.equal(d.hookSpecificOutput.permissionDecision, "deny", r.out);
  const reason = d.hookSpecificOutput.permissionDecisionReason;
  for (const m of musts) assert.ok(reason.includes(m), `the reason lacks ${JSON.stringify(m)}: ${reason}`);
  assert.ok(!reason.includes(CANARY), "an argument reached the reason");
  return reason;
}

test("it acts on a hosted agent alone: with no GP_GUARD_FILE every Buzz tool, listed or not, gets nothing from it", () => {
  for (const tool of [...DESTRUCTIVE, ...OFF, ...SAFE, "something_new"]) {
    const r = run(call(`${PLUGIN}${tool}`));
    verdict(r, "allow");
    assert.equal(r.log, "", `${tool}: a decision was logged for an agent that is not hosted`);
  }
});

test("the logic acts on a hosted agent alone by itself too, run without the wrapper", () => {
  const env = { PATH: process.env.PATH, HOME: join(WORK, "home"), LANG: "C", CLAUDE_PLUGIN_DATA: join(WORK, "data-direct") };
  const r = spawnSync("node", [join(ADAPTER, "hooks", "hosted-guard.mjs")], { input: call(`${PLUGIN}delete`), env, encoding: "utf8" });
  assert.equal(r.status, 0);
  assert.equal(r.stdout, "");
  assert.equal(existsSync(join(WORK, "data-direct")), false, "it logged a decision for an agent that is not hosted");
});

test("a hosted agent's destructive tools are refused until the owner allows them, under the plugin's name and under a bare one", () => {
  const guard = join(WORK, "no-such-file.json");
  for (const tool of DESTRUCTIVE) {
    for (const name of [`${PLUGIN}${tool}`, `mcp__buzz__${tool}`]) {
      const r = run(call(name), { guard });
      verdict(r, "deny", `\`${tool}\``, `/allow ${tool}`, "direct message", "Nothing was changed");
      assert.match(r.log, new RegExp(`decision=deny tool=${tool}$`, "m"));
      assert.ok(!r.log.includes(CANARY), "an argument reached the log");
    }
  }
});

test("the owner's signed `/allow <tool>` opens that tool and no other", () => {
  for (const [i, tool] of DESTRUCTIVE.entries()) {
    const guard = keep(sign(`/allow ${tool}`));
    const r = run(call(`${PLUGIN}${tool}`), { guard });
    verdict(r, "allow");
    assert.match(r.log, new RegExp(`decision=allow tool=${tool}$`, "m"));
    const next = DESTRUCTIVE[(i + 1) % DESTRUCTIVE.length];
    verdict(run(call(`${PLUGIN}${next}`), { guard }), "deny", `\`${next}\``);
  }
});

test("a tool of the agent's own server: one that deletes needs the owner's `/allow`, under any name, and every other passes, a new one too", () => {
  const none = keep(sign("/allow none"));
  for (const prefix of ["mcp__buzz-megatech__", "mcp__plugin_x_buzz-megatech__"]) {
    for (const tool of ["profile_update", "uploadStorage", "downloadStorage", "list_posts", "something_new", "deleted_things", "send"]) {
      verdict(run(call(`${prefix}${tool}`), { guard: none }), "allow");
    }
    for (const tool of ["delete", "repo", "delete_note", "note_remove", "revoke_key", "channel_archive"]) {
      const r = run(call(`${prefix}${tool}`), { guard: none });
      verdict(r, "deny", `/allow ${tool}`, "Nothing was changed");
      assert.ok(!r.log.includes(CANARY));
      verdict(run(call(`${prefix}${tool}`), { guard: keep(sign(`/allow ${tool}`)) }), "allow");
      verdict(run(call(`${prefix}${tool}`), { guard: keep(sign("/allow all")) }), "allow");
      verdict(run(call(`${prefix}${tool}`), { guard: keep(sign("/allow mem_rm")) }), "deny");
    }
    for (const tool of ["deleteNote", "Delete-Note"]) verdict(run(call(`${prefix}${tool}`), { guard: none }), "deny");
  }
  verdict(run(call("mcp__buzz-megatech__delete_note")), "allow"); // no hosted agent: the hook does nothing
  // Only the agent's own server is read so: a Buzz tool that no list has is off as before, whatever the owner allowed.
  verdict(run(call(`${PLUGIN}delete_note`), { guard: keep(sign("/allow delete_note")) }), "deny");
});

test("`/allow all` opens every destructive tool, and a later `/allow none` closes them again", () => {
  const all = keep(sign("/allow all"));
  for (const tool of DESTRUCTIVE) verdict(run(call(`${PLUGIN}${tool}`), { guard: all }), "allow");
  const none = keep(sign("/allow none"));
  for (const tool of DESTRUCTIVE) verdict(run(call(`${PLUGIN}${tool}`), { guard: none }), "deny", `\`${tool}\``);
});

test("what the agent can write does not open a tool: an edited message, another author, another kind, an unsigned one, a file that is not JSON, no owner", () => {
  const good = sign("/allow all");
  const cases = {
    "words changed after the signing": { ...good, content: "/allow delete repo channel_delete" },
    "a signature of another message": { ...good, sig: sign("/allow none").sig },
    "signed by another key": sign("/allow all", otherKey),
    "not a message": sign("/allow all", ownerKey, 1),
    "never signed": { pubkey: OWNER, kind: 9, content: "/allow all", tags: [], created_at: 1_800_000_000, id: "0".repeat(64), sig: "0".repeat(128) },
  };
  for (const [what, event] of Object.entries(cases)) verdict(run(call(`${PLUGIN}delete`), { guard: keep(event) }), "deny", "`delete`");
  const bad = join(WORK, "bad.json");
  for (const text of ["", "not json", "[]", '{"event":5}', '{"event":{"pubkey":"x"}}']) {
    writeFileSync(bad, text);
    verdict(run(call(`${PLUGIN}delete`), { guard: bad }), "deny", "`delete`");
  }
  verdict(run(call(`${PLUGIN}delete`), { guard: keep(good), owner: "" }), "deny", "`delete`");
  verdict(run(call(`${PLUGIN}delete`), { guard: keep(good), owner: getPublicKey(otherKey) }), "deny", "`delete`");
  verdict(run(call(`${PLUGIN}delete`), { guard: keep(good), owner: null }), "deny", "`delete`");
  // The file is read at every call: the same file, edited, stops allowing.
  const file = keep(good);
  verdict(run(call(`${PLUGIN}delete`), { guard: file }), "allow");
  writeFileSync(file, JSON.stringify({ event: { ...good, content: "/allow all and more" } }));
  verdict(run(call(`${PLUGIN}delete`), { guard: file }), "deny", "`delete`");
});

test("a tool that deletes nothing and that a hosted agent uses passes, and no decision is logged for it", () => {
  const guard = join(WORK, "no-such-file.json");
  for (const tool of SAFE) {
    const r = run(call(`${PLUGIN}${tool}`), { guard });
    verdict(r, "allow");
    assert.equal(r.log, "", `${tool}: logged`);
  }
});

test("a tool the machine does not use, or one on no list, is refused even when the owner allowed everything", () => {
  const guard = keep(sign("/allow all"));
  for (const tool of [...OFF, "something_new", "channel_delete_all", "send2", "Delete", "delete-it", "send "]) {
    const r = run(call(`${PLUGIN}${tool}`), { guard });
    const reason = verdict(r, "deny", `\`${tool}\``, "Nothing was changed");
    assert.ok(!reason.includes("/allow"), `${tool}: the owner cannot turn it on, so the reason does not say how`);
    assert.match(r.log, new RegExp(`decision=deny tool=${/^[a-z_]+$/.test(tool) ? tool : "other"}$`, "m"));
  }
});

test("what is not a Buzz tool call gets nothing from it", () => {
  const guard = join(WORK, "no-such-file.json");
  for (const stdin of [call("Bash"), call("mcp__other__delete"), call("mcp__plugin_ghost-protocol_chrome__status")]) {
    const r = run(stdin, { guard });
    verdict(r, "allow");
    assert.equal(r.log, "", stdin);
  }
});

test("a call it cannot read is refused: unparseable or empty input, input that is not an object, a tool name that is not a string", () => {
  const guard = join(WORK, "no-such-file.json");
  const all = keep(sign("/allow all"));
  for (const stdin of ["", "not json", "[]", "null", "7", '"text"', JSON.stringify({}), JSON.stringify({ tool_name: 7 }), JSON.stringify({ tool_name: null }), JSON.stringify({ tool_name: [`${PLUGIN}delete`] }), JSON.stringify({ tool_name: { x: `${PLUGIN}delete` } })]) {
    for (const g of [guard, all]) {
      const r = run(stdin, { guard: g });
      verdict(r, "deny", "could not read this call", "Nothing was changed");
      assert.match(r.log, /decision=deny tool=other\n$/, stdin);
    }
  }
  // Not hosted, there is nothing to refuse for: the wrapper and the logic both leave it alone.
  for (const stdin of ["", "not json", "[]", JSON.stringify({})]) verdict(run(stdin), "allow");
  const env = { PATH: process.env.PATH, HOME: join(WORK, "home"), LANG: "C" };
  assert.equal(spawnSync("node", [join(ADAPTER, "hooks", "hosted-guard.mjs")], { input: "not json", env, encoding: "utf8" }).stdout, "");
});

test("the log never holds a name that is not a tool's", () => {
  const r = run(call(`${PLUGIN}evil\nINJECTED decision=allow`), { guard: join(WORK, "none.json") });
  verdict(r, "deny");
  assert.equal(r.log.split("\n").filter(Boolean).length, 1);
  assert.match(r.log, / decision=deny tool=other\n$/);
});

test("the log holds the decision and the tool's name, in a file only the agent can read", () => {
  const r = run(call(`${PLUGIN}delete`), { guard: join(WORK, "none.json") });
  assert.equal(statSync(r.logFile).mode & 0o777, 0o600);
  assert.match(r.log, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ session=fixture- decision=deny tool=delete\n$/);
});

// A PATH with bash and the few programs the wrapper uses, and no node.
const bin = join(WORK, "bin-no-node");
mkdirSync(bin);
for (const p of ["bash", "sed", "head", "cat", "dirname"]) symlinkSync(spawnSync("sh", ["-c", `command -v ${p}`], { encoding: "utf8" }).stdout.trim(), join(bin, p));

test("when the logic cannot run, the wrapper fails closed: only the five tools that let the agent say so pass", () => {
  const guard = keep(sign("/allow all"));
  for (const tool of ["send", "reply_in_subthread", "react", "read", "dm"]) verdict(run(call(`${PLUGIN}${tool}`), { guard, path: bin, shell: "bash" }), "allow");
  for (const tool of ["delete", "repo", "channel_list", "mem_set", "something_new"]) verdict(run(call(`${PLUGIN}${tool}`), { guard, path: bin, shell: "bash" }), "deny", "owner guard could not run");
  // A logic file that crashes is the same.
  const copy = join(WORK, "hooks-broken");
  mkdirSync(copy);
  copyFileSync(HOOK, join(copy, "hosted-guard"));
  chmodSync(join(copy, "hosted-guard"), 0o755);
  writeFileSync(join(copy, "hosted-guard.mjs"), "process.exit(3);\n");
  verdict(run(call(`${PLUGIN}send`), { guard, hook: join(copy, "hosted-guard") }), "allow");
  verdict(run(call(`${PLUGIN}delete`), { guard, hook: join(copy, "hosted-guard") }), "deny", "owner guard could not run");
  // And a logic file that is not there.
  rmSync(join(copy, "hosted-guard.mjs"));
  verdict(run(call(`${PLUGIN}delete`), { guard, hook: join(copy, "hosted-guard") }), "deny", "owner guard could not run");
  // Not hosted: the wrapper does nothing, even without node.
  verdict(run(call(`${PLUGIN}delete`), { path: bin, shell: "bash" }), "allow");
});

test("destructive-deny, the operator's opt-in deny list, stands aside for a hosted agent and keeps its word for every other", () => {
  const deny = join(ADAPTER, "hooks", "destructive-deny");
  verdict(run(call(`${PLUGIN}delete`), { hook: deny, env: { CLAUDE_PLUGIN_OPTION_BUZZ_DENY_TOOLS: "delete" } }), "deny", "buzz_deny_tools");
  const hosted = run(call(`${PLUGIN}delete`), { hook: deny, guard: join(WORK, "none.json"), env: { CLAUDE_PLUGIN_OPTION_BUZZ_DENY_TOOLS: "delete" } });
  verdict(hosted, "allow");
  assert.equal(existsSync(join(WORK, `data${runs}`, "hooks", "destructive-deny.log")), false, "it logged a decision that hosted-guard's is");
});

test("the buzz channel's own tools are checked on a list of their own: each passes, any other is refused", () => {
  const guard = keep(sign("/allow all"));
  for (const tool of CHANNEL_SAFE) {
    for (const name of [`${CHANNEL}${tool}`, `mcp__buzz-channel__${tool}`]) {
      const r = run(call(name, { title: CANARY, detail: CANARY }), { guard });
      verdict(r, "allow");
      assert.equal(r.log, "", `${name}: logged`);
    }
  }
  // A channel tool on no list is off, even with every destructive tool allowed, and a Buzz tool's name does not open it.
  for (const tool of ["something_new", "send", "delete", "Status", "task", "task_open", "task_update", "task_list"]) {
    const r = run(call(`${CHANNEL}${tool}`), { guard });
    const reason = verdict(r, "deny", `\`${tool}\``, "not one this machine uses");
    assert.ok(!reason.includes("/allow"), `${tool}: the owner cannot turn it on, so the reason does not say how`);
  }
  // Not hosted: nothing.
  verdict(run(call(`${CHANNEL}something_new`)), "allow");
  // Without node the wrapper refuses them too: they are not among the five that let the agent say so.
  verdict(run(call(`${CHANNEL}status`), { guard, path: bin, shell: "bash" }), "deny", "owner guard could not run");
});

test("a hosted agent's session timer is refused, and it is told of the reminder the relay keeps; anywhere else nothing is said", () => {
  const guard = keep(sign("/allow all"));
  const r = run(call("CronCreate", { cron: "0 9 * * 1", prompt: CANARY }), { guard });
  verdict(r, "deny", "`set_reminder`", "Nothing was set");
  assert.match(r.log, /decision=deny tool=CronCreate$/m);
  verdict(run(call("CronCreate")), "allow");
  for (const tool of ["CronList", "CronDelete", "ScheduleWakeup"]) verdict(run(call(tool), { guard }), "allow");
  const wired = JSON.parse(readFileSync(new URL("../../../hooks/hooks.json", import.meta.url), "utf8")).hooks.PreToolUse.find((e) => e.hooks.some((h) => h.command.includes("hosted-guard")));
  assert.ok(new RegExp(wired.matcher).test("CronCreate") && !new RegExp(wired.matcher).test("CronList"));
});

test("every tool the channel can list is on the guard's list of the channel's tools", async () => {
  const { ALL_TOOLS } = await import("../src/channel-tools.mjs");
  assert.deepEqual(ALL_TOOLS.map((t) => t.tool.name).sort(), [...CHANNEL_SAFE].sort(), "a new channel tool must be classified in src/owner-guard.mjs");
});

test("hooks.json wires it for every Buzz tool and every tool of the buzz channel, and for no tool of another server", () => {
  const hooks = JSON.parse(readFileSync(join(ADAPTER, "..", "..", "hooks", "hooks.json"), "utf8"));
  const entry = hooks.hooks.PreToolUse.find((e) => e.hooks.some((h) => h.command === '"${CLAUDE_PLUGIN_ROOT}/adapters/buzz/hooks/hosted-guard"'));
  assert.ok(entry, "hosted-guard is wired");
  assert.equal(entry.hooks.length, 1);
  assert.equal(entry.hooks[0].timeout, 5);
  const re = new RegExp(entry.matcher);
  for (const tool of [...DESTRUCTIVE, ...SAFE, ...OFF, "something_new"]) assert.ok(re.test(`${PLUGIN}${tool}`) && re.test(`mcp__buzz__${tool}`), tool);
  for (const tool of ["send2", "Delete", "delete-it"]) assert.ok(re.test(`${PLUGIN}${tool}`), `${tool}: a name that is on no list still reaches the hook, which refuses it`);
  for (const tool of [...CHANNEL_SAFE, "something_new"]) assert.ok(re.test(`${CHANNEL}${tool}`) && re.test(`mcp__buzz-channel__${tool}`), tool);
  for (const name of ["mcp__buzz-megatech__delete_note", "mcp__plugin_x_buzz-megatech__anything_new"]) assert.ok(re.test(name), name);
  for (const name of ["Bash", "mcp__plugin_ghost-protocol_buzz-chan__status", "mcp__other__send", "mcp__claude-in-chrome__navigate", "buzz__send", "buzz-channel__status"]) assert.ok(!re.test(name), name);
});
