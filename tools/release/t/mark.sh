#!/usr/bin/env bash
# The tests of tools/release/mark, with a stand-in gh (no network, no secret): a dry run changes nothing; a withdrawal marks the
# release and moves "latest" back to the highest full release; a promotion needs the record of one of our agents running the
# release cleanly, and makes the highest one the latest; nothing is deleted.
set -u
ROOT=$(cd "$(dirname "${BASH_SOURCE[0]}")/../../.." && pwd)
MARK=$ROOT/tools/release/mark
T=$(mktemp -d)
trap 'rm -rf "$T"' EXIT
pass=0
fail=0
check_eq() { if [ "$2" = "$3" ]; then pass=$((pass + 1)); echo "ok    $1"; else fail=$((fail + 1)); echo "FAIL  $1"; printf '      got:  %s\n      want: %s\n' "${2//$'\n'/ | }" "${3//$'\n'/ | }"; fi; }
check_has() { if grep -qF -e "$2" <<<"$3"; then pass=$((pass + 1)); echo "ok    $1"; else fail=$((fail + 1)); echo "FAIL  $1"; printf '      wanted: %s\n      in:     %s\n' "$2" "${3//$'\n'/ | }"; fi; }
command -v jq >/dev/null || { echo "SKIP  jq is not installed"; exit 0; }

# The stand-in gh: `release view <tag> --json ...` and `release list --json ...` answer from $RELEASES (a JSON array of
# {tagName, isPrerelease, isDraft, body}); `release edit` is logged to $CALLS, with the notes file's text.
mkdir "$T/bin"
cat >"$T/bin/gh" <<'STUB'
#!/usr/bin/env bash
case "$1 $2" in
  "release view") jq -e --arg t "$3" '.[] | select(.tagName == $t)' "$RELEASES" || exit 1 ;;
  "release list") cat "$RELEASES" ;;
  # get.sh is read through the API: the release with its assets (from $ASSETS, else get.sh as id 7 when $GETSH exists; none
  # when $API_DOWN is set), then the asset's bytes. Every read is logged to $READS.
  "api repos/acme/widget/releases/tags/"*)
    echo "gh $*" >>"$READS"
    [ $# = 2 ] && [ -z "${API_DOWN:-}" ] || exit 1
    a='[{"id":8,"name":"SHA256SUMS"}]'
    [ ! -f "$GETSH" ] || a='[{"id":7,"name":"get.sh"},{"id":8,"name":"SHA256SUMS"}]'
    [ -z "${ASSETS:-}" ] || a=$ASSETS
    echo "{\"tag_name\":\"${2##*/}\",\"assets\":$a}" ;;
  "api -H")
    echo "gh $*" >>"$READS"
    [ "$3 $4" = "Accept: application/octet-stream repos/acme/widget/releases/assets/7" ] && [ -f "$GETSH" ] && cat "$GETSH" || exit 1 ;;
  "release download") exit 1 ;; # the download does not work through GH_HOST: mark must not need it
  "release edit")
    echo "gh $*" >>"$CALLS"
    prev=""
    for a in "$@"; do
      if [ "$prev" = --notes-file ]; then echo "notes: $(tr '\n' '|' <"$a")" >>"$CALLS"; fi
      prev=$a
    done ;;
  *) echo "stub gh: unexpected $*" >&2; exit 1 ;;
esac
STUB
chmod +x "$T/bin/gh"
export PATH="$T/bin:$PATH" RELEASES=$T/releases.json CALLS=$T/calls GETSH=$T/get.sh READS=$T/reads

# releases <tag:pre|full[:body]>...
releases() {
  local items=() a tag kind body
  for a in "$@"; do
    IFS=: read -r tag kind body <<<"$a"
    items+=("{\"tagName\":\"$tag\",\"isPrerelease\":$([ "$kind" = pre ] && echo true || echo false),\"isDraft\":false,\"body\":\"${body:-notes}\"}")
  done
  printf '[%s]\n' "$(IFS=,; echo "${items[*]}")" >"$RELEASES"
  : >"$CALLS"
}
run() { out=$("$MARK" "$@" --repo acme/widget 2>&1); rc=$?; calls=$(cat "$CALLS"); }

