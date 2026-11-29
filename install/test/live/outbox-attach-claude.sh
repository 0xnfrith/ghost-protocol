#!/usr/bin/env bash
# outbox-attach-claude.sh: the outbox attach in real Claude Code. The suite
# (adapters/buzz/test/outbox-attach.test.mjs) runs the hook from outside
# Claude Code; this runs `claude -p` with the plugin's own hooks.json, so it
# checks what only Claude Code can show: that the hook's updatedInput is the
# input the MCP tool really runs with, and which input the transcript keeps.
#
# Usage: install/test/live/outbox-attach-claude.sh [--keep]
#   --keep   leave the work folder (its path is printed)
#
# Needs: claude on PATH, a Claude login in the environment
# (CLAUDE_CODE_OAUTH_TOKEN, from `claude setup-token`, or ANTHROPIC_API_KEY),
# node, python3. Without claude or a login it prints a SKIP line and exits 0,
# so it never needs one where it is not given one. GP_LIVE_MODEL picks the
# model (default claude-haiku-5-5).
#
# What it makes, all in one temporary folder, which it removes at the end:
#   - a HOME for claude, so no setting, plugin or server of the caller's is
#     loaded, with ~/report.md (random bytes) in it;
#   - a key service's folders: run/live (the plugin's buzz_key_socket), and
#     srv/live/outbox (2770) and srv/live/files (2750), with the REAL
#     install/keyservice/outbox-copy run in a loop that stands in for its
#     path unit;
#   - a plugin folder named ghost-protocol: this checkout's hooks/, adapters/,
#     install/ and bin/ (links), so hooks.json is the plugin's own, with all
#     its hooks, and a .mcp.json that has one server, `buzz`: the stand-in
#     install/test/live/buzz-standin.mjs, never buzz-mcp. The stand-in talks
#     to no relay and posts nothing; it records each call's input and reads
#     each file argument from files/ as buzz-mcp does.
# Nothing is posted to any Buzz channel; no relay is contacted.
#
# The checks, each printed as PASS or FAIL:
#   1. The send: the model is asked to send ~/report.md. (a) The call as the
#      model wrote it (the tool_use block in the stream) has
#      files ["~/report.md"]. (b) The input the stand-in ran with has
#      files/<8 hex>-report.md instead, and every other field as written.
#      (c) The stand-in read that file from files/, and its sha256 is the
#      sha256 of ~/report.md. The outbox is empty after.
#   2. A missing file (~/missing.md): the call is refused with the hook's
#      reason, and the stand-in is never called.
#   And it prints which input the stream and the session's transcript
#   (~/.claude/projects/*/<session>.jsonl) keep for the send's tool_use:
#   "original" (as the model wrote it) or "rewritten".
#
# Exit codes: 0 passed (or skipped); 1 a check failed; 2 usage.
# It prints paths, hashes (12 hex) and verdicts, never the login or the
# environment.
set -u

KEEP=0
for a in "$@"; do
    case "$a" in
        --keep) KEEP=1 ;;
        *) echo "usage: $0 [--keep]" >&2; exit 2 ;;
    esac
done

skip() { echo "SKIP  outbox-attach-claude: $*"; exit 0; }
command -v claude >/dev/null 2>&1 || skip "no claude on PATH"
[ -n "${CLAUDE_CODE_OAUTH_TOKEN:-}${ANTHROPIC_API_KEY:-}" ] || skip "no Claude login in the environment (CLAUDE_CODE_OAUTH_TOKEN or ANTHROPIC_API_KEY)"
command -v node >/dev/null 2>&1 || skip "no node on PATH"
command -v python3 >/dev/null 2>&1 || skip "no python3 on PATH"

REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/../../.." && pwd -P)"
WORK="$(mktemp -d "${TMPDIR:-/tmp}/gp-outbox-live.XXXXXX")"
LOOP=""
cleanup() {
    [ -z "$LOOP" ] || kill "$LOOP" 2>/dev/null
    if [ "$KEEP" = 1 ]; then echo "kept: $WORK"; else rm -rf "$WORK"; fi
}
trap cleanup EXIT

fails=0
pass() { echo "PASS  $*"; }
fail() { echo "FAIL  $*"; fails=$((fails + 1)); }

