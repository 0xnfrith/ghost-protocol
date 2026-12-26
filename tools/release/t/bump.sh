#!/usr/bin/env bash
# The tests of the bump workflow (.github/workflows/release-bump.yml) and its step, tools/release/ci/bump: the no-bump list (each
# entry names a file, and what bumps and what does not), no loop, one pull request on one branch with a lease, merges close
# together, the version and its labels, the notes, the bump held to plugin.json and the notes, and the workflow's condition, token
# and permissions. The step runs in temporary repositories with a stand-in gh (no network, no secret).
# The checks hold literal $ and ${{ }} (SC2016).
# shellcheck disable=SC2016,SC2089,SC2090 # the hooks are shell text the stand-in gh evaluates
set -u
ROOT=$(cd "$(dirname "${BASH_SOURCE[0]}")/../../.." && pwd)
WF=$ROOT/.github/workflows/release-bump.yml
BUMP=$ROOT/tools/release/ci/bump
LIST=$ROOT/tools/release/no-bump
T=$(mktemp -d)
trap 'rm -rf "$T"' EXIT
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
TOKEN=$(printf 'x%.0s' $(seq 1 40))

# block <file> <regex of the opening line> <indent of its siblings>: the lines under the opening line, up to its next sibling.
block() { awk -v open="$2" -v sib="^$3[^ #]" '$0 ~ open { f = 1; next } f && $0 ~ sib { f = 0 } f' "$1"; }

# 1. The no-bump list: every entry names at least one file in this tree (a stale entry fails here), with the same reading as
# ci/bump's (a folder ends in /, a * matches any text, / included). In the public export (no tools/publish/internal/), the entries
# under "# Never published" name nothing, as the export leaves those paths out: there, each of them must name nothing, and every
# other entry must still name a file.
files=$(git -C "$ROOT" ls-files)
entries=$(grep -vE '^[[:space:]]*(#|$)' "$LIST")
never=$(awk '/^# Never published/ { f = 1; next } /^#/ || /^[[:space:]]*$/ { next } f' "$LIST")
in_export=yes
[ -d "$ROOT/tools/publish/internal" ] && in_export=no
check_eq "the list has entries" "$([ -n "$entries" ] && echo yes)" "yes"
check_eq "the list has its never-published entries" "$([ -n "$never" ] && echo yes)" "yes"
while IFS= read -r e; do
  n=0
  while IFS= read -r f; do
    case $e in
      */) [[ $f == "$e"* ]] && n=$((n + 1)) ;;
      *'*'*) # shellcheck disable=SC2053
        [[ $f == $e ]] && n=$((n + 1)) ;;
      *) [[ $f == "$e" ]] && n=$((n + 1)) ;;
    esac
  done <<<"$files"
  if [ "$in_export" = yes ] && grep -qxF -e "$e" <<<"$never"; then
    check_eq "no-bump entry '$e' names nothing in the public export" "$n" "0"
  else
    check_eq "no-bump entry '$e' names a file in the tree" "$([ "$n" -gt 0 ] && echo yes)" "yes"
  fi
done <<<"$entries"
check_eq "CI is not on the list: a workflow change makes a release" "$(grep -cE '^\.github/(workflows/)?$|^\.github/\*|^\.github/workflows/\*' "$LIST")" "0"

