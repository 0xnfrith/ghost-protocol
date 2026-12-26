#!/usr/bin/env bash
# Which test workflows a change calls: the `changes` job of tests.yml runs it, and .github/tests-to-run.test.mjs tests it in made-up
# repositories. Run from the root of the repository whose change it reads.
#
# Reads EVENT (the event's name), BASE and HEAD (commits) from the environment:
#   pull_request   the files GitHub lists as changed: `git diff BASE...HEAD`, from their merge base
#   push           `git diff BASE HEAD`, the commit before the push and the commit pushed; the rows in `on_main` run on every push
#   merge_group    `git diff BASE HEAD`, the group's base and the group's commit
#   anything else  (a run by hand) every test workflow
# A change to any file under .github/ calls every test workflow: this script decides what runs, and install-test checks the workflows
# and the list of required checks. So does a BASE or HEAD that is not in the history (a force push, say).
#
# CARRY=1 (an edit of a title or description that copies the head's earlier verdict, .github/carry-verdict.sh) calls the gates alone.
# EVALS_BORROWED=<text> (a push to main whose tree the evals of its pull request's last run passed on, .github/tree-skip.sh; the text names
# that run) leaves the evals out of a push, whatever the push changed, and says so in the table. For any other event it is ignored,
# and no other row is touched.
#
# Appends to $GITHUB_OUTPUT one line per row below, `<name>=true` or `<name>=false`, and `rows=<every name>`, which `all-tests`
# compares with its jobs. Writes a table to $GITHUB_STEP_SUMMARY when that is set. Fails, and writes no output, when a file the change
# adds or edits is named by no row and is not in the list of paths that no test reads.
set -euo pipefail

