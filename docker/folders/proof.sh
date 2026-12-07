#!/bin/sh
# The folders proof on a real Mac (or Linux), about two minutes: every refusal
# and warning of the folder rule on real folders, a link out of a shared folder
# from inside a real container, and, with --relay and --owner, a real install
# with a folder and an Edit folders that keeps the agent's key and data.
#
#   sh proof.sh --get <the release's get.sh, a path or a URL> [--relay <url> --owner <hex>] [--no-picker]
#
# It makes its folders under ~/gp-proof-<random> and removes them at the end.
# Each line is PASS, FAIL or SKIP with the step's id (R: refused, W: warning,
# S: links, P: picker, D: docker, E: edit). It ends with the counts; paste the
# whole output in the thread.
set -u
get="" relay="" owner="" picker=1
while [ $# -gt 0 ]; do
    case "$1" in
        --get) get="$2"; shift 2 ;;
        --relay) relay="$2"; shift 2 ;;
        --owner) owner="$2"; shift 2 ;;
        --no-picker) picker=0; shift ;;
        *) echo "usage: sh proof.sh --get <get.sh path or URL> [--relay <url> --owner <hex>] [--no-picker]" >&2; exit 2 ;;
    esac
done
[ -n "$get" ] || { echo "proof.sh: --get <the release's get.sh> is needed" >&2; exit 2; }

work="$(mktemp -d)"
case "$get" in
    http*) curl -fsSL "$get" -o "$work/get.sh" || { echo "proof.sh: could not download $get" >&2; exit 1; } ;;
    *) cp "$get" "$work/get.sh" ;;
esac
image="$(sed -n 's/^IMAGE="\${GP_IMAGE:-\(.*\)}"$/\1/p' "$work/get.sh")"
case "$image" in @*@|"") image="${GP_IMAGE:-}" ;; esac

GP_GET_SOURCE=1
. "$work/get.sh"
unset GP_GET_SOURCE

pass=0 fail=0 skip=0
ok() { pass=$((pass + 1)); echo "PASS  $1"; }
no() { fail=$((fail + 1)); echo "FAIL  $1${2:+: $2}"; }
sk() { skip=$((skip + 1)); echo "SKIP  $1${2:+: $2}"; }
# check <id> <what> <expected> <got>
check() { if [ "$3" = "$4" ]; then ok "$1 $2"; else no "$1 $2" "expected '$3', got '$4'"; fi; }
# verdict <path>: what get.sh's rule says of the folder, as it resolves it
verdict() {
    _v="$(gp_resolve "$1")"
    [ -n "$_v" ] || { echo "not-found"; return; }
    _o="$(gp_rule "$GP_OS" "$(gp_resolve "$HOME")" "$_v")"
    case "$_o" in refuse\ *) echo "$_o" ;; *) _r="${_o#ok }"; echo "ok ${_r%% *}" ;; esac
}

echo "GHOST Protocol folders proof: $(uname -s) $(uname -r), $GP_OS, image ${image:-unknown}"
root="$HOME/gp-proof-$$"
mkdir -p "$root/shared" "$root/secret" "$root/a,b" "$root/it's" "$root/keys/.ssh" "$root/deep/KEYS/.AWS"
echo secret >"$root/secret/s.txt"
echo plan >"$root/shared/plan.txt"
trap 'rm -rf "$root" "$work"' EXIT

# Refusals: the path Docker cannot mount safely.
check R1 "a comma is refused (characters)" "refuse characters" "$(verdict "$root/a,b")"
check R1 "a quote is refused (characters)" "refuse characters" "$(verdict "$root/it's")"
if mkdir "$root/a:b" 2>/dev/null; then check R1 "a colon is refused (characters)" "refuse characters" "$(verdict "$root/a:b")"; else sk R1 "this system makes no folder with a colon"; fi
check R2 "a relative path is refused by the rule (not-absolute)" "refuse not-absolute" "$(gp_rule "$GP_OS" "$HOME" "gp-proof")"
check R3 "a path with .. is resolved first, and the rule refuses one that was not" "refuse not-canonical" "$(gp_rule "$GP_OS" "$HOME" "$root/../x")"
check R3 "and the resolved one is the real folder" "$(cd -P "$root/shared" && pwd -P)" "$(gp_resolve "$root/secret/../shared")"
if [ -d /Volumes ] && mount | grep -E ' on /Volumes/[^ ]+ \((smbfs|afpfs|nfs|webdav)' >/dev/null; then
    sk R4 "a network volume is mounted: Docker Desktop shares it like a local one; the release does not refuse network volumes on a Mac"
