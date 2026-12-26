#!/usr/bin/env node
// The hosted-guard hook's logic. The rule and why: see hosted-guard next to this file and src/owner-guard.mjs.
//
// PreToolUse hook on every Buzz MCP tool of a hosted agent, on every tool of the buzz channel and on every tool of the agent's own server (buzz-megatech). Reads the hook input JSON on stdin and prints nothing (allow) or a PreToolUse deny:
//   {"hookSpecificOutput": {"hookEventName": "PreToolUse", "permissionDecision": "deny", "permissionDecisionReason": "..."}}
//
// It acts only when GP_GUARD_FILE is in the environment (the entrypoint sets it for an agent an order service made, with GP_GUARD_OWNER, the owner's key): anywhere else it prints nothing.
// A tool that deletes something is allowed only when the owner's newest signed `/allow` names it; a tool on no list is refused, and so is input that cannot be read as a tool call (it is wired for Buzz tools alone).
// A tool that is not a Buzz tool's, named in input that can be read, prints nothing.
//
// It also refuses CronCreate, Claude Code's own timer, and names the tool that keeps its word (set_reminder).
//
// The log holds the decision and the tool's name, never an argument.
import { appendFileSync, chmodSync, mkdirSync, openSync, closeSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { allowedTools, allows, classify, refusal, serverRefusal, serverToolKind, SESSION_TIMER } from "../src/owner-guard.mjs";

// Any name after `buzz__`, or after `buzz-channel__` (the buzz channel's own tools, on a list of their own): a tool whose name is not made of lower-case letters and `_` is on no
// list, so it is refused.
const TOOL_RE = /^mcp__.*buzz__(.+)$/s;
// And after `buzz-megatech__` (the agent's own server, docker/gp/profiletool.mjs): some of its tools come from the server that hosts the agent, which adds to them by itself, so there only a name that
// deletes or takes away is held back (serverToolKind).
const SERVER_TOOL_RE = /^mcp__.*buzz-megatech__(.+)$/s;
const CHANNEL_TOOL_RE = /^mcp__.*buzz-channel__(.+)$/s;
const UNREADABLE = "Refused: the owner guard could not read this call, so it cannot tell whether it deletes something. Nothing was changed. Don't retry. Tell your owner in the thread what you wanted to do.";

/** The plugin's data folder, else ~/.local/state/ghost-protocol (as the other hooks'). */
function logPath() {
  const data = process.env.CLAUDE_PLUGIN_DATA;
  const dir = data ? join(data, "hooks") : join(process.env.XDG_STATE_HOME || join(homedir(), ".local", "state"), "ghost-protocol", "hooks");
  return join(dir, "hosted-guard.log");
}

function log(session, decision, tool) {
  try {
    const path = logPath();
    mkdirSync(dirname(path), { recursive: true });
    const fd = openSync(path, "a", 0o600);
    closeSync(fd);
    chmodSync(path, 0o600);
    appendFileSync(path, `${new Date().toISOString().replace(/\.\d+Z$/, "Z")} session=${(session || "-").slice(0, 8)} decision=${decision} tool=${tool}\n`);
  } catch {
    // a log that cannot be written never changes the decision
  }
}

function main() {
  const file = process.env.GP_GUARD_FILE;
  if (!file) return;
  let data;
  try {
    data = JSON.parse(readFileSync(0, "utf8"));
  } catch {
    data = null;
  }
  const name = data !== null && typeof data === "object" && !Array.isArray(data) ? data.tool_name : undefined;
  // The hook is wired for Buzz tools alone, so a call it cannot read is refused: it cannot be told from one that deletes.
  if (typeof name !== "string") return refuse(UNREADABLE, "other", String(data?.session_id ?? ""));
  // Claude Code's own timer: it ends with the session, so on a machine that sleeps between messages it would be a promise nobody keeps.
  if (name === "CronCreate") return refuse(SESSION_TIMER, name, String(data.session_id ?? ""));
  const c = CHANNEL_TOOL_RE.exec(name);
  const s = SERVER_TOOL_RE.exec(name);
  const m = c ?? s ?? TOOL_RE.exec(name);
  if (!m) return;
  const tool = m[1];
  const kind = s ? serverToolKind(tool) : classify(tool, c !== null);
  const shown = /^[a-z_]{1,64}$/.test(tool) ? tool : "other"; // the log never holds a name that is not a tool's
  if (kind === "safe") return;
  const session = String(data.session_id ?? "");
  if (kind === "destructive" && allows(allowedTools(file, process.env.GP_GUARD_OWNER ?? ""), tool)) {
    log(session, "allow", shown);
    return;
  }
  refuse(s ? serverRefusal(shown) : refusal(tool, c !== null), shown, session);
}

function refuse(reason, shown, session) {
  log(session, "deny", shown);
  process.stdout.write(`${JSON.stringify({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: reason } })}\n`);
}

main();
