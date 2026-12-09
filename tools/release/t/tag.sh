#!/usr/bin/env bash
# The tests of the tag workflow (.github/workflows/release-tag.yml) and its step, tools/release/ci/tag: which runs may tag (the
# job's condition, evaluated against each kind of run), the token and its permissions, the pins, that a release started on a tag
# takes the same path as a pushed tag, and the step run in temporary repositories with a stand-in gh (no network, no secret).
# The checks hold literal $ and ${{ }} (SC2016).
# shellcheck disable=SC2016
set -u
ROOT=$(cd "$(dirname "${BASH_SOURCE[0]}")/../../.." && pwd)
WF=$ROOT/.github/workflows/release-tag.yml
REL_WF=$ROOT/.github/workflows/release.yml
TAG=$ROOT/tools/release/ci/tag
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

# block <file> <regex of the opening line> <indent of its siblings>: the lines under the opening line, up to its next sibling.
block() { awk -v open="$2" -v sib="^$3[^ #]" '$0 ~ open { f = 1; next } f && $0 ~ sib { f = 0 } f' "$1"; }
top_on=$(block "$WF" '^on:' '')
job=$(block "$WF" '^  release-tag:$' '  ')

# 1. The trigger: a completed Tests run, and nothing else.
check_eq "on: a completed Tests run, nothing else" "$(grep -v '^ *#' <<<"$top_on" | grep .)" \
  $'  workflow_run:\n    workflows: [Tests]\n    types: [completed]'
check_eq "the Tests workflow is still named Tests" "$(grep -c '^name: Tests$' "$ROOT/.github/workflows/tests.yml")" "1"
check_eq "one job" "$(grep -cE '^  [A-Za-z0-9_-]+:$' <(block "$WF" '^jobs:' ''))" "1"

# 2. Which runs tag: the job's condition, evaluated. Each line of it is `<left> == <right> &&`; a left or right is a github.* path
# or a literal ('text', true, false). ev <event json>: "run" or "skip".
cond=$(awk '/^    if: >-$/ { f = 1; next } f && /^    [^ ]/ { f = 0 } f' <<<"$job" | sed 's/^ *//; s/ *&&$//')
check_eq "the condition is five parts, all joined with &&" "$(grep -c . <<<"$cond") $(grep -c '||' <<<"$cond")" "5 0"
term() { # term event-json: the value of one side of a comparison, or "?" for a term it does not know
  case $1 in
    \'*\') local v=${1#\'}; echo "${v%\'}" ;;
    true | false) echo "$1" ;;
    github.repository) echo acme/widget ;;
    github.event.*) jq -r --arg p "${1#github.event.}" 'getpath($p | split(".")) | tostring' <<<"$2" ;;
    *) echo "?" ;;
  esac
}
ev() { # event json
  local line lv rv
  while IFS= read -r line; do
    [ "${line%% == *}" != "$line" ] || { echo "not a comparison: $line"; return; }
    lv=$(term "${line%% == *}" "$1")
    rv=$(term "${line#* == }" "$1")
    [ "$lv" != "?" ] && [ "$rv" != "?" ] || { echo "unknown term: $line"; return; }
    [ "$lv" = "$rv" ] || { echo skip; return; }
  done <<<"$cond"
  echo run
}
event() { # event branch repo conclusion private
  printf '{"workflow_run":{"event":"%s","head_branch":"%s","head_repository":{"full_name":"%s"},"conclusion":"%s"},"repository":{"private":%s}}' "$@"
}
check_eq "runs: a passed push to main of this repository, public" "$(ev "$(event push main acme/widget success false)")" "run"
check_eq "skips: a pull request's run" "$(ev "$(event pull_request main acme/widget success false)")" "skip"
check_eq "skips: a pull request from a fork, its branch named main" "$(ev "$(event pull_request main someone/widget success false)")" "skip"
check_eq "skips: a fork's push to its main" "$(ev "$(event push main someone/widget success false)")" "skip"
check_eq "skips: a merge group's run" "$(ev "$(event merge_group main acme/widget success false)")" "skip"
check_eq "skips: a push to another branch" "$(ev "$(event push release acme/widget success false)")" "skip"
check_eq "skips: a failed run" "$(ev "$(event push main acme/widget failure false)")" "skip"
check_eq "skips: a cancelled run" "$(ev "$(event push main acme/widget cancelled false)")" "skip"
check_eq "skips: a run started by hand" "$(ev "$(event workflow_dispatch main acme/widget success false)")" "skip"
check_eq "skips: a private repository (the source it is published from)" "$(ev "$(event push main acme/widget success true)")" "skip"

