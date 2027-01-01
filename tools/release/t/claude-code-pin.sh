#!/usr/bin/env bash
# The tests of the Claude Code pin (.github/workflows/claude-code-pin.yml, tools/release/ci/claude-code-pin): which version is taken, the
# one pull request (opened, updated, tried again, replaced, closed), the PR check that holds it to the pin, the report of a red one, and the
# workflows' conditions. In temporary repositories, with a stand-in gh and curl: made-up versions and checksums, no network, no secret.
# shellcheck disable=SC2016 # the checks hold literal $ and ${{ }}
set -u
ROOT=$(cd "$(dirname "${BASH_SOURCE[0]}")/../../.." && pwd)
PIN=$ROOT/tools/release/ci/claude-code-pin
WF=$ROOT/.github/workflows/claude-code-pin.yml
TOP=$(mktemp -d)
trap 'rm -rf "$TOP"' EXIT
pass=0
fail=0
ok() { pass=$((pass + 1)); echo "ok    $1"; }
bad() { fail=$((fail + 1)); echo "FAIL  $1"; }
check_eq() { if [ "$2" = "$3" ]; then ok "$1"; else bad "$1"; printf '      got:  %s\n      want: %s\n' "${2//$'\n'/ | }" "${3//$'\n'/ | }"; fi; }
check_has() { if grep -qF -e "$2" <<<"$3"; then ok "$1"; else bad "$1"; printf '      wanted: %s\n      in:     %s\n' "$2" "${3//$'\n'/ | }"; fi; }
check_not() { if grep -qF -e "$2" <<<"$3"; then bad "$1"; printf '      did not want: %s\n' "$2"; else ok "$1"; fi; }
for tool in git jq; do command -v "$tool" >/dev/null || { echo "SKIP  $tool is not installed"; exit 0; }; done
export GIT_AUTHOR_NAME="Dev" GIT_AUTHOR_EMAIL="dev@example.com" GIT_COMMITTER_NAME="Dev" GIT_COMMITTER_EMAIL="dev@example.com"
export GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_SYSTEM=/dev/null
NOW=2000000000
HOUR=3600
iso() { jq -rn --argjson t "$1" '$t | todate'; }

