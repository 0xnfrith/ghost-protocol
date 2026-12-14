#!/usr/bin/env bash
# hook-work-ledger.test.sh: hooks/work-ledger, the Stop, SubagentStop and
# StopFailure hook that keeps the ledger of what a turn left running
# (<state>/work.json): the list Claude Code's own Stop input carries
# (`background_tasks`), cut down to {id, type, status, description} and a
# workflow's name or a subagent's type, never a command line; `known: false`
# when no list comes with the event (a StopFailure, or a Stop with no list);
# in the instance's own conversation only (GP_INSTANCE_NAME, the first claude
# above the hook is the pane's, the session id in start's file); written in
# one step, mode 0600, and never a word printed.
# shellcheck disable=SC2016
set -u
# shellcheck source=lib.sh
. "$(dirname "${BASH_SOURCE[0]}")/lib.sh"

HOOK="$SRC/hooks/work-ledger"
t_new
if ! t_tool jq; then
    echo "SKIP  every case (no jq on this machine; the hook needs it)"
    finish_tests
    exit $?
fi

SID=0b1c2d3e-4f50-4612-8a7b-9c0d1e2f3a4b
OTHER=1c2d3e4f-5061-4723-9b8c-0d1e2f3a4b5c
H="$T/home"
ST="$H/.local/state/ghost-protocol/inst"
CB="$T/claude-bin"
t_claude_standin "$CB"

world() { rm -rf "$H/.local"; mkdir -p "$ST"; echo "$SID" >"$ST/session-id"; }
# event NAME TASKS [SESSION] [AGENT]: the hook's input; TASKS is the JSON of background_tasks, or `-` for an input with no list.
event() {
    local tasks="" agent=""
    [ "$2" = - ] || tasks=",\"background_tasks\":$2"
    [ -n "${4:-}" ] && agent=",\"agent_id\":\"$4\""
    printf '{"hook_event_name":"%s","session_id":"%s","transcript_path":"/x/%s.jsonl","stop_hook_active":false%s%s}' \
        "$1" "${3:-$SID}" "${3:-$SID}" "$tasks" "$agent"
}
# run INPUT [VAR=value ...]: the hook with those variables only (and jq on PATH), run by WHO: pane (the default), the
# instance's claude, nested (a claude it started), other (a claude in another window of the tmux server).
run() {
    local in="$1" bg="" i=0; shift
    local base=(env -i PATH="$T/sysbin" HOME="$H" LANG=C "$@")
    case "${WHO:-pane}" in
        pane)   printf '%s' "$in" | "${base[@]}" PANE_FILE="$ST/pane-pid" "$CB/claude" "$HOOK" >"$OUT" 2>&1 ;;
        nested) printf '%s' "$in" | "${base[@]}" PANE_FILE="$ST/pane-pid" "$CB/claude" "$CB/claude" "$HOOK" >"$OUT" 2>&1 ;;
        other)
            rm -f "$ST/pane-pid"
            env -i PATH="$T/sysbin" PANE_FILE="$ST/pane-pid" "$CB/claude" sleep 30 </dev/null >/dev/null 2>&1 &
            bg=$!
            while [ ! -s "$ST/pane-pid" ] && [ "$i" -lt 100 ]; do sleep 0.05; i=$((i + 1)); done
            printf '%s' "$in" | "${base[@]}" "$CB/claude" "$HOOK" >"$OUT" 2>&1 ;;
    esac
    RC=$?
    if [ -n "$bg" ]; then pkill -P "$bg" 2>/dev/null; kill "$bg" 2>/dev/null; wait "$bg" 2>/dev/null; fi
}
ledger() { cat "$ST/work.json" 2>/dev/null; }
field() { ledger | jq -c "$1" 2>/dev/null; }
quiet_ok() { rc_is 0 && [ ! -s "$OUT" ]; }

SHELL1='{"id":"task-001","type":"shell","status":"running","description":"tail logs","command":"tail -f /var/log/syslog --token=SECRETVALUE"}'
SUB1='{"id":"agent-7","type":"subagent","status":"running","description":"review the diff","agent_type":"Explore"}'
WF1='{"id":"wf-2","type":"workflow","status":"running","description":"write the scripts","name":"edit-workflow"}'