# 3. The token: none by default; the job's pushes the tag, starts the release, reads checks and statuses, nothing else.
check_eq "the workflow's default token has no permission" "$(grep -c '^permissions: {}$' "$WF")" "1"
job_perm=$(block <(printf '%s\n' "$job") '^    permissions:$' '    ' | sed 's/ *#.*//')
check_eq "the job's token: the four it needs, nothing else" "$job_perm" \
  $'      contents: write\n      actions: write\n      checks: read\n      statuses: read'
check_eq "the job uses the run's own token" "$(grep -c '^          GH_TOKEN: \${{ github.token }}$' <<<"$job")" "1"
check_eq "no secret in the workflow" "$(grep -c 'secrets\.' "$WF")" "0"
check_not "no write-all" "write-all" "$(cat "$WF")"
check_eq "the commit comes from the Tests run" "$(grep -c '^          GP_TAG_COMMIT: \${{ github.event.workflow_run.head_sha }}$' <<<"$job")" "1"

# 4. The checkout: the default branch, pinned like the release workflow's, no credential kept, the whole history.
pin_of() { grep -oE 'uses: actions/checkout@[0-9a-f]{40}( |$)' <<<"$1" | head -n1; }
check_has "the checkout is pinned to a commit" "uses: actions/checkout@" "$(pin_of "$job")"
check_eq "the checkout pin is the release workflow's" "$(pin_of "$job")" "$(pin_of "$(cat "$REL_WF")")"
check_has "the checkout is of the default branch, not the run's head" '          ref: ${{ github.event.repository.default_branch }}' "$job"
check_has "the checkout keeps no credential" "          persist-credentials: false" "$job"
check_has "the checkout has the whole history" "          fetch-depth: 0" "$job"
check_eq "the job uses only the checkout" "$(grep -c '^      - uses:' <<<"$job")" "1"
script=$(awk '/^        run: \|$/ { f = 1; next } f && /^ {0,9}[^ ]/ { f = 0 } f' <<<"$job")
check_not "the step's script holds no \${{ }}" '${{' "$script"
check_has "the step runs ci/tag" "exec ./tools/release/ci/tag" "$script"
check_has "ci/tag leaves out the job's own check by its name" 'self=${GP_TAG_SELF:-release-tag}' "$(cat "$TAG")"

# 5. A release started on a tag takes the same path as a pushed tag: release.yml takes workflow_dispatch, its release and check
# jobs run on any event but a release one, and read nothing of the event beyond its name; the ref is the tag either way.
rel_on=$(block "$REL_WF" '^on:' '')
check_has "release.yml: a tag push starts it" "    tags: ['v*']" "$rel_on"
check_has "release.yml: so does workflow_dispatch" "  workflow_dispatch:" "$rel_on"
for j in release check; do
  body=$(block "$REL_WF" "^  $j:\$" '  ')
  check_eq "release.yml $j job: its one condition is the same for a push and a dispatch" \
    "$(grep -E '^ +if:' <<<"$body" | grep -v 'steps\.' | sed 's/^ *//')" "if: github.event_name != 'release'"
  check_eq "release.yml $j job: reads nothing of the event's payload but the default branch (in both)" \
    "$(grep -o 'github\.event\.[a-z_.]*' <<<"$body" | grep -vx 'github.event.repository.default_branch')" ""
  check_eq "release.yml $j job: no other use of the event's name" "$(grep -c 'event_name' <<<"$body")" "1"