# 2. The step, run. A stand-in gh: every call is logged to $GH_LOG. `api repos/<r>/commits/<sha>/pulls` prints the labels in
# $T/labels/<sha>, or, asked for the body, $T/bodies/<sha> (none when absent; $T/labels/fail makes it fail); `pr list` the open pull request's number; `pr view` its state;
# `pr create` opens one (numbers from 100); `pr edit` changes its title and body. $GH_HOOK_<verb> (api, list) runs before that call
# answers: how a test makes main or the branch move during a run.
mkdir "$T/bin"
cat >"$T/bin/gh" <<'STUB'
#!/usr/bin/env bash
echo "$*" >>"$GH_LOG"
P=$T/pr
arg() { local want=$1; shift; while [ $# -gt 0 ]; do [ "$1" = "$want" ] && { echo "$2"; return; }; shift; done; }
case "$1 $2" in
  "api -X")
    # The bump's ref calls, on the bare origin: make the branch at a sha (POST .../git/refs), move it (PATCH .../git/refs/heads/<b>),
    # or delete it (DELETE, the same path). As GitHub does, an open pull request whose branch has nothing that main lacks is closed.
    G=$T/origin.git
    if [ "$3" = DELETE ]; then git --git-dir="$G" update-ref -d "refs/heads/${4#*/git/refs/heads/}"; exit; fi
    if [ "$3" = POST ]; then ref=$(arg -f "$@"); ref=${ref#ref=}; sha=$(printf '%s\n' "$@" | grep '^sha=' | head -1); sha=${sha#sha=}
    else ref=refs/heads/${4#*/git/refs/heads/}; sha=$(printf '%s\n' "$@" | grep '^sha=' | head -1); sha=${sha#sha=}; fi
    git --git-dir="$G" update-ref "$ref" "$sha" || exit 1
    if [ "$ref" = refs/heads/release/next ] && [ "$(cat "$P/state" 2>/dev/null)" = OPEN ] &&
      [ "$(git --git-dir="$G" rev-list --count "refs/heads/main..$ref")" = 0 ]; then echo CLOSED >"$P/state"; echo closed >>"$P/events"; fi
    exit 0 ;;
  "api graphql")
    # createCommitOnBranch, as GitHub makes it: on the branch's head, which must be expectedHeadOid; each addition's file; the
    # committer GitHub's own. It prints the new commit's id (the step's --jq picks exactly that).
    G=$T/origin.git
    if [ -n "${GH_HOOK_graphql:-}" ]; then eval "$GH_HOOK_graphql"; fi
    [ -f "$T/graphql-fail" ] && exit 1
    in=$(cat)
    v() { jq -r "$1" <<<"$in"; }
    branch=$(v .variables.input.branch.branchName); head=$(v .variables.input.expectedHeadOid)
    [ "$(git --git-dir="$G" rev-parse "refs/heads/$branch")" = "$head" ] || exit 1
    idx=$(mktemp); GIT_INDEX_FILE=$idx git --git-dir="$G" read-tree "$head"
    for i in $(seq 0 $(( $(v '.variables.input.fileChanges.additions | length') - 1 ))); do
      blob=$(v ".variables.input.fileChanges.additions[$i].contents" | base64 -d | git --git-dir="$G" hash-object -w --stdin)
      GIT_INDEX_FILE=$idx git --git-dir="$G" update-index --add --cacheinfo "100644,$blob,$(v ".variables.input.fileChanges.additions[$i].path")"
    done
    tree=$(GIT_INDEX_FILE=$idx git --git-dir="$G" write-tree); rm -f "$idx"
    oid=$(printf '%s\n\n%s\n' "$(v .variables.input.message.headline)" "$(v .variables.input.message.body)" |
      GIT_AUTHOR_NAME=bot GIT_AUTHOR_EMAIL=dev@example.com GIT_COMMITTER_NAME=GitHub GIT_COMMITTER_EMAIL=dev@example.com git --git-dir="$G" commit-tree "$tree" -p "$head")
    git --git-dir="$G" update-ref "refs/heads/$branch" "$oid" "$head" || exit 1
    echo "$oid"
    exit 0 ;;
  "api repos/"*)
    if [ -n "${GH_HOOK_api:-}" ]; then eval "$GH_HOOK_api"; unset GH_HOOK_api; fi
    [ -f "$T/labels/fail" ] && exit 1
    sha=${2%/pulls}; sha=${sha##*/}
    if [[ $* == *.body* ]]; then [ -f "$T/bodies/$sha" ] && cat "$T/bodies/$sha"; exit 0; fi
    [ -f "$T/labels/$sha" ] && cat "$T/labels/$sha"
    exit 0 ;;
  "pr list")
    if [ -n "${GH_HOOK_list:-}" ]; then eval "$GH_HOOK_list"; fi
    [ -f "$P/number" ] && [ "$(cat "$P/state")" = OPEN ] && cat "$P/number"
    exit 0 ;;
  "pr view") cat "$P/state"; exit 0 ;;
  "pr create")
    mkdir -p "$P"
    n=$(( $(cat "$P/number" 2>/dev/null || echo 99) + 1 ))
    echo "$n" >"$P/number"; echo OPEN >"$P/state"; echo create >>"$P/events"
    arg --title "$@" >"$P/title"; cp "$(arg --body-file "$@")" "$P/body"; exit 0 ;;
  "pr edit")
    echo "edit $3" >>"$P/events"
    arg --title "$@" >"$P/title"; cp "$(arg --body-file "$@")" "$P/body"; exit 0 ;;
esac
exit 1
STUB
chmod +x "$T/bin/gh"
export PATH="$T/bin:$PATH" GH_LOG="$T/gh.log" T
# The scan's word list for every run here: a made-up word, so the tests read the same in the internal tree and in the public
# export, which has no internal list (tools/publish/internal/ is never exported).
printf 'zorblax\n' >"$T/test-words"
export GP_BUMP_WORDS="$T/test-words"

PJ_TEXT='{
  "name": "widget",
  "version": "%s",
  "repository": "%s",
  "description": "A widget.",
  "userConfig": {
    "x": { "type": "string", "default": "" }
  }
}
'
# world <version>: a bare origin with main at that version (its first commit, a release), the real no-bump list, a clone for the
# merges ($T/d) and one for the job ($T/w).
world() {
  rm -rf "$T/origin.git" "$T/d" "$T/w" "$T/pr" "$T/labels" "$T/bodies" "$GH_LOG" "$T/public.git" "$T/pub"
  mkdir -p "$T/labels"
  # The public repository, whose tags say what was released: one commit, no tag yet (tag_public adds them).
  git init -q -b main --bare "$T/public.git"
  git init -q -b main "$T/pub" && git -C "$T/pub" commit -q --allow-empty -m public && git -C "$T/pub" push -q "$T/public.git" main 2>/dev/null
  git init -q -b main --bare "$T/origin.git"
  git clone -q "$T/origin.git" "$T/d" 2>/dev/null
  mkdir -p "$T/d/.claude-plugin" "$T/d/tools/release"
  # shellcheck disable=SC2059
  printf "$PJ_TEXT" "$1" "$T/public.git" >"$T/d/.claude-plugin/plugin.json"
  cp "$LIST" "$T/d/tools/release/no-bump"
  git -C "$T/d" add -A && git -C "$T/d" commit -q -m "Start at $1" && git -C "$T/d" push -q origin main 2>/dev/null
  git clone -q "$T/origin.git" "$T/w" 2>/dev/null
}
tag_public() { git -C "$T/pub" tag "v$1" && git -C "$T/pub" push -q "$T/public.git" "v$1" 2>/dev/null; } # version: it was released
n=0
merge() { # subject file...: a squash merge to main that changes those files, "(#<n>)" after the subject
  local f
  n=$((n + 1))
  git -C "$T/d" pull -q --ff-only origin main 2>/dev/null
  for f in "${@:2}"; do mkdir -p "$(dirname "$T/d/$f")"; echo "change $n" >>"$T/d/$f"; done
  git -C "$T/d" add -A && git -C "$T/d" commit -q -m "$1 (#$n)" && git -C "$T/d" push -q origin main 2>/dev/null
  git -C "$T/d" rev-parse HEAD
}
merge_bump() { # squash-merge the bump branch into main, as merge-by-policy's merge does
  n=$((n + 1))
  git -C "$T/d" fetch -q origin release/next main && git -C "$T/d" reset -q --hard origin/main
  git -C "$T/d" merge -q --squash origin/release/next >/dev/null 2>&1
  git -C "$T/d" commit -q -m "$(cat "$T/pr/title") (#$n)" && git -C "$T/d" push -q origin main 2>/dev/null
  echo MERGED >"$T/pr/state"
}
rc=0
out=""
# job_clone [mode]: the job's checkout, made fresh as the job makes it: a full clone of main. For plan, its origin then refuses every
# fetch, as the private repository refuses one with no credential: plan must read the checkout alone.
job_clone() {
  rm -rf "$T/w" && git clone -q "$T/origin.git" "$T/w" 2>/dev/null
  if [ "${1:-}" = plan ]; then git -C "$T/w" remote set-url origin "$T/no-such-origin.git"; fi
}
bump() { # mode [env...]: ci/bump in a fresh job's clone
  local m=$1
  shift
  job_clone "$m"
  rc=0
  out=$(cd "$T/w" && env GITHUB_REPOSITORY=acme/widget GP_BUMP_MODE="$m" GH_TOKEN="$TOKEN" GITHUB_OUTPUT="$T/output" "$@" "$BUMP" 2>&1) || rc=$?
}
pend=""
plan() { rm -f "$T/output"; bump plan; pend=$(cat "$T/output" 2>/dev/null); } # sets out and pend
branch_head() { git -C "$T/origin.git" rev-parse --verify --quiet refs/heads/release/next || echo none; }
draft_head() { git -C "$T/origin.git" rev-parse --verify --quiet refs/heads/release/next-draft || echo none; }
at_branch() { git -C "$T/origin.git" show "refs/heads/release/next:$1"; }
version_on_branch() { at_branch .claude-plugin/plugin.json | jq -r .version; }
events() { cat "$T/pr/events" 2>/dev/null | tr "\n" " "; }

