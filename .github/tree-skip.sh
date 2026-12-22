#!/usr/bin/env bash
# Whether a push to main may leave out the evals because its tree has already passed them. The `changes` job of tests.yml runs it, and
# .github/tree-skip.test.mjs tests it with a stand-in `gh`.
#
# Every merge into main is evaluated (a push calls the evals whatever it changed), and a squash merge whose base has not moved since the
# pull request's last run has exactly the tree that run tested: the run's merge commit and the squash commit differ, their trees do not. A
# second run of the evals on that tree tests nothing new. This script lets the push borrow the pull request's verdict, and only then:
#   - the event is a push to refs/heads/main, and the pushed commit's tree (TREE, from `git rev-parse <sha>^{tree}`) is known;
#   - exactly one pull request into main is merged by this very commit (its merge commit is the pushed one), and it is from this
#     repository, not a fork (a fork's evals have no secrets and pass without evaluating anything);
#   - the runs of .github/workflows/tests.yml on that pull request's last head are read newest first, and every one of them, up to the
#     one that ran the evals, is finished and green: a red, cancelled, timed-out or unfinished newer run ends the search, so a head
#     that failed after it passed is never borrowed from (an edit's run, which copies a verdict and runs the gates alone, is green and
#     is passed over);
#   - the first of them whose `evals / evals` job ran and passed recorded the tree its jobs ran on, in the annotation `tested tree` of its
#     `Which tests apply` job (written by tests.yml: `tree=<tree> commit=<commit>`), and that tree is the pushed commit's, all 40
#     hexadecimal characters of it. An older run, one with no such annotation, or a different tree never counts;
#   - that run's `evals / evals` job evaluated: it has no annotation titled "Evals not run" (a job that passed because the daily cap, or
#     Anthropic's usage limit, was reached and GP_EVAL_CAP_SKIP was on, evals/ci/run, did not run its evals, so it has no verdict to lend).
# Anything else, and any read that fails, leaves the evals to run as before: the script never fails the job, and says why it did not skip.
#
# Reads from the environment: GITHUB_REPOSITORY, EVENT, REF (github.ref), SHA (the pushed commit), TREE (its tree), GH_TOKEN (actions:
# read, checks: read, pull-requests: read). Appends to $GITHUB_OUTPUT:
#   skip=true|false     true: the evals are not called by this push
#   borrowed=...        when skip is true, which run's verdict stands (its id, address, pull request, head and tree); else empty
set -uo pipefail

: "${GITHUB_OUTPUT:?GITHUB_OUTPUT is not set}"
summary=${GITHUB_STEP_SUMMARY:-/dev/null}
TESTS=.github/workflows/tests.yml
EVALS_JOB="evals / evals"
CHANGES_JOB="Which tests apply"
MAX_RUNS=20
pulls="" runs="" jobs="" notes="" # the answers of api, which sets them by name

# say <true|false> <borrowed> <why>
say() {
  printf 'skip=%s\nborrowed=%s\n' "$1" "$2" >>"$GITHUB_OUTPUT"
  { echo "### The evals of a push to main"; echo; echo "$3"; } >>"$summary"
  echo "$3"
}
# No skip: the evals run as before.
no() { say false "" "The evals run: $1."; exit 0; }

if [ "${EVENT:-}" != push ] || [ "${REF:-}" != refs/heads/main ]; then
  printf 'skip=false\nborrowed=\n' >>"$GITHUB_OUTPUT"
  echo "Not a push to main: the evals are chosen as for any change."
  exit 0
fi

REPO=${GITHUB_REPOSITORY:-}
[[ $REPO =~ ^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$ ]] || no "GITHUB_REPOSITORY is not a repository name"
[[ ${SHA:-} =~ ^[0-9a-f]{40}$ ]] || no "the pushed commit is not a commit"
[[ ${TREE:-} =~ ^[0-9a-f]{40}$ ]] || no "the pushed commit's tree could not be read"

# api <variable> <what> <path>: the API's answer in the variable, or no skip. (Not in a subshell: a no must end the script.)
api() {
  local out
  out=$(gh api "$3" 2>&1) || no "$2 could not be read ($(head -n 1 <<<"$out" | cut -c1-120))"
  printf -v "$1" '%s' "$out"
}