mkdir "$TOP/bin"
# A stand-in curl: the last argument is the address; the file $T/net/<its last two parts, _ between> is the answer, none is an error.
cat >"$TOP/bin/curl" <<'STUB'
#!/usr/bin/env bash
out=""
while [ $# -gt 1 ]; do [ "$1" = -o ] && out=$2; shift; done
f=$T/net/$(awk -F/ '{ print $(NF-1) "_" $NF }' <<<"$1")
[ -f "$f" ] || exit 22
cp "$f" "$out"
STUB
# A stand-in gh, on the bare origin: the pull request is $T/pr/{number,state,title,body,mergeable}, each change of it a line of $T/pr/events.
cat >"$TOP/bin/gh" <<'STUB'
#!/usr/bin/env bash
echo "$*" >>"$T/gh.log"
P=$T/pr G=$T/origin.git B=refs/heads/claude-code/next
arg() { local want=$1; shift; while [ $# -gt 0 ]; do [ "$1" = "$want" ] && { echo "$2"; return; }; shift; done; }
case "$1 $2 ${3:-}" in
  "api graphql "*)
    in=$(cat)
    v() { jq -r "$1" <<<"$in"; }
    head=$(v .variables.input.expectedHeadOid)
    [ "$(git --git-dir="$G" rev-parse "$B")" = "$head" ] || exit 1
    export GIT_INDEX_FILE=$T/index
    git --git-dir="$G" read-tree "$head"
    blob=$(v '.variables.input.fileChanges.additions[0].contents' | base64 -d | git --git-dir="$G" hash-object -w --stdin)
    git --git-dir="$G" update-index --add --cacheinfo "100644,$blob,$(v '.variables.input.fileChanges.additions[0].path')"
    oid=$(git --git-dir="$G" commit-tree "$(git --git-dir="$G" write-tree)" -p "$head" -m "$(v .variables.input.message.headline)")
    git --git-dir="$G" update-ref "$B" "$oid"; echo commit >>"$P/events"; echo "$oid" ;;
  "api -X DELETE") git --git-dir="$G" update-ref -d "$B"; echo delete-branch >>"$P/events" ;;
  "api -X POST") git --git-dir="$G" update-ref "$B" "$(printf '%s\n' "$@" | sed -n 's/^sha=//p')" ;;
  "api repos/"*matching-refs*) git --git-dir="$G" for-each-ref --format='%(refname)' "$B" ;;
  "api repos/"*workflows/tests.yml/runs*) cat "$T/runs.json" ;;
  "api repos/"*/jobs*) cat "$T/jobs-$(sed -E 's|.*/runs/([0-9]+)/jobs.*|\1|' <<<"$2").json" ;;
  "api repos/"*/annotations*) cat "$T/notes-$(sed -E 's|.*/check-runs/([0-9]+)/.*|\1|' <<<"$2").json" ;;
  "api repos/"*/actions/runs/*) cat "$T/run.json" ;;
  "pr list "*)
    if [ "$(cat "$P/state" 2>/dev/null)" = OPEN ]; then
      jq -n --argjson n "$(cat "$P/number")" --arg h "$(git --git-dir="$G" rev-parse "$B")" --arg m "$(cat "$P/mergeable")" \
        '[{number: 7, headRefOid: "0", mergeable: "MERGEABLE", isCrossRepository: true}, {number: $n, headRefOid: $h, mergeable: $m, isCrossRepository: false}]'
    else echo '[]'; fi ;;
  "pr create "*)
    echo $(($(cat "$P/number" 2>/dev/null || echo 99) + 1)) >"$P/number"; echo OPEN >"$P/state"; echo MERGEABLE >"$P/mergeable"
    arg --title "$@" >"$P/title"; cp "$(arg --body-file "$@")" "$P/body"; echo create >>"$P/events" ;;
  "pr edit "*) arg --title "$@" >"$P/title"; cp "$(arg --body-file "$@")" "$P/body"; echo "edit $3" >>"$P/events" ;;
  "pr close "*) echo CLOSED >"$P/state"; echo "close $3" >>"$P/events" ;;
  "pr reopen "*) echo OPEN >"$P/state"; echo "reopen $3" >>"$P/events" ;;
  *) exit 1 ;;
esac
STUB
chmod +x "$TOP/bin/gh" "$TOP/bin/curl"
export PATH="$TOP/bin:$PATH"

hex() { printf '%s' "$1" | sha256sum | cut -d' ' -f1; }
# npm <jq change> [jq arguments]: a change of the registry's answer. manifest <version> <jq change>: one of a manifest.
npm() { local f=$T/net/@anthropic-ai_claude-code change=$1 text; shift; text=$(jq "$@" "$change" "$f") && printf '%s\n' "$text" >"$f"; }
manifest() { local f=$T/net/$1_manifest.json text; text=$(jq "$2" "$f") && printf '%s\n' "$text" >"$f"; }
# release <version> <hours it has been out> [<jq change of its npm entry>]: a release, with its manifest.
release() {
  npm ".versions[\$v] = ({} | ${3:-.}) | .time[\$v] = \$t" --arg v "$1" --arg t "$(iso $((NOW - $2 * HOUR)) | sed 's/Z$/.123Z/')"
  jq -n --arg v "$1" --arg a "$(hex "$1 da")" --arg b "$(hex "$1 lx")" --arg c "$(hex "$1 la")" \
    '{version: $v, platforms: {"darwin-arm64": {checksum: $a}, "linux-x64": {checksum: $b}, "linux-arm64": {checksum: $c}}}' >"$T/net/$1_manifest.json"
}
channel() { echo "$2" >"$T/net/claude-code-releases_$1"; }
push() { git -C "$T/d" add -A && git -C "$T/d" commit -q --allow-empty -m "$1" && git -C "$T/d" push -q origin main 2>/dev/null; }
conf() { printf '%s\n' "$@" >"$T/d/tools/release/claude-code.conf"; push "settings"; }
pins() { # version: the real pins.env, at that version
  sed -E -e "s|(claude-code-releases/)[0-9.]+(/manifest)|\1$1\2|" -e "s|^(CLAUDE_CODE_VERSION=).*|\1\"$1\"|" \
    -e "s|^(CLAUDE_CODE_SHA256_DARWIN_ARM64=).*|\1\"$(hex "$1 da")\"|" -e "s|^(CLAUDE_CODE_SHA256_LINUX_X64=).*|\1\"$(hex "$1 lx")\"|" \
    -e "s|^(CLAUDE_CODE_SHA256_LINUX_ARM64=).*|\1\"$(hex "$1 la")\"|" "$ROOT/install/pins.env"
}
# world: a folder of its own ($T), with main pinned at 3.0.5 and the real settings file; 3.0.5 is ten days old, and the channel names it.
worlds=0 clones=0
world() {
  worlds=$((worlds + 1))
  export T=$TOP/world-$worlds
  mkdir -p "$T/net" "$T/pr" "$T/d"
  : >"$T/pr/events"
  echo '{"versions":{},"time":{"created":"2020-01-01T00:00:00.000Z"}}' >"$T/net/@anthropic-ai_claude-code"
  echo '{"workflow_runs":[]}' >"$T/runs.json"
  release 3.0.5 240
  channel latest 3.0.5
  git init -q -b main --bare "$T/origin.git"
  git clone -q "$T/origin.git" "$T/d" 2>/dev/null
  mkdir -p "$T/d/install" "$T/d/tools/release"
  pins 3.0.5 >"$T/d/install/pins.env"
  cp "$ROOT/tools/release/claude-code.conf" "$T/d/tools/release/"
  push start
}
out="" rc=0 W=""
clone() { clones=$((clones + 1)); W=$T/clone-$clones; git clone -q "$T/origin.git" "$W" 2>/dev/null; } # the job's checkout, made fresh
run() { rc=0; out=$(cd "$W" && env GITHUB_REPOSITORY=acme/widget GH_TOKEN=made-up GP_CC_NOW=$NOW "$@" 2>&1) || rc=$?; }
get() { sed -n "s/^$1=//p" "$T/output"; }
plan() { : >"$T/output"; clone; run GITHUB_OUTPUT="$T/output" "$PIN" plan; planned="$(get action) $(get version)"; }
look() { # the workflow's two steps
  plan
  [ "$rc" -eq 0 ] && [ "$(get action)" != none ] || return 0
  run ACTION="$(get action)" VERSION="$(get version)" PR="$(get pr)" HEAD="$(get head)" "$PIN" apply
}
events() { tr '\n' ' ' <"$T/pr/events"; }
on_branch() { git -C "$T/origin.git" show refs/heads/claude-code/next:install/pins.env; }
# tests <hours ago> <status> <conclusion> [<job>|<failed step>|<title>|<message>]...: the pull request's newest Tests run, and its failed jobs.
tests() {
  local i=0 jobs='[]' name step title msg spec
  jq -n --arg s "$(iso $((NOW - $1 * HOUR)))" --arg st "$2" --arg c "$3" '{workflow_runs: [{id: 50, status: $st, conclusion: $c, run_started_at: $s}]}' >"$T/runs.json"
  shift 3
  for spec in "$@"; do
    i=$((i + 1))
    IFS='|' read -r name step title msg <<<"$spec"
    jobs=$(jq --argjson i "$i" --arg n "$name" --arg s "$step" '. + [{id: $i, name: $n, conclusion: "failure", steps: [{name: $s, conclusion: "failure"}]}]' <<<"$jobs")
    jq -n --arg t "$title" --arg m "$msg" '[{annotation_level: "failure", title: "", message: "Process completed with exit code 1."}] + (if $t == "" then [] else [{annotation_level: "failure", title: $t, message: $m}] end)' >"$T/notes-$i.json"
  done
  jq '{jobs: (. + [{id: 90, name: "all-tests", conclusion: "failure", steps: []}, {id: 91, name: "gates / tree", conclusion: "success", steps: []}])}' <<<"$jobs" >"$T/jobs-50.json"
}

# 1. Which version is taken.
world
look
check_eq "nothing newer: nothing is opened" "$rc $planned $(events)" "0 none  "
release 3.0.6 25; release 3.0.7 23; channel latest 3.0.7
plan
check_eq "under 24 hours old is not taken; the newest older one is" "$planned" "open 3.0.6"
release 3.0.7 25
plan
check_eq "over 24 hours old is taken" "$planned" "open 3.0.7"
release 3.0.10 30; channel latest 3.0.10
plan
check_eq "3.0.10 is above 3.0.7" "$planned" "open 3.0.10"
release 3.0.10 30 '.deprecated = "bad"'
plan
check_eq "a deprecated version is skipped" "$planned" "open 3.0.7"
release 3.0.10 30; channel latest 3.0.6
plan
check_eq "above the channel is not taken (a release was pulled)" "$planned" "open 3.0.6"
channel latest 3.0.10
npm 'del(.versions["3.0.10"])'
release 3.0.11-beta.1 90
plan
check_eq "an unpublished version and a pre-release are not taken" "$planned" "open 3.0.7"
conf "channel latest" "wait-hours 24" "never 3.0.7  # it broke"
plan
check_eq "a never version is skipped" "$planned" "open 3.0.6"
channel stable 3.0.6
conf "channel stable # slower" "wait-hours 26"
plan
check_eq "the channel and the wait are the settings'" "$rc $planned" "0 none "
world
release 3.0.4 90
plan
check_eq "a version below the pin is not taken" "$rc $planned" "0 none "
for bad_conf in "channel beta" "wait-hours soon" "never 3.0" "often yes"; do
  world; conf "channel latest" "wait-hours 24" "$bad_conf"; plan
  check_eq "the setting '$bad_conf' is refused" "$rc" "2"
done
world; conf "channel latest"; plan
check_eq "a missing setting is refused" "$rc" "2"

# 2. A manifest that is not whole is refused, with nothing written, and no older version is taken in its place.
for change in 'del(.platforms["linux-arm64"])' 'del(.platforms["darwin-arm64"].checksum)' '.platforms["linux-x64"].checksum = "abc"' '.version = "3.0.9"'; do
  world; release 3.0.6 30; release 3.0.7 30; channel latest 3.0.7
  manifest 3.0.7 "$change"
  look
  check_eq "manifest with $change: refused, nothing opened" "$rc $planned$(events)" "1  "
done
world; release 3.0.6 30; channel latest 3.0.6; mv "$T/net/3.0.6_manifest.json" "$T/net/gone"; look
check_eq "no manifest: refused" "$rc$(events)" "1"
world; mv "$T/net/claude-code-releases_latest" "$T/net/gone"; look
check_eq "no answer from the channel: refused" "$rc$(events)" "1"
world; echo '<html>' >"$T/net/@anthropic-ai_claude-code"; look
check_eq "release times that cannot be read: refused" "$rc$(events)" "1"

# 3. The pull request.
world; release 3.0.6 30; channel latest 3.0.6
git -C "$T/origin.git" update-ref refs/heads/claude-code/next refs/heads/main
look
check_eq "open: a branch left over is deleted first, one commit, one pull request" "$rc $(events)" "0 delete-branch commit create "
check_eq "open: its title" "$(cat "$T/pr/title")" "install: Claude Code 3.0.6"
check_eq "open: the file is the pin at that version, all else as it was" "$(on_branch)" "$(pins 3.0.6)"
check_eq "open: that file alone" "$(git -C "$T/origin.git" diff --name-only main claude-code/next)" "install/pins.env"
check_not "the token is in no gh command line" "made-up" "$(cat "$T/gh.log")"
tests 24 in_progress ""; look
check_eq "being tested: left alone" "$planned" "none 3.0.6"
tests 24 completed success; look
check_eq "passed: left alone" "$planned" "none 3.0.6"

release 3.0.7 30; channel latest 3.0.7
tests 19 completed failure; look
check_eq "tests under 20 hours ago: a newer version waits" "$planned" "none 3.0.7"
tests 24 completed failure
echo '# another pin' >>"$T/d/install/pins.env"; push "another change of pins.env"
: >"$T/pr/events"; look
check_eq "a newer version updates the same pull request, its words before its commit" "$rc $(events)" "0 edit 100 commit "
check_eq "update: the title" "$(cat "$T/pr/title")" "install: Claude Code 3.0.7"
check_eq "update: the file" "$(on_branch)" "$(pins 3.0.7)"

red="evals / evals|evals/ci/run"
: >"$T/pr/events"
tests 24 completed failure "$red|Eval failed|hello: no reply"; look
check_eq "a failed eval: it stays out, untouched" "$planned $(events)" "none 3.0.7 "
tests 24 completed failure "$red|Evals not run|cap" "tool-tests / tools|run it"; look
check_eq "the evals did not run and another test failed: it stays out" "$planned" "none 3.0.7"
tests 24 completed failure "gates / secret-scan|scan"; look
check_eq "another test failed: it stays out" "$planned" "none 3.0.7"
for title in "Evals not run" "Evals could not run" "Eval could not run"; do
  : >"$T/pr/events"
  tests 24 completed failure "$red|$title|why"; look
  check_eq "$title: the tests start again, on the same commit" "$planned $(events)" "retry 3.0.7 close 100 reopen 100 "
done
echo CONFLICTING >"$T/pr/mergeable"; : >"$T/pr/events"; look
check_eq "a conflict: a new pull request replaces it" "$planned $(events)" "restart 3.0.7 close 100 delete-branch commit create "
check_has "restart: from main as it is" "# another pin" "$(on_branch)"

: >"$T/pr/events"
conf "channel latest" "wait-hours 24" "never 3.0.7"
look
check_eq "its version is on the never list: updated to the one to take" "$planned $(events)" "update 3.0.6 edit 101 commit "
conf "channel latest" "wait-hours 24" "never 3.0.7" "never 3.0.6"
: >"$T/pr/events"; look
check_eq "no version left to take: closed" "$planned $(events)" "close  close 101 delete-branch "

# 4. The PR check, on what the look makes and on what it must refuse.
gate() { # sets out and rc: check on the branch as it is, against main
  clone
  run HEAD_REF="${REF:-claude-code/next}" BASE="$(git -C "$T/origin.git" rev-parse main)" HEAD="$(git -C "$T/origin.git" rev-parse claude-code/next)" "$PIN" check
}
opened() { world; release 3.0.6 30; release 3.0.7 30; channel latest 3.0.7; look; }
amend() { # shell: a further commit on the branch, made in its work tree
  git clone -q -b claude-code/next "$T/origin.git" "$T/amend" 2>/dev/null
  (cd "$T/amend" && eval "$1" && git add -A && git commit -q -m more && git push -q origin claude-code/next 2>/dev/null)
}
opened; gate
check_eq "PR check: the look's own pull request passes" "$rc" "0"
echo '# later' >>"$T/d/install/pins.env"; push later; gate
check_eq "PR check: it passes when main changed another line since" "$rc" "0"
refused() { opened; amend "$2"; gate; check_eq "PR check: $1 is refused" "$rc" "1"; check_has "PR check: $1: says why" "$3" "$out"; }
refused "a second file" 'echo x >other' "may change install/pins.env alone"
refused "a mode change" 'chmod +x install/pins.env' "may change install/pins.env alone"
refused "another pin's line" 'sed -i s/^GH_VERSION=.*/GH_VERSION=\"9.9.9\"/ install/pins.env' "is not what the manifest"
refused "a checksum that is not the manifest's" 'sed -i "s/^\(CLAUDE_CODE_SHA256_LINUX_X64=\).*/\1\"$(printf 0%.0s {1..64})\"/" install/pins.env' "is not what the manifest"
refused "a lower version" 'sed -i s/^CLAUDE_CODE_VERSION=.*/CLAUDE_CODE_VERSION=\"3.0.4\"/ install/pins.env' "is not a version to take"
opened; release 3.0.7 23; gate
check_eq "PR check: a version under 24 hours old is refused" "$rc" "1"
opened; conf "channel latest" "wait-hours 24" "never 3.0.7"; gate
check_eq "PR check: a version main's never list names is refused" "$rc" "1"
opened; amend 'echo x >other'; REF=some/other gate
check_eq "PR check: another branch passes at once" "$rc" "0"