# 1. A Stop writes the list, cut down; nothing printed; the file is the owner's alone.
world
run "$(event Stop "[$SHELL1,$SUB1,$WF1]")" GP_INSTANCE_NAME=inst
check "Stop: exit 0, nothing printed" quiet_ok
check "Stop: the ledger is one JSON object on one line" sh -c "[ \"\$(wc -l <'$ST/work.json' | tr -d ' ')\" = 1 ] && jq -e type '$ST/work.json' >/dev/null"
check "Stop: version 1, this session, the event, known" [ "$(field '[.v, .session, .event, .known]')" = "[1,\"$SID\",\"Stop\",true]" ]
check "Stop: the time is a number of milliseconds near now" sh -c "[ \"\$(jq '(.at / 1000 | floor) - now | fabs < 30' '$ST/work.json')\" = true ]"
check "Stop: three tasks, in order" [ "$(field '[.tasks[].id]')" = '["task-001","agent-7","wf-2"]' ]
check "Stop: a task keeps its type, status and description" [ "$(field '.tasks[0] | [.type, .status, .description]')" = '["shell","running","tail logs"]' ]
check "Stop: a subagent keeps its type of agent, a workflow its name" [ "$(field '[.tasks[1].agent_type, .tasks[2].name]')" = '["Explore","edit-workflow"]' ]
check "Stop: a command line is never kept (it may carry a secret)" sh -c "! grep -q -e command -e SECRETVALUE -e syslog '$ST/work.json'"
check "Stop: the file is mode 600" [ "$(stat -c %a "$ST/work.json" 2>/dev/null || stat -f %Lp "$ST/work.json")" = 600 ]
check "Stop: no temporary file left" [ "$(find "$ST" -name '.work.*' | wc -l | tr -d ' ')" = 0 ]

# 2. A later Stop replaces it: an empty list is a known, empty ledger.
run "$(event Stop '[]')" GP_INSTANCE_NAME=inst
check "a Stop with an empty list: known, no tasks" [ "$(field '[.known, (.tasks | length)]')" = "[true,0]" ]

# 3. A SubagentStop (the parent session's list) writes it too; so does a Stop whose input has no list or a bad one, as unknown.
run "$(event SubagentStop "[$SHELL1]" "$SID" agent-9)" GP_INSTANCE_NAME=inst
check "SubagentStop: the parent's list, event SubagentStop" [ "$(field '[.event, .known, (.tasks | length)]')" = '["SubagentStop",true,1]' ]
run "$(event Stop -)" GP_INSTANCE_NAME=inst
check "a Stop with no list (the registry was not reachable): unknown, no tasks" [ "$(field '[.known, (.tasks | length)]')" = "[false,0]" ]
run "$(event Stop '"not a list"')" GP_INSTANCE_NAME=inst
check "a Stop whose list is not a list: unknown" [ "$(field '.known')" = false ]
run "$(event Stop "[$SHELL1]")" GP_INSTANCE_NAME=inst
run "$(event StopFailure -)" GP_INSTANCE_NAME=inst
check "StopFailure (an API error ended the turn): unknown, whatever the ledger said before" [ "$(field '[.event, .known, (.tasks | length)]')" = '["StopFailure",false,0]' ]
run "$(event StopFailure "[$SHELL1]")" GP_INSTANCE_NAME=inst
check "StopFailure with a list in it (there is none in a real one): the list is not read" [ "$(field '[.known, (.tasks | length)]')" = "[false,0]" ]