# Withdraw: the newest is bad; the one before it becomes the latest.
releases v1.0.0:full v1.1.0:full v1.2.0:full
run withdraw v1.2.0 --reason "the agent does not start"
check_eq "a dry run: exit 0" "$rc" "0"
check_has "a dry run: says what it would do" "would: make v1.1.0 the latest release" "$out"
check_eq "a dry run: changes nothing" "$calls" ""
run withdraw v1.2.0 --reason "the agent does not start" --apply
check_eq "withdraw: exit 0" "$rc" "0"
check_has "withdraw: the release is marked as a pre-release, not the latest" "gh release edit v1.2.0 --repo acme/widget --prerelease --latest=false --notes-file" "$calls"
check_has "withdraw: the notes lead with the reason" "notes: WITHDRAWN: the agent does not start||notes|" "$calls"
check_has "withdraw: the one before is the latest" "gh release edit v1.1.0 --repo acme/widget --latest" "$calls"
check_eq "withdraw: nothing is deleted" "$(grep -c -E 'delete|rm|--force|push' <<<"$calls" || true)" "0"

# Withdraw an old one: the latest is still the highest full release.
releases v1.0.0:full v1.1.0:full
run withdraw v1.0.0 --reason "old" --apply
check_has "withdraw an old one: the highest stays the latest" "gh release edit v1.1.0 --repo acme/widget --latest" "$calls"

# A pre-release and a withdrawn one are not candidates for the latest.
releases v1.0.0:full v1.1.0:pre v1.2.0:full
run withdraw v1.2.0 --reason "bad" --apply
check_has "a pre-release is skipped: v1.0.0 is the latest" "gh release edit v1.0.0 --repo acme/widget --latest" "$calls"

# Withdraw twice: the reason is replaced, not stacked.
releases v1.0.0:full "v1.1.0:pre:WITHDRAWN: first\n\nnotes"
run withdraw v1.1.0 --reason "second" --apply
check_has "withdraw again: one reason line, the new one" "notes: WITHDRAWN: second||notes|" "$calls"

# Nothing to go back to.
releases v1.0.0:pre
run withdraw v1.0.0 --reason "bad"
check_has "no other full release: said so" "there is no other full release" "$out"

# Promote: only with the record of the release check running the release cleanly (tools/release/ci/check's).
DIGEST=sha256:$(printf 'd%.0s' $(seq 64))
OTHER=sha256:$(printf 'e%.0s' $(seq 64))
PINNED="ghcr.io/acme/widget:1.1.0@$DIGEST"
getsh() { printf '#!/bin/sh\nIMAGE="${GP_IMAGE:-ghcr.io/acme/widget:%s@%s}"\n' "$1" "${2:-$DIGEST}" >"$GETSH"; }
# rec <full|no-claude> [jq filter]: a clean record of the check of v1.1.0, watched 12 minutes, changed by the filter.
rec() {
  local base
  base='{"record":"gp-release-check/1","tag":"v1.1.0","version":"1.1.0","arm":"full","runner":"github","image":{"pinned":"'$PINNED'","id":"sha256:'$(printf 'f%.0s' $(seq 64))'","repo_digests":["ghcr.io/acme/widget@'$DIGEST'"]},"started_at":"2026-11-19T12:00:00Z","ended_at":"2026-11-19T12:14:00Z","watched_seconds":720,"minutes":10,"restarts":0,"status":{"state":"running","relay":"connected","claude":"active","error":null,"version":"1.1.0"},"result":"clean","reason":null,"samples":[]}'
  [ "$1" = full ] || base=$(jq -c '.arm = "no-claude" | .status.state = "needs-claude" | .status.claude = "not-active"' <<<"$base")
  jq "${2:-.}" <<<"$base" >"$T/rec.json"
}
PRE="GHOST Protocol v1.1.0. A pre-release until the release check has run it cleanly.\n\n## The image"
TODAY=$(date -u +%Y-%m-%d)
getsh 1.1.0

