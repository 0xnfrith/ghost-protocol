// hooks/notes: the UserPromptSubmit hook that adds the agent's notes (`gp notes take --hook`) to a prompt as additional context, in the instance's own claude only, and prints
// nothing else, since anything else a UserPromptSubmit hook prints would join the prompt. The `gp` here is a stand-in script that says what it was asked and answers as the test says.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, test } from "node:test";
import { ADAPTER, tempDir } from "./helpers.mjs";

const REPO = join(ADAPTER, "..", "..");
const HOOK = join(REPO, "hooks", "notes");
const WORK = tempDir("notes-hook");
after(() => rmSync(WORK, { recursive: true, force: true }));

const BIN = join(WORK, "bin");
const STATE_HOME = join(WORK, "state");
const NAME = "agent";
const STATE = join(STATE_HOME, "ghost-protocol", NAME);
mkdirSync(BIN, { recursive: true });
mkdirSync(STATE, { recursive: true });
const JSON_OUT = '{"hookSpecificOutput":{"hookEventName":"UserPromptSubmit","additionalContext":"[GHOST Protocol] a note"}}';
// The stand-in gp: records its arguments, then prints GP_ANSWER (a file) and ends with GP_STATUS.
writeFileSync(join(BIN, "gp"), `#!/bin/sh\necho "$@" >> "$GP_CALLS"\n[ -z "$GP_ANSWER" ] || cat "$GP_ANSWER"\nexit "\${GP_STATUS:-0}"\n`);
chmodSync(join(BIN, "gp"), 0o755);
// A claude of another instance: bash under the name claude.
symlinkSync(spawnSync("sh", ["-c", "command -v bash"], { encoding: "utf8" }).stdout.trim(), join(BIN, "claude"));

const CALLS = join(WORK, "calls");
const ANSWER = join(WORK, "answer");
const HOOK_RC = join(WORK, "hook-rc");

function setup({ answer = `${JSON_OUT}\n`, status = 0 } = {}) {
  rmSync(CALLS, { force: true });
  writeFileSync(ANSWER, answer);
  return { GP_ANSWER: ANSWER, GP_STATUS: String(status) };
}
// Runs the hook as the child of a shell that is, or is not, the pane's claude (its pid in pane-pid, or another's).
function run({ env = {}, pane = "self", name = NAME, path = `${BIN}:${process.env.PATH}`, via = "sh", state = STATE } = {}) {
  const e = { PATH: path, HOME: WORK, XDG_STATE_HOME: STATE_HOME, GP_CALLS: CALLS, ...(name === null ? {} : { GP_INSTANCE_NAME: name }), ...env };
  mkdirSync(state, { recursive: true });
  const paneWrite = pane === "self" ? `echo $$ > "${state}/pane-pid"` : pane === "none" ? `rm -f "${state}/pane-pid"` : `echo ${pane} > "${state}/pane-pid"`;
  // A last command that bash would exec in place of itself would leave the hook with no shell above it: the hook's status is kept in a file after it.
  rmSync(HOOK_RC, { force: true });
  const script = `${paneWrite}; "${HOOK}"; echo $? > "${HOOK_RC}"`;
  const shell = via === "claude" ? join(BIN, "claude") : "sh";
  const r = spawnSync(shell, ["-c", script], { env: e, input: '{"prompt":"hello"}', encoding: "utf8" });
  return { out: r.stdout, err: r.stderr, rc: Number(readFileSync(HOOK_RC, "utf8")), calls: existsSync(CALLS) ? readFileSync(CALLS, "utf8") : "" };
}

test("in the instance's own claude it asks gp for the notes, prints exactly the JSON gp gave, and only then confirms them given", () => {
  const r = run({ env: setup() });
  assert.equal(r.rc, 0, r.err);
  assert.equal(r.out, `${JSON_OUT}\n`);
  assert.equal(r.calls, "notes take --hook\nnotes confirm\n");
  assert.deepEqual(JSON.parse(r.out).hookSpecificOutput.additionalContext, "[GHOST Protocol] a note");
});

test("nothing to say: it prints nothing and confirms nothing", () => {
  const r = run({ env: setup({ answer: "" }) });
  assert.deepEqual([r.out, r.rc, r.calls], ["", 0, "notes take --hook\n"]);
});

