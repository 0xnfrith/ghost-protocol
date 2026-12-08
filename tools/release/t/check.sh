#!/usr/bin/env bash
# The tests of tools/release/ci/check, the release check, with a stand-in docker, gh and get.sh (no network, no relay, no secret):
# both ways (with the Claude token and without), every reason the check fails, and that the token is never printed, never in a
# command line and never in another program's environment: it goes to `gp claude token` on stdin, and only there.
# The stand-ins hold literal $ (SC2016).
# shellcheck disable=SC2016
set -u
ROOT=$(cd "$(dirname "${BASH_SOURCE[0]}")/../../.." && pwd)
CHECK=$ROOT/tools/release/ci/check
T=$(mktemp -d)
trap 'rm -rf "$T"' EXIT
pass=0
fail=0
ok() { pass=$((pass + 1)); echo "ok    $1"; }
bad() { fail=$((fail + 1)); echo "FAIL  $1"; }
check_eq() { if [ "$2" = "$3" ]; then ok "$1"; else bad "$1"; printf '      got:  %s\n      want: %s\n' "${2//$'\n'/ | }" "${3//$'\n'/ | }"; fi; }
check_has() { if grep -qF -e "$2" <<<"$3"; then ok "$1"; else bad "$1"; printf '      wanted: %s\n      in:     %s\n' "$2" "${3//$'\n'/ | }"; fi; }
check_not() { if grep -qF -e "$2" <<<"$3"; then bad "$1"; printf '      did not want: %s\n' "$2"; else ok "$1"; fi; }
for tool in jq openssl; do command -v "$tool" >/dev/null || { echo "SKIP  $tool is not installed"; exit 0; }; done

# Digests and keys are made here, at run time: no 64-hex run is in the tree.
hex() { printf "$1%.0s" $(seq 64); }
DIGEST=sha256:$(hex d)
OTHER=sha256:$(hex e)
AGENT=$(hex a)
img() { printf 'example.org/%s@sha256:%s' "$1" "$(hex c)"; }
export GP_CHECK_RELAY_IMAGE GP_CHECK_POSTGRES_IMAGE GP_CHECK_REDIS_IMAGE GP_CHECK_MINIO_IMAGE
GP_CHECK_RELAY_IMAGE=$(img relay) GP_CHECK_POSTGRES_IMAGE=$(img postgres) GP_CHECK_REDIS_IMAGE=$(img redis) GP_CHECK_MINIO_IMAGE=$(img minio)
# The token the tests give the check, made here: what must never come out.
TOKEN="test-token-$(printf 'q%.0s' $(seq 40))"

S=$T/state
mkdir -p "$T/bin" "$S"
# A stand-in docker. Every call: its arguments to $S/calls, its environment to $S/envs, its stdin (for exec -i) to $S/stdin.
# The agent's answers come from files in $S: status (one JSON per line, one per look, the last one kept), inspect (the same,
# {running, restarts}), image_id, repo_digests, attest, authtag, claude (the exit code of gp claude token).
cat >"$T/bin/docker" <<'STUB'
#!/usr/bin/env bash
S=$CHECK_STATE
printf '%s\n' "$*" >>"$S/calls"
env >>"$S/envs"
next() { # next <file>: its first line, and drops it unless it is the last
  local f=$S/$1
  head -n 1 "$f"
  if [ "$(wc -l <"$f")" -gt 1 ]; then tail -n +2 "$f" >"$f.n" && mv "$f.n" "$f"; fi
}
case "$1 $2" in
  "compose version") exit 0 ;;
  "compose -p") exit 0 ;;
  "network connect") exit 0 ;;
  "rm -f" | "volume rm") exit 0 ;;
  "container inspect") exit 0 ;;
esac
case "$*" in
  "run --rm --network "*" curl "*) exit 0 ;;
  "run --rm "*" gp slug "*) echo "GP_SLUG=release-check"; exit 0 ;;
  "inspect gp-release-check --format {{.Image}}") cat "$S/image_id"; exit 0 ;;
  "inspect gp-release-check")
    i=$(next inspect)
    jq -c --arg img "$(cat "$S/image_id")" '[{State: {Running: .running}, RestartCount: .restarts, Image: $img}]' <<<"$i"
    exit 0 ;;
  "image inspect "*) cat "$S/repo_digests"; exit 0 ;;
  "exec -i gp-release-check gp attest "*) cat >/dev/null; cat "$S/attest"; exit 0 ;;
  "exec -i gp-release-check gp auth-tag set") cat >/dev/null; cat "$S/authtag"; exit 0 ;;
  "exec -i gp-release-check gp claude token")
    cat >>"$S/stdin"
    rc=$(cat "$S/claude")
    [ "$rc" = 0 ] && echo "GP_CLAUDE=active" || { echo "GP_ERROR=token-refused"; echo "a line that is not the error's name"; }
    exit "$rc" ;;
  "exec gp-release-check gp status --json") next status; exit 0 ;;