releases v1.0.0:full "v1.1.0:pre:$PRE"
rec full
run promote v1.1.0
check_eq "promote without a record: refused" "$rc" "2"
check_has "promote without a record: says why" "promote needs --check <record>" "$out"
check_eq "promote without a record: nothing changed" "$calls" ""
run promote v1.1.0 --apply
check_eq "promote --apply without a record: refused" "$rc" "2"
check_eq "promote --apply without a record: nothing changed" "$calls" ""
run promote v1.1.0 --ran "$T/rec.json" --apply
check_eq "the old --ran is gone: refused" "$rc" "2"
check_eq "the old --ran is gone: nothing changed" "$calls" ""
run promote v1.1.0 --check "$T/rec.json"
check_eq "promote, dry run, a clean record: exit 0" "$rc" "0"
check_has "promote, dry run: the record ran cleanly" "ran cleanly: 1.1.0, watched 12 minutes, no restarts" "$out"
check_has "promote, dry run: says it would make it the latest" "would: clear the pre-release mark of v1.1.0, and make it the latest release" "$out"
check_eq "promote, dry run: changes nothing" "$calls" ""
run promote v1.1.0 --check "$T/rec.json" --apply
check_eq "promote: exit 0" "$rc" "0"
check_has "promote: clears the mark and sets the latest" "gh release edit v1.1.0 --repo acme/widget --prerelease=false --latest --notes-file" "$calls"
check_has "promote: the notes say when, in place of the pre-release line" "notes: GHOST Protocol v1.1.0. Promoted on $TODAY, after the release check had run it cleanly on GitHub's runner for 12 minutes.||## The image|" "$calls"
check_has "promote: says the image's version tag comes next" "the release workflow now adds the image's version tag" "$out"
# The check without Claude: promoted, and the line says what was not checked.
releases v1.0.0:full "v1.1.0:pre:$PRE"
rec no-claude
run promote v1.1.0 --check "$T/rec.json" --apply
check_eq "promote, a check without Claude: exit 0" "$rc" "0"
check_has "promote, a check without Claude: the line says so" "notes: GHOST Protocol v1.1.0. Promoted on $TODAY, after the release check had run it cleanly on GitHub's runner for 12 minutes; Claude and the channel were not checked.||## The image|" "$calls"
check_has "promote, a check without Claude: the dry part says so too" "no restarts; Claude and the channel were not checked" "$out"
# A release made before the check, with the pre-release line of then: that line is replaced too.
releases v1.0.0:full "v1.1.0:pre:GHOST Protocol v1.1.0. A pre-release until one of our own agents has run it cleanly.\n\n## The image"
rec full
run promote v1.1.0 --check "$T/rec.json" --apply
check_has "promote: the older pre-release line is replaced" "notes: GHOST Protocol v1.1.0. Promoted on $TODAY, after the release check had run it cleanly on GitHub's runner for 12 minutes.||## The image|" "$calls"
releases v1.0.0:full "v1.1.0:pre:Other notes"
rec full '.watched_seconds = 10800'
run promote v1.1.0 --check "$T/rec.json" --apply
check_has "promote: other notes keep their text, under the line" "notes: Promoted on $TODAY, after the release check had run it cleanly on GitHub's runner for 3 hours.||Other notes|" "$calls"
releases v1.2.0:full v1.1.0:pre
rec full
run promote v1.1.0 --check "$T/rec.json" --apply
check_has "promote an older one: the higher stays the latest" "--prerelease=false --latest=false" "$calls"
releases v1.0.0:full "v1.1.0:pre:WITHDRAWN: bad\n\nnotes"
run promote v1.1.0 --check "$T/rec.json" --apply
check_eq "promote a withdrawn one: refused" "$rc" "2"
check_eq "promote a withdrawn one: nothing changed" "$calls" ""
releases v1.0.0:full v1.1.0:full
run promote v1.1.0 --check "$T/rec.json" --apply
check_eq "promote a full release: nothing to do (exit 0)" "$rc" "0"
check_has "promote a full release: says so" "is a full release already: nothing to do" "$out"
check_eq "promote a full release: nothing changed" "$calls" ""