# The pull request this commit merged: exactly one, into main, from this repository, whose merge commit is this one.
api pulls "the pull request of the pushed commit" "repos/$REPO/commits/$SHA/pulls"
pr=$(jq -c --arg sha "$SHA" --arg repo "$REPO" '
  if type != "array" then error("not a list")
  else [.[] | select(.merge_commit_sha == $sha and .base.ref == "main" and .state == "closed" and (.merged_at | type) == "string"
                     and .head.repo.full_name == $repo and (.head.sha | type) == "string" and (.number | type) == "number")]
       | if length == 1 then .[0] else null end
  end' <<<"$pulls" 2>/dev/null) || no "the answer about the pull request of the pushed commit was not a list"
[ -n "$pr" ] && [ "$pr" != null ] || no "this commit is not the merge of exactly one pull request from this repository"
number=$(jq -r '.number' <<<"$pr")
head=$(jq -r '.head.sha' <<<"$pr")
[[ $head =~ ^[0-9a-f]{40}$ ]] || no "the pull request's head is not a commit"

# The runs of tests.yml on that head, newest first.
api runs "the runs on the pull request's head" "repos/$REPO/actions/runs?head_sha=$head&event=pull_request&per_page=100"
list=$(jq -c --arg head "$head" --arg tests "$TESTS" --arg repo "$REPO" '
  if (.workflow_runs | type) != "array" or (.total_count | type) != "number" or .total_count > 100 or (.workflow_runs | length) != .total_count
  then error("not one page of runs")
  else [.workflow_runs[] | select(.path == $tests and .event == "pull_request" and .head_sha == $head and .head_repository.full_name == $repo and (.id | type) == "number")]
       | sort_by(.id) | reverse | .[0:'"$MAX_RUNS"']
  end' <<<"$runs" 2>/dev/null) || no "the runs on the pull request's head were more than one page, or not a list of runs"
count=$(jq 'length' <<<"$list")
[ "$count" -gt 0 ] || no "the pull request's head has no run of $TESTS"

n=0
while [ "$n" -lt "$count" ]; do
  run=$(jq -c ".[$n]" <<<"$list")
  n=$((n + 1))
  id=$(jq -r '.id' <<<"$run")
  status=$(jq -r '.status' <<<"$run")
  conclusion=$(jq -r '.conclusion // ""' <<<"$run")
  if [ "$status" != completed ]; then no "run $id of the pull request's head has not finished ($status), so there is no verdict to borrow"; fi
  if [ "$conclusion" != success ]; then no "run $id of the pull request's head ended ${conclusion:-without a conclusion}: a head that is not green is never borrowed from"; fi
  # This run is finished and green. Did its evals run, and pass?
  api jobs "the jobs of run $id" "repos/$REPO/actions/runs/$id/jobs?per_page=100"
  verdict=$(jq -r --arg evals "$EVALS_JOB" --arg changes "$CHANGES_JOB" --arg head "$head" '
    if (.jobs | type) != "array" or (.total_count | type) != "number" or .total_count > 100 or (.jobs | length) != .total_count then "error"
    else
      ([.jobs[] | select(.name == $evals)]) as $e | ([.jobs[] | select(.name == $changes and .status == "completed" and .conclusion == "success" and .head_sha == $head)]) as $c
      | if ($e | length) == 0 then "none"
        elif ($e | length) != 1 or $e[0].status != "completed" or $e[0].conclusion != "success" or $e[0].head_sha != $head then "none"
        elif ($c | length) != 1 or ($c[0].id | type) != "number" then "nochanges"
        elif ($e[0].id | type) != "number" then "error"
        else "ran \($c[0].id) \($e[0].id)" end
    end' <<<"$jobs" 2>/dev/null) || no "the jobs of run $id were not a list"
  case $verdict in
    none) continue ;; # an edit's run, or a run whose change did not call the evals: look at the one before it
    error) no "the jobs of run $id were more than one page, or not a list of jobs" ;;
    nochanges) no "run $id has no finished '$CHANGES_JOB' job to read the tested tree from" ;;
    ran\ *) read -r job evals_job <<<"${verdict#ran }" ;;
    *) no "run $id: the jobs could not be read" ;;
  esac
  # The run that evaluated: the tree its jobs ran on.
  api notes "the annotations of run $id" "repos/$REPO/check-runs/$job/annotations?per_page=100"
  tested=$(jq -r '
    if type != "array" then "error"
    else [.[] | select(.title == "tested tree" and .annotation_level == "notice" and (.message | type) == "string")
               | (.message | capture("^tree=(?<tree>[0-9a-f]{40}) commit=(?<commit>[0-9a-f]{40})$")? // empty) | .tree]
         | if length == 1 then .[0] else "none" end
    end' <<<"$notes" 2>/dev/null) || no "the annotations of run $id were not readable"
  [[ $tested =~ ^[0-9a-f]{40}$ ]] || no "run $id recorded no single tested tree (an older run, or one that wrote none)"
  if [ "$tested" != "$TREE" ]; then
    no "the last run that evaluated (run $id, pull request #$number) tested tree ${tested:0:12}, and this push's tree is ${TREE:0:12}: a different tree never borrows"
  fi
  # Its evals job passed, but did it evaluate? One that passed with evals not run (the daily cap or Anthropic's usage limit, with GP_EVAL_CAP_SKIP on, evals/ci/run) says
  # so in a warning titled "Evals not run": that is no verdict to borrow.
  api notes "the annotations of run $id's evals job" "repos/$REPO/check-runs/$evals_job/annotations?per_page=100"
  skipped=$(jq -r 'if type != "array" then "error" else [.[] | select(.title == "Evals not run")] | length end' <<<"$notes" 2>/dev/null) \
    || no "the annotations of run $id's evals job were not readable"
  [[ $skipped =~ ^[0-9]+$ ]] || no "the annotations of run $id's evals job were not a list"
  [ "$skipped" -eq 0 ] || no "the evals job of run $id (pull request #$number) passed without an eval (Evals not run: the daily cap or the usage limit), so there is no verdict to borrow"
  url=$(jq -r '.html_url // empty' <<<"$run")
  borrowed="run $id${url:+ ($url)}, pull request #$number at ${head:0:12}, tree ${TREE:0:12}"
  say true "$borrowed" "The evals are not called: this push's tree ${TREE} is the tree that the evals of run $id${url:+ ($url)} passed on, at pull request #$number's head ${head}, in a finished, green run; no run since was red or unfinished."
  exit 0
done
no "none of the $count newest runs of the pull request's head ran the evals"
