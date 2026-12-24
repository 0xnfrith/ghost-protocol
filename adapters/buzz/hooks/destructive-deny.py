#!/usr/bin/env python3
"""The destructive-deny hook's logic. The rule and why: see destructive-deny
next to this file.

PreToolUse hook on the Buzz MCP tools that delete or take things away. Buzz
itself gates none of them, and none is lost for good (a deleted message is
only marked deleted), so by default every one is allowed. Reads the hook
input JSON on stdin and prints nothing (allow) or a PreToolUse deny:
  {"hookSpecificOutput": {"hookEventName": "PreToolUse",
   "permissionDecision": "deny", "permissionDecisionReason": "..."}}

DESTRUCTIVE is the list (block/buzz-app src/buzz-mcp/tools.ts at the pinned
commit, adapters/buzz/buzz-mcp.tools): a tool of it is denied only when its
name is in the plugin option buzz_deny_tools, a comma list, empty by default.
Any other tool, or input that is not a Buzz tool call, prints nothing: the
matcher in hooks/hooks.json decides which calls come here, and the option
decides which of them are refused.

The log holds the decision and the tool's name, never an argument. Python 3.9
compatible.
"""
import datetime
import json
import os
import re
import sys

OPT = "CLAUDE_PLUGIN_OPTION_"
# delete: a message; mem_rm and notes_rm: a memory and a shared note; channel_delete, channel_archive,
# channel_leave and channel_move: a channel (or the agent's place in it); member_remove: a person's place in
# one; solo_worker_archive and solo_worker_stop: a Solo worker. test/buzz-tools.test.mjs holds every tool of
# the pinned build to this list or to a named list of those that delete nothing.
DESTRUCTIVE = ("delete", "channel_delete", "channel_archive", "channel_leave", "channel_move", "member_remove", "mem_rm", "notes_rm", "solo_worker_archive", "solo_worker_stop")
TOOL_RE = re.compile(r"^mcp__.*(?:buzz|buzz-megatech)__([a-z_]+)$")


def state_dir():
    """The plugin's data folder, else ~/.local/state/ghost-protocol (as the other hooks')."""
    data = os.environ.get("CLAUDE_PLUGIN_DATA")
    if data:
        return os.path.join(data, "hooks")
    xdg = os.environ.get("XDG_STATE_HOME") or os.path.join(os.path.expanduser("~"), ".local", "state")
    return os.path.join(xdg, "ghost-protocol", "hooks")


LOG_PATH = os.path.join(state_dir(), "destructive-deny.log")


def denied():
    """The tool names buzz_deny_tools lists; a name that is not a tool of DESTRUCTIVE is left out."""
    raw = os.environ.get(OPT + "BUZZ_DENY_TOOLS", "")
    return [n for n in (p.strip().lower() for p in raw.split(",")) if n in DESTRUCTIVE]


def log(session, decision, tool):
    try:
        os.makedirs(os.path.dirname(LOG_PATH), exist_ok=True)
        now = datetime.datetime.now(datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
        fd = os.open(LOG_PATH, os.O_WRONLY | os.O_APPEND | os.O_CREAT, 0o600)
        with os.fdopen(fd, "a") as f:
            f.write("%s session=%s decision=%s tool=%s\n" % (now, (session or "-")[:8], decision, tool))
    except Exception:
        pass  # a log that cannot be written never changes the decision


def main():
    try:
        data = json.loads(sys.stdin.buffer.read().decode("utf-8") or "{}")
    except (ValueError, RecursionError):
        return 0
    if not isinstance(data, dict):
        return 0
    if os.environ.get("GP_GUARD_FILE"):
        # A hosted agent has no operator to set the plugin option: its owner decides, with a signed `/allow`, and hosted-guard (next to this file) checks it.
        return 0
    name = data.get("tool_name")
    m = TOOL_RE.match(name) if isinstance(name, str) else None
    tool = m.group(1) if m else ""
    if tool not in DESTRUCTIVE:
        return 0
    session = str(data.get("session_id") or "")
    if tool not in denied():
        log(session, "allow", tool)
        return 0
    log(session, "deny", tool)
    sys.stdout.write(json.dumps({"hookSpecificOutput": {
        "hookEventName": "PreToolUse",
        "permissionDecision": "deny",
        "permissionDecisionReason": (
            "Your owner refused %s on this install (the plugin option buzz_deny_tools), and nothing was"
            " changed. Do not retry it or look for another way. Say in the thread what you wanted and why; your"
            " owner can allow it again by taking it out of buzz_deny_tools." % tool),
    }}, ensure_ascii=False) + "\n")
    return 0


if __name__ == "__main__":
    sys.exit(main())