# What the record must show, each alone: the release refused and left as it is.
refused() { # name arm filter wanted [extra args]
  releases v1.0.0:full v1.1.0:pre
  rec "$2" "$3"
  run promote v1.1.0 --check "$T/rec.json" --apply "${@:5}"
  check_eq "$1: refused" "$rc" "2"
  check_has "$1: says why" "$4" "$out"
  check_eq "$1: nothing changed" "$calls" ""
}
refused "another version" full '.version = "1.0.0"' "the check ran 1.0.0, not 1.1.0"
refused "no version" full '.version = null' "the check ran an unknown version, not 1.1.0"
refused "the agent said another version" full '.status.version = "1.0.0"' "the agent said it runs 1.0.0, not 1.1.0"
refused "a failed check" full '.result = "failed" | .reason = "the container stopped"' "the check's result is failed (the container stopped)"
refused "no result" full 'del(.result)' "the check's result is none"
refused "started again" full '.restarts = 1' "it was started again (1 restarts)"
refused "restarts unknown" full '.restarts = null' "it was started again (unknown restarts)"
refused "watched too short" full '.watched_seconds = 300' "it was watched 5 minutes, under 10"
refused "watched a second short" full '.watched_seconds = 599' "it was watched 9 minutes, under 10"
refused "no watch time" full '.watched_seconds = null' "the record does not say how long it was watched"
refused "a watch time that is not seconds" full '.watched_seconds = "10m"' "the record does not say how long it was watched"
refused "a longer --min-up" full '.' "it was watched 12 minutes, under 20" --min-up 20
refused "state not running" full '.status.state = "connecting"' "gp status is not clean: state connecting"
refused "relay refused" full '.status.relay = "refused-not-member"' "relay refused-not-member"
refused "Claude not active" full '.status.claude = "not-active"' "claude not-active"
refused "an error" full '.status.error = "relay-refused"' "error relay-refused"
refused "no status" full '.status = {}' "gp status is not clean"
refused "without Claude: running is not its state" no-claude '.status.state = "running"' "gp status is not clean for a check without Claude: state running"
refused "without Claude: relay not connected" no-claude '.status.relay = "unreachable"' "relay unreachable"
refused "without Claude: an error" no-claude '.status.error = "relay-refused"' "error relay-refused"
refused "an unknown arm" full '.arm = "other"' "the record's arm is neither full nor no-claude"
refused "no arm" full 'del(.arm)' "the record's arm is neither full nor no-claude"
refused "another image ran" full '.image.id = "sha256:0" | .image.repo_digests = ["ghcr.io/acme/widget@'"$OTHER"'"]' "its image is not the release's ($DIGEST)"
refused "no image ran" full '.image.id = null | .image.repo_digests = []' "its image is not the release's ($DIGEST)"
refused "the check read another get.sh" full '.image.pinned = "ghcr.io/acme/widget:1.1.0@'"$OTHER"'"' "its image is not the release's ($DIGEST)"
refused "another kind of record" full '.record = "gp-ran-clean/1"' "is not one the release check made"
printf 'not json' >"$T/bad.json"
releases v1.0.0:full v1.1.0:pre
run promote v1.1.0 --check "$T/bad.json" --apply
check_eq "a record that is not JSON: refused" "$rc" "2"
run promote v1.1.0 --check "$T/nowhere.json" --apply
check_eq "a record that is not there: refused" "$rc" "2"
rec full
run promote v1.1.0 --check "$T/rec.json" --min-up 1h
check_eq "--min-up that is not minutes: refused" "$rc" "2"
rec full '.watched_seconds = 300'
run promote v1.1.0 --check "$T/rec.json" --min-up 5
check_eq "--min-up 5 lets 5 minutes through" "$rc" "0"
rec full '.watched_seconds = 600'
run promote v1.1.0 --check "$T/rec.json"
check_eq "the default 10 minutes, exactly: ok" "$rc" "0"
# Every reason at once is listed.
rec full '.version = "1.0.0" | .restarts = 2 | .status.relay = "unreachable"'
run promote v1.1.0 --check "$T/rec.json"
check_has "several reasons: the version" "not clean: the check ran 1.0.0" "$out"
check_has "several reasons: the restarts" "not clean: it was started again (2 restarts)" "$out"
check_has "several reasons: the status" "relay unreachable" "$out"
# The image the container ran, matched by either field alone: its id (the containerd store's) or a registry digest.
for how in '.image.repo_digests = [] | .image.id = "'$DIGEST'"' '.image.id = "sha256:0"'; do
  rec full "$how"
  run promote v1.1.0 --check "$T/rec.json"
  check_eq "the release's image found by one field alone ($how)" "$rc" "0"