esac
echo "stand-in docker: no answer for: $*" >&2
exit 1
STUB
# A stand-in gh: the release of v1.2.3 with a get.sh, read through the API.
cat >"$T/bin/gh" <<'STUB'
#!/usr/bin/env bash
S=$CHECK_STATE
printf 'gh %s\n' "$*" >>"$S/calls"
env >>"$S/envs.gh"
case "$*" in
  "api repos/acme/widget/releases/tags/v1.2.3") echo '{"assets":[{"id":7,"name":"get.sh"},{"id":8,"name":"SHA256SUMS"}]}' ;;
  "api -H Accept: application/octet-stream repos/acme/widget/releases/assets/7") cat "$S/get.sh" ;;
  *) exit 1 ;;
esac
STUB
chmod +x "$T/bin/docker" "$T/bin/gh"
export PATH="$T/bin:$PATH" CHECK_STATE=$S

# A stand-in get.sh: it pins the image, keeps its environment, and prints the agent's key as the real one does.
getsh() { # getsh <pinned reference>...
  {
    echo '#!/bin/sh'
    for p in "$@"; do echo "# IMAGE=\"\${GP_IMAGE:-$p}\""; done
    echo 'env >>"$CHECK_STATE/envs"'
    echo 'echo "$*" >>"$CHECK_STATE/getsh-args"'
    echo "echo GP_AGENT_PUBKEY=$AGENT"
  } >"$S/get.sh"
}
RUNNING='{"state":"running","relay":"connected","claude":"active","error":null,"version":"1.2.3"}'
NEEDS='{"state":"needs-claude","relay":"connected","claude":"not-active","error":null,"version":"1.2.3"}'
UP='{"running":true,"restarts":0}'
# world: an agent that comes up clean, for the arm with the token ($RUNNING) unless a status is given.
world() {
  rm -rf "$S"; mkdir -p "$S"
  getsh "example.org/acme/widget:1.2.3@$DIGEST"
  printf '%s\n' "${1:-$RUNNING}" >"$S/status"
  echo "$UP" >"$S/inspect"
  echo "$OTHER" >"$S/image_id"
  echo "[\"example.org/acme/widget@$DIGEST\"]" >"$S/repo_digests"
  printf 'GP_AUTH_TAG=["delegation","x","y","z"]\nGP_RELAY_OWNER=connected\n' >"$S/attest"
  echo "GP_AUTH_TAG=accepted" >"$S/authtag"
  echo 0 >"$S/claude"
  : >"$S/calls"; : >"$S/envs"; : >"$S/envs.gh"; : >"$S/stdin"
}
# run [token]: runs the check (GITHUB_ACTIONS is the test's own, ON_GITHUB, whatever runner the test runs on) with the token (none: the arm without it); sets rc, out, rec (the record), sum (the summary).
run() {
  rm -f "$T/rec.json" "$T/summary.md"
  out=$(cd "$T" && GP_RELEASE_TAG=${TAG:-v1.2.3} GITHUB_REPOSITORY=acme/widget GP_CHECK_GET_SH=${GET-$S/get.sh} \
    GP_RELEASE_CHECK_CLAUDE_TOKEN=${1:-} GP_CHECK_MINUTES=${MINUTES:-0} GP_CHECK_SETTLE_SECONDS=${SETTLE:-0} GP_CHECK_EVERY=0 \
    GP_CHECK_OUT=$T/rec.json GITHUB_STEP_SUMMARY=$T/summary.md TMPDIR=$T/tmp GITHUB_ACTIONS=${ON_GITHUB:-} "$CHECK" 2>&1)
  rc=$?
  rec=$(cat "$T/rec.json" 2>/dev/null || echo '{}')
  sum=$(cat "$T/summary.md" 2>/dev/null || true)
}
mkdir -p "$T/tmp"

# 1. With the token: clean.
world
run "$TOKEN"
check_eq "with the token, clean: exit 0" "$rc" "0"
check_eq "with the token: the record" "$(jq -c '{record, tag, version, arm, result, reason, restarts, watched_seconds}' <<<"$rec")" \
  '{"record":"gp-release-check/1","tag":"v1.2.3","version":"1.2.3","arm":"full","result":"clean","reason":null,"restarts":0,"watched_seconds":0}'
