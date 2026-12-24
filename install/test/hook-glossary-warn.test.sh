#!/usr/bin/env bash
# hook-glossary-warn.test.sh: hooks/glossary-warn, the PreToolUse hook that
# tells the agent, once per name per session, when a file it writes or a Buzz
# message it sends uses a name the machine's glossary says is retired. It never
# blocks the call (no permission decision, exit 0), does nothing without a
# glossary, matches whole names with case, hyphens and plurals ignored, skips
# the names the glossary keeps and a file named like the glossary, and is off
# with glossary_warn=off. Every word here is made up.
set -u
# shellcheck source=lib.sh
. "$(dirname "${BASH_SOURCE[0]}")/lib.sh"

HOOK="$SRC/hooks/glossary-warn"
t_new
t_tool python3 || { echo "SKIP  no python3"; finish_tests; exit $?; }
mkdir -p "$T/home/.claude"
G="$T/home/.claude/glossary.json"
cat >"$G" <<'EOF'
{"version": 1,
 "warn": [
  {"word": "flumph engine", "instead": "Widgetry", "why": "ruling 7"},
  {"word": "Grommet", "instead": "sprocket check"},
  {"word": "bloop", "instead": "wibble"}
 ],
 "keep": ["clean bloop"],
 "terms": [{"term": "Widgetry", "meaning": "ignored by the hook"}]}
EOF

run() {   # run JSON [VAR=value ...]: the hook with that input and those variables only
    local json="$1"; shift
    printf '%s' "$json" | t_env "$@" "$HOOK" >"$OUT" 2>"$T/err"
    RC=$?
}
OUT="$T/out"
ctx() { python3 -I -c 'import json,sys; print(json.load(open(sys.argv[1]))["hookSpecificOutput"]["additionalContext"])' "$OUT" 2>/dev/null; }
ctx_has() { ctx | grep -qE -- "$1"; }
no_decision() { python3 -I -c 'import json,sys; o=json.load(open(sys.argv[1]))["hookSpecificOutput"]; sys.exit(0 if o["hookEventName"]=="PreToolUse" and "permissionDecision" not in o and "decision" not in json.load(open(sys.argv[1])) else 1)' "$OUT"; }
silent() { rc_is 0 && [ ! -s "$OUT" ]; }

write() { printf '{"hook_event_name":"PreToolUse","session_id":"%s","tool_name":"Write","tool_input":{"file_path":"%s","content":"%s"}}' "$1" "$2" "$3"; }

# 1. A retired name in a Write: one warning, the name to use and why, no decision, exit 0.
run "$(write s1 /w/notes.md 'We ran the Flumph-Engines today.')"
check "write: exit 0" rc_is 0
check "write: a PreToolUse output with no permission decision" no_decision
check "write: names the file" ctx_has '^Glossary: notes.md uses a retired name\.$'
check "write: the name as written, what to write instead, and why" ctx_has '^- "Flumph-Engines" is retired: write "Widgetry" instead \(ruling 7\)\.$'
check "write: says the call went ahead" ctx_has 'The call went ahead as written'
check "write: nothing on stderr" [ ! -s "$T/err" ]

# 2. Once per name per session: the same name again in that session is quiet; another session hears it.
run "$(write s1 /w/notes.md 'flumph engine again')"
check "the same session: no second warning" silent
run "$(write s2 /w/notes.md 'flumph engine again')"
check "another session: warned" ctx_has '"flumph engine" is retired'

# 3. Two names in one Edit: both, counted; a name with no why gets none.
run '{"hook_event_name":"PreToolUse","session_id":"s3","tool_name":"Edit","tool_input":{"file_path":"/w/a.txt","old_string":"x","new_string":"the grommets and a BLOOP"}}'
check "edit: two names" ctx_has '^Glossary: a.txt uses 2 retired names\.$'
check "edit: a plural, by its singular" ctx_has '^- "grommets" is retired: write "sprocket check" instead\.$'
check "edit: case ignored" ctx_has '^- "BLOOP" is retired: write "wibble" instead\.$'
run '{"hook_event_name":"PreToolUse","session_id":"s3b","tool_name":"Edit","tool_input":{"file_path":"/w/a.txt","old_string":"grommet bloop","new_string":"fine"}}'
check "edit: the old text is not read" silent