done
check_has "ci/tag starts release.yml on the tag" 'gh workflow run release.yml --repo "$repo" --ref "$tag"' "$(cat "$TAG")"

# 6. ci/tag, run. A stand-in gh: `api --paginate` answers the checks ($GH_RUNS) and statuses ($GH_STATUSES, or none), with
# $GH_RUNS.next taking $GH_RUNS's place after a read; `workflow run` is logged to $GH_LOG and exits $DISPATCH_RC.
mkdir "$T/bin"
cat >"$T/bin/gh" <<'STUB'
#!/usr/bin/env bash
echo "$*" >>"$GH_LOG"
if [ "${1:-}" = api ] && [ "${2:-}" = --paginate ]; then
  case $3 in */statuses\?*) if [ -f "$GH_STATUSES" ]; then cat "$GH_STATUSES"; else echo '[]'; fi; exit 0 ;; esac
  [ -f "$GH_RUNS" ] || exit 1
  cat "$GH_RUNS"
  if [ -f "$GH_RUNS.next" ]; then mv "$GH_RUNS.next" "$GH_RUNS"; fi
  exit 0
fi
if [ "${1:-}" = workflow ] && [ "${2:-}" = run ]; then exit "${DISPATCH_RC:-0}"; fi
exit 1
STUB
chmod +x "$T/bin/gh"
export PATH="$T/bin:$PATH" GH_LOG="$T/gh.log" GH_RUNS="$T/runs.json" GH_STATUSES="$T/statuses.json" GP_RELEASE_POLL=0
export GIT_AUTHOR_NAME="Dev" GIT_AUTHOR_EMAIL="dev@example.com" GIT_COMMITTER_NAME="Dev" GIT_COMMITTER_EMAIL="dev@example.com"
export GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_SYSTEM=/dev/null
TOKEN=$(printf 'x%.0s' $(seq 1 40))

runs() { # <name:app:status:conclusion>...
  local items=() a name app status concl
  for a in "$@"; do
    IFS=: read -r name app status concl <<<"$a"
    items+=("{\"name\":\"$name\",\"app\":{\"id\":$app},\"status\":\"$status\",\"conclusion\":$([ -n "$concl" ] && echo "\"$concl\"" || echo null)}")
  done
  printf '{"total_count":%d,"check_runs":[%s]}\n' "$#" "$(IFS=,; echo "${items[*]:-}")" >"${RUNS_TO:-$GH_RUNS}"
}
green() { runs all-tests:15368:completed:success release-tag:15368:in_progress:; }
# world <version>: a bare origin and a clone of it at $T/w, main at that version, the first commit.
world() {
  rm -rf "$T/origin.git" "$T/w" "$GH_LOG" "$GH_STATUSES" "$GH_RUNS.next"
  git init -q -b main --bare "$T/origin.git"
  git clone -q "$T/origin.git" "$T/w" 2>/dev/null
  mkdir -p "$T/w/.claude-plugin" "$T/w/.github"
  printf '{"name":"x","version":"%s"}\n' "$1" >"$T/w/.claude-plugin/plugin.json"
  printf '15368 all-tests\n' >"$T/w/.github/required-checks"
  git -C "$T/w" add -A && git -C "$T/w" commit -q -m "Start at $1" && git -C "$T/w" push -q origin main 2>/dev/null
  git -C "$T/w" tag "v$1" && git -C "$T/w" push -q origin "v$1" 2>/dev/null
  green
}
bump() { # version: a commit on main with that version
  printf '{"name":"x","version":"%s"}\n' "$1" >"$T/w/.claude-plugin/plugin.json"
  git -C "$T/w" commit -q -am "Version $1" && git -C "$T/w" push -q origin main 2>/dev/null
}
other() { git -C "$T/w" commit -q --allow-empty -m "Other $1" && git -C "$T/w" push -q origin main 2>/dev/null; }
tip() { git -C "$T/w" rev-parse HEAD; }
rc=0
out=""
tagit() { # commit [env...]: runs ci/tag in a fresh clone of main, as the job does
  local c=$1
  shift
  rm -rf "$T/job" && git clone -q "$T/origin.git" "$T/job" 2>/dev/null
  rc=0
  out=$(cd "$T/job" && env GH_TOKEN="$TOKEN" GITHUB_REPOSITORY=acme/widget GP_TAG_COMMIT="$c" GP_TAG_WAIT=0 "$@" "$TAG" 2>&1) || rc=$?
}
remote_tag() { git -C "$T/origin.git" rev-parse --verify --quiet "refs/tags/$1^{commit}" || echo none; }
dispatched() { grep '^workflow run' "$GH_LOG" 2>/dev/null || echo none; }