# 4. Cut short: long fields, a long list, entries that are not objects.
long=$(printf 'x%.0s' $(seq 1 400))
run "$(event Stop "[{\"id\":\"$long\",\"type\":\"$long\",\"status\":\"$long\",\"description\":\"$long\",\"name\":\"$long\",\"agent_type\":\"$long\"}]")" GP_INSTANCE_NAME=inst
check "long fields are cut (80, 40, 40, 160, 80 and 80)" [ "$(field '.tasks | length as $n | (.[0] | [.id, .type, .status, .description, .name, .agent_type] | map(length)) as $l | [$n] + $l')" = "[1,80,40,40,160,80,80]" ]
many=$(jq -nc '[range(0; 80) | {id: ("t" + tostring), type: "shell", status: "running", description: "d"}]')
run "$(event Stop "$many")" GP_INSTANCE_NAME=inst
check "at most 50 tasks" [ "$(field '.tasks | length')" = 50 ]
run "$(event Stop '["x", 3, null]')" GP_INSTANCE_NAME=inst
check "a list whose entries are not objects: unknown (an entry that cannot be read may be work), never known and empty" [ "$(field '[.known, (.tasks | length)]')" = "[false,0]" ]
run "$(event Stop "[$SHELL1, 7]")" GP_INSTANCE_NAME=inst
check "a list with one entry that is an object and one that is not: unknown, and the object is not kept either" [ "$(field '[.known, (.tasks | length)]')" = "[false,0]" ]
run "$(event Stop '[{"id":3,"type":null,"status":true}]')" GP_INSTANCE_NAME=inst
check "an entry with other types of value is kept as words" [ "$(field '.tasks[0] | [.id, .type, .status, .description]')" = '["3","","true",""]' ]

# 5. Only the instance's own conversation.
world
run "$(event Stop "[$SHELL1]")"
check "no GP_INSTANCE_NAME (a session start did not launch, or --test): no ledger" [ ! -e "$ST/work.json" ]
run "$(event Stop "[$SHELL1]" "$OTHER")" GP_INSTANCE_NAME=inst
check "another session id (a claude the agent ran itself): no ledger" [ ! -e "$ST/work.json" ]
WHO=nested run "$(event Stop "[$SHELL1]")" GP_INSTANCE_NAME=inst
check "a claude the instance's claude started, with the instance's session id: no ledger" [ ! -e "$ST/work.json" ]
WHO=other run "$(event Stop "[$SHELL1]")" GP_INSTANCE_NAME=inst
check "a claude in another window of the same tmux server, given the name and the session id: no ledger" [ ! -e "$ST/work.json" ]
world; mkdir -p "$H/.local/state/ghost-protocol/x"
run "$(event Stop "[$SHELL1]")" GP_INSTANCE_NAME=x/../inst
check "GP_INSTANCE_NAME that is not a plain name: no ledger" [ ! -e "$ST/work.json" ]
world; rm "$ST/session-id"
run "$(event Stop "[$SHELL1]")" GP_INSTANCE_NAME=inst
check "no session-id file: no ledger" [ ! -e "$ST/work.json" ]
world
run "$(event Stop "[$SHELL1]" 'a b;$(x)')" GP_INSTANCE_NAME=inst
check "a session id that is not plain: no ledger" [ ! -e "$ST/work.json" ]

# 6. Other events and bad input leave the ledger as it was.
world
run "$(event Stop "[$SHELL1]")" GP_INSTANCE_NAME=inst
before="$(ledger)"
run "$(event UserPromptSubmit "[]")" GP_INSTANCE_NAME=inst
check "another event: unchanged" [ "$(ledger)" = "$before" ]
run "$(event SubagentStart "[]")" GP_INSTANCE_NAME=inst
check "SubagentStart (it carries no list): unchanged" [ "$(ledger)" = "$before" ]
run "not json" GP_INSTANCE_NAME=inst
check "not JSON: exit 0, unchanged" sh -c "[ $RC = 0 ] && [ \"\$(cat '$ST/work.json')\" = '$before' ]"
run "" GP_INSTANCE_NAME=inst
check "no input: exit 0, unchanged" sh -c "[ $RC = 0 ] && [ \"\$(cat '$ST/work.json')\" = '$before' ]"

check "the hook is executable" [ -x "$HOOK" ]
check "it is registered at Stop, SubagentStop and StopFailure" sh -c "[ \"\$(jq -r '[.hooks.Stop[].hooks[].command, .hooks.SubagentStop[].hooks[].command, .hooks.StopFailure[].hooks[].command] | map(select(endswith(\"hooks/work-ledger\\\"\"))) | length' '$SRC/hooks/hooks.json')\" = 3 ]"

finish_tests
