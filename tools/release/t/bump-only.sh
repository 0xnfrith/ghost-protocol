#!/usr/bin/env bash
# The tests of tools/release/bump-only (the release-bump-only gate): in a temporary repository, a release bump's pull request that
# changes the version and the notes alone passes, and one that changes anything else fails, saying why; a pull request from any other
# branch passes at once. Then the gate's own step (.github/workflows/gates.yml, release-bump-only), run here as its script: it runs
# the base commit's copy of the check, never the pull request's, and fails when the base has none. No network, no secret.
# Some checks hold literal $ and ${{ }} (SC2016).
# shellcheck disable=SC2016
set -u
ROOT=$(cd "$(dirname "${BASH_SOURCE[0]}")/../../.." && pwd)
CHECK=$ROOT/tools/release/bump-only
WF=$ROOT/.github/workflows/gates.yml
T=$(mktemp -d)
trap 'rm -rf "$T"' EXIT
pass=0
fail=0
check_eq() { if [ "$2" = "$3" ]; then pass=$((pass + 1)); echo "ok    $1"; else fail=$((fail + 1)); echo "FAIL  $1"; printf '      got:  %s\n      want: %s\n' "$2" "$3"; fi; }
check_has() { if grep -qF -e "$2" <<<"$3"; then pass=$((pass + 1)); echo "ok    $1"; else fail=$((fail + 1)); echo "FAIL  $1"; printf '      wanted: %s\n      in:     %s\n' "$2" "${3//$'\n'/ | }"; fi; }
check_not() { if grep -qF -e "$2" <<<"$3"; then fail=$((fail + 1)); echo "FAIL  $1"; printf '      did not want: %s\n      in:           %s\n' "$2" "${3//$'\n'/ | }"; else pass=$((pass + 1)); echo "ok    $1"; fi; }
for tool in git jq; do command -v "$tool" >/dev/null || { echo "SKIP  $tool is not installed"; exit 0; }; done
export GIT_AUTHOR_NAME="Dev" GIT_AUTHOR_EMAIL="dev@example.com" GIT_COMMITTER_NAME="Dev" GIT_COMMITTER_EMAIL="dev@example.com"
export GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_SYSTEM=/dev/null

# repo: main at 1.2.3, and a branch made from it by <change> (a function of the work tree). It prints the base and head ids.
# With BASE_CHECK set to a file, main also has that file as its tools/release/bump-only.
repo() {
  rm -rf "$T/r"
  git init -q -b main "$T/r"
  mkdir -p "$T/r/.claude-plugin" "$T/r/tools/release" "$T/r/src"
  printf '{\n  "name": "widget",\n  "version": "1.2.3",\n  "description": "A widget."\n}\n' >"$T/r/.claude-plugin/plugin.json"
  printf '# v1.2.3\n\n- the last release\n' >"$T/r/tools/release/notes.md"
  echo code >"$T/r/src/a.sh"
  if [ -n "${BASE_CHECK:-}" ]; then cp "$BASE_CHECK" "$T/r/tools/release/bump-only"; fi
  git -C "$T/r" add -A && git -C "$T/r" commit -q -m start
  base=$(git -C "$T/r" rev-parse HEAD)
  git -C "$T/r" checkout -q -b release/next
  (cd "$T/r" && "$@")
  git -C "$T/r" add -A && git -C "$T/r" commit -q -m bump
  echo "$base $(git -C "$T/r" rev-parse HEAD)"
}
bump() { sed -i 's/"version": "1.2.3"/"version": "1.2.4"/' .claude-plugin/plugin.json; printf '# v1.2.4\n\n- a change\n' >tools/release/notes.md; }
run() { # ref base head
  out=$(cd "$T/r" && HEAD_REF=$1 BASE=$2 HEAD=$3 bash "$CHECK" 2>&1) && rc=0 || rc=$?
}

