// Tests of destructive-deny, a Claude Code PreToolUse hook on the Buzz tools that
// delete or take something away (hooks/destructive-deny and its destructive-deny.py),
// run from outside Claude Code. They feed the hook the PreToolUse input of a call,
// with the plugin option in its environment as Claude Code passes it, and check
// the decision, the reason and the log line. Nothing touches a relay or a model.
// Needs python3 (3.9 or later).
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { after, test } from "node:test";
import { ADAPTER, tempDir } from "./helpers.mjs";

const HOOK = process.env.DESTRUCTIVE_DENY_HOOK ?? join(ADAPTER, "hooks", "destructive-deny");
const WORK = tempDir("destructive-deny");
after(() => rmSync(WORK, { recursive: true, force: true }));

const PLUGIN = "mcp__plugin_ghost-protocol_buzz__";
const CANARY = "zebra-canary";
const DESTRUCTIVE = ["delete", "channel_delete", "channel_archive", "channel_leave", "channel_move", "member_remove", "mem_rm", "notes_rm", "solo_worker_archive", "solo_worker_stop"];

let runs = 0;
/** Runs the hook with a fresh data folder; only the variables named here reach it. */
function run(stdin, option, { hook = HOOK, path = process.env.PATH } = {}) {
  runs += 1;
  const data = join(WORK, `data${runs}`);
  const env = { PATH: path, HOME: join(WORK, "home"), LANG: "C", CLAUDE_PLUGIN_DATA: data };
  if (option !== undefined) env.CLAUDE_PLUGIN_OPTION_BUZZ_ALLOW_DESTRUCTIVE = option;
  const r = spawnSync(hook, [], { input: stdin, env, encoding: "utf8" });
  const file = join(data, "hooks", "destructive-deny.log");
  return { out: r.stdout, err: r.stderr, rc: r.status, log: existsSync(file) ? readFileSync(file, "utf8") : "" };
}

const call = (tool, toolInput = { channel: "c1", text: CANARY }) =>
  JSON.stringify({ session_id: "fixture-session", hook_event_name: "PreToolUse", tool_name: tool, tool_input: toolInput, tool_use_id: "toolu_01" });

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

for (const tool of DESTRUCTIVE) {
  test(`${tool} is refused by default, under the plugin's name and under a bare one`, () => {
    for (const name of [`${PLUGIN}${tool}`, `mcp__buzz__${tool}`]) {
      const r = run(call(name));
      verdict(r, "deny", tool, "buzz_allow_destructive");
      assert.match(r.log, new RegExp(`decision=deny tool=${tool}$`, "m"));
      assert.ok(!r.log.includes(CANARY), "an argument reached the log");
    }
  });
}

test("an empty option, or one that names nothing of the list, refuses all ten", () => {
  for (const option of ["", "  ", "send", "delete_all", "channel_create,react", ",,"]) {
    for (const tool of DESTRUCTIVE) verdict(run(call(`${PLUGIN}${tool}`), option), "deny", tool);
  }
});

test("a tool named in the option is allowed, and only that one", () => {
  const r = run(call(`${PLUGIN}channel_archive`), "channel_archive");
  verdict(r, "allow");
  assert.match(r.log, /decision=allow tool=channel_archive$/m);
  verdict(run(call(`${PLUGIN}channel_delete`), "channel_archive"), "deny", "channel_delete");
  verdict(run(call(`${PLUGIN}delete`), "channel_delete"), "deny", "delete");
});

test("the option is a comma list: spaces and case do not matter", () => {
  const option = " Delete , MEMBER_REMOVE ,channel_move";
  for (const tool of ["delete", "member_remove", "channel_move"]) verdict(run(call(`${PLUGIN}${tool}`), option), "allow");
  for (const tool of ["channel_delete", "channel_archive"]) verdict(run(call(`${PLUGIN}${tool}`), option), "deny", tool);
});

test("a tool that is not on the list passes, whatever the option says", () => {
  for (const tool of ["send", "reply_in_subthread", "edit", "react", "channel_get", "channel_create", "channel_update", "channel_join", "channel_unarchive", "mem_set", "notes_set", "solo_worker_send", "deleted", "undelete", "xdelete", "mem_rm_all"]) {
    verdict(run(call(`${PLUGIN}${tool}`)), "allow");
  }
  verdict(run(call("Bash", { command: "delete" })), "allow");
  verdict(run(call("mcp__plugin_ghost-protocol_buzz-channel__task")), "allow");
});

test("input that is not a call passes", () => {
  for (const stdin of ["", "not json", "[]", "null", JSON.stringify({ tool_name: 7 }), JSON.stringify({ tool_input: {} })]) verdict(run(stdin), "allow");
});

test("it fails closed: without python3 or without its logic file it refuses", () => {
  // The wrapper in a folder with no destructive-deny.py beside it.
  const lone = join(WORK, "lone");
  mkdirSync(lone, { recursive: true });
  copyFileSync(HOOK, join(lone, "destructive-deny"));
  chmodSync(join(lone, "destructive-deny"), 0o755);
  verdict(run(call(`${PLUGIN}delete`), undefined, { hook: join(lone, "destructive-deny") }), "deny", "could not run");
  // The real wrapper, with a PATH that has the tools the wrapper itself needs but no python3.
  const bin = join(WORK, "bin");
  mkdirSync(bin, { recursive: true });
  for (const tool of ["bash", "dirname", "printf"]) {
    const found = spawnSync("sh", ["-c", `command -v ${tool}`], { encoding: "utf8" }).stdout.trim();
    if (found.startsWith("/")) spawnSync("ln", ["-sf", found, join(bin, tool)]);
  }
  verdict(run(call(`${PLUGIN}delete`), undefined, { path: bin }), "deny", "could not run");
});

test("a log that cannot be written never changes the decision", () => {
  runs += 1;
  const blocked = join(WORK, "blocked-data");
  writeBlocked(blocked);
  const env = { PATH: process.env.PATH, HOME: join(WORK, "home"), LANG: "C", CLAUDE_PLUGIN_DATA: blocked };
  const r = spawnSync(HOOK, [], { input: call(`${PLUGIN}delete`), env, encoding: "utf8" });
  verdict({ out: r.stdout, err: r.stderr, rc: r.status }, "deny", "delete");
});

function writeBlocked(path) {
  // A file where the data folder's "hooks" folder should be, so the log's folder cannot be made.
  mkdirSync(path, { recursive: true });
  spawnSync("sh", ["-c", `: > "${join(path, "hooks")}"`]);
}