check_eq "with the token: the last status in the record" "$(jq -c .status <<<"$rec")" '{"state":"running","relay":"connected","claude":"active","error":null,"version":"1.2.3"}'
check_eq "with the token: the image in the record" "$(jq -c .image <<<"$rec")" "{\"pinned\":\"example.org/acme/widget:1.2.3@$DIGEST\",\"id\":\"$OTHER\",\"repo_digests\":[\"example.org/acme/widget@$DIGEST\"]}"
check_eq "a run outside GitHub says so in the record" "$(jq -r .runner <<<"$rec")" "local"
world
ON_GITHUB=true run "$TOKEN"
check_eq "a run on GitHub's runner says so in the record" "$(jq -r .runner <<<"$rec")" "github"
check_has "with the token: the summary" "- Result: clean" "$sum"
check_not "with the token: no line that Claude was not checked" "not checked" "$sum"
check_eq "the token reaches gp claude token on stdin, as it is" "$(cat "$S/stdin")" "$TOKEN"
check_has "with the token: says it signed in" "the agent is signed in to Claude" "$out"
calls=$(cat "$S/calls")
check_has "the relay is started from its compose file" "compose -p gp-release-check -f $ROOT/tools/release/check/relay.yml up -d" "$calls"
check_has "the agent joins the relay's network" "network connect gp-release-check_net gp-release-check" "$calls"
check_has "the owner attests the agent on the relay" "exec -i gp-release-check gp attest $AGENT --relay ws://relay:3000" "$calls"
check_has "the agent takes the attestation" "exec -i gp-release-check gp auth-tag set" "$calls"
check_eq "get.sh is run as a person runs it" "$(cat "$S/getsh-args")" "--name release check --relay ws://relay:3000 --owner $(sed -n 's/.*--owner \([0-9a-f]*\).*/\1/p' "$S/getsh-args") --updater no --no-folders --yes"
check_eq "the owner is a 64-hex key made for the run" "$(sed -n 's/.*--owner \([0-9a-f]*\) .*/\1/p' "$S/getsh-args" | grep -cE '^[0-9a-f]{64}$')" "1"
check_has "cleaned up: the container" "rm -f gp-release-check" "$calls"
check_has "cleaned up: its volume" "volume rm -f gp-release-check-data" "$calls"
check_has "cleaned up: the relay and its volumes" "compose -p gp-release-check -f $ROOT/tools/release/check/relay.yml down -v --remove-orphans" "$calls"
check_eq "cleaned up: the work folder, with its keys" "$(find "$T/tmp" -mindepth 1 | wc -l | tr -d ' ')" "0"

# 2. The token is never shown, never in a command line, never in another program's environment.
check_not "the token: not in the output" "$TOKEN" "$out"
check_not "the token: not in the record" "$TOKEN" "$rec"
check_not "the token: not in the summary" "$TOKEN" "$sum"
check_not "the token: not in any command line" "$TOKEN" "$calls$(cat "$S/getsh-args")"
check_not "the token: not in docker's, gh's or get.sh's environment" "$TOKEN" "$(cat "$S/envs" "$S/envs.gh")"
check_not "the secret's name: not in any other program's environment" "GP_RELEASE_CHECK_CLAUDE_TOKEN=" "$(cat "$S/envs" "$S/envs.gh")"
world
echo 1 >"$S/claude"
run "$TOKEN"
check_eq "gp claude token refuses the token: exit 1" "$rc" "1"
check_has "gp claude token refuses: says so, with the error's name" "gp claude token refused the secret GP_RELEASE_CHECK_CLAUDE_TOKEN (GP_ERROR=token-refused)" "$out"
check_not "gp claude token refuses: the rest of what it printed is not shown" "a line that is not the error's name" "$out"
check_not "gp claude token refuses: the token is not shown" "$TOKEN" "$out"
check_eq "gp claude token refuses: no record" "$rec" "{}"
world
echo 1 >"$S/claude"
out=$(cd "$T" && GP_RELEASE_TAG=v1.2.3 GP_CHECK_GET_SH=$S/get.sh GP_RELEASE_CHECK_CLAUDE_TOKEN=$TOKEN GP_CHECK_SETTLE_SECONDS=0 \
  GP_CHECK_EVERY=0 GP_CHECK_MINUTES=0 GP_CHECK_OUT=$T/rec.json TMPDIR=$T/tmp bash -x "$CHECK" 2>&1)