done
rec full
getsh 1.1.0 "$OTHER"
run promote v1.1.0 --check "$T/rec.json"
check_eq "the get.sh pins another digest: refused" "$rc" "2"
rm -f "$GETSH"
run promote v1.1.0 --check "$T/rec.json"
check_eq "no get.sh in the release: refused" "$rc" "2"
check_has "no get.sh: says so" "cannot read the one image the get.sh of v1.1.0 pins" "$out"
getsh 1.1.0
: >"$READS"
run promote v1.1.0 --check "$T/rec.json"
check_eq "get.sh read through the API: ok" "$rc" "0"
check_has "get.sh read through the API: the release by its tag" "gh api repos/acme/widget/releases/tags/v1.1.0" "$(cat "$READS")"
check_has "get.sh read through the API: the asset's bytes" "gh api -H Accept: application/octet-stream repos/acme/widget/releases/assets/7" "$(cat "$READS")"
ASSETS='[{"id":7,"name":"get.sh"},{"id":9,"name":"get.sh"}]' run promote v1.1.0 --check "$T/rec.json"
check_eq "two assets named get.sh: refused" "$rc" "2"
check_has "two assets named get.sh: says so" "the release has no get.sh" "$out"
API_DOWN=1 run promote v1.1.0 --check "$T/rec.json"
check_eq "the release cannot be read through the API: refused" "$rc" "2"
check_has "the release cannot be read: says so, not that get.sh is missing" "cannot read the release v1.1.0 of acme/widget through the API" "$out"
ASSETS='null' run promote v1.1.0 --check "$T/rec.json"
check_eq "a release with no asset list: refused" "$rc" "2"
check_has "a release with no asset list: no get.sh" "the release has no get.sh" "$out"
ASSETS='[{"id":7,"name":"get.sh.bak"},{"id":9,"name":"xget.sh"}]' run promote v1.1.0 --check "$T/rec.json"
check_eq "only look-alike names: refused" "$rc" "2"
ASSETS='[{"id":9,"name":"get.sh"}]' run promote v1.1.0 --check "$T/rec.json"
check_eq "get.sh's bytes cannot be read: refused" "$rc" "2"
check_eq "get.sh's bytes cannot be read: nothing changed" "$calls" ""

# Refusals.
releases v1.0.0:full
run withdraw v1.0.0
check_eq "withdraw with no reason: refused" "$rc" "2"
run withdraw v9.9.9 --reason x
check_eq "an unknown release: refused" "$rc" "2"
run withdraw 1.0.0 --reason x
check_eq "a tag without the v: refused" "$rc" "2"
run frobnicate v1.0.0
check_eq "an unknown action: refused" "$rc" "2"

echo "$pass passed, $fail failed"
[ "$fail" -eq 0 ]