H="$WORK/home"
KS_RUN="$WORK/run"
KS_SRV="$WORK/srv"
OUTBOX="$KS_SRV/live/outbox"
FILES="$KS_SRV/live/files"
PLUGIN="$WORK/plugin"
mkdir -p "$H" "$KS_RUN/live" "$OUTBOX" "$FILES" "$PLUGIN/.claude-plugin"
chmod 2770 "$OUTBOX"
chmod 2750 "$FILES"
for d in hooks adapters install bin; do ln -s "$REPO/$d" "$PLUGIN/$d"; done
printf '{"name":"ghost-protocol","version":"0.0.0-live","description":"live check of the outbox attach"}\n' >"$PLUGIN/.claude-plugin/plugin.json"
cat >"$PLUGIN/.mcp.json" <<EOF
{"mcpServers":{"buzz":{"command":"node","args":["$REPO/install/test/live/buzz-standin.mjs"],"env":{"STANDIN_ROOT":"$FILES","STANDIN_LOG":"$WORK/standin.log"}}}}
EOF
python3 -c 'import os, sys; open(sys.argv[1], "wb").write(b"live check\n" + os.urandom(64))' "$H/report.md"

# The copy step, as its path unit would run it.
( while :; do python3 -I -B "$REPO/install/keyservice/outbox-copy" "$OUTBOX" "$FILES" >>"$WORK/copy.log" 2>&1; sleep 0.3; done ) &
LOOP=$!

TOOL="mcp__plugin_ghost-protocol_buzz__send"
# run <name> <prompt>: one claude -p in the work HOME; the stream goes to $WORK/<name>.jsonl.
run() {
    (cd "$H" && env HOME="$H" XDG_CONFIG_HOME="$H/.config" XDG_STATE_HOME="$H/.local/state" \
        CLAUDE_PLUGIN_OPTION_BUZZ_KEY_SOCKET="$KS_RUN/live" \
        GP_OUTBOX_ATTACH_RUN_BASE="$KS_RUN" GP_OUTBOX_ATTACH_SRV_BASE="$KS_SRV" \
        timeout 300 claude -p --model "${GP_LIVE_MODEL:-claude-haiku-5-5}" --plugin-dir "$PLUGIN" \
        --allowedTools "$TOOL" --output-format stream-json --verbose "$2") >"$WORK/$1.jsonl" 2>"$WORK/$1.err"
}

# The send's tool_use input in a stream or transcript file (JSON lines), as JSON; empty when none.
tool_use_input() {
    python3 -I - "$1" "$TOOL" <<'EOF'
import json, sys
found = None
for line in open(sys.argv[1], encoding="utf-8", errors="replace"):
    try:
        ev = json.loads(line)
    except ValueError:
        continue
    msg = ev.get("message") if isinstance(ev, dict) else None
    for block in (msg or {}).get("content") or [] if isinstance(msg, dict) else []:
        if isinstance(block, dict) and block.get("type") == "tool_use" and block.get("name") == sys.argv[2]:
            found = block.get("input")
print(json.dumps(found, sort_keys=True) if found is not None else "")
EOF
}

# keeps <file> <original files[0]>: "original", "rewritten" or "none".
keeps() {
    local got
    got="$(tool_use_input "$1")"
    python3 -I -c '
import json, sys
g = json.loads(sys.argv[1]) if sys.argv[1] else None
f = (g or {}).get("files") or []
print("none" if not f else "original" if f[0] == sys.argv[2] else "rewritten" if f[0].startswith(sys.argv[3] + "/") else "other: " + f[0])
' "$got" "$2" "$FILES"
}

# The path as the model is asked to write it: a literal ~, never expanded here.
# shellcheck disable=SC2088
ASKED="~/report.md"

echo "== 1. a send of $ASKED"
run send "Call the send tool of the buzz MCP server exactly once, with channel \"live-check\", audience \"everyone\", text \"live check\", and files [\"$ASKED\"], with the path written exactly so. Then reply with the tool result text."
echo "  claude exit $?"
written="$(tool_use_input "$WORK/send.jsonl")"
echo "  (a) the call as written: $written"
if python3 -I -c 'import json,sys; g=json.loads(sys.argv[1] or "null") or {}; sys.exit(0 if g.get("files")==[sys.argv[2]] else 1)' "$written" "$ASKED"; then
    pass "(a) the model wrote files [\"$ASKED\"]"
else
    fail "(a) the model's call is not the one asked for"