check_not "the token: not in a trace of the run (bash -x)" "$TOKEN" "$out"

# 3. Without the token: what can be held without Claude, and a line that says what was not.
world "$NEEDS"
run
check_eq "without the token, clean: exit 0" "$rc" "0"
check_eq "without the token: the arm" "$(jq -r .arm <<<"$rec")" "no-claude"
check_eq "without the token: the last status" "$(jq -c .status <<<"$rec")" '{"state":"needs-claude","relay":"connected","claude":"not-active","error":null,"version":"1.2.3"}'
check_has "without the token: the summary's one line" "Claude and the channel were not checked: the repository has no GP_RELEASE_CHECK_CLAUDE_TOKEN secret" "$sum"
check_eq "without the token: gp claude token is never run" "$(grep -c 'claude token' "$S/calls")" "0"
world "$RUNNING"
run
check_eq "without the token, the agent somehow running: not what this arm holds, exit 1" "$rc" "1"
world "$NEEDS"
run "$TOKEN"
check_eq "with the token, the agent waiting for Claude: exit 1" "$rc" "1"
check_has "with the token, the agent waiting for Claude: says why" "it did not settle within 0 seconds: running true, restarts 0, state needs-claude, relay connected, claude not-active" "$out"
check_eq "a failed check: the record says not clean" "$(jq -r .result <<<"$rec")" "not clean"
check_has "a failed check: the release stays a pre-release" "v1.2.3 stays a pre-release" "$out"
check_has "a failed check: an error for the run" "::error title=Release check::" "$out"
check_has "a failed check: the summary has the reason" "- Result: not clean (it did not settle" "$sum"

# 4. Every way the agent is not clean.
bad_status() { # name arm status inspect wanted [minutes]
  world "$3"
  [ -z "$4" ] || printf '%s\n' "$4" >"$S/inspect"
  local tok=""
  [ "$2" = full ] && tok=$TOKEN
  MINUTES=${6:-0} run "$tok"
  check_eq "$1: exit 1" "$rc" "1"
  check_has "$1: says why" "$5" "$out"
  check_eq "$1: the record says not clean" "$(jq -r .result <<<"$rec")" "not clean"
}
bad_status "the relay refused the agent" full '{"state":"running","relay":"refused-not-member","claude":"active","error":null}' "" "relay refused-not-member"
bad_status "with the token: running, but Claude not active" full '{"state":"running","relay":"connected","claude":"not-active","error":null}' "" "claude not-active"
bad_status "an error" full '{"state":"running","relay":"connected","claude":"active","error":"relay-refused"}' "" "error relay-refused"
bad_status "without the token: an error" no-claude '{"state":"needs-claude","relay":"connected","claude":"not-active","error":"relay-refused"}' "" "error relay-refused"
bad_status "without the token: the relay unreachable" no-claude '{"state":"needs-claude","relay":"unreachable","claude":"not-active","error":null}' "" "relay unreachable"
bad_status "no answer from gp status" full 'not json' "" "state ?, relay ?"
bad_status "the container stopped before it settled" full '{"state":"connecting","relay":"connecting"}' '{"running":false,"restarts":0}' "before it settled: running false"
bad_status "started again before it settled" full '{"state":"connecting","relay":"connecting"}' '{"running":true,"restarts":1}' "before it settled: running true, restarts 1"
# During the watch: clean at first, then not; the watch stops at once (no minute waited out).
bad_status "started again during the watch" full "$RUNNING" "$UP"$'\n''{"running":true,"restarts":1}' "after it settled: running true, restarts 1" 1
bad_status "stopped during the watch" full "$RUNNING" "$UP"$'\n''{"running":false,"restarts":0}' "after it settled: running false" 1
bad_status "without the token: started again during the watch" no-claude "$NEEDS" "$UP"$'\n''{"running":true,"restarts":1}' "after it settled: running true, restarts 1" 1
bad_status "without the token: stopped during the watch" no-claude "$NEEDS" "$UP"$'\n''{"running":false,"restarts":0}' "after it settled: running false" 1
bad_status "the relay lost during the watch" full "$RUNNING"$'\n''{"state":"running","relay":"reconnecting","claude":"active","error":null}' "" "after it settled: running true, restarts 0, state running, relay reconnecting" 1
bad_status "Claude lost during the watch" full "$RUNNING"$'\n''{"state":"needs-claude","relay":"connected","claude":"not-active","error":null}' "" "after it settled: running true, restarts 0, state needs-claude" 1
# Settling takes a few looks: fine.
world '{"state":"starting","relay":"connecting","claude":"active","error":null}'
echo "$RUNNING" >>"$S/status"
SETTLE=60 run "$TOKEN"
check_eq "settles after a look that is not yet clean: exit 0" "$rc" "0"
check_eq "settles after a look: both looks in the record" "$(jq '.samples | length' <<<"$rec")" "2"