else
    sk R4 "network shares are a Windows refusal (get.ps1's proof)"
fi

# Warnings: shared only after a yes.
check W1 "your user folder warns (home)" "ok home" "$(verdict "$HOME")"
check W2 "a folder holding it warns (contains-home)" "ok contains-home" "$(verdict "$(dirname "$HOME")")"
check W3 "the root warns (it holds your user folder: contains-home; drive-root is a Windows drive without it, get.ps1's proof)" "ok contains-home" "$(verdict /)"
mkdir -p "$HOME/.gp-proof-$$" && check W4 "a dot folder directly in your user folder warns (hidden)" "ok hidden" "$(verdict "$HOME/.gp-proof-$$")"; rmdir "$HOME/.gp-proof-$$" 2>/dev/null
if [ -d "$HOME/Library" ]; then check W5 "Library warns (system)" "ok system" "$(verdict "$HOME/Library")"; else sk W5 "no ~/Library here"; fi
check W6 "a folder in .ssh warns (credentials), at any depth" "ok credentials" "$(verdict "$root/keys/.ssh")"
check W6 "and in upper case, deeper (KEYS/.AWS)" "ok credentials" "$(verdict "$root/deep/KEYS/.AWS")"
nfd="$(printf 'Zoe\314\210')"
if mkdir "$root/$nfd" 2>/dev/null && mkdir -p "$root/$nfd/.ssh"; then check W6 "under a decomposed name, still credentials" "ok credentials" "$(verdict "$root/$nfd/.ssh")"; fi
check W0 "a plain folder needs no yes" "ok -" "$(verdict "$root/shared")"

# The yes: nothing given, no; a no, no; --yes, yes.
FOLDER_ARGS="" FOLDER_JSON="" FOLDER_SEEN="" yes=0
GP_GET_NO_TTY=1; gp_add "$root/keys/.ssh" 2>/dev/null; unset GP_GET_NO_TTY
check W7 "with no terminal and no --yes, a warned folder is not shared" "" "$FOLDER_JSON"
yes=1; gp_add "$root/keys/.ssh" 2>/dev/null; yes=0
case "$FOLDER_JSON" in *'/keys/.ssh"'*) ok "W7 --yes shares it" ;; *) no "W7 --yes shares it" "$FOLDER_JSON" ;; esac

# No user folder known: every folder warns, and is shared only after a yes.
_w="$(gp_rule "$GP_OS" "" "$(gp_resolve "$root/shared")")"
check W8 "with no user folder known, a plain folder warns (no-home)" "ok no-home" "${_w% *}"
FOLDER_ARGS="" FOLDER_JSON="" FOLDER_SEEN="" yes=0
( HOME=/nonexistent-gp-proof; GP_GET_NO_TTY=1; gp_add "$root/shared" 2>/dev/null; printf '%s' "$FOLDER_JSON" ) >"$work/nohome"
check W8 "and get.sh, whose HOME is not a folder, does not share it without a yes" "" "$(cat "$work/nohome")"
( HOME=/nonexistent-gp-proof; yes=1; gp_add "$root/shared" 2>/dev/null; printf '%s' "$FOLDER_JSON" ) >"$work/nohome"
case "$(cat "$work/nohome")" in *'/shared"'*) ok "W8 --yes shares it" ;; *) no "W8 --yes shares it" "$(cat "$work/nohome")" ;; esac

# Links: a link to a folder is the folder it points to.
ln -s "$root/secret" "$root/link-to-secret"
check S1 "a link picked is checked as the folder it points to" "$(cd -P "$root/secret" && pwd -P)" "$(gp_resolve "$root/link-to-secret")"
ln -s "$root/secret" "$root/shared/out"
ln -s "../secret/s.txt" "$root/shared/rel-file"

# The picker.
if [ "$picker" = 1 ] && [ "$GP_OS" = mac ]; then
    echo "P1: the folder chooser opens: choose $root/shared"
    picked="$(gp_pick)"
    check P1 "the chooser gives the folder chosen" "$(gp_resolve "$root/shared")" "$(gp_resolve "$picked")"
else
    sk P1 "the chooser is macOS's (--no-picker or not a Mac)"
fi