# A green version change: tagged, annotated, by GP Publisher, on that commit; the release started on the tag.
world 1.0.0
bump 1.1.0
c=$(tip)
tagit "$c"
check_eq "green: exit 0" "$rc" "0"
check_eq "green: v1.1.0 is on the commit" "$(remote_tag v1.1.0)" "$c"
check_eq "green: an annotated tag" "$(git -C "$T/origin.git" cat-file -t refs/tags/v1.1.0)" "tag"
check_eq "green: tagged by GP Publisher, a noreply address" \
  "$(git -C "$T/origin.git" for-each-ref --format='%(taggername) %(taggeremail)' refs/tags/v1.1.0)" "GP Publisher <gp-publisher@users.""noreply.github.com>"
check_eq "green: the release workflow started on the tag" "$(dispatched)" "workflow run release.yml --repo acme/widget --ref v1.1.0"
check_has "green: says so" "v1.1.0 is tagged on" "$out"
check_not "green: the token is never printed" "$TOKEN" "$out"
check_has "green: its own running job was left out" "--ignore-check" "$(cat "$TAG")"

# Run again on the same commit: the tag is there; nothing moves and nothing starts.
: >"$GH_LOG"
before=$(git -C "$T/origin.git" rev-parse refs/tags/v1.1.0)
tagit "$c"
check_eq "tag there: exit 0" "$rc" "0"
check_has "tag there: says so" "v1.1.0 is already there" "$out"
check_eq "tag there: the tag object is the same" "$(git -C "$T/origin.git" rev-parse refs/tags/v1.1.0)" "$before"
check_eq "tag there: no release started" "$(dispatched)" "none"

# A version that was tagged on another commit: never used again.
bump 1.2.0
bump 1.1.0
tagit "$(tip)"
check_eq "a version tagged on another commit: exit 0" "$rc" "0"
check_eq "a version tagged on another commit: the tag stays where it was" "$(remote_tag v1.1.0)" "$c"

# Not a version change.
world 1.0.0
other a
: >"$GH_LOG"
tagit "$(tip)"
check_eq "not a version change: exit 0" "$rc" "0"
check_has "not a version change: says so" "does not change the version" "$out"
check_eq "not a version change: GitHub is not asked" "$(cat "$GH_LOG")" ""
check_eq "not a version change: no new tag" "$(git -C "$T/origin.git" tag --list | tr '\n' ' ')" "v1.0.0 "

# Red: a failed check, a failed status.
world 1.0.0
bump 1.1.0
runs all-tests:15368:completed:success lint:15368:completed:failure
tagit "$(tip)"
check_eq "red check: exit 1" "$rc" "1"
check_has "red check: says it was not tagged" "v1.1.0 was not tagged" "$out"
check_eq "red check: no tag" "$(remote_tag v1.1.0)" "none"
check_eq "red check: no release started" "$(dispatched)" "none"
green
printf '[{"context":"deploy","state":"failure"}]\n' >"$GH_STATUSES"
tagit "$(tip)"
check_eq "red status: exit 1, no tag" "$rc $(remote_tag v1.1.0)" "1 none"
rm -f "$GH_STATUSES"