# 5. The image: the one get.sh pins, by its registry digest or its id; anything else fails.
world
echo '["example.org/acme/widget@'"$OTHER"'"]' >"$S/repo_digests"
run "$TOKEN"
check_eq "another image ran: exit 1" "$rc" "1"
check_has "another image ran: says so" "the container's image is not the one get.sh pins ($DIGEST)" "$out"
check_eq "another image ran: not clean" "$(jq -r .result <<<"$rec")" "not clean"
world
echo '[]' >"$S/repo_digests"
echo "$DIGEST" >"$S/image_id"
run "$TOKEN"
check_eq "the image found by its id alone (the containerd store): exit 0" "$rc" "0"
world
echo '[]' >"$S/repo_digests"
run "$TOKEN"
check_eq "no registry digest and another id: exit 1" "$rc" "1"

# 6. The release's get.sh: read through the API; one image, of this version.
world
GH_TOKEN=gh-run-token GET="" run "$TOKEN"
check_eq "get.sh read from the release through the API: exit 0" "$rc" "0"
check_has "the run's token reaches gh" "GH_TOKEN=gh-run-token" "$(cat "$S/envs.gh")"
check_not "the run's token: not in docker's or get.sh's environment" "gh-run-token" "$(cat "$S/envs")"
check_has "get.sh read from the release: the asset's bytes" "gh api -H Accept: application/octet-stream repos/acme/widget/releases/assets/7" "$(cat "$S/calls")"
world
getsh "example.org/acme/widget:1.2.4@$DIGEST"
run "$TOKEN"
check_eq "get.sh pins another version: exit 1" "$rc" "1"
check_has "get.sh pins another version: says so" "not version 1.2.3" "$out"
world
getsh "example.org/acme/widget:1.2.3@$DIGEST" "example.org/acme/widget:1.2.3@$OTHER"
run "$TOKEN"
check_eq "get.sh pins two images: exit 1" "$rc" "1"
world
getsh "example.org/acme/widget:1.2.3"
run "$TOKEN"
check_eq "get.sh pins no digest: exit 1" "$rc" "1"
check_has "get.sh pins no digest: says so" "does not pin one image" "$out"
check_eq "get.sh is refused before the relay starts" "$(grep -c 'compose -p .* up' "$S/calls")" "0"

# 7. The relay's attestation steps.
world
printf 'GP_RELAY_OWNER=refused\n' >"$S/attest"
run "$TOKEN"
check_eq "the relay refuses the owner's login: exit 1" "$rc" "1"
check_has "the relay refuses the owner's login: says so" "the relay did not admit the owner's own login (GP_RELAY_OWNER=refused)" "$out"
world
echo "GP_AUTH_TAG=refused" >"$S/authtag"
run "$TOKEN"
check_eq "the agent does not take the attestation: exit 1" "$rc" "1"
check_has "the agent does not take the attestation: says so" "the agent did not take its owner's attestation" "$out"
check_has "a failure after the install still cleans up the container" "rm -f gp-release-check" "$(cat "$S/calls")"

# 8. The inputs.
world
TAG=1.2.3 run "$TOKEN"
check_eq "a tag without the v: exit 1" "$rc" "1"
for v in GP_CHECK_RELAY_IMAGE GP_CHECK_POSTGRES_IMAGE GP_CHECK_REDIS_IMAGE GP_CHECK_MINIO_IMAGE; do
  world
  saved=${!v}
  printf -v "$v" '%s' "example.org/thing:latest"
  run "$TOKEN"
  check_eq "$v not by digest: exit 1" "$rc" "1"
  check_has "$v not by digest: says so" "$v is not an image by its digest" "$out"
  printf -v "$v" '%s' "$saved"
done
world
MINUTES=ten run "$TOKEN"
check_eq "minutes that are not a number: exit 1" "$rc" "1"
check_eq "a refused input starts nothing" "$(grep -c compose "$S/calls")" "0"

echo "$pass passed, $fail failed"
[ "$fail" -eq 0 ]