# Docker: the folder at its mirror, read and write, and nothing beside it.
if [ -z "$image" ] || ! docker version >/dev/null 2>&1; then
    sk D1 "no image or Docker is not running"
else
    shared="$(gp_resolve "$root/shared")"
    mirror="/host$shared"
    c="gp-proof-$$"
    if docker create --name "$c" --entrypoint sleep -v "$shared:$mirror" "$image" 60 >/dev/null 2>&1 && docker start "$c" >/dev/null 2>&1; then
        check D1 "docker inspect: the only mount is the folder, at its mirror" "$mirror" "$(docker inspect --format '{{range .Mounts}}{{.Destination}} {{end}}' "$c" | sed 's/ $//')"
        check D2 "the agent reads the folder" plan "$(docker exec -u node "$c" cat "$mirror/plan.txt" 2>/dev/null)"
        docker exec -u node "$c" sh -c "echo hi >'$mirror/from-agent.txt'" 2>/dev/null
        check D2 "and what it writes is on this computer" hi "$(cat "$root/shared/from-agent.txt" 2>/dev/null)"
        check S2 "a link in the folder to a folder beside it reaches nothing" "" "$(docker exec -u node "$c" cat "$mirror/out/s.txt" 2>/dev/null)"
        check S2 "nor does a relative link to a file beside it" "" "$(docker exec -u node "$c" cat "$mirror/rel-file" 2>/dev/null)"
        check S2 "nor is the folder beside it there" "" "$(docker exec -u node "$c" cat "/host$(gp_resolve "$root/secret")/s.txt" 2>/dev/null)"
    else
        no D1 "docker could not start the image with the folder (on a Mac: Docker Desktop, Settings, Resources, File sharing)"
    fi
    docker rm -f "$c" >/dev/null 2>&1
fi

# A real install with a folder, then Edit folders: the key and the volume stay.
if [ -n "$relay" ] && [ -n "$owner" ] && [ -n "$image" ]; then
    name="GP Proof $$"; slug="gp-proof-$$"; c="gp-$slug"
    key1="$(GP_GET_NO_TTY=1 sh "$work/get.sh" --name "$name" --relay "$relay" --owner "$owner" --updater no --folder "$root/shared" 2>/dev/null | sed -n 's/^GP_AGENT_PUBKEY=//p')"
    [ -n "$key1" ] && ok "E1 the install with --folder prints the agent's key" || no "E1 the install with --folder prints the agent's key"
    case "$(docker exec "$c" printenv GP_FOLDERS 2>/dev/null)" in '{"home":'*'"folders":[{"host":'*) ok "E1 the agent's GP_FOLDERS is JSON naming the folder" ;; *) no "E1 the agent's GP_FOLDERS is JSON naming the folder" ;; esac
    check E1 "gp folders lists the folder" "$(gp_resolve "$root/shared") = /host$(gp_resolve "$root/shared")" "$(docker exec "$c" gp folders 2>&1 | grep ' = ')"
    mkdir -p "$root/second"
    GP_GET_NO_TTY=1 sh "$work/get.sh" --name "$name" --edit-folders --folder "$root/shared" --folder "$root/second" >/dev/null 2>&1
    for _ in 1 2 3 4 5 6 7 8 9 10; do docker exec "$c" true 2>/dev/null && break; sleep 1; done
    key2="$(docker exec "$c" gp status --json 2>/dev/null | sed -n 's/.*"agent_pubkey": *"\([0-9a-f]*\)".*/\1/p')"
    check E2 "after Edit folders the agent has the same key" "$key1" "$key2"
    check E2 "and both folders" 2 "$(docker exec "$c" gp folders 2>&1 | grep -c ' = ')"
    check E2 "and the same data volume" "$c-data" "$(docker inspect --format '{{range .Mounts}}{{if eq .Destination "/data"}}{{.Name}}{{end}}{{end}}' "$c")"
    printf 'Remove the proof agent %s and its data volume? [y/N] ' "$c"
    read -r a </dev/tty || a=""
    case "$a" in [Yy]*) docker rm -f "$c" >/dev/null 2>&1; docker volume rm "$c-data" >/dev/null 2>&1; echo "removed $c" ;; *) echo "kept $c" ;; esac
else
    sk E1 "give --relay and --owner for the install and Edit folders"
fi

echo "pass $pass, fail $fail, skip $skip"
[ "$fail" = 0 ]