# The test workflows: the output (and job) name in tests.yml, then the paths whose changes call it. A path ending in / is a folder,
# any other path is one file, and * calls the row on every run, whatever changed (an empty change too). A path that starts with !
# takes a folder or a file back out of that row's paths: a file under it does not call the row (another row may still name it).
#   install-test   the installer, the hooks, the adapter's hooks, the tools, the plugin's commands (bin/), the status line and the
#                  plugin; its tests read README.md and .claude-plugin/, copy the whole tracked tree into the repositories they
#                  install from, and commit to that copy's VOCABULARY.md (keyservice.test.sh)
#   adapter-tests  the Buzz adapter; its load-proof test also runs the load-proof hook, which sources hooks/lib/ and install/lib/,
#                  against the fake relay, with a manifest fixture; and its Tools manifest test (test/tool-manifest.test.mjs) reads
#                  buzz-megatech's tools and skills, so the image's gp/ (but not its tests) calls it too
#   rollout-check-test  the rollout check and, because its tests run the hooks that keep the session id and the turn marker and write
#                  the proof (and the manifests they read), those hooks
#   backlog-test   the backlog (backlog/), and the plugin manifest, whose settings its tests hold against the settings reader
#   tool-tests     the tests that live beside what they test, found by name: every tools/<name>/test that is a file, and
#                  docker/test. docker/test builds the image, which carries LICENSE, NOTICE and persona/; .dockerignore decides
#                  what goes into it
#                  (tools/release/t/quickstart.sh reads the docs, the docker/ files, the hosted guard and the hooks' wiring it greps, the
#                  installer's key service files and pins; tests-to-run.test.mjs derives the files it reads from the script and holds that
#                  this row names every one, so a file the script starts reading fails there until its path is added here)
#   evals          the evals of a real agent (evals/ci/run), which build the image from the commit and talk to the agent it runs:
#                  the image (docker/, but not its tests), the plugin (.claude-plugin/, .mcp.json, hooks/, agents/, bin/), the Buzz
#                  adapter and its prompts (adapters/buzz/, but not its tests), the installer's parts that the image and the agent's
#                  start run (install/, but not its tests), the status line, the persona and the four tools the hooks and the
#                  installer run, and the evals themselves (evals/). No test, doc or other tool calls it. tests-to-run.test.mjs
#                  derives what the evals read from the image's and the plugin's entry points and holds this row to exactly that,
#                  so a file the evals start reading fails there until it is named here, and so does a path here they no longer read.
#                  It also runs on every push to main (`on_main`), whatever the push changed: each merge is evaluated, unless its tree is
#                  exactly the tree that the evals of its pull request's last run passed on (EVALS_BORROWED, above).
#   gates          the secret scan of every commit, and the scan of the tree for internal names, stray keys and email addresses:
#                  a change anywhere can add either, so every run calls them
rows=(
  "install-test   .claude-plugin/ .gitignore .mcp.json README.md VOCABULARY.md adapters/ agents/ bin/ hooks/ install/ statusline/ tools/"
  "blackout-test  tools/blackout/"
  "adapter-tests  adapters/buzz/ hooks/turn-failed hooks/turn-failed.py hooks/load-proof hooks/guards hooks/guards.mjs hooks/lib/ install/lib/ install/test/fixtures/manifests/good-v1.toml docker/gp/ !docker/gp/test/"
  "rollout-check-test  tools/rollout-check/ hooks/session-id hooks/turn-state hooks/load-proof hooks/lib/ install/lib/ install/test/fixtures/manifests/"
  "backlog-test   backlog/ .claude-plugin/plugin.json"
  "tool-tests     tools/ docker/ .dockerignore LICENSE NOTICE persona/ rules/ settings/ AGENTS.md README.md docs/quick-start.md docs/hosted.md hooks/hooks.json hooks/lib/is-program.mjs hooks/lib/owner-settings.mjs hooks/lib/owner-words hooks/lib/owner-words.mjs adapters/buzz/hooks/hosted-guard adapters/buzz/hooks/hosted-guard.mjs adapters/buzz/hooks/destructive-deny.py adapters/buzz/src/github-review.mjs adapters/buzz/src/owner-guard.mjs adapters/buzz/src/relay.mjs install/keyservice/setup install/lib/instance.sh install/lib/keyservice.sh install/pins.env install/service/"
  "evals          .claude-plugin/ .mcp.json hooks/ agents/ bin/ statusline/ adapters/buzz/ !adapters/buzz/test/ docker/ .dockerignore !docker/test !docker/gp/test/ !docker/folders/get-scripts.test.mjs install/ !install/test/ persona/agent.md persona/agent-workspace.md persona/buzz-rules.md persona/buzz-rules.source persona/core-memory.md persona/workspace-layout.md tools/attach/gp-attach tools/automode/watch tools/blackout/blackout.py tools/memory-size/memory-size rules/ settings/ skills/ evals/"
  "gates          *"
)
# The rows that a push to main calls whatever it changed: the evals, so that each merge is evaluated on main even when the pull
# request's own change did not call them (evals/ci/run runs one scenario on a push).
on_main=(evals)
# The paths that no test reads, on purpose (the gates still scan them):
#   docs/  the specs, read by people (except docs/quick-start.md and docs/hosted.md, read by tools/release/t/quickstart.sh)
untested=(docs/)

: "${GITHUB_OUTPUT:?GITHUB_OUTPUT is not set}"
summary=${GITHUB_STEP_SUMMARY:-/dev/null}
zero=0000000000000000000000000000000000000000
have() { [ -n "$1" ] && [ "$1" != "$zero" ] && git cat-file -e "$1^{commit}" 2>/dev/null; }
# A file name as it is shown in the log and the table: one line, and no | to break a table row.
shown() { local s=${1//$'\n'/ }; printf '%s' "${s//|/\\|}"; }
# Whether file $1 is under path $2: a folder (ending in /) as a prefix, a file exactly, and * every file.
under() {
  case $2 in
    '*') return 0 ;;
    */) [[ $1 == "$2"* ]] ;;
    *) [ "$1" = "$2" ] ;;
  esac
}
# Whether file $1 is named by the paths after it, the paths of one row: under one of them, and under none that starts with !.
# * is left out here: it calls a row on every run, it does not name a file.
named() {
  local file=$1 path hit=false
  shift
  for path in "$@"; do
    case $path in
      '*') ;;
      '!'*) if under "$file" "${path#!}"; then return 1; fi ;;
      *) if under "$file" "$path"; then hit=true; fi ;;
    esac
  done
  $hit
}

everything=""
range=()
case "${EVENT:-}" in
  pull_request)
    if have "${BASE:-}" && have "${HEAD:-}" && git merge-base "$BASE" "$HEAD" >/dev/null 2>&1; then
      range=("$BASE...$HEAD")
    else
      everything="the base or the head of the pull request is not in the history"
    fi ;;
  push | merge_group)
    if have "${BASE:-}" && have "${HEAD:-}"; then
      range=("$BASE" "$HEAD")
    else
      everything="the commit before the change is not in the history"
    fi ;;
  *) everything="run by hand (${EVENT:-no event})" ;;