# 3. What bumps: the real list, through the step. A change that only touches docs or tests makes no release; anything else does.
ships() { world 1.0.0; merge "a change" "$@" >/dev/null; plan; echo "$pend"; }
for f in docs/quick-start.md README.md AGENTS.md VOCABULARY.md adapters/buzz/README.md tools/release/README.md \
  adapters/buzz/test/x.test.mjs install/test/x.test.sh tools/release/t/x.sh tools/release/test docker/test \
  .github/tests-to-run.test.mjs .github/merge-by-policy/test_merge_by_policy.py evals/x docs/plans/x.md tools/staging-image/x \
  .github/workflows/staging-image.yml; do
  check_eq "no bump: $f" "$(ships "$f")" "pending=false"
done
world 1.0.0
merge "docs: a page" docs/a.md >/dev/null
plan
check_has "no bump: says docs and tests only" "docs and tests only" "$out"
for f in adapters/buzz/x.mjs persona/agent.md agents/blackout.md hooks/x.sh docker/Dockerfile install/x.sh backlog/schema/x.mjs \
  bin/gp .claude-plugin/plugin.json .github/workflows/tests.yml .github/required-checks tools/release/no-bump newfolder/x \
  x.test.mjs.orig; do
  check_eq "bumps: $f" "$(ships "$f")" "pending=true"
done
check_eq "bumps: docs with one shipped file" "$(ships docs/a.md adapters/buzz/test/b.test.mjs hooks/c.sh)" "pending=true"
check_eq "no bump: docs and tests together" "$(ships docs/a.md adapters/buzz/test/b.test.mjs)" "pending=false"
world 1.0.0
git -C "$T/d" rm -q tools/release/no-bump && git -C "$T/d" commit -q -m "no list" && git -C "$T/d" push -q origin main 2>/dev/null
plan
check_eq "no list on main: everything bumps, docs too" "$pend" "pending=true"

# 4. A plan reads main with no credential: no gh call, no push.
world 1.0.0
merge "hooks: a change" hooks/x.sh >/dev/null
rm -f "$T/output"
job_clone plan
rc=0
out=$(cd "$T/w" && env -u GH_TOKEN GITHUB_REPOSITORY=acme/widget GITHUB_OUTPUT="$T/output" "$BUMP" 2>&1) || rc=$?
check_eq "plan without a token: exit 0" "$rc" "0"
check_eq "plan without a token: pending" "$(cat "$T/output")" "pending=true"
check_has "plan: names what is pending" "hooks: a change" "$out"
check_eq "plan: GitHub is not asked" "$(cat "$GH_LOG" 2>/dev/null)" ""
check_eq "plan: nothing pushed" "$(branch_head)" "none"
check_eq "plan: reads the checkout, never fetches (its origin refuses every fetch here)" "$(git -C "$T/w" remote get-url origin)" "$T/no-such-origin.git"
job_clone
rc=0
out=$(cd "$T/w" && env -u GH_TOKEN GITHUB_REPOSITORY=acme/widget GP_BUMP_MODE=apply "$BUMP" 2>&1) || rc=$?
check_eq "apply without a token: exit 2" "$rc" "2"

# Apply fetches main again: a merge that lands after the job's checkout was made is in the bump.
world 1.0.0
merge "hooks: one" hooks/a.sh >/dev/null
job_clone
merge "hooks: after the checkout" hooks/b.sh >/dev/null
rc=0
out=$(cd "$T/w" && env GITHUB_REPOSITORY=acme/widget GP_BUMP_MODE=apply GH_TOKEN="$TOKEN" "$BUMP" 2>&1) || rc=$?
check_eq "apply fetches: exit 0" "$rc" "0"
check_eq "apply fetches: a merge after the checkout is in the notes" "$(at_branch tools/release/notes.md | tail -n +3)" \
  $'- hooks: one\n- hooks: after the checkout'
check_eq "apply fetches: the bump is on main's newest tip" "$(git -C "$T/origin.git" rev-parse 'refs/heads/release/next^')" \
  "$(git -C "$T/origin.git" rev-parse refs/heads/main)"