read -r b h <<<"$(repo bump)"
run release/next "$b" "$h"
check_eq "a bump of the version and the notes: passes" "$rc" "0"
check_has "it says what it checked" "a release bump of 1.2.3 to 1.2.4: the version and the notes alone" "$out"

read -r b h <<<"$(repo bash -c 'sed -i "s/\"version\": \"1.2.3\"/\"version\": \"1.2.4\"/" .claude-plugin/plugin.json; printf "# v1.2.4\n" >tools/release/notes.md; echo more >>src/a.sh')"
run release/next "$b" "$h"
check_eq "a bump that changes another file: fails" "$rc" "1"
check_has "it names the file" "changes src/a.sh" "$out"

read -r b h <<<"$(repo bash -c 'sed -i "s/\"version\": \"1.2.3\"/\"version\": \"1.2.4\"/; s/A widget/A gadget/" .claude-plugin/plugin.json; printf "# v1.2.4\n" >tools/release/notes.md')"
run release/next "$b" "$h"
check_eq "a bump that changes plugin.json beyond its version: fails" "$rc" "1"
check_has "it says so" "changes .claude-plugin/plugin.json in its version alone" "$out"

read -r b h <<<"$(repo bash -c 'printf "# v1.2.3\n\n- again\n" >tools/release/notes.md')"
run release/next "$b" "$h"
check_eq "a bump that does not change the version: fails" "$rc" "1"

read -r b h <<<"$(repo bash -c 'sed -i "s/\"version\": \"1.2.3\"/\"version\": \"1.2.4\"/" .claude-plugin/plugin.json; printf "# v9.9.9\n" >tools/release/notes.md')"
run release/next "$b" "$h"
check_eq "notes that do not begin with the version: fails" "$rc" "1"

read -r b h <<<"$(repo bash -c 'echo more >>src/a.sh')"
run some-feature "$b" "$h"
check_eq "a pull request from another branch: passes at once" "$rc" "0"
check_has "it says it is not a bump" "not a release bump" "$out"
run "" "" ""
check_eq "outside a pull request (a push, a merge group): passes at once" "$rc" "0"

read -r b h <<<"$(repo bump)"
run release/next "not-a-sha" "$h"
check_eq "a bump with no base id: fails" "$rc" "1"

# The gate's step: the lines under the `run: |` of the release-bump-only job, less their indent, run as GitHub runs them (bash, from
# the root of the pull request's checkout, here the head commit checked out).
block() { awk -v open="$2" -v sib="^$3[^ #]" '$0 ~ open { f = 1; next } f && $0 ~ sib { f = 0 } f' "$1"; }
job=$(block "$WF" '^  release-bump-only:$' '  ')
awk '/^        run: \|$/ { f = 1; next } f && /^ {0,9}[^ ]/ { f = 0 } f { sub(/^          /, ""); print }' <<<"$job" >"$T/step.sh"
check_has "the gate's step reads the base commit's copy" 'git cat-file blob "$BASE:tools/release/bump-only"' "$(cat "$T/step.sh")"
check_not "the gate never runs the checkout's copy" "bash tools/release/bump-only" "$job"
check_has "the gate's step is given the event's name" 'EVENT: ${{ github.event_name }}' "$job"
mkdir -p "$T/tmp"
step() { # event ref base head
  out=$(cd "$T/r" && EVENT=$1 HEAD_REF=$2 BASE=$3 HEAD=$4 RUNNER_TEMP=$T/tmp bash "$T/step.sh" 2>&1) && rc=0 || rc=$?
}
# A copy of the check that passes whatever the bump changes, as a pull request could edit it to, and says that it ran.
lax() { printf '#!/usr/bin/env bash\necho "the lax copy ran"\nexit 0\n' >tools/release/bump-only; }

