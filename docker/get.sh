#!/bin/sh
# get.sh: install a GHOST Protocol agent on this machine (Linux or macOS), with Docker.
#
#   curl -fsSL <release>/get.sh | sh -s -- --name "<agent name>" --relay <relay url> --owner <owner public key> [--updater yes|no]
#       [--folder <path>]... [--no-folders] [--yes]
#   curl -fsSL <release>/get.sh | sh -s -- --name "<agent name>" --edit-folders [--folder <path>]... [--yes]
#
# A thin wrapper: every step is a docker command, and all the logic is in the
# image. It pulls the image, runs its init in a new data volume (the agent's
# key is made there and never leaves it), starts the agent's container, and
# prints the agent's public key as one line, GP_AGENT_PUBKEY=<64 hex>.
# Then: give the agent its owner's tag (gp auth-tag set) and a Claude sign-in
# (gp claude login, recommended; or gp claude token, with no claude.ai connectors); see the quick start.
# --updater yes also starts the update helper, gp-<slug>.updater: a second
# container from the same image that holds the Docker socket (DOCKER_HOST's, for
# a rootless Docker, else /var/run/docker.sock) and swaps in new
# versions, without a question unless the agent's owner wants one (quick start,
# Update). Without --updater it asks, when
# there is a terminal to ask on; with none it keeps what an earlier install
# chose (a helper there is moved onto this image), else starts none.
#
# The folders the agent can use: none unless chosen. Each --folder, and each
# folder chosen at the questions (Desktop, Documents, Downloads, and Add a
# folder, a folder picker on macOS), is mounted read and write at its mirror,
# /host/<its path> (/Users/ann/Documents at /host/Users/ann/Documents), and
# nowhere else. Its path is resolved first (links and ..), and the mount names
# that resolved path. A path Docker cannot mount safely (: , quotes or a
# control character) is refused. A folder that is your user folder or holds it,
# a drive's root, a hidden folder in your user folder, Library, or a folder
# that holds keys or passwords (.ssh, .aws, .gnupg and the like) needs a yes
# first: the question says why, and --yes answers it for a script. The rule is
# docker/folders/vectors.json's, the same as the image's and Buzz Desktop's.
# --no-folders asks nothing and shares none. --edit-folders gives a running
# agent a new list of folders: its container is made again with the same data
# volume, and the old one comes back if the new one does not start.
#   GP_IMAGE    the image (the release fills it in)
#   GP_NO_PULL  1: use the image already on this machine
set -eu

nl='
'
cr="$(printf '\r')"

# --- The folder rule (docker/folders/vectors.json) --------------------------
# gp_fold <name>: the name as the rule compares it: NFC, then lower case. A
# name that is all ASCII is NFC already; another is composed by iconv on a Mac
# (its UTF-8-MAC is the decomposed form), by python3 elsewhere, and is compared
# as it is when neither can. Lower case is ASCII's: a name that differs only in
# other letters' case is compared as different, which shows no warning, as the
# warnings' names are ASCII (the home's, too, comes from the same system).
gp_fold() {
    _f="$1"
    case "$_f" in *[!\ -~]*) _n="$(gp_nfc "$_f")" && _f="$_n" ;; esac
    printf '%s' "$_f" | LC_ALL=C tr '[:upper:]' '[:lower:]'
}
gp_nfc() {
    if [ "$(uname -s)" = Darwin ]; then
        printf '%s' "$1" | iconv -f UTF-8-MAC -t UTF-8 2>/dev/null
    elif command -v python3 >/dev/null 2>&1; then
        python3 -I -c 'import sys, unicodedata; sys.stdout.write(unicodedata.normalize("NFC", sys.argv[1]))' "$1" 2>/dev/null
    else
        return 1
    fi
}