# 5. The first shipped merge opens the bump pull request: one commit on main's tip, plugin.json's version and the notes only.
world 0.22.2
merge "HOLD: it changes .github/workflows/, so a person presses the merge — release: a green version change tags itself" .github/workflows/x.yml >/dev/null
merge "docs: a page" docs/a.md >/dev/null
a=$(merge "buzz: subthread-aware wakes" adapters/buzz/x.mjs)
bump apply
check_eq "open: exit 0" "$rc" "0"
check_eq "open: one pull request opened" "$(events)" "create "
check_eq "open: titled with the version" "$(cat "$T/pr/title")" "release: 0.22.3"
check_eq "open: the branch is one commit on main's tip" "$(git -C "$T/origin.git" rev-parse 'refs/heads/release/next^')" "$a"
check_eq "open: it changes plugin.json and the notes, nothing else" \
  "$(git -C "$T/origin.git" diff --name-only "$a" refs/heads/release/next | tr '\n' ' ')" ".claude-plugin/plugin.json tools/release/notes.md "
check_eq "open: plugin.json changes in its version line only" \
  "$(git -C "$T/origin.git" diff -U0 "$a" refs/heads/release/next -- .claude-plugin/plugin.json | grep -E '^[-+] ')" \
  $'-  "version": "0.22.2",\n+  "version": "0.22.3",'
check_eq "open: the notes, one line per shipped merge, without numbers or a hold's reason" "$(at_branch tools/release/notes.md)" \
  $'# v0.22.3\n\n- release: a green version change tags itself\n- buzz: subthread-aware wakes'
check_not "open: a docs-only merge is not in the notes" "docs: a page" "$(at_branch tools/release/notes.md)"
check_eq "open: GitHub made the commit (createCommitOnBranch, signed): its committer is GitHub's own" "$(git -C "$T/origin.git" log -1 --format='%cn <%ce>' refs/heads/release/next)" "GitHub <dev@example.com>"
check_has "open: the commit was asked of GitHub's API, on main's tip" "api graphql --input -" "$(cat "$GH_LOG")"
check_has "open: the body names the versions" "goes from 0.22.2 to 0.22.3: a patch release" "$(cat "$T/pr/body")"
check_has "open: the body holds the notes" "- buzz: subthread-aware wakes" "$(cat "$T/pr/body")"
check_not "open: no issue is named when the merges name none" "Part of" "$(cat "$T/pr/body")"
check_not "open: the token is never printed" "$TOKEN" "$out"
check_not "open: the token is in no gh command line" "$TOKEN" "$(cat "$GH_LOG")"

# 6. Merges close together: one pull request, updated, one version, every merge in the notes. A run with nothing new changes nothing.
first=$(branch_head)
b=$(merge "hooks: a second change" hooks/y.sh)
bump apply
check_eq "update: exit 0" "$rc" "0"
check_eq "update: the open pull request is edited, no second one" "$(events)" "create edit 100 "
check_eq "update: the pull request was never empty, so GitHub left it open" "$(cat "$T/pr/state")" "OPEN"
check_eq "update: the branch the commit is made on is gone" "$(draft_head)" "none"
check_eq "update: still one patch" "$(version_on_branch)" "0.22.3"
check_eq "update: the branch moved onto the new tip" "$(git -C "$T/origin.git" rev-parse 'refs/heads/release/next^')" "$b"
check_eq "update: both merges in the notes" "$(at_branch tools/release/notes.md | tail -n +3 | tr '\n' '|')" \
  "- release: a green version change tags itself|- buzz: subthread-aware wakes|- hooks: a second change|"
check_eq "update: the branch is not the first head" "$([ "$(branch_head)" != "$first" ] && echo moved)" "moved"
# the issues of the merges it releases, each once, from their pull requests' own lines, in the body alone
mkdir -p "$T/bodies"
printf 'Origin: a report.\n\nFixes AB-12\r\n\nText that is Part of CD-9 is no line of its own.\n' >"$T/bodies/$a"
printf 'Part of AB-12, AB-34\nFixes nothing\n' >"$T/bodies/$b"
merge "docs: another page" docs/b.md >/dev/null
bump apply
check_eq "issues: the body's last line names them" "$(tail -n 1 "$T/pr/body")" "Part of AB-12, AB-34"
check_not "issues: none is in the notes or the commit" "AB-" "$(at_branch tools/release/notes.md)$(git -C "$T/origin.git" log -1 --format=%B refs/heads/release/next)"
rm -rf "$T/bodies"
check_eq "a docs merge after: still pending, the pull request edited" "$(events)" "create edit 100 edit 100 "
check_eq "a docs merge after: notes unchanged" "$(at_branch tools/release/notes.md | grep -c '^- ')" "3"

# 7. No loop: the bump's own merge opens nothing. The next shipped merge opens the next bump, at the next patch.
merge_bump
: >"$GH_LOG"
plan
check_eq "loop: after the bump merges, nothing pending" "$pend" "pending=false"
check_has "loop: says the tip is a release" "a bump's own merge opens no other bump" "$out"
before=$(branch_head)
bump apply
check_eq "loop: apply exits 0" "$rc" "0"
check_eq "loop: GitHub is not asked" "$(cat "$GH_LOG")" ""
check_eq "loop: nothing pushed" "$(branch_head)" "$before"
merge "docs: after the release" docs/c.md >/dev/null
plan
check_eq "loop: a docs merge after the release bumps nothing" "$pend" "pending=false"
merge "hooks: after the release" hooks/z.sh >/dev/null
bump apply
check_eq "next: a new pull request" "$(events)" "create edit 100 edit 100 create "
check_eq "next: the next patch" "$(version_on_branch)" "0.22.4"
check_eq "next: only what merged after the release" "$(at_branch tools/release/notes.md | tail -n +3)" "- hooks: after the release"

