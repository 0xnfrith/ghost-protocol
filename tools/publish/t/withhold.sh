#!/usr/bin/env bash
# A message the scan stops is withheld, and only that. When the scan stops a public commit for its MESSAGE alone (every hit it reports is
# `commit <id> message...`), the publish makes the commit again with a fixed neutral message and the same files, parent, author date and bot,
# scans that one in its turn, logs the internal commit's full id and counts the withheld messages. Anything else still stops it: a hit
# on a tree, an author, a committer or a header, a message hit with another kind of hit beside it or with more hits than the scan shows,
# a scan that fails and says nothing, a first commit, and a neutral message that the scan stops too.
#   1. with a stand-in scan, which reports as the real one does: each kind of stop, and what a withheld message keeps;
#   2. with the real scan and a word list: the leak is nowhere in the public history or the log, the neighbours of a withheld commit keep
#      their own subjects, a leak in a file or in the bot's name beside a leak in the subject still stops it;
# Then the revert proofs: copies of tools/publish with one piece put back the way it would be without it, one at a time; the checks of
# 1 and 2 are run against each copy (PUBLISH_TREE) and must fail on every one.
# The revert proofs are sed programs, in single quotes by design (SC2016).
# shellcheck disable=SC2016
set -u
# shellcheck source=lib.sh
. "$(dirname "${BASH_SOURCE[0]}")/lib.sh"
SELF=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/${BASH_SOURCE[0]##*/}

PLANTED=zzplant""edzz
LEAK=zzleakzz
printf '%s[a-z]*\n' "$LEAK" >"$T/words"

# A stand-in scan that reports as the real one: a tree hit is "tree <id>: <path>: <rule>", a commit's hits are "commit <short> <field>...: <rule>".
# $T/tree-hit: every tree is stopped. $T/opaque: every commit is stopped, with no report. $T/opaque-planted: a commit with the planted word is
# stopped, with no report. $T/mixed: an author hit and a message hit. $T/more: a message hit and "... and 3 more". $T/first-hit: the message
# "First public commit" is stopped. $T/lines-only: the planted word is stopped only in the scan that is not of a public commit (the one of a
# subject line by line: it has no --public). $T/lines-author: the same, as an author hit. $T/stop-neutral: the neutral message is stopped too.
# A commit whose message holds the planted word is stopped for its message.
cat >"$T/scan" <<STUB
#!/usr/bin/env bash
echo "\$*" >>"$T/scan-calls"
case "\$1" in
  tree) [ ! -f "$T/tree-hit" ] || { echo "tree abc: src/a.txt: internal-word:words:1"; exit 1; } ;;
  commit)
    short=\$(git rev-parse --short "\$2")
    msg=\$(git cat-file commit "\$2" | sed '1,/^\$/d')
    [ ! -f "$T/opaque" ] || exit 1
    [ ! -f "$T/opaque-planted" ] || ! grep -q "$PLANTED" <<<"\$msg" || exit 1
    if [ -f "$T/first-hit" ] && [ "\$msg" = "First public commit" ]; then echo "commit \$short message:1: internal-word:words:25"; exit 1; fi
    if [ -f "$T/lines-only" ] || [ -f "$T/lines-author" ]; then
      if [ -z "\${3:-}" ] && grep -q "$PLANTED" <<<"\$msg"; then
        if [ -f "$T/lines-author" ]; then echo "commit \$short author: internal-word:words:2"; else echo "commit \$short message:1: internal-word:words:25"; fi
        exit 1
      fi
      exit 0
    fi
    if [ -f "$T/mixed" ] && grep -q "$PLANTED" <<<"\$msg"; then echo "commit \$short author: internal-word:words:2"; echo "commit \$short message:1: internal-word:words:1"; exit 1; fi
    if [ -f "$T/more" ] && grep -q "$PLANTED" <<<"\$msg"; then echo "commit \$short message:1: internal-word:words:1"; echo "... and 3 more"; exit 1; fi
    if grep -q "$PLANTED" <<<"\$msg" || { [ -f "$T/stop-neutral" ] && grep -q withheld <<<"\$msg"; }; then
      echo "commit \$short message:1: internal-word:words:25"; exit 1
    fi ;;
esac
exit 0
STUB
chmod +x "$T/scan"
pub() { "$PUB/publish" --scan "$T/scan" "$@"; }