# A bump that also edits the check, to one that passes anything: its own edited copy passes, the base's refuses it.
read -r b h <<<"$(BASE_CHECK=$CHECK repo bash -c "$(declare -f bump lax); bump; lax")"
git -C "$T/r" checkout -q "$h"
run release/next "$b" "$h"
rc_old=$rc
out=$(cd "$T/r" && HEAD_REF=release/next BASE=$b HEAD=$h bash tools/release/bump-only 2>&1) && rc=0 || rc=$?
check_eq "the bump's own edited copy of the check would pass it" "$rc" "0"
check_has "it is the lax copy" "the lax copy ran" "$out"
check_eq "the base's copy refuses it" "$rc_old" "1"
step pull_request release/next "$b" "$h"
check_eq "the gate refuses a bump that edits the check" "$rc" "1"
check_has "the gate ran the base's copy, which names the third file" "changes tools/release/bump-only" "$out"
check_not "the gate did not run the pull request's copy" "the lax copy ran" "$out"
check_has "the gate says which copy it ran" "running tools/release/bump-only as the base commit $b has it" "$out"

# A base with a stand-in check that says it ran and fails: the gate's result is the base copy's, whatever the head's says.
printf '#!/usr/bin/env bash\necho "the base copy ran"\nexit 3\n' >"$T/base-check"
read -r b h <<<"$(BASE_CHECK=$T/base-check repo bash -c "$(declare -f bump lax); bump; lax")"
git -C "$T/r" checkout -q "$h"
step pull_request release/next "$b" "$h"
check_eq "the gate's result is the base copy's" "$rc" "3"
check_has "the base copy ran" "the base copy ran" "$out"
check_not "the head's copy did not" "the lax copy ran" "$out"

# A base with no copy of the check: the gate fails closed, even when the pull request brings one that passes.
read -r b h <<<"$(repo bash -c "$(declare -f bump lax); bump; lax")"
git -C "$T/r" checkout -q "$h"
step pull_request release/next "$b" "$h"
check_eq "a base with no copy of the check: the gate fails" "$rc" "1"
check_has "it says the base has no copy" "has no tools/release/bump-only, so there is no check to run" "$out"
check_not "it did not run the pull request's copy" "the lax copy ran" "$out"

# A pull request with no base id: fails, and never falls back to the checkout's copy (":path" would read it from the index).
read -r b h <<<"$(BASE_CHECK=$CHECK repo bash -c "$(declare -f bump lax); bump; lax")"
git -C "$T/r" checkout -q "$h"
step pull_request release/next "" "$h"
check_eq "a pull request with no base id: the gate fails" "$rc" "1"
check_not "it did not run the checkout's copy" "the lax copy ran" "$out"
step pull_request release/next "HEAD" "$h"
check_eq "a base that is not a commit id: the gate fails" "$rc" "1"
check_not "it did not run the head's copy" "the lax copy ran" "$out"

# The base's copy passes a bump of the version and the notes alone, and a pull request from another branch.
read -r b h <<<"$(BASE_CHECK=$CHECK repo bump)"
git -C "$T/r" checkout -q "$h"
step pull_request release/next "$b" "$h"
check_eq "the gate passes a bump of the version and the notes" "$rc" "0"
check_has "through the base's copy" "a release bump of 1.2.3 to 1.2.4: the version and the notes alone" "$out"
read -r b h <<<"$(BASE_CHECK=$CHECK repo bash -c 'echo more >>src/a.sh')"
git -C "$T/r" checkout -q "$h"
step pull_request some-feature "$b" "$h"
check_eq "the gate passes a pull request from another branch" "$rc" "0"
check_has "the base's copy says it is not a bump" "not a release bump" "$out"

# Outside a pull request (a push, a merge group): passes at once, with no base to read.
step push "" "" ""
check_eq "the gate outside a pull request (a push): passes at once" "$rc" "0"
check_has "it says why" "not a pull request (push)" "$out"
step merge_group "" "" ""
check_eq "the gate in a merge group: passes at once" "$rc" "0"

echo "$pass passed, $fail failed"
[ "$fail" -eq 0 ]