# 8. A merge between the bump's last update and its merge is in that release, not its notes: the next notes name it, with its version.
world 1.0.0
merge "hooks: one" hooks/a.sh >/dev/null
bump apply
merge "hooks: missed" hooks/b.sh >/dev/null
merge_bump
merge "hooks: three" hooks/c.sh >/dev/null
bump apply
check_eq "missed: the notes name it, with the release it went out in" "$(at_branch tools/release/notes.md | tail -n +3)" \
  $'- hooks: three\n- hooks: missed (in v1.0.1)'
check_eq "missed: it does not raise the version" "$(version_on_branch)" "1.0.2"
world 1.0.0
merge "hooks: one" hooks/a.sh >/dev/null
bump apply
merge "hooks: missed" hooks/b.sh >/dev/null
merge_bump
plan
check_eq "missed alone: no release for it (its code went out already)" "$pend" "pending=false"

# 9. The version: patch; release:minor or release:major on a pending pull request raises it; the highest wins; unreadable is red.
labelled() { # labels...: one merge with those labels, then apply; prints the branch's version
  world 1.4.7
  local c
  c=$(merge "hooks: one" hooks/a.sh)
  printf '%s\n' "$@" >"$T/labels/$c"
  merge "hooks: two" hooks/b.sh >/dev/null
  bump apply
  version_on_branch
}
check_eq "version: no label, patch" "$(labelled other)" "1.4.8"
check_eq "version: release:minor" "$(labelled release:minor)" "1.5.0"
check_eq "version: release:major" "$(labelled release:major)" "2.0.0"
check_eq "version: both, the highest wins" "$(labelled release:minor release:major)" "2.0.0"
check_eq "version: a label that only looks like one is patch" "$(labelled 'release:minor ' xrelease:major)" "1.4.8"
world 1.4.7
merge "hooks: one" hooks/a.sh >/dev/null
touch "$T/labels/fail"
bump apply
check_eq "version: labels unreadable: exit 1" "$rc" "1"
check_eq "version: labels unreadable: nothing pushed" "$(branch_head)" "none"
world 1.4.7-rc.1
merge "hooks: one" hooks/a.sh >/dev/null
bump apply
check_eq "version: not x.y.z on main: refused" "$rc" "1"
check_has "version: says to set it by hand" "set the next one by hand" "$out"

# The notes are published: each title goes through the publish scan (here with a made-up word list), and one it stops is withheld;
# a subject given in tools/publish/internal/subjects is used as publish uses it; a scan that cannot run refuses; and the whole bump
# is scanned again once it is made.
printf 'zorblax\n' >"$T/words"
world 1.0.0
merge "hooks: the zorblax fix" hooks/a.sh >/dev/null
c=$(merge "hooks: an internal subject" hooks/b.sh)
mkdir -p "$T/d/tools/publish/internal"
printf '%s hooks: the public subject\n' "$c" >"$T/d/tools/publish/internal/subjects"
git -C "$T/d" add -A && git -C "$T/d" commit -q -m "tools: a subject given (#90)" && git -C "$T/d" push -q origin main 2>/dev/null
merge 'Revert "x (#12)"' hooks/c.sh >/dev/null
merge "follow-up to #149" hooks/d.sh >/dev/null
bump apply GP_BUMP_WORDS="$T/words"
check_eq "scan: exit 0" "$rc" "0"
check_eq "scan: a title the scan stops is withheld; a given subject is used; an internal number withheld, a # taken out" \
  "$(at_branch tools/release/notes.md | tail -n +3)" \
  $'- A change whose title was withheld\n- hooks: the public subject\n- tools: a subject given\n- A change whose title was withheld\n- follow-up to 149'
check_not "scan: no internal pull request number in the notes" "#" "$(at_branch tools/release/notes.md | tail -n +2)"
check_not "scan: the stopped word is in no notes" "zorblax" "$(at_branch tools/release/notes.md)$(cat "$T/pr/body")"
world 1.0.0
merge "hooks: one" hooks/a.sh >/dev/null
bump apply GP_BUMP_WORDS="$T/no-such-words"
check_eq "scan: a scan that cannot run: exit 1" "$rc" "1"
check_has "scan: says so" "the publish scan did not run" "$out"
check_eq "scan: a scan that cannot run: nothing pushed" "$(branch_head)" "none"
mkdir -p "$T/alone/tools/release/ci" && cp "$BUMP" "$T/alone/tools/release/ci/bump"
rc=0
out=$(cd "$T/w" && env GITHUB_REPOSITORY=acme/widget GP_BUMP_MODE=apply GH_TOKEN="$TOKEN" "$T/alone/tools/release/ci/bump" 2>&1) || rc=$?
check_eq "scan: no scan beside the step: exit 1" "$rc" "1"
check_has "scan: no scan: says so" "no publish scan at tools/publish/scan" "$out"
check_eq "scan: no scan: nothing pushed" "$(branch_head)" "none"
mkdir -p "$T/stub/tools/release/ci" "$T/stub/tools/publish" && cp "$BUMP" "$T/stub/tools/release/ci/bump"
printf '#!/usr/bin/env bash\n[ "$1" = subject ] && exit 2\nexec "%s" "$@"\n' "$ROOT/tools/publish/scan" >"$T/stub/tools/publish/scan"
chmod +x "$T/stub/tools/publish/scan"
rc=0
out=$(cd "$T/w" && env GITHUB_REPOSITORY=acme/widget GP_BUMP_MODE=apply GH_TOKEN="$TOKEN" "$T/stub/tools/release/ci/bump" 2>&1) || rc=$?
check_eq "scan: a subject check that cannot run: exit 1" "$rc" "1"
check_has "scan: a subject check that cannot run: says so" "the publish scan did not run (exit 2)" "$out"
check_eq "scan: a subject check that cannot run: nothing pushed" "$(branch_head)" "none"
printf 'v1[.]0[.]1\n' >"$T/words"
bump apply GP_BUMP_WORDS="$T/words"
check_eq "scan: the made bump is scanned too: exit 1" "$rc" "1"
check_has "scan: says the scan stops the bump" "the publish scan stops the bump; nothing is pushed" "$out"
check_eq "scan: a stopped bump: nothing pushed" "$(branch_head)" "none"