# 4. MultiEdit, NotebookEdit and the Buzz tools.
run '{"hook_event_name":"PreToolUse","session_id":"s4","tool_name":"MultiEdit","tool_input":{"file_path":"/w/b.md","edits":[{"old_string":"a","new_string":"ok"},{"old_string":"b","new_string":"a grommet"}]}}'
check "multiedit: each edit's new text" ctx_has '"grommet" is retired'
run '{"hook_event_name":"PreToolUse","session_id":"s5","tool_name":"NotebookEdit","tool_input":{"notebook_path":"/w/n.ipynb","new_source":"bloop()"}}'
check "notebookedit: the new source" ctx_has '^Glossary: n.ipynb uses a retired name'
for tool in mcp__plugin_x_buzz__send mcp__buzz__reply_in_subthread mcp__plugin_x_buzz__edit mcp__buzz-megatech__send; do
    run "{\"hook_event_name\":\"PreToolUse\",\"session_id\":\"s6-$tool\",\"tool_name\":\"$tool\",\"tool_input\":{\"channel\":\"c\",\"text\":\"the bloop is up\"}}"
    check "$tool: the message" ctx_has '^Glossary: this message uses a retired name'
done
run '{"hook_event_name":"PreToolUse","session_id":"s7","tool_name":"Bash","tool_input":{"command":"echo bloop"}}'
check "another tool: nothing" silent

# 5. Whole names only: a hyphen or a letter joins words; a kept name is no hit.
for t in 'vm-bloop' 'bloop-ish' 'bloopers' 'abloop' 'a clean bloop' 'the Clean-Bloops' 'flumph' 'engine'; do
    run "$(write "s8-$t" /w/c.md "$t")"
    check "no hit in '$t'" silent
done
run "$(write s9 /w/c.md 'flumph\nengine')"
check "a name split across a line break is still the name" ctx_has '"flumph'

# 6. The glossary itself, and a file named like it, are never flagged.
for f in /w/glossary.ts /w/Glossary.json /w/glossary-terms.md; do
    run "$(write "s10$f" "$f" 'bloop')"
    check "$f: not flagged" silent
done

# 7. No glossary, a bad one, or bad input: nothing, exit 0.
run "$(write s11 /w/c.md bloop)" CLAUDE_PLUGIN_OPTION_GLOSSARY_FILE="$T/none.json"
check "a glossary_file that is not there: nothing" silent
printf 'not json' >"$T/bad.json"
run "$(write s12 /w/c.md bloop)" CLAUDE_PLUGIN_OPTION_GLOSSARY_FILE="$T/bad.json"
check "a glossary that is not JSON: nothing" silent
printf '{"warn": [{"word": 3}, {"instead": "x"}, "bloop"]}' >"$T/odd.json"
run "$(write s13 /w/c.md bloop)" CLAUDE_PLUGIN_OPTION_GLOSSARY_FILE="$T/odd.json"
check "items that are not a word and its instead: skipped" silent
for bad in '' 'not json' '[]' '{"tool_name":"Write"}' '{"hook_event_name":"PostToolUse","tool_name":"Write","tool_input":{"file_path":"/w/c","content":"bloop"}}'; do
    run "$bad"
    check "input '$bad': nothing" silent
done

# 8. The glossary_file option, and CLAUDE_CONFIG_DIR.
mkdir -p "$T/other"
printf '{"warn": [{"word": "zarf", "instead": "cup"}]}' >"$T/other/g.json"
run "$(write s14 /w/c.md 'a zarf')" CLAUDE_PLUGIN_OPTION_GLOSSARY_FILE="$T/other/g.json"
check "glossary_file: read" ctx_has '"zarf" is retired: write "cup"'
cp "$T/other/g.json" "$T/other/glossary.json"
run "$(write s15 /w/c.md 'a zarf')" CLAUDE_CONFIG_DIR="$T/other"
check "CLAUDE_CONFIG_DIR: its glossary.json" ctx_has '"zarf" is retired'

# 9. Off: nothing at all; on, or anything else, is the default.
for v in off OFF false no 0 " off "; do
    run "$(write "s16-$v" /w/c.md bloop)" CLAUDE_PLUGIN_OPTION_GLOSSARY_WARN="$v"
    check "glossary_warn='$v': nothing" silent
done
run "$(write s17 /w/c.md bloop)" CLAUDE_PLUGIN_OPTION_GLOSSARY_WARN=on
check "glossary_warn=on: warned" ctx_has '"bloop" is retired'

# 10. The state is kept under the plugin's data folder, one file per session, and a session id that is no plain name keeps none.
run "$(write s18 /w/c.md bloop)" CLAUDE_PLUGIN_DATA="$T/pd"
check "state: one file for the session" [ -f "$T/pd/hooks/glossary-warn/s18.json" ]
run "$(write '../../x' /w/c.md bloop)" CLAUDE_PLUGIN_DATA="$T/pd"
check "a session id with a path in it: warned, and no state file outside the folder" sh -c "[ ! -e '$T/x.json' ] && grep -q bloop '$OUT'"

finish_tests
