#!/usr/bin/env bash
# The tests of tools/release/bump-only (the release-bump-only gate): in a temporary repository, a release bump's pull request that
# changes the version and the notes alone passes, and one that changes anything else fails, saying why; a pull request from any other
# branch passes at once. No network, no secret.
set -u
ROOT=$(cd "$(dirname "${BASH_SOURCE[0]}")/../../.." && pwd)
CHECK=$ROOT/tools/release/bump-only
T=$(mktemp -d)
trap 'rm -rf "$T"' EXIT
pass=0
fail=0
check_eq() { if [ "$2" = "$3" ]; then pass=$((pass + 1)); echo "ok    $1"; else fail=$((fail + 1)); echo "FAIL  $1"; printf '      got:  %s\n      want: %s\n' "$2" "$3"; fi; }
check_has() { if grep -qF -e "$2" <<<"$3"; then pass=$((pass + 1)); echo "ok    $1"; else fail=$((fail + 1)); echo "FAIL  $1"; printf '      wanted: %s\n      in:     %s\n' "$2" "${3//$'\n'/ | }"; fi; }
for tool in git jq; do command -v "$tool" >/dev/null || { echo "SKIP  $tool is not installed"; exit 0; }; done
export GIT_AUTHOR_NAME="Dev" GIT_AUTHOR_EMAIL="dev@example.com" GIT_COMMITTER_NAME="Dev" GIT_COMMITTER_EMAIL="dev@example.com"
export GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_SYSTEM=/dev/null

# repo: main at 1.2.3, and a branch made from it by <change> (a function of the work tree). It prints the base and head ids.
repo() {
  rm -rf "$T/r"
  git init -q -b main "$T/r"
  mkdir -p "$T/r/.claude-plugin" "$T/r/tools/release" "$T/r/src"
  printf '{\n  "name": "widget",\n  "version": "1.2.3",\n  "description": "A widget."\n}\n' >"$T/r/.claude-plugin/plugin.json"
  printf '# v1.2.3\n\n- the last release\n' >"$T/r/tools/release/notes.md"
  echo code >"$T/r/src/a.sh"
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

echo "$pass passed, $fail failed"
[ "$fail" -eq 0 ]