# The notes reach back to the last released version (its tag on the public repository): a version merged but never tagged carries
# its merges into the next release's notes; once it is tagged, the next notes start after it. The bump merges themselves are not
# lines. A public repository that cannot be read, or a repository that is not an address, refuses with nothing pushed.
world 1.0.0
tag_public 1.0.0
merge "hooks: one" hooks/a.sh >/dev/null
bump apply
merge_bump
merge "hooks: two" hooks/b.sh >/dev/null
bump apply
check_eq "unreleased: exit 0" "$rc" "0"
check_eq "unreleased: the next version" "$(version_on_branch)" "1.0.2"
check_eq "unreleased: the version never tagged carries its merges into the notes" "$(at_branch tools/release/notes.md | tail -n +3)" \
  $'- hooks: one\n- hooks: two'
world 1.0.0
tag_public 1.0.0
merge "hooks: one" hooks/a.sh >/dev/null
bump apply
merge_bump
tag_public 1.0.1
merge "hooks: two" hooks/b.sh >/dev/null
bump apply
check_eq "released: the notes start after the last tagged version" "$(at_branch tools/release/notes.md | tail -n +3)" "- hooks: two"
world 1.0.0
merge "hooks: one" hooks/a.sh >/dev/null
bump apply
merge_bump
merge "hooks: two" hooks/b.sh >/dev/null
bump apply
check_eq "no tag at all: the notes start at the last version change" "$(at_branch tools/release/notes.md | tail -n +3)" "- hooks: two"
world 1.0.0
merge "hooks: one" hooks/a.sh >/dev/null
rm -rf "$T/public.git"
bump apply
check_eq "public unreadable: exit 1" "$rc" "1"
check_has "public unreadable: says so" "cannot read the tags of" "$out"
check_eq "public unreadable: nothing pushed" "$(branch_head)" "none"
world 1.0.0
sed -i "s#\"repository\": \"[^\"]*\"#\"repository\": \"--upload-pack=touch $T/pwned\"#" "$T/d/.claude-plugin/plugin.json"
git -C "$T/d" commit -q -am "a repository that is not an address" && git -C "$T/d" push -q origin main 2>/dev/null
merge "hooks: one" hooks/a.sh >/dev/null
bump apply
check_eq "not an address: exit 1" "$rc" "1"
check_eq "not an address: nothing run" "$([ -e "$T/pwned" ] && echo ran || echo no)" "no"
check_eq "not an address: nothing pushed" "$(branch_head)" "none"

# 10. The bump stays narrow: main is read again before the push, and a bump that would change anything but plugin.json's version
# and the notes against it is refused, red, with nothing pushed. Here main moves during the run.
world 1.0.0
merge "hooks: one" hooks/a.sh >/dev/null
GH_HOOK_api='git -C "$T/d" pull -q --ff-only origin main 2>/dev/null; mkdir -p "$T/d/docs"; echo x >>"$T/d/docs/late.md"; git -C "$T/d" add -A; git -C "$T/d" commit -q -m late; git -C "$T/d" push -q origin main 2>/dev/null'
export GH_HOOK_api
bump apply
unset GH_HOOK_api
check_eq "narrow: an extra file: exit 1" "$rc" "1"
check_has "narrow: names the file and says nothing is pushed" "docs/late.md (main moved during the run, or the bump is wrong); nothing is pushed" "$out"
check_eq "narrow: nothing pushed" "$(branch_head)" "none"
check_eq "narrow: no pull request" "$(events)" ""
bump apply
check_eq "narrow: the next run builds it on the new main" "$rc $(events)" "0 create "
# plugin.json beyond its version: a version line that is not top-level is not touched, and one that is missing refuses.
world 1.0.0
sed -i 's/^  "version": "1.0.0",$/  "version":"1.0.0",/' "$T/d/.claude-plugin/plugin.json"
git -C "$T/d" commit -q -am "plugin.json written another way" && git -C "$T/d" push -q origin main 2>/dev/null
bump apply
check_eq "narrow: no plain version line to change: exit 1" "$rc" "1"
check_eq "narrow: no plain version line: nothing pushed" "$(branch_head)" "none"

# 11. The lease: a branch that moved after it was read is not overwritten; a bump merged during the run is left to its own run.
world 1.0.0
merge "hooks: one" hooks/a.sh >/dev/null
bump apply
GH_HOOK_list='[ -f "$T/moved" ] || { touch "$T/moved"; git -C "$T/d" push -q -f origin "$(git -C "$T/d" rev-parse HEAD):refs/heads/release/next" 2>/dev/null; }'
export GH_HOOK_list
merge "hooks: two" hooks/b.sh >/dev/null
bump apply
unset GH_HOOK_list
check_eq "lease: a branch that moved: exit 1" "$rc" "1"
check_has "lease: says the branch moved, and nothing else is tried" "release/next moved since it was read; nothing else is tried" "$out"
check_eq "lease: the branch is the one the other push made" "$(branch_head)" "$(git -C "$T/d" rev-parse HEAD)"
check_eq "lease: the pull request is not edited" "$(events)" "create "