R=$T/repo
mk_repo "$R"
commit "$R" "Start"
cd "$R" || exit 1
git init -q -b main --bare "$T/target.git"
TARGET=$T/target.git
state() { git -C "$TARGET" for-each-ref --format='%(refname) %(objectname)'; }
pub --apply "$TARGET" >/dev/null 2>&1
check_eq "a clean first publish goes through" "$?" "0"
n=0
change() { n=$((n + 1)); printf 'change %s\n' "$n" >"$R/src/a.txt"; git -C "$R" add -A; }
# stops LABEL [ENV...]: the commit on HEAD stops the publish (exit 2), the target does not move, and the log says the scan stopped it; then
# the commit is taken off.
stops() {
  local label=$1 out rc base
  base=$(state)
  out=$(pub --apply "$TARGET" 2>&1)
  rc=$?
  check_eq "1. $label: the publish stops (exit 2)" "$rc" "2"
  check_eq "1. $label: the target did not move" "$(state)" "$base"
  check_eq "1. $label: the log says the scan stopped it" "$(grep -c 'the scan stopped the publish' <<<"$out" || true)" "1"
  check_eq "1. $label: nothing is withheld" "$(grep -c 'withheld' <<<"$out" || true)" "0"
  git -C "$R" reset -q --hard HEAD~1
}

# 1. A message the scan stops for itself is withheld: the neutral message, the same files, the commit's own date, the bot.
change
git -C "$R" commit -q -m "Change $PLANTED (#50)" -m "A body that is never public."
withheld "1. a message the scan stops" "$PLANTED"
# ...and the same, on the target itself: the commit is in it for good once the publish is applied (a second run has nothing to add).
change
git -C "$R" commit -q -m "Change $PLANTED (#51)"
pub --apply "$TARGET" >/dev/null 2>&1
check_eq "1. a withheld message, applied: exit 0" "$?" "0"
check_eq "1. ...the public commit is one line, with the headers of a public commit only" \
  "$(git -C "$TARGET" cat-file commit main | sed '/^$/,$d' | cut -d' ' -f1 | tr '\n' ' ')|$(git -C "$TARGET" cat-file commit main | sed '1,/^$/d' | wc -l | tr -d ' ')" "tree parent author committer |1"
out=$(pub --apply "$TARGET" 2>&1)
check_eq "1. ...a second run has nothing to publish" "$(grep -c 'nothing to publish' <<<"$out" || true)" "1"
check_eq "1. ...and withholds nothing" "$(grep -c 'withheld' <<<"$out" || true)" "0"
git -C "$TARGET" update-ref refs/heads/main "$(git -C "$TARGET" rev-parse main~1)"
git -C "$R" reset -q --hard HEAD~1

# A dry run withholds in the plan and pushes nothing.
change
git -C "$R" commit -q -m "Change $PLANTED (#52)"
base=$(state)
out=$(pub "$TARGET" 2>&1)
check_eq "1. a dry run: exit 0" "$?" "0"
check_eq "1. ...it says it withholds one message" "$(grep -c '1 message(s) withheld by the scan' <<<"$out" || true)" "1"
check_eq "1. ...the plan shows the neutral message" "$(grep -c -F " $WITHHELD_MSG" <<<"$out" || true)" "1"
check_eq "1. ...and the target did not move" "$(state)" "$base"
git -C "$R" reset -q --hard HEAD~1

# Three commits in one run: the neighbours of the withheld one keep their own subjects.
printf 'one\n' >"$R/src/a.txt"
commit "$R" "First of three (#60)"
printf 'two\n' >"$R/src/a.txt"
commit "$R" "Second $PLANTED (#61)"
printf 'three\n' >"$R/src/a.txt"
commit "$R" "Third of three (#62)"
was=$(git -C "$TARGET" rev-parse main)
out=$(pub --apply "$TARGET" 2>&1)
check_eq "1. three commits, the middle one stopped: exit 0" "$?" "0"
check_eq "1. ...the subjects, oldest last" "$(git -C "$TARGET" log --format=%s -n3 main | tr '\n' '|')" "Third of three|$WITHHELD_MSG|First of three|"
check_eq "1. ...each commit's own files" "$(git -C "$TARGET" show main~1:src/a.txt)" "two"
check_eq "1. ...one message withheld, by the middle commit's id" "$(grep -c -F "(internal commits: $(git -C "$R" rev-parse HEAD~1))" <<<"$out" || true)" "1"
git -C "$TARGET" update-ref refs/heads/main "$was"
git -C "$R" reset -q --hard HEAD~3

# Two stopped commits: both are withheld and the plan counts both, with both ids.
printf 'one\n' >"$R/src/a.txt"
commit "$R" "Alpha $PLANTED (#70)"
printf 'two\n' >"$R/src/a.txt"
commit "$R" "Beta $PLANTED (#71)"
was=$(git -C "$TARGET" rev-parse main)
out=$(pub --apply "$TARGET" 2>&1)
check_eq "1. two stopped commits: exit 0" "$?" "0"
check_eq "1. ...the plan counts two, with both ids" "$(grep -c -F "2 message(s) withheld by the scan (internal commits: $(git -C "$R" rev-parse HEAD~1) $(git -C "$R" rev-parse HEAD))" <<<"$out" || true)" "1"
check_eq "1. ...both messages are the neutral one" "$(git -C "$TARGET" log --format=%s -n2 main | sort -u)" "$WITHHELD_MSG"
git -C "$TARGET" update-ref refs/heads/main "$was"
git -C "$R" reset -q --hard HEAD~2