esac

# The changed files, NUL-separated (-z), so that no name is quoted: without -z, git quotes a name with a non-ASCII character, a " or
# a \, and the quoted name would match no path. --no-renames lists a moved file at both its old and its new place.
files=()
kept=() # the changed files that are still there after the change (not deleted)
if [ ${#range[@]} -gt 0 ]; then
  list=$(mktemp)
  trap 'rm -f "$list"' EXIT
  git diff -z --no-renames --name-only "${range[@]}" >"$list"
  while IFS= read -r -d '' file; do files+=("$file"); done <"$list"
  git diff -z --no-renames --name-only --diff-filter=d "${range[@]}" >"$list"
  while IFS= read -r -d '' file; do kept+=("$file"); done <"$list"
fi

for file in "${files[@]}"; do
  if [[ $file == .github/* ]]; then
    everything="a file under .github/ changed ($(shown "$file"))"
    break
  fi
done

# A file that only the every-change row names, and that is not in `untested`, would never be tested: fail, and say which. Files
# under .github/ call everything, so they are always tested.
missing=()
for file in "${kept[@]}"; do
  [[ $file != .github/* ]] || continue
  known=false
  for row in "${rows[@]}"; do
    read -r -a fields <<<"$row"
    if named "$file" "${fields[@]:1}"; then known=true; fi
  done
  for path in "${untested[@]}"; do if under "$file" "$path"; then known=true; fi; done
  $known || missing+=("$file")
done
if [ ${#missing[@]} -gt 0 ]; then
  for file in "${missing[@]}"; do
    echo "::error::$(shown "$file") changed, but no test workflow reads it: add its path to the row of .github/tests-to-run.sh whose tests read it, or to the list of paths no test reads there, with the reason."
  done
  exit 1
fi

{
  echo "### Which tests apply"
  echo
  if [ -n "$everything" ]; then echo "All of them: $everything."; else echo "${#files[@]} files changed."; fi
  echo
  echo "| Tests | Run | Because of |"
  echo "| --- | --- | --- |"
} >>"$summary"
if [ -n "$everything" ]; then echo "All of them: $everything."; else echo "${#files[@]} files changed."; fi

names=()
out=""
for row in "${rows[@]}"; do
  read -r -a fields <<<"$row"
  name=${fields[0]}
  names+=("$name")
  run=false
  why=""
  if [ -n "$everything" ]; then
    run=true
    why=$everything
  elif [[ " ${fields[*]:1} " == *" * "* ]]; then
    run=true
    why="every run"
  else
    for file in "${files[@]}"; do
      if named "$file" "${fields[@]:1}"; then
        run=true
        why=$(shown "$file")
        break
      fi
    done
    if ! $run && [ "${EVENT:-}" = push ] && [[ " ${on_main[*]} " == *" $name "* ]]; then
      run=true
      why="a push to main runs it whatever changed"
    fi
  fi
  # An edit of the title or the description at the head's own green result (CARRY=1, from .github/carry-verdict.sh): the gates run and no
  # other test does, because tests.yml's all-tests copies that earlier verdict instead of asking the tests again.
  if [ "${CARRY:-}" = 1 ]; then
    if [ "$name" = gates ]; then run=true; why="an edit at the head's green result: the gates alone"; else run=false; why="an edit at the head's green result: its earlier verdict stands"; fi
  fi
  # A push to main whose tree has already passed the evals (EVALS_BORROWED, from .github/tree-skip.sh): the evals row alone is not called.
  if [ "${EVENT:-}" = push ] && [ "$name" = evals ] && [ -n "${EVALS_BORROWED:-}" ]; then
    run=false
    why="its tree already passed the evals: ${EVALS_BORROWED//$'\n'/ }"
  fi
  out+="$name=$run"$'\n'
  echo "| $name | $run | $why |" >>"$summary"
  echo "$name: $run${why:+ ($why)}"
done
out+="rows=${names[*]}"$'\n'
printf '%s' "$out" >>"$GITHUB_OUTPUT"