# Running: still running when the wait ends, then running and green after a wait, and its own job left out.
runs all-tests:15368:completed:success install-test:15368:in_progress: release-tag:15368:in_progress:
tagit "$(tip)"
check_eq "running: exit 1, no tag" "$rc $(remote_tag v1.1.0)" "1 none"
check_has "running: names the check" "not green: install-test  not finished (in_progress)" "$out"
RUNS_TO=$GH_RUNS.next runs all-tests:15368:completed:success install-test:15368:completed:success release-tag:15368:in_progress:
tagit "$(tip)" GP_TAG_WAIT=60
check_eq "running, then green within the wait: tagged" "$rc $(remote_tag v1.1.0)" "0 $(tip)"

# A version that went backwards, or not above the highest tag: not tagged.
world 2.0.0
bump 1.9.0
tagit "$(tip)"
check_eq "a version that went backwards: exit 1, no tag" "$rc $(remote_tag v1.9.0)" "1 none"
check_has "a version that went backwards: says why" "is not higher than the existing tag v2.0.0" "$out"

# The push refused: tagged elsewhere meanwhile (exit 0), or not there (exit 1); never tried again another way.
world 1.0.0
bump 1.1.0
c=$(tip)
cat >"$T/origin.git/hooks/pre-receive" <<HOOK
#!/bin/sh
while read old new ref; do
  case "\$ref" in refs/tags/*)
    echo push >>"$T/pushes"
    [ -f "$T/race" ] && env -u GIT_QUARANTINE_PATH git update-ref "\$ref" "$c"
    echo "no" >&2; exit 1 ;;
  esac
done
HOOK
chmod +x "$T/origin.git/hooks/pre-receive"
tagit "$c"
check_eq "push refused, tag not there: exit 1" "$rc" "1"
check_has "push refused, tag not there: says so" "The push of v1.1.0 was refused, and the tag is not there" "$out"
check_eq "push refused, tag not there: no release started" "$(dispatched)" "none"
check_eq "push refused: tried once, never another way" "$(cat "$T/pushes")" "push"
touch "$T/race"
tagit "$c"
check_eq "push refused, tagged meanwhile: exit 0" "$rc" "0"
check_has "push refused, tagged meanwhile: says so" "it was tagged elsewhere" "$out"
check_eq "push refused, tagged meanwhile: no release started here" "$(dispatched)" "none"
rm -f "$T/race" "$T/origin.git/hooks/pre-receive"

# The release does not start: the job fails, saying so; the tag stays.
world 1.0.0
bump 1.1.0
tagit "$(tip)" DISPATCH_RC=1
check_eq "release not started: exit 1, the tag stays" "$rc $(remote_tag v1.1.0)" "1 $(tip)"
check_has "release not started: says so" "the release workflow did not start" "$out"

# A commit that is not on main, and bad settings: exit 2, nothing tagged.
world 1.0.0
git -C "$T/w" checkout -q -b side && bump 1.1.0 && git -C "$T/w" push -q origin side 2>/dev/null
tagit "$(tip)"
check_eq "a commit off main: exit 2, no tag" "$rc $(remote_tag v1.1.0)" "2 none"
git -C "$T/w" checkout -q main
tagit "$(tip | cut -c1-12)"
check_eq "a short commit id: exit 2" "$rc" "2"
tagit "$(tip)" GITHUB_REPOSITORY='not a repo'
check_eq "a bad repository: exit 2" "$rc" "2"
tagit "$(tip)" GH_TOKEN='a b'
check_eq "a bad token: exit 2" "$rc" "2"
check_not "a bad token: not printed" "a b" "$out"
tagit "$(tip)" GP_TAG_WAIT=soon
check_eq "a bad wait: exit 2" "$rc" "2"
rm -rf "$T/job" && git clone -q --depth 1 "file://$T/origin.git" "$T/job" 2>/dev/null
rc=0
out=$(cd "$T/job" && GH_TOKEN=$TOKEN GITHUB_REPOSITORY=acme/widget GP_TAG_COMMIT=$(tip) "$TAG" 2>&1) || rc=$?
check_eq "a shallow clone: exit 2" "$rc" "2"

echo "$pass passed, $fail failed"
[ "$fail" -eq 0 ]