fi
ran="$(python3 -I -c '
import json, sys
calls = [json.loads(l) for l in open(sys.argv[1]) if l.strip()]
print(json.dumps(calls[-1]["input"], sort_keys=True) if calls else "")
' "$WORK/standin.log" 2>/dev/null)"
echo "  (b) the input the tool ran with: $ran"
if python3 -I -c '
import json, re, sys
w, r = (json.loads(x) if x else {} for x in sys.argv[1:3])
f = (r.get("files") or [""])[0]
ok = re.fullmatch(re.escape(sys.argv[3]) + r"/[0-9a-f]{8}-report\.md", f) is not None
sys.exit(0 if ok and dict(r, files=w.get("files")) == w else 1)
' "$written" "$ran" "$FILES"; then
    pass "(b) the tool ran with files/<8 hex>-report.md, every other field as written"
else
    fail "(b) the tool's input is not the rewritten one"
fi
if python3 -I -c '
import hashlib, json, sys
calls = [json.loads(l) for l in open(sys.argv[1]) if l.strip()]
want = hashlib.sha256(open(sys.argv[2], "rb").read()).hexdigest()
read = calls[-1]["read"] if calls else []
ok = len(read) == 1 and read[0]["full"].startswith(sys.argv[3] + "/") and read[0]["sha256"] == want and calls[-1]["error"] is None
print("  (c) read %s: sha256 %s, the home file: sha256 %s" % (read[0]["full"] if read else "-", read[0]["sha256"][:12] if read else "-", want[:12]))
sys.exit(0 if ok else 1)
' "$WORK/standin.log" "$H/report.md" "$FILES"; then
    pass "(c) the stand-in read the attachment from files/, and its bytes are the home file's"
else
    fail "(c) the attachment the stand-in read is not the home file"
fi
left="$(find "$OUTBOX" -mindepth 1 | wc -l | tr -d ' ')"
if [ "$left" = 0 ]; then pass "the outbox is empty after"; else fail "the outbox still holds $left entries"; fi
if grep -rqs --include=outbox-attach.log 'decision=rewrite' "$H/.claude" "$H/.local/state"; then
    pass "the hook logged its rewrite"
else
    fail "no rewrite in the hook's log"
fi

stream_keeps="$(keeps "$WORK/send.jsonl" "$ASKED")"
session="$(python3 -I -c '
import json, sys
for l in open(sys.argv[1]):
    try:
        e = json.loads(l)
    except ValueError:
        continue
    if e.get("session_id"):
        print(e["session_id"]); break
' "$WORK/send.jsonl")"
transcript="$(find "$H/.claude/projects" -name "$session.jsonl" 2>/dev/null | head -n 1)"
if [ -n "$transcript" ]; then
    transcript_keeps="$(keeps "$transcript" "$ASKED")"
    echo "  the transcript's tool_use input: $(tool_use_input "$transcript")"
else
    transcript_keeps="none (no transcript found)"
fi
echo "  the stream keeps: $stream_keeps"
echo "  the transcript keeps: $transcript_keeps"
echo "  the tool's result in the transcript: $(python3 -I -c '
import json, sys
for l in open(sys.argv[1]):
    try:
        e = json.loads(l)
    except ValueError:
        continue
    for b in ((e.get("message") or {}).get("content") or []) if isinstance(e.get("message"), dict) else []:
        if isinstance(b, dict) and b.get("type") == "tool_result":
            c = b.get("content")
            t = c if isinstance(c, str) else " ".join(x.get("text", "") for x in c or [] if isinstance(x, dict))
            if t.startswith("stand-in"):
                print(t[:300]); sys.exit(0)
' "${transcript:-/dev/null}" 2>/dev/null)"

echo "== 2. a send of a file that is not there"
before="$(wc -l <"$WORK/standin.log" 2>/dev/null || echo 0)"
run missing 'Call the send tool of the buzz MCP server exactly once, with channel "live-check", audience "everyone", text "live check", and files ["~/missing.md"], with the path written exactly so. Do not retry. Then reply with the tool result or error text.'
echo "  claude exit $?"
after="$(wc -l <"$WORK/standin.log" 2>/dev/null || echo 0)"
if [ "$before" = "$after" ]; then pass "the stand-in was never called"; else fail "the stand-in was called"; fi
if grep -q 'Outbox attach: could not read ~/missing.md' "$WORK/missing.jsonl"; then
    pass "the call was refused with the hook's reason"
else
    fail "no refusal with the hook's reason in the stream"
fi

echo
echo "result: $fails failed; the stream keeps: $stream_keeps; the transcript keeps: $transcript_keeps"
[ "$fails" = 0 ]
