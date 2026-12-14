#!/usr/bin/env bash
# Whether an edit of a pull request's title or description may copy the head's earlier `all-tests` verdict instead of asking the tests again.
# The `changes` job of tests.yml runs it, and .github/carry-verdict.test.mjs tests it with a stand-in `gh`.
#
# An edit starts a Tests run, and a new `all-tests` check run on a head replaces the one before it (merge-by-policy reads the newest). So an
# edit's run cannot pass because it skipped the tests: that would turn a head that failed into one that passed. It may copy the verdict only
# when every one of these holds, and says why when one does not:
#   - the event is an edit of the title or description with no change of base (a retarget runs everything, as before);
#   - the newest earlier check run named all-tests on this head, from the GitHub Actions app (15368), is from a run of this repository's
#     .github/workflows/tests.yml on a pull_request event of THIS pull request (a check of that name from another app or workflow never counts);
#   - that run was made against the base branch's current tip: if the base moved since, everything runs, as for a retarget;
#   - that check run finished with success. Missing, pending, cancelled or failed is a refusal: its `carried` says which, and all-tests fails.
#
# Reads from the environment: GITHUB_REPOSITORY, EVENT, ACTION, BASE_CHANGED (true or false), PR (the number), HEAD (the pull request's head
# commit), BASE_REF (its base branch), GH_TOKEN (checks: read and actions: read). Appends to $GITHUB_OUTPUT:
#   edit=true|false   true: the gates alone run, and all-tests passes only if `carried` is "success"
#   carried=...       success, or why not
# Any read that fails stops the script (set -e): changes fails, and so does all-tests.
set -euo pipefail

: "${GITHUB_OUTPUT:?GITHUB_OUTPUT is not set}"
summary=${GITHUB_STEP_SUMMARY:-/dev/null}
APP=15368 # GitHub Actions
TESTS=.github/workflows/tests.yml

say() { # edit carried why
  printf 'edit=%s\ncarried=%s\n' "$1" "$2" >>"$GITHUB_OUTPUT"
  { echo "### An edit of the title or description"; echo; echo "$3"; } >>"$summary"
  echo "$3"
}

if [ "${EVENT:-}" != pull_request ] || [ "${ACTION:-}" != edited ] || [ "${BASE_CHANGED:-}" != false ]; then
  printf 'edit=false\ncarried=\n' >>"$GITHUB_OUTPUT"
  echo "Not an edit of a title or description with no change of base: the tests are chosen as for any change."
  exit 0
fi

: "${GITHUB_REPOSITORY:?}" "${PR:?}" "${HEAD:?}" "${BASE_REF:?}"
[[ $PR =~ ^[1-9][0-9]{0,9}$ ]] || { echo "::error::PR is not a pull request number"; exit 1; }
[[ $HEAD =~ ^[0-9a-f]{40}$ ]] || { echo "::error::HEAD is not a commit"; exit 1; }
[[ $BASE_REF =~ ^[A-Za-z0-9._/-]+$ ]] || { echo "::error::BASE_REF is not a branch name"; exit 1; }

# The newest earlier all-tests of this head from the Actions app: the highest id, as merge-by-policy reads it.
checks=$(gh api "repos/$GITHUB_REPOSITORY/commits/$HEAD/check-runs?check_name=all-tests&app_id=$APP&filter=all&per_page=100")
newest=$(jq -c --arg head "$HEAD" --argjson app "$APP" '
  if (.total_count | type) != "number" or (.check_runs | type) != "array" then error("the check runs could not be read")
  elif .total_count >= 100 or (.check_runs | length) != .total_count then error("more than one page of check runs")
  else [.check_runs[] | select(.name == "all-tests" and (.app.id | type) == "number" and .app.id == $app and .head_sha == $head and (.id | type) == "number")]
       | if length == 0 then null else max_by(.id) end
  end' <<<"$checks")
if [ "$newest" = null ]; then
  say true "missing: no all-tests check run on this head from GitHub Actions" "The head has no earlier all-tests from GitHub Actions to copy: this edit fails until the tests have run on it (push, or re-run them)."
  exit 0
fi

# Where it came from: exactly one run of this repository's tests.yml, on a pull_request event of this pull request.
suite=$(jq -r '.check_suite.id // empty' <<<"$newest")
[[ $suite =~ ^[0-9]+$ ]] || { echo "::error::the newest all-tests check run has no readable check suite"; exit 1; }
runs=$(gh api "repos/$GITHUB_REPOSITORY/actions/runs?check_suite_id=$suite&per_page=100")
run=$(jq -c --arg head "$HEAD" --arg tests "$TESTS" --argjson pr "$PR" --arg base "$BASE_REF" '
  if (.workflow_runs | type) != "array" then error("the workflow run could not be read")
  elif (.workflow_runs | length) != 1 then null
  else .workflow_runs[0]
       | select(.path == $tests and .event == "pull_request" and .head_sha == $head
                and (.pull_requests | type) == "array" and (.pull_requests | length) == 1
                and .pull_requests[0].number == $pr and .pull_requests[0].base.ref == $base)
       // null
  end' <<<"$runs")
if [ "$run" = null ]; then
  say true "not from tests.yml: the newest all-tests of this head is not from one run of $TESTS on this pull request" "The newest all-tests of this head is not from a run of this repository's $TESTS on this pull request, so it is not copied: this edit fails."
  exit 0
fi

# The base it was made against, against the base branch now.
recorded=$(jq -r '.pull_requests[0].base.sha // empty' <<<"$run")
current=$(gh api "repos/$GITHUB_REPOSITORY/branches/$BASE_REF" --jq .commit.sha)
[[ $recorded =~ ^[0-9a-f]{40}$ && $current =~ ^[0-9a-f]{40}$ ]] || { echo "::error::a base commit could not be read"; exit 1; }
if [ "$recorded" != "$current" ]; then
  printf 'edit=false\ncarried=\n' >>"$GITHUB_OUTPUT"
  { echo "### An edit of the title or description"; echo; echo "$BASE_REF moved since the earlier run (it was made against ${recorded:0:9}, the tip is ${current:0:9}): everything runs, as for a retarget."; } >>"$summary"
  echo "$BASE_REF moved since the earlier run: everything runs."
  exit 0
fi

status=$(jq -r '.status' <<<"$newest")
conclusion=$(jq -r '.conclusion // ""' <<<"$newest")
if [ "$status" != completed ]; then
  say true "pending: the head's newest all-tests has not finished ($status)" "The head's newest all-tests has not finished ($status): this edit fails; a finished run is copied."
elif [ "$conclusion" = success ]; then
  say true success "The head's newest all-tests (check run $(jq -r .id <<<"$newest")) passed, against the base $BASE_REF is at now, so this edit copies it: the gates run, the other tests do not."
elif [ "$conclusion" = cancelled ]; then
  say true "cancelled: the head's newest all-tests was cancelled" "The head's newest all-tests was cancelled: this edit fails; push, or re-run the tests."
else
  say true "failed: the head's newest all-tests ended ${conclusion:-without a conclusion}" "The head's newest all-tests did not pass (${conclusion:-no conclusion}): an edit does not turn it green, and this edit fails."
fi