# gp_rule <os> <home> <path>: prints "refuse <reason>", or "ok <warning or ->
# <mirror>" (the mirror is the rest of the line). os is mac or linux; home and
# path are resolved. The image's folders.mjs is the same rule.
gp_rule() {
    _home="$2" _p="$3"
    case "$_p" in "") echo "refuse not-absolute"; return ;; esac
    if printf '%s' "$_p" | LC_ALL=C grep -q '[[:cntrl:]]' || case "$_p" in *"$nl"*|*"$cr"*) true ;; *) false ;; esac; then
        echo "refuse characters"; return
    fi
    case "$_p" in *[\"\',:]*) echo "refuse characters"; return ;; esac
    case "$_p" in /*) ;; *) echo "refuse not-absolute"; return ;; esac
    case "/$_p/" in */./*|*/../*) echo "refuse not-canonical"; return ;; esac
    # Drop repeated and trailing slashes.
    _p="$(printf '%s' "$_p" | sed -e 's#//*#/#g' -e 's#\(.\)/$#\1#')"
    _h="$(printf '%s' "$_home" | sed -e 's#//*#/#g' -e 's#\(.\)/$#\1#')"
    if [ "$_p" = / ]; then _mirror=/host; else _mirror="/host$_p"; fi
    _P="$(gp_fold "$_p")" _H="$(gp_fold "$_h")"
    _warn=-
    # No user folder to measure from (empty, or the root): every folder warns.
    if [ -z "$_H" ] || [ "$_H" = / ]; then _warn=no-home
    elif [ "$_P" = "$_H" ]; then _warn=home
    elif [ "$_P" = / ]; then _warn=contains-home
    else
        case "$_H/" in "$_P"/*) _warn=contains-home ;; esac
    fi
    if [ "$_warn" = - ]; then
        case "$_P" in
            "$_H"/*)
                _first="${_P#"$_H"/}"; _first="${_first%%/*}"
                case "$_first" in .*) _warn=hidden ;; library|appdata) _warn=system ;; esac ;;
        esac
    fi
    if [ "$_warn" = - ]; then
        _rest="$_P/"
        while [ -n "$_rest" ] && [ "$_rest" != / ]; do
            _rest="${_rest#/}"; _seg="${_rest%%/*}"; _rest="${_rest#"$_seg"}"
            case "$_seg" in .ssh|.gnupg|.aws|.azure|.kube|.docker|.config|.oci|.terraform.d|.pki|.npmrc|.git-credentials|.mozilla|.thunderbird|.password-store|.claude|.gp|keychains|library|appdata) _warn=credentials; break ;; esac
        done
    fi
    # printf, not echo: dash's echo reads backslash escapes, and a name holding \n or \t would
    # change the mirror (and, split on lines, add a docker option).
    printf '%s\n' "ok $_warn $_mirror"
}

gp_reason() {
    case "$1" in
        not-absolute) echo "not a full path to a folder" ;;
        not-canonical) echo "the path was not resolved (it holds . or ..)" ;;
        characters) echo "its path holds a character Docker cannot mount safely (: , quotes or a control character such as a line break)" ;;
        network) echo "network drives and shares are not supported in this release: copy the files to this computer first" ;;
        home) echo "this is your whole user folder, with your apps' settings, keys and passwords" ;;
        contains-home) echo "this holds your whole user folder, with your apps' settings, keys and passwords" ;;
        drive-root) echo "this is a whole drive" ;;
        hidden) echo "a hidden folder in your user folder, where apps keep settings and keys" ;;
        system) echo "Library and AppData hold your apps' settings, keys and passwords" ;;
        credentials) echo "this is, or is inside, a folder that holds keys or passwords" ;;
        no-home) echo "we couldn't find your user folder, so we can't tell what this folder holds" ;;
        *) echo "$1" ;;
    esac
}

# gp_resolve <path>: the folder's resolved path (links and .. followed), or
# nothing when it is not a folder that is there. ~ is your user folder.
gp_resolve() {
    _r="$1"
    # shellcheck disable=SC2088 # a literal ~ given as a path, made $HOME here
    case "$_r" in "~") _r="$HOME" ;; "~/"*) _r="$HOME/${_r#"~/"}" ;; esac
    [ -d "$_r" ] || return 0
    (CDPATH='' cd -P -- "$_r" 2>/dev/null && pwd -P) || true
}

# gp_json <text>: the text as a JSON string's inside (the rule has refused
# quotes and control characters already; this escapes the backslash).
gp_json() { printf '%s' "$1" | sed 's/\\/\\\\/g'; }

GP_OS=linux
[ "$(uname -s 2>/dev/null)" = Darwin ] && GP_OS=mac
FOLDER_ARGS="" FOLDER_JSON="" FOLDER_SEEN=""

# gp_tty: there is a terminal to ask on.
gp_tty() { [ "${GP_GET_NO_TTY:-}" != 1 ] && (: </dev/tty) 2>/dev/null; }

# gp_ask <question>: yes or no from the terminal (no without one).
gp_ask() {
    gp_tty || return 1
    printf '%s [y/N] ' "$1" >/dev/tty
    read -r _a </dev/tty || _a=""
    case "$_a" in [Yy]*) return 0 ;; *) return 1 ;; esac
}

# gp_add <path>: checks one folder and adds it to the mounts; says why not.
gp_add() {
    _real="$(gp_resolve "$1")"
    if [ -z "$_real" ]; then printf '%s\n' "get.sh: $1 is not a folder on this computer: not shared" >&2; return 0; fi
    _home="$(gp_resolve "$HOME")"
    _out="$(gp_rule "$GP_OS" "$_home" "$_real")"
    case "$_out" in
        refuse\ *) printf '%s\n' "get.sh: $_real is not shared: $(gp_reason "${_out#refuse }")" >&2; return 0 ;;
    esac
    _rest="${_out#ok }"; _warn="${_rest%% *}"; _mirror="${_rest#* }"
    case "$nl$FOLDER_SEEN$nl" in *"$nl$_mirror$nl"*) return 0 ;; esac
    if [ "$_warn" != - ] && [ "$yes" != 1 ]; then
        if ! gp_ask "Share $_real? Careful: $(gp_reason "$_warn"). The agent can read and change everything in it."; then
            printf '%s\n' "get.sh: $_real is not shared ($(gp_reason "$_warn"); --yes shares it)" >&2
            return 0
        fi
    fi
    [ "$_real" = / ] && _host=/ || _host="$_real"
    FOLDER_SEEN="$FOLDER_SEEN$nl$_mirror"
    FOLDER_ARGS="$FOLDER_ARGS$nl-v$nl$_host:$_mirror"
    _item="{\"host\":\"$(gp_json "$_host")\",\"path\":\"$(gp_json "$_mirror")\"}"
    if [ -z "$FOLDER_JSON" ]; then FOLDER_JSON="$_item"; else FOLDER_JSON="$FOLDER_JSON,$_item"; fi
    printf '%s\n' "get.sh: $_real is shared with the agent at $_mirror" >&2
}

# gp_pick: one folder from the picker (macOS), or a typed path; empty for none.
gp_pick() {
    if [ "$GP_OS" = mac ] && command -v osascript >/dev/null 2>&1; then
        osascript -e 'POSIX path of (choose folder with prompt "Choose a folder for your GHOST Protocol agent")' 2>/dev/null || true
    else
        printf '%s' "Folder to share (a full path, or empty for none): " >/dev/tty
        read -r _f </dev/tty || _f=""
        printf '%s\n' "$_f"
    fi
}

# gp_choose: the folders, from --folder, else from the questions.
gp_choose() {
    _old_ifs="$IFS"; IFS="$nl"; set -f
    for _f in $folders_given; do IFS="$_old_ifs"; gp_add "$_f"; done
    IFS="$_old_ifs"; set +f
    [ -z "$folders_given" ] || return 0
    [ "$no_folders" != 1 ] || return 0
    gp_tty || return 0
    echo "Folders the agent can use: none unless you choose them. Everything in a folder you share is the agent's to read and change." >/dev/tty
    for _d in Desktop Documents Downloads; do
        if [ -d "$HOME/$_d" ] && gp_ask "Share your $_d folder?"; then gp_add "$HOME/$_d"; fi
    done
    while gp_ask "Add a folder?"; do
        _f="$(gp_pick)"
        [ -n "$_f" ] || break
        gp_add "$_f"
    done
}

# The Docker socket the update helper is given: the one this machine's docker command talks to. A rootless Docker's is not
# /var/run/docker.sock, and DOCKER_HOST names it (unix://<path>): a mount of /var/run/docker.sock there would give the helper an empty
# folder, and it could never swap in a new version. Any other DOCKER_HOST (tcp://, ssh://), or none, gives the usual socket.
gp_helper_socket() {
    case "${DOCKER_HOST:-}" in
        unix://?*) printf '%s\n' "${DOCKER_HOST#unix://}" ;;
        *) printf '%s\n' /var/run/docker.sock ;;
    esac
}

[ "${GP_GET_SOURCE:-}" != 1 ] || return 0 2>/dev/null || exit 0

IMAGE="${GP_IMAGE:-@GP_IMAGE@}"
case "$IMAGE" in @*@) echo "get.sh: set GP_IMAGE to the image to install (the release's get.sh has it filled in)" >&2; exit 2 ;; esac

usage="usage: get.sh --name <agent name> --relay <relay url> --owner <owner public key> [--updater yes|no] [--folder <path>]... [--no-folders] [--yes]
       get.sh --name <agent name> --edit-folders [--folder <path>]... [--yes]"
name="" relay="" owner="" updater="" folders_given="" no_folders=0 yes=0 edit=0
while [ $# -gt 0 ]; do
    case "$1" in
        --name) name="${2:-}"; shift 2 || exit 2 ;;
        --relay) relay="${2:-}"; shift 2 || exit 2 ;;
        --owner) owner="${2:-}"; shift 2 || exit 2 ;;
        --updater) updater="${2:-}"; shift 2 || exit 2 ;;
        # One a line (a path with a line break is refused by the rule anyway).
        --folder) [ $# -ge 2 ] || { echo "$usage" >&2; exit 2; }; folders_given="$folders_given$2$nl"; shift 2 ;;
        --no-folders) no_folders=1; shift ;;
        --yes) yes=1; shift ;;
        --edit-folders) edit=1; shift ;;
        *) echo "get.sh: unknown argument $1" >&2; echo "$usage" >&2; exit 2 ;;
    esac
done
if [ -z "$name" ] || { [ "$edit" = 0 ] && { [ -z "$relay" ] || [ -z "$owner" ]; }; }; then echo "$usage" >&2; exit 2; fi
case "$updater" in ""|yes|no) ;; *) echo "get.sh: --updater is yes or no" >&2; exit 2 ;; esac

command -v docker >/dev/null 2>&1 || { echo "get.sh: docker is not installed; install Docker (Docker Desktop on macOS) first" >&2; exit 1; }
docker version --format '{{.Server.Version}}' >/dev/null 2>&1 || { echo "get.sh: Docker is not running; start it (Docker Desktop on macOS) and try again" >&2; exit 1; }

# gp_other_data <slug>: when a container gp-<slug> is here whose data is not in the volume gp-<slug>-data, says where the data is and
# what to do, and returns 0. This script would put a new agent, with a new key, in that agent's place.
gp_other_data() {
    _at="$(docker inspect --type container --format '{{range .Mounts}}{{if eq .Destination "/data"}}{{.Type}} {{if eq .Type "volume"}}{{.Name}}{{else}}{{.Source}}{{end}}{{end}}{{end}}' "gp-$1" 2>/dev/null)" || return 1
    case "$_at" in
        "volume gp-$1-data") return 1 ;;
        "volume "?*) _where="in the volume ${_at#volume }"; _do="update it by hand with that volume" ;;
        "bind "?*) _where="in the folder ${_at#bind }"; _do="update it by hand with that folder" ;;
        *) _where="in no volume or folder that Docker names"; _do="save what you need from it first" ;;
    esac
    echo "get.sh: nothing was changed, because the agent gp-$1 on this machine has its data $_where and not in the volume gp-$1-data, so a new agent with a new key would have taken its place: $_do (the quick start, under Update), or choose another --name for a new agent." >&2
}

if [ "$edit" = 1 ]; then
    slug="$(docker run --rm "$IMAGE" gp slug "$name" 2>/dev/null | sed -n 's/^GP_SLUG=//p')" || true
    [ -n "$slug" ] || { echo "get.sh: the name was refused" >&2; exit 1; }
    if gp_other_data "$slug"; then exit 1; fi
    # The agent's container is the one with its data volume at /data.
    vol="$(docker inspect --format '{{range .Mounts}}{{if eq .Destination "/data"}}{{.Name}}{{end}}{{end}}' "gp-$slug" 2>/dev/null)" || vol=""
    [ "$vol" = "gp-$slug-data" ] || { echo "get.sh: no agent gp-$slug with its data volume gp-$slug-data on this machine" >&2; exit 1; }
    IMAGE="$(docker inspect --format '{{.Config.Image}}' "gp-$slug")"
fi

gp_choose

# start_agent: runs the agent's container from the image, the data volume and the folders.
start_agent() {
    _old_ifs="$IFS"; IFS="$nl"; set -f
    # shellcheck disable=SC2086 # FOLDER_ARGS is one argument a line
    set -- $FOLDER_ARGS
    IFS="$_old_ifs"; set +f
    if [ -n "$FOLDER_JSON" ]; then
        set -- "$@" -e "GP_FOLDERS={\"home\":\"$(gp_json "$(gp_resolve "$HOME")")\",\"folders\":[$FOLDER_JSON]}"
    fi
    docker run -d --name "gp-$slug" --restart unless-stopped -v "gp-$slug-data:/data" "$@" "$IMAGE" >/dev/null
}

if [ "$edit" = 1 ]; then
    # The old container steps aside, stopped, and comes back if the new one does not start.
    docker rm -f "gp-$slug.old" >/dev/null 2>&1 || true
    docker stop "gp-$slug" >/dev/null
    docker rename "gp-$slug" "gp-$slug.old"
    if start_agent; then
        docker rm -f "gp-$slug.old" >/dev/null
        echo "get.sh: the agent runs again in container gp-$slug with the folders above, its data in volume gp-$slug-data" >&2
        exit 0
    fi
    docker rm -f "gp-$slug" >/dev/null 2>&1 || true
    docker rename "gp-$slug.old" "gp-$slug"
    docker start "gp-$slug" >/dev/null
    echo "get.sh: the new container did not start (on macOS, Docker Desktop may need the folder under Settings > Resources > File sharing); the agent runs as before" >&2
    exit 1
fi

[ "${GP_NO_PULL:-}" = 1 ] || docker pull "$IMAGE" >&2
slug="$(docker run --rm "$IMAGE" gp slug "$name" | sed -n 's/^GP_SLUG=//p')"
[ -n "$slug" ] || { echo "get.sh: the name was refused" >&2; exit 1; }
if gp_other_data "$slug"; then exit 1; fi # before init, which makes the volume and a key
out="$(docker run --rm -v "gp-$slug-data:/data" "$IMAGE" init --name "$name" --relay "$relay" --owner "$owner")" || { printf '%s\n' "$out" >&2; exit 1; }
if docker inspect --format '{{range .Config.Env}}{{println .}}{{end}}' "gp-$slug" 2>/dev/null | grep -q '^GP_FOLDERS=' && [ -z "$FOLDER_JSON" ]; then
    echo "get.sh: the folders the agent had before are not shared now: give them again with --folder (or --edit-folders later)" >&2
fi
docker rm -f "gp-$slug" >/dev/null 2>&1 || true
start_agent
echo "get.sh: the agent runs in container gp-$slug, its data in volume gp-$slug-data" >&2
if [ -z "$updater" ]; then
    if docker inspect "gp-$slug.updater" >/dev/null 2>&1; then
        updater=yes
    elif gp_tty; then
        printf '%s' "Let GHOST Protocol update itself? Yes: it takes each new release by itself, a day after it came out and between two tasks, and goes back when one does not work. A helper with control of Docker does it. You can have the agent ask you first at any time. No: you update by hand. [y/N] " >/dev/tty
        read -r answer </dev/tty || answer=""
        case "$answer" in [Yy]*) updater=yes ;; *) updater=no ;; esac
    else
        updater=no
    fi
fi
# -v: with the nameless /data volume Docker made for the helper. Never for the agent's own container, whose nameless volume may hold its key.
docker rm -f -v "gp-$slug.updater" >/dev/null 2>&1 || true
if [ "$updater" = yes ]; then
    docker run -d --name "gp-$slug.updater" --restart unless-stopped -v "$(gp_helper_socket):/var/run/docker.sock" "$IMAGE" updater --target "gp-$slug" >/dev/null
    echo "get.sh: the update helper runs in container gp-$slug.updater" >&2
else
    echo "get.sh: no update helper; the agent says when a new version is out, and the quick start says how to update by hand" >&2
fi
printf '%s\n' "$out" | grep '^GP_AGENT_PUBKEY='