test("a confirm that fails changes nothing the prompt gets: the notes are printed, and the hook ends 0 (they are offered again next time)", () => {
  const e = setup();
  // the stand-in answers `confirm` with a failure
  writeFileSync(join(BIN, "gp"), `#!/bin/sh\necho "$@" >> "$GP_CALLS"\n[ "$1 $2" = "notes confirm" ] && exit 7\n[ -z "$GP_ANSWER" ] || cat "$GP_ANSWER"\nexit "\${GP_STATUS:-0}"\n`);
  try {
    const r = run({ env: e });
    assert.deepEqual([r.out, r.rc, r.calls], [`${JSON_OUT}\n`, 0, "notes take --hook\nnotes confirm\n"]);
  } finally {
    writeFileSync(join(BIN, "gp"), `#!/bin/sh\necho "$@" >> "$GP_CALLS"\n[ -z "$GP_ANSWER" ] || cat "$GP_ANSWER"\nexit "\${GP_STATUS:-0}"\n`);
  }
});

test("whatever gp prints that is not the hook's JSON never reaches the prompt: an error's lines, a half answer, text", () => {
  for (const answer of ["GP_INTERFACE=1\nGP_ERROR=usage\nGP_ERROR_MESSAGE=usage: gp notes\n", "[GHOST Protocol] a note typed as text\n", '{"hookSpecificOutput":{"hookEventName":"SessionStart","additionalContext":"x"}}\n', '{"decision":"block"}\n', "\n"]) {
    const r = run({ env: setup({ answer }) });
    assert.deepEqual([r.out, r.rc], ["", 0], answer);
  }
});

test("gp failing, whatever it printed, is nothing, and the hook still ends 0", () => {
  const r = run({ env: setup({ status: 3 }) });
  assert.deepEqual([r.out, r.rc], ["", 0]);
});

test("a claude that is not the instance's own gets nothing, and gp is not even asked: its note stays for the agent", () => {
  // another pid in pane-pid
  assert.deepEqual(Object.values(run({ env: setup(), pane: "99999" })).slice(0, 3), ["", "", 0]);
  assert.equal(run({ env: setup(), pane: "99999" }).calls, "");
  // no pane-pid at all
  const none = run({ env: setup(), pane: "none" });
  assert.deepEqual([none.out, none.rc, none.calls], ["", 0, ""]);
  // a claude run by the agent, between the hook and the pane's claude: its shell is named claude and is not the pid in pane-pid
  const r = run({ env: setup(), pane: String(process.pid), via: "claude" });
  assert.deepEqual([r.out, r.rc, r.calls], ["", 0, ""]);
});

test("no instance name, or one that is not a name, is nothing, even where a state folder of that name is there with the pane's pid in it; so is a state folder that is not there", () => {
  for (const name of [null, "", "-x", "A b", "a/b", "../x", "UP"]) {
    // the folder the name would make, with the shell's own pid as the pane's: only the name check stands between the hook and the notes
    const state = join(STATE_HOME, "ghost-protocol", name ?? "");
    const r = run({ env: setup(), name, state });
    assert.deepEqual([r.out, r.rc, r.calls], ["", 0, ""], JSON.stringify(name));
  }
  const gone = run({ env: setup(), name: "other" });
  assert.deepEqual([gone.out, gone.rc, gone.calls], ["", 0, ""]);
});

test("without gp on the PATH (an install outside the image) it does nothing", () => {
  const bin = join(WORK, "nogp");
  mkdirSync(bin, { recursive: true });
  for (const tool of ["sh", "bash", "cat", "dirname"]) {
    const found = spawnSync("sh", ["-c", `command -v ${tool}`], { encoding: "utf8" }).stdout.trim();
    if (found.startsWith("/") && !existsSync(join(bin, tool))) symlinkSync(found, join(bin, tool));
  }
  const r = run({ env: setup(), path: bin });
  assert.deepEqual([r.out, r.rc, r.calls], ["", 0, ""]);
});

test("hooks.json runs it at every UserPromptSubmit, with its time to answer, and no switch of its own", () => {
  const hooks = JSON.parse(readFileSync(join(REPO, "hooks", "hooks.json"), "utf8"));
  const entry = hooks.hooks.UserPromptSubmit.flatMap((e) => e.hooks).filter((h) => h.command.endsWith('/hooks/notes"'));
  assert.equal(entry.length, 1);
  assert.equal(entry[0].timeout, 10);
  assert.ok(!hooks.hooks.UserPromptSubmit.some((e) => e.matcher));
  assert.ok(!Object.keys(JSON.parse(readFileSync(join(REPO, ".claude-plugin", "plugin.json"), "utf8")).userConfig ?? {}).includes("notes"), "the notes hook has no plugin setting");
});
