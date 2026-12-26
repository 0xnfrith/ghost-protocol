#!/usr/bin/env node
// The others-guard hook's logic. The rule and why: see others-guard next to this file, src/starter.mjs (who began the work) and src/others-tools.mjs (what stays shut).
//
// Reads the hook input JSON on stdin and prints nothing, or a PreToolUse deny. The log holds the decision and the tool's name, never an argument, a message or a key.
import { appendFileSync, mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { refusedForOthers, seenName } from "../src/others-tools.mjs";
import { filesOf, isTheirs, onPrompt, onSession, onStop, readObject, writeObject } from "../src/starter.mjs";

const SEEN_MAX = 20;

function log(line) {
  try {
    const data = process.env.CLAUDE_PLUGIN_DATA;
    const path = join(data ? join(data, "hooks") : join(process.env.XDG_STATE_HOME || join(homedir(), ".local", "state"), "ghost-protocol", "hooks"), "others-guard.log");
    mkdirSync(dirname(path), { recursive: true });
    appendFileSync(path, `${new Date().toISOString().replace(/\.\d+Z$/, "Z")} ${line}\n`, { mode: 0o600 });
  } catch {
    // a log that cannot be written never changes the decision
  }
}

const deny = (reason) => process.stdout.write(`${JSON.stringify({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: reason } })}\n`);

let input = "";
for await (const c of process.stdin) input += c;
const data = JSON.parse(input);
const files = filesOf(process.env.GP_GUARD_FILE);
const rec = readObject(files.turn);
const event = data.hook_event_name;

if (event === "PreToolUse") {
  const tool = String(data.tool_name ?? "");
  const shown = /^[A-Za-z0-9_-]{1,128}$/.test(tool) ? tool : "other";
  const seen = seenName(tool, data.tool_input);
  if (seen !== null) {
    const names = readObject(files.seen)?.names;
    const had = Array.isArray(names) ? names.filter((n) => typeof n === "string") : [];
    if (!had.includes(seen)) {
      try {
        writeObject(files.seen, { names: [...had, seen].slice(-SEEN_MAX) });
      } catch {
        // the owner is offered one name less
      }
    }
  }
  const state = readObject(files.state);
  if (isTheirs(rec, data, state)) {
    const why = await refusedForOthers(tool, data.tool_input, Array.isArray(state?.open) ? state.open : [], data.cwd);
    if (why !== null) {
      log(`decision=deny tool=${shown}`);
      deny(why);
    }
  }
} else if (process.env.GP_OWN_CONVERSATION === "1") {
  const heard = readObject(files.heard);
  const next =
    event === "UserPromptSubmit" ? onPrompt(rec, data, { owner: ownerKey(), heard })
    : event === "SessionStart" ? onSession(rec, data, heard)
    : ["Stop", "StopFailure", "SubagentStop"].includes(event) ? onStop(rec, data)
    : null;
  if (next) writeObject(files.turn, next);
  if (event === "UserPromptSubmit") log(`began=${next.by}`);
}

/** The owner's key as the entrypoint gives it: hex. */
function ownerKey() {
  return (process.env.GP_GUARD_OWNER ?? "").trim().toLowerCase();
}