# 5. The report of a red run.
opened
jq -n --arg h "$(git -C "$T/origin.git" rev-parse claude-code/next)" '{head_sha: $h, pull_requests: [{number: 100}]}' >"$T/run.json"
report() { clone; run RUN_ID=50 REPORT="$T/say" "$PIN" report; }
tests 1 completed failure "$red|Eval failed|hello: the agent did not do what the scenario asks" "tool-tests / tools|tools/release/test"
report
check_eq "report: the version, each failed test, the links" "$(cat "$T/say")" "Claude Code 3.0.7 failed GHOST Protocol's tests and stays out. A newer version updates the same pull request.
- evals / evals: Eval failed: hello: the agent did not do what the scenario asks
- tool-tests / tools: tools/release/test
https://github.com/acme/widget/pull/100
https://github.com/acme/widget/actions/runs/50"
tests 1 completed failure "$red|Evals not run|no eval ran (cap)"
report
check_has "report: evals that did not run are said as not tested" "Claude Code 3.0.7 is not tested yet" "$(cat "$T/say")"
tests 1 completed failure
report
check_eq "report: a run where only all-tests is red (an edit's) says nothing" "$rc $(cat "$T/say")" "0 "

# 6. The message in the team channel (evals/ is not in the public copy).
SAY=$ROOT/evals/ci/say
if [ -e "$SAY" ]; then
  mkdir -p "$TOP/modules/nostr-tools" "$TOP/node-bin"
  cat >"$TOP/node-bin/node" <<'STUB'