# A subject of several lines (git joins them): each line is scanned as written, and a stop there is withheld too.
change
git -C "$R" commit -q -m "Change a
$PLANTED more (#80)"
withheld "1. a subject of two lines, stopped" "$PLANTED"

# What still stops the publish.
change
git -C "$R" commit -q -m "Change a (#90)"
touch "$T/tree-hit"
stops "a hit on the commit's files"
rm -f "$T/tree-hit"
change
git -C "$R" commit -q -m "Change $PLANTED (#91)"
touch "$T/mixed"
stops "a message hit with an author hit beside it"
rm -f "$T/mixed"
change
git -C "$R" commit -q -m "Change $PLANTED (#92)"
touch "$T/more"
stops "a message hit with more hits than the scan shows"
rm -f "$T/more"
change
git -C "$R" commit -q -m "Change $PLANTED (#93)"
touch "$T/opaque"
stops "a scan that fails and says nothing"
rm -f "$T/opaque"
change
git -C "$R" commit -q -m "Change $PLANTED (#95)"
touch "$T/opaque-planted"
stops "a scan that fails and says nothing for this commit alone (the neutral one passes)"
rm -f "$T/opaque-planted"
# The scan of a subject line by line has a report of its own: a message hit there is withheld, and any other hit there stops.
change
git -C "$R" commit -q -m "Change a
$PLANTED more (#96)"
touch "$T/lines-only"
withheld "1. a stop by the scan of the subject line by line alone" "$PLANTED"
rm -f "$T/lines-only"
change
git -C "$R" commit -q -m "Change a
$PLANTED more (#97)"
touch "$T/lines-author"
stops "an author hit by the scan of the subject line by line"
rm -f "$T/lines-author"
change
git -C "$R" commit -q -m "Change $PLANTED (#94)"
touch "$T/stop-neutral"
stops "a neutral message that the scan stops too"
rm -f "$T/stop-neutral"
# The first commit of a target is fixed ("First public commit"): if the scan stops it, nothing is published.
git init -q -b main --bare "$T/first.git"
touch "$T/first-hit"
out=$(pub --apply "$T/first.git" 2>&1)
check_eq "1. the first commit stopped: exit 2" "$?" "2"
check_eq "1. ...nothing is pushed" "$(git -C "$T/first.git" for-each-ref | wc -l | tr -d ' ')" "0"
rm -f "$T/first-hit"

# 2. With the real scan and a word list.
pubr() { "$PUB/publish" --words "$T/words" "$@"; }
R2=$T/repo2
mk_repo "$R2"
commit "$R2" "Start"
git init -q -b main --bare "$T/target2.git"
T2=$T/target2.git
(cd "$R2" && pubr --apply "$T2" >/dev/null 2>&1)
check_eq "2. a clean first publish, real scan" "$?" "0"
base2=$(git -C "$T2" rev-parse main)
printf 'x\n' >"$R2/src/a.txt"
commit "$R2" "Change ${LEAK}q (#1)"
out=$(cd "$R2" && pubr --apply "$T2" 2>&1)
check_eq "2. a leak in the subject, real scan: exit 0" "$?" "0"
check_eq "2. ...the neutral message" "$(git -C "$T2" log -1 --format=%s main)" "$WITHHELD_MSG"
check_eq "2. ...the leak is not in the public history" "$(git -C "$T2" cat-file --batch-all-objects --batch | grep -c -a -e "$LEAK" || true)" "0"
check_eq "2. ...nor in the log" "$(grep -c -a -e "$LEAK" <<<"$out" || true)" "0"
check_eq "2. ...the real scan's report is in the log, with no word of the leak" "$(grep -c ' message:1: internal-word:words:1' <<<"$out" || true)" "1"
check_eq "2. ...the real scan passes the whole public tree and each commit" \
  "$(for c in $(git -C "$T2" rev-list main); do GIT_DIR="$T2" "$PUB/scan" --words "$T/words" commit "$c" --public --allow-email "$BOT_EMAIL" >/dev/null 2>&1 || echo bad; done | wc -l | tr -d ' ')" "0"
git -C "$T2" update-ref refs/heads/main "$base2"
git -C "$R2" reset -q --hard HEAD~1
# A leak in the subject and a leak in a file of the same commit: the file stops it.
printf 'see %sxyz\n' "$LEAK" >"$R2/src/a.txt"
commit "$R2" "Change ${LEAK}q (#2)"
(cd "$R2" && pubr --apply "$T2" >/dev/null 2>&1)
check_eq "2. a leak in the subject and one in a file: exit 2" "$?" "2"
check_eq "2. ...the target did not move" "$(git -C "$T2" rev-parse main)" "$base2"
git -C "$R2" reset -q --hard HEAD~1
# A leak in the subject and a leak in the bot's name: the author hit stops it, the message hit beside it is not enough to withhold.
printf 'y\n' >"$R2/src/a.txt"
commit "$R2" "Change ${LEAK}q (#3)"
(cd "$R2" && GP_PUBLISH_NAME="${LEAK} Bot" pubr --apply "$T2" >/dev/null 2>&1)
check_eq "2. a leak in the subject and one in the bot's name: exit 2" "$?" "2"
check_eq "2. ...the target did not move" "$(git -C "$T2" rev-parse main)" "$base2"
git -C "$R2" reset -q --hard HEAD~1
# The neutral message is itself held to the list: a word list that stops it stops the publish.
printf 'withheld\n' >>"$T/words"
printf 'z\n' >"$R2/src/a.txt"
commit "$R2" "Change ${LEAK}q (#4)"
(cd "$R2" && pubr --apply "$T2" >/dev/null 2>&1)
check_eq "2. a word list that stops the neutral message: exit 2" "$?" "2"
check_eq "2. ...the target did not move" "$(git -C "$T2" rev-parse main)" "$base2"
git -C "$R2" reset -q --hard HEAD~1

# --- the revert proofs ---
if [ -z "${PUBLISH_TREE:-}" ]; then
  mutant() { # what file sed-program...: a copy of tools/publish with the programs applied to file (which must change it)
    local what=$1 f=$2 copy=$T/mutant
    shift 2
    rm -rf "$copy" && cp -R "$ROOT/tools/publish" "$copy"
    sed "${@/#/-e}" "$ROOT/tools/publish/$f" >"$copy/$f" && chmod +x "$copy/$f"
    if cmp -s "$ROOT/tools/publish/$f" "$copy/$f"; then check "revert proof ($what): the change applies" false; return; fi
    local rc=0
    PUBLISH_TREE=$copy "$SELF" >"$T/mutant.log" 2>&1 || rc=$?
    # It must fail on a check of its own, not by not running.
    check "revert proof: with $what, these checks fail" eval '[ "$rc" != 0 ] && grep -q "^FAIL  [0-9]\." "$T/mutant.log"'
    grep '^FAIL' "$T/mutant.log" | head -n 3 | sed 's/^FAIL  /        it fails: /'
  }
  mutant "any report counts as a message hit" publish 's/^    \[\[ \$l =~ \^commit.*\]\] || return 1$/    :/'
  mutant "a scan with no report counts as a message hit" publish 's/^  \$any$/  true/'
  mutant "every failing scan counts as a message stop" publish 's/^  if message_hits_only "\$out"; then return 3; fi$/  return 3/'
  mutant "a stop is never withheld" publish 's/ 3) stopped=true ;;/ 3) die "stopped" ;;/'
  mutant "the stopped subject goes public as it was" publish 's/^    new=\$(make_commit "\$t" "\$parent" "\$WITHHELD" "\$date")$/    new=$(make_commit "$t" "$parent" "$subject" "$date")/'
  mutant "the neutral commit has the files of the one before" publish 's/^    new=\$(make_commit "\$t" "\$parent" "\$WITHHELD" "\$date")$/    new=$(make_commit "$prev_tree" "$parent" "$WITHHELD" "$date")/'
  mutant "the neutral commit has another date" publish 's/^    new=\$(make_commit "\$t" "\$parent" "\$WITHHELD" "\$date")$/    new=$(make_commit "$t" "$parent" "$WITHHELD" "2001-01-01T00:00:00+00:00")/'
  mutant "the neutral commit is not scanned" publish 's/^    scan_message "\$new" --public --allow-email "\$bot_email" || die "the scan stopped the publish (the neutral.*$/    :/'
  mutant "the internal commit is not named in the log" publish '/^    echo "publish: the scan stopped the message of /d'
  mutant "the withheld messages are not counted" publish 's/^    withheld+=("\$(G rev-parse "\$c")")$/    :/'
  mutant "the first commit may be withheld" publish '/^    \$first && die "the scan stopped the publish (the first public commit)"$/d'
  mutant "a stop of the line-by-line scan is not withheld" publish 's/^    \[ "\$rc" -eq 0 \] || stopped=true$/    :/'
  mutant "the line-by-line scan withholds anything it stops" publish 's/^  \[ "\$rc" -eq 0 \] || \[ "\$rc" -eq 3 \] || die .*$/  [ "$rc" -eq 0 ] || return 3/'
fi

done_tests