# 9b. GitHub makes the commit (createCommitOnBranch): one it does not make, or makes as another bump than the one checked here,
# stops the run with no pull request opened or edited.
world 1.0.0
merge "hooks: one" hooks/a.sh >/dev/null
touch "$T/graphql-fail"
bump apply
rm -f "$T/graphql-fail"
check_eq "graphql: GitHub made no commit: exit 1" "$rc" "1"
check_has "graphql: says so" "GitHub did not make the bump's commit on release/next-draft; nothing else is tried" "$out"
check_eq "graphql: no pull request" "$(events)" ""
check_eq "graphql: release/next is not made" "$(branch_head)" "none"
check_eq "graphql: the branch the commit is made on is gone" "$(draft_head)" "none"
# The same with a pull request open: it and its branch stay as they were, and the next run updates them. A branch that a run which
# died left behind is in nobody's way.
bump apply
before=$(branch_head)
b=$(merge "hooks: two" hooks/b.sh)
touch "$T/graphql-fail"
bump apply
rm -f "$T/graphql-fail"
check_eq "graphql: an update that fails: exit 1" "$rc" "1"
check_eq "graphql: an update that fails leaves the branch" "$(branch_head)" "$before"
check_eq "graphql: an update that fails leaves the pull request open" "$(cat "$T/pr/state") $(events)" "OPEN create "
git -C "$T/origin.git" update-ref refs/heads/release/next-draft "$before"
bump apply
check_eq "leftover: exit 0" "$rc" "0"
check_eq "leftover: the bump is on main's tip" "$(git -C "$T/origin.git" rev-parse 'refs/heads/release/next^')" "$b"
check_eq "leftover: the pull request is updated" "$(cat "$T/pr/state") $(events)" "OPEN create edit 100 "
check_eq "leftover: it is gone" "$(draft_head)" "none"
world 1.0.0
merge "hooks: one" hooks/a.sh >/dev/null
GH_HOOK_graphql='in=$(jq -c ".variables.input.fileChanges.additions[1].contents = \"$(printf "other\n" | base64 -w0)\"" <<<"$(cat)"); exec <<<"$in"'
export GH_HOOK_graphql
bump apply
unset GH_HOOK_graphql
check_eq "graphql: a commit that is not the bump checked: exit 1" "$rc" "1"
check_has "graphql: says so" "the commit GitHub made on release/next-draft is not the bump checked here; nothing else is done" "$out"
check_eq "graphql: no pull request for it" "$(events)" ""
check_eq "graphql: release/next never holds it" "$(branch_head)" "none"
world 1.0.0
merge "hooks: one" hooks/a.sh >/dev/null
bump apply
merge "hooks: two" hooks/b.sh >/dev/null
GH_HOOK_list='echo MERGED >"$T/pr/state.next"'
export GH_HOOK_list
# The stand-in reads the state as open for the list, then merged when the step looks again after its push.
sed -i 's#  "pr view") cat "$P/state"; exit 0 ;;#  "pr view") [ -f "$P/state.next" ] \&\& mv "$P/state.next" "$P/state"; cat "$P/state"; exit 0 ;;#' "$T/bin/gh"
bump apply
unset GH_HOOK_list
check_eq "merged meanwhile: exit 0" "$rc" "0"
check_has "merged meanwhile: says its merge runs this again" "its merge runs this again" "$out"
check_eq "merged meanwhile: not edited, no new one" "$(events)" "create "
# Closed and not merged: no merge runs this again, so a pull request is opened for what is pending.
world 1.0.0
merge "hooks: one" hooks/a.sh >/dev/null
bump apply
merge "hooks: two" hooks/b.sh >/dev/null
GH_HOOK_list='echo CLOSED >"$T/pr/state.next"'
export GH_HOOK_list
bump apply
unset GH_HOOK_list
check_eq "closed meanwhile: exit 0" "$rc" "0"
check_eq "closed meanwhile: a new pull request is open" "$(cat "$T/pr/state") $(events)" "OPEN create create "

# 12. Settings.
world 1.0.0
bump nonsense
check_eq "a mode that is not plan or apply: exit 2" "$rc" "2"
bump plan GP_BUMP_BRANCH=main
check_eq "main as the bump branch: exit 2" "$rc" "2"
bump plan GITHUB_REPOSITORY='a b'
check_eq "a repository that is not owner/name: exit 2" "$rc" "2"
bump apply GH_TOKEN='x y'
check_eq "a token with a space: exit 2" "$rc" "2"

# 13. The workflow. The trigger: a push to main, nothing else.
top_on=$(block "$WF" '^on:' '')
check_eq "on: a push to main, nothing else" "$(grep -v '^ *#' <<<"$top_on" | grep .)" $'  push:\n    branches: [main]'
check_eq "one job" "$(grep -cE '^  [A-Za-z0-9_-]+:$' <(block "$WF" '^jobs:' ''))" "1"
job=$(block "$WF" '^  release-bump:$' '  ')

# Which runs bump: the job's condition, evaluated. Each line is `<left> <op> <right>` with &&; ev <private> <ref> <client id>.
cond=$(awk '/^    if: >-$/ { f = 1; next } f && /^    [^ ]/ { f = 0 } f' <<<"$job" | sed 's/^ *//; s/ *&&$//')
check_eq "the condition is three parts, all joined with &&" "$(grep -c . <<<"$cond") $(grep -c '||' <<<"$cond")" "3 0"
ev() {
  local line l op r lv rv
  while IFS= read -r line; do
    # shellcheck disable=SC2034 # l and r are read by name below
    read -r l op r <<<"$line"
    for side in l r; do
      case ${!side} in
        "''") v="" ;;
        \'*\') v=${!side#\'}; v=${v%\'} ;;
        true | false) v=${!side} ;;
        github.event.repository.private) v=$1 ;;
        github.ref) v=$2 ;;
        vars.MERGE_APP_CLIENT_ID) v=$3 ;;
        *) echo "unknown term: ${!side}"; return ;;
      esac
      printf -v "${side}v" '%s' "$v"
    done
    case $op in
      ==) [ "$lv" = "$rv" ] || { echo skip; return; } ;;
      !=) [ "$lv" != "$rv" ] || { echo skip; return; } ;;
      *) echo "unknown operator: $op"; return ;;
    esac
  done <<<"$cond"
  echo run
}
check_eq "runs: a push to main of the private source, the App set up" "$(ev true refs/heads/main Iv1)" "run"
check_eq "skips: the public copy (tagged there, never bumped)" "$(ev false refs/heads/main Iv1)" "skip"
check_eq "skips: another branch" "$(ev true refs/heads/release/next Iv1)" "skip"
check_eq "skips: a tag" "$(ev true refs/tags/v1.0.0 Iv1)" "skip"
check_eq "skips: no merge App set up" "$(ev true refs/heads/main '')" "skip"