#!/usr/bin/env bash
printf '%s\n' "$GP_EVAL_CHANNEL_ID" "$(cat "$GP_EVAL_OPERATOR_KEY_FILE")" "${@:2}" >"$T/posted"
STUB
  chmod +x "$TOP/node-bin/node"
  say() {
    : >"$T/posted"
    rc=0
    out=$(env PATH="$TOP/node-bin:$PATH" GP_EVAL_NODE_MODULES="$TOP/modules/" GP_EVAL_RELAY_URL=wss://relay.example.test GP_EVAL_CHANNEL_ID=evals "$@" 2>&1) || rc=$?
  }
  echo "a message" >"$T/say"
  : >"$T/empty"
  say GP_EVAL_OPERATOR_KEY=k GP_EVAL_BURN_CHANNEL_ID=team "$SAY" "$T/say"
  check_eq "say: posts the file's text in the team channel" "$rc $(tr '\n' ' ' <"$T/posted")" "0 team k post a message "
  say GP_EVAL_OPERATOR_KEY=k "$SAY" "$T/empty"
  check_eq "say: an empty message posts nothing" "$rc $(cat "$T/posted")" "0 "
  say "$SAY" "$T/say"
  check_eq "say: a missing setting is refused" "$rc" "2"
fi

# 7. The workflows.
wf=$(grep -vE '^[[:space:]]*#' "$WF")
check_not "workflow: no schedule of its own" "schedule:" "$wf"
check_not "workflow: no expression inside a script" '${{' "$(awk '/^        run: \|/ { f = 1; next } f && /^ {0,9}[^ ]/ { f = 0 } f' "$WF")"
follow=$(awk '/^  follow:/ { f = 1 } /^  report:/ { f = 0 } f' "$WF")
reports=$(awk '/^  report:/ { f = 1 } f' "$WF")
for want in "github.ref == 'refs/heads/main'" "github.event.repository.private == true" "vars.MERGE_APP_CLIENT_ID != ''" "environment: merge-by-policy" "cancel-in-progress: false"; do
  check_has "follow: $want" "$want" "$follow"
done
check_eq "follow: the App's token has two permissions" "$(grep -oE 'permission-[a-z-]+: [a-z]+' <<<"$follow" | tr '\n' ' ')" "permission-contents: write permission-pull-requests: write "
check_not "follow: the run's own token writes nothing" ": write" "$(sed -n '/^    permissions:/,/^    steps:/p' <<<"$follow")"
for want in "workflow_run.head_branch == 'claude-code/next'" "workflow_run.head_repository.full_name == github.repository" "workflow_run.path == '.github/workflows/tests.yml'" 'ref: ${{ github.event.repository.default_branch }}'; do
  check_has "report: $want" "$want" "$reports"
done
check_not "report: it holds no App key" "MERGE_APP" "$reports"
check_not "report: no write permission" ": write" "$reports"
# The PR check's step, run: the base commit's copy of the script, never the pull request's.
step=$(awk '/^  claude-code-pin-only:/ { j = 1 } j && /^        run: \|/ { f = 1; next } f && !/^          |^$/ { exit } f' "$ROOT/.github/workflows/gates.yml")
opened; mkdir -p "$T/d/tools/release/ci"; printf 'echo "the base copy: $1"\n' >"$T/d/tools/release/ci/claude-code-pin"; push "the script"
clone
run RUNNER_TEMP="$T" HEAD_REF=claude-code/next BASE="$(git -C "$T/origin.git" rev-parse main)" HEAD=x bash -c "$step"
check_eq "PR check step: the base's copy runs" "$rc $(tail -n 1 <<<"$out")" "0 the base copy: check"
run RUNNER_TEMP="$T" HEAD_REF=claude-code/next BASE="$(git -C "$T/origin.git" rev-parse main~1)" HEAD=x bash -c "$step"
check_eq "PR check step: a base with no copy fails" "$rc" "1"
run RUNNER_TEMP="$T" HEAD_REF=other BASE="" HEAD="" bash -c "$step"
check_eq "PR check step: any other pull request passes" "$rc" "0"
evals=$(sed -n '/a new Claude Code needs evals that ran/,/exit 1/p' "$ROOT/.github/workflows/evals.yml")
check_has "evals: skipped evals fail this pull request alone, but for a terminal run with no credit" \
  "github.head_ref == 'claude-code/next' && steps.run.outputs.not_run != '' && steps.run.outputs.not_run != 'terminal'" "$evals"
check_has "evals: with the title the look reads" "::error title=Evals not run::" "$evals"

echo "$pass passed, $fail failed"
[ "$fail" -eq 0 ]
