# shellcheck shell=bash
# tools/check/check changed: only the tests of what the change touches, for a builder before a pull request opens. CI then runs everything. `check` sources this
# file for that mode alone: no workflow calls it, and what CI runs is unchanged.
#
# covering-tests.mjs says which test files cover the changed files (they import or name one, or are the nearest that do). A file that no test covers is named as
# left to CI, and nothing more runs for it. The same file is in our other repositories.

part() { # <name> <command...>: one part of the run, into the log
  local name=$1; shift
  echo "== $name" | tee -a "$log"
  if ("$@") >>"$log" 2>&1; then ran+=("$name"); echo "PASS $name"; else rc=1; echo "FAIL $name (log: $log)"; tail -n 40 "$log"; fi
}
leave() { left+=("$1"); echo "left to CI: $1 ($2)" | tee -a "$log"; }

# The changed files, into the array `files`: the whole change against main, or, with a commit, what this branch's own commits changed after it (a Fixer's fix; of a
# merge of main only the files that both sides changed, which is where a conflict was, and never what main brought).
changed_files() {
  if [ -n "$1" ]; then mapfile -t files < <(git -c core.quotePath=false log --format= --name-only --no-renames --cc "$1..$commit" ^origin/main | sort -u | grep .)
  else mapfile -d '' files < <(git diff -z --no-renames --name-only "$(git merge-base origin/main "$commit")" "$commit"); fi
}

# The tests that cover them, into `tests`; the files that none covers are left to CI.
covering() { # <regex of a test file> [option of covering-tests.mjs ...]
  local re=$1 kind f out; shift
  tests=() whole=no
  [ ${#files[@]} -gt 0 ] || return 0
  out="$(node tools/check/covering-tests.mjs --folder . --tests "$re" "$@" -- "${files[@]}")" || die "covering-tests.mjs failed"
  while IFS=$'\t' read -r kind f; do
    case "$kind" in
      test) tests+=("$f") ;;
      whole) whole=yes; echo "$f is read by every test: the whole suite runs" ;;
      uncovered) handled "$f" || leave "$f" "no test names it" ;;
    esac
  done <<<"$out"
}

# Every changed file is in a row of tests-to-run.sh or in its list of files that no test reads: a new folder that is in neither is red in CI at once.
every_file_is_placed() {
  EVENT=pull_request BASE="$(git merge-base origin/main "$commit")" HEAD="$commit" DRAFT=false GITHUB_OUTPUT=/dev/null GITHUB_STEP_SUMMARY=/dev/null bash .github/tests-to-run.sh
}
changed_under() { local f; for f in "${files[@]}"; do case "$f" in "$1"*) return 0 ;; esac; done; return 1; }

# a file that a part below tests by its folder
handled() { case "$1" in tools/pr-scan/*) return 0 ;; *) return 1 ;; esac; }
adapter_tests() { cd adapters/buzz && npm ci --ignore-scripts && node --test "$@"; }
run_changed() { # [<since>]
  local t image=no install=() adapter=() node_tests=() tools=()
  changed_files "${1:-}"
  for t in "${files[@]}"; do case "$t" in docker/* | .dockerignore) image=yes ;; esac; done
  covering '^(install/test/[^/]*\.test\.sh|adapters/buzz/test/[^/]*\.test\.mjs|tools/rollout-check/test/[^/]*\.test\.mjs|backlog/test/[^/]*\.test\.mjs|tools/[^/]*/test|docker/test)$'
  if [ "$whole" = yes ]; then # the adapter's package file or lockfile
    mapfile -t -O "${#tests[@]}" tests < <(git ls-files 'adapters/buzz/test/*.test.mjs')
    mapfile -t tests < <(printf '%s\n' "${tests[@]}" | sort -u)
  fi
  local all=("${tests[@]}"); tests=()
  for t in "${all[@]}"; do
    case "$t" in
      install/test/*) install+=("$(basename "$t" .test.sh)") ;;
      adapters/buzz/*) adapter+=("${t#adapters/buzz/}") ;;
      docker/test)
        # it builds the image: for a change of docker/ alone
        if [ "$image" = no ]; then leave "$t" "it builds the image, and the change is not in docker/"; continue; fi
        if ! docker info >/dev/null 2>&1; then leave "$t" "no Docker daemon answers here"; skipped+=("docker-test:no_docker_daemon"); continue; fi
        tools+=("$t") ;;
      tools/*/test) tools+=("$t") ;;
      *) node_tests+=("$t") ;;
    esac
    tests+=("$t")
  done
  # the quick checks that hold a list or a rule of the whole repository: internal names, stray keys and addresses in the tree, and the pins
  part files-placed every_file_is_placed
  install+=(clean-tree pins)
  tests+=(install/test/clean-tree.test.sh install/test/pins.test.sh)
  # the slower tests of CI's own scripts, for a change of theirs
  if changed_under .github/tests-to-run; then part tests-to-run node --test .github/tests-to-run.test.mjs; tests+=(.github/tests-to-run.test.mjs); fi
  if changed_under .github/carry-verdict; then part carry-verdict node --test .github/carry-verdict.test.mjs; tests+=(.github/carry-verdict.test.mjs); fi
  if changed_under .github/merge-by-policy/; then part merge-by-policy python3 -I .github/merge-by-policy/test_merge_by_policy.py; tests+=(.github/merge-by-policy); fi
  if changed_under tools/pr-scan/; then part pr-scan-tests node --test tools/pr-scan/test/*.test.mjs; tests+=(tools/pr-scan/test); fi
  # what CI scans the pull request for (keys, movable actions, hidden characters, known holes), before the branch is pushed: a key that was pushed is known
  part pr-scan node tools/pr-scan/scan.mjs --head "$commit"
  part install-test /bin/bash install/test/run.sh "${install[@]}"
  [ ${#adapter[@]} -eq 0 ] || part adapter-tests adapter_tests "${adapter[@]}"
  [ ${#node_tests[@]} -eq 0 ] || part node-tests env ROLLOUT_CHECK_TEST_REQUIRE=1 node --test "${node_tests[@]}"
  for t in "${tools[@]}"; do part "$t" "./$t"; done
}