# The token: none by default; the job's own reads the checkout; the App's is minted only when a release is pending, for this
# repository alone, with the two permissions the step uses.
check_eq "the workflow's default token has no permission" "$(grep -c '^permissions: {}$' "$WF")" "1"
check_eq "the job's own token: contents: read, nothing else" "$(block <(printf '%s\n' "$job") '^    permissions:$' '    ' | sed 's/ *#.*//')" \
  "      contents: read"
check_eq "the environment is merge-by-policy's, main only" "$(grep -c '^    environment: merge-by-policy$' <<<"$job")" "1"
steps=$(block <(printf '%s\n' "$job") '^    steps:$' '    ')
step() { awk -v name="$1" '/^      - / { f = (index($0, name) > 0) } f' <<<"$steps"; } # the lines of the step whose first line holds $1
tok=$(step "Mint the merge App's token")
check_has "the token is minted only when a release is pending" "        if: steps.plan.outputs.pending == 'true'" "$tok"
check_eq "the token: contents and pull-requests write, no other permission" "$(grep -o 'permission-[a-z-]*: [a-z]*' <<<"$tok" | tr '\n' ' ')" \
  "permission-contents: write permission-pull-requests: write "
check_has "the token: this repository alone" '          repositories: ${{ github.event.repository.name }}' "$tok"
check_has "the token: the merge App's key, from the environment" '          private-key: ${{ secrets.MERGE_APP_PRIVATE_KEY }}' "$tok"
check_eq "the only secret is the merge App's key" "$(grep -o 'secrets\.[A-Z_]*' "$WF" | sort -u)" "secrets.MERGE_APP_PRIVATE_KEY"
check_eq "the plan comes before the token" "$(grep -nE '^      - (name|uses)' <<<"$steps" | grep -nE 'plan|Mint' | cut -d: -f1 | tr '\n' ' ')" "2 3 "
plan_step=$(step "ci/bump, plan")
check_not "the plan has no token" "GH_TOKEN" "$plan_step"
check_not "the plan has no secret" "secrets." "$plan_step"
apply_step=$(step "ci/bump, apply")
check_has "apply runs only when a release is pending" "        if: steps.plan.outputs.pending == 'true'" "$apply_step"
check_has "apply has the App's token" '          GH_TOKEN: ${{ steps.token.outputs.token }}' "$apply_step"
check_eq "only apply reads the App's token" "$(grep -c 'steps.token.outputs.token' "$WF")" "1"
pin_of() { grep -oE "uses: $1@[0-9a-f]{40}( |$)" "$2" | head -n1; }
check_eq "the checkout pin is the tag workflow's" "$(pin_of actions/checkout "$WF")" "$(pin_of actions/checkout "$ROOT/.github/workflows/release-tag.yml")"
check_eq "the token action's pin is merge-by-policy's" "$(pin_of actions/create-github-app-token "$WF")" \
  "$(pin_of actions/create-github-app-token "$ROOT/.github/workflows/merge-by-policy.yml")"
check_has "the checkout is of the default branch" '          ref: ${{ github.event.repository.default_branch }}' "$job"
check_has "the checkout keeps no credential" "          persist-credentials: false" "$job"
check_has "the checkout has the whole history" "          fetch-depth: 0" "$job"
scripts=$(awk '/^        run: \|$/ { f = 1; next } /^        run: / { sub(/^        run: /, ""); print; next } f && /^ {0,9}[^ ]/ { f = 0 } f' <<<"$job")
check_not "no \${{ }} in any run:" '${{' "$scripts"
check_eq "one run at a time, never cancelled" "$(block "$WF" '^concurrency:' '' | grep -v '^ *#' | grep .)" \
  $'  group: release-bump\n  cancel-in-progress: false'

# 14. The same tests pass in the public export, which is where the public repository's Tests run them: the working tree as a commit
# (a scratch index, so the real one is untouched), exported by tools/publish/export, and this file run there.
if [ "$in_export" = no ] && [ -z "${BUMP_IN_EXPORT:-}" ]; then
  idx=$T/export-index
  GIT_INDEX_FILE=$idx git -C "$ROOT" add -A
  tree=$(GIT_INDEX_FILE=$idx git -C "$ROOT" write-tree)
  commit=$(git -C "$ROOT" commit-tree "$tree" -m "the working tree")
  mkdir "$T/export"
  rc=0
  (cd "$ROOT" && tools/publish/export --dir "$commit" "$T/export") >/dev/null 2>&1 || rc=$?
  check_eq "export: made" "$rc" "0"
  git -C "$T/export" init -q -b main && git -C "$T/export" add -A && git -C "$T/export" commit -q -m export
  check_eq "export: has no internal word list" "$([ -e "$T/export/tools/publish/internal" ] && echo yes || echo no)" "no"
  rc=0
  eout=$(BUMP_IN_EXPORT=1 bash "$T/export/tools/release/t/bump.sh" 2>&1) || rc=$?
  check_eq "export: these tests pass in the public export" "$rc" "0"
  [ "$rc" -eq 0 ] || grep '^FAIL' <<<"$eout" | head -n 10
fi

echo "$pass passed, $fail failed"
[ "$fail" -eq 0 ]
