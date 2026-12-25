#!/usr/bin/env bash
# run.sh: runs every install/test/*.test.sh, and shellcheck beside them where
# it is installed. Each test file runs under `env -i` with a system PATH, its own
# temporary HOME and TMPDIR and nothing else from the caller's environment,
# so no setting of the caller's (tokens included) can reach a test or a stub.
#
# The files run side by side, GP_TEST_JOBS at a time (default: the number of
# CPUs; 1 runs them one after another), the biggest first, and shellcheck
# beside them. Nothing is shared between files: each has its own HOME,
# TMPDIR and sandboxes under them. A line says when each file ends, and a
# file that fails prints its whole output then and there, so a run that is
# cut short (a hang, a time limit) still shows it. Every file's output is
# printed again whole, in name order, once all have ended, so the log reads
# as before, with each file's time in seconds beside its name.
#
# Usage: install/test/run.sh [name ...]   (e.g. run.sh menu boot)
set -u

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)"
ROOT="$(cd "$HERE/../.." && pwd -P)"
SYSPATH="/usr/bin:/bin:/usr/sbin:/sbin"
BASE="$(mktemp -d "${TMPDIR:-/tmp}/gp-run.XXXXXX")"
trap 'rm -rf "$BASE"' EXIT

if [ $# -gt 0 ]; then
    FILES=""
    for n in "$@"; do FILES="$FILES $HERE/$n.test.sh"; done
else
    FILES="$(echo "$HERE"/*.test.sh)"
fi
# Each name once: two runs of one file would share its folders and its log.
# shellcheck disable=SC2086 # FILES is a list of paths with no spaces, as above
FILES="$(printf '%s\n' $FILES | sort -u | tr '\n' ' ')"

# The CPUs this machine has, or fewer where a container's CPU quota (cgroup
# v2's cpu.max) allows fewer.
cpus() {
    local n q p
    n="$(getconf _NPROCESSORS_ONLN 2>/dev/null || echo 1)"
    if read -r q p 2>/dev/null </sys/fs/cgroup/cpu.max && [ "$q" != max ] && [ "${p:-0}" -gt 0 ] 2>/dev/null; then
        q=$(( (q + p - 1) / p ))
        [ "$q" -ge "$n" ] || n=$q
    fi
    echo "$n"
}
JOBS="${GP_TEST_JOBS:-$(cpus)}"
case "$JOBS" in ''|*[!0-9]*|0) JOBS=1 ;; esac

# The lint runs beside the tests: it reads the tree and writes nothing.
lint() {
    # The entry points, with -x following what each one sources; then the
    # sourced files on their own, where a variable set in one file and used
    # in another (SC2034, SC2153) is expected.
    cd "$ROOT" && shellcheck -x -P SCRIPTDIR install/boot.sh install/install install/install-claude-code.sh \
            install/layout/move install/layout/worktree-hook install/service/start \
            hooks/time-stamp hooks/auto-pull hooks/chrome-guard hooks/sync-mains hooks/automode-drift hooks/session-id hooks/turn-state hooks/turn-failed hooks/load-proof hooks/glossary-warn hooks/guards \
            adapters/buzz/hooks/reply-guard adapters/buzz/hooks/unattended-deny adapters/buzz/hooks/outbox-attach tools/attach/gp-attach bin/gp-attach tools/ruleset/ruleset \
            tools/automode/watch install/automode-guard/guard install/automode-guard/setup install/keyservice/setup \
            install/memory-backup/backup install/memory-backup/setup hooks/memory-backup \
            statusline/statusline.sh statusline/wire \
            install/test/*.test.sh install/test/run.sh install/test/live/*.sh install/test/fixtures/stubs/* install/test/fixtures/*.sh \
        && shellcheck -s bash -e SC2034,SC2153 install/lib/*.sh install/test/lib.sh
}
LINT_PID=""
if command -v shellcheck >/dev/null 2>&1; then
    lint >"$BASE/shellcheck.log" 2>&1 &
    LINT_PID=$!
fi

# One test file: $1 the file, $2 BASE, $3 the system PATH. Its exit status
# goes to BASE/<name>.rc; a file with no .rc did not finish.
# shellcheck disable=SC2016 # expanded by the bash -c below, not here
ONE='name="$(basename "$1" .test.sh)"
mkdir -p "$2/$name/home" "$2/$name/tmp"
s=$(date +%s)
env -i PATH="$3" HOME="$2/$name/home" TMPDIR="$2/$name/tmp" LANG=C LC_ALL=C \
    bash "$1" >"$2/$name.log" 2>&1
rc=$?
secs=$(( $(date +%s) - s ))
echo "$rc" >"$2/$name.rc"
echo "$secs" >"$2/$name.secs"
echo "-- $name ended: exit $rc, ${secs}s"
if [ "$rc" -ne 0 ]; then
    until mkdir "$2/.printing" 2>/dev/null; do sleep 1; done
    echo "== $name failed (exit $rc), its output:"
    cat "$2/$name.log"
    echo "== end of $name"
    rmdir "$2/.printing"
fi'

# shellcheck disable=SC2086 # FILES is a list of paths with no spaces, as above
echo "== $(echo $FILES | wc -w | tr -d ' ') test files, $JOBS at a time ($(cpus) CPUs here)"
# The biggest files first, so the longest ones do not start last.
# shellcheck disable=SC2086,SC2011 # FILES is a list of paths with no spaces, as above
# xargs stops starting files when one cannot be run at all (exit 125 and up);
# the files that never ran have no .rc, so they count as not finished below.
ls -S $FILES | xargs -P "$JOBS" -I{} bash -c "$ONE" sh {} "$BASE" "$SYSPATH" \
    || { rc=$?; [ "$rc" -lt 125 ] || echo "xargs stopped early (exit $rc): the files it did not start count as not finished"; }

total_fail=0
summary=""
for t in $FILES; do
    name="$(basename "$t" .test.sh)"
    echo "== $name ($(cat "$BASE/$name.secs" 2>/dev/null || echo '?')s)"
    cat "$BASE/$name.log" 2>/dev/null
    rc="$(cat "$BASE/$name.rc" 2>/dev/null || echo none)"
    line="$(tail -n 1 "$BASE/$name.log" 2>/dev/null)"
    case "$line" in
        *" passed, "*" failed") ;;
        *) line="did not finish (exit $rc)" ;;
    esac
    summary="$summary
  $name: $line"
    [ "$rc" = 0 ] || total_fail=$((total_fail + 1))
    echo
done

echo "== shellcheck"
if [ -n "$LINT_PID" ]; then
    if wait "$LINT_PID"; then
        cat "$BASE/shellcheck.log"
        echo "shellcheck: clean"
        summary="$summary
  shellcheck: clean"
    else
        cat "$BASE/shellcheck.log"
        summary="$summary
  shellcheck: FAILED"
        total_fail=$((total_fail + 1))
    fi
else
    echo "shellcheck: not installed here, skipped"
    summary="$summary
  shellcheck: skipped (not installed)"
fi

echo
echo "== results$summary"
[ "$total_fail" -eq 0 ]
