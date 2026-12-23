# shellcheck shell=bash
# claude-version.sh: what the installed Claude Code answers to --version, asked once for each installed version and kept in a file (the image's entrypoint and
# install/service/start source it). Sourced, never run.
#
#   claude_version_line <claude> <file>   prints the first line of `claude --version`; a failing status, and nothing, when it cannot be read
#
# The file holds what the answer belongs to (the program's own path with every link followed, its size and its time of change) and the answer. Another Claude Code
# is another program there, so its version is asked again. Nothing is kept, and the program is asked each time, when it is a script (which can start another
# program than it did before), when any of that cannot be read, or when the answer is not a version: an unreadable version is never remembered as one.
CLAUDE_VERSION_RE='^[0-9]+\.[0-9]+\.[0-9]+( .*)?$'

claude_version_key() {   # claude
    local path stamp magic
    path="$(readlink -f -- "$1" 2>/dev/null)" && [ -f "$path" ] || return 1
    IFS= read -r -n 2 magic <"$path" 2>/dev/null || true
    [ "$magic" != '#!' ] || return 1
    stamp="$(stat -L -c '%s %Y' -- "$path" 2>/dev/null || stat -L -f '%z %m' -- "$path" 2>/dev/null)" || return 1
    printf '%s %s' "$stamp" "$path"
}

claude_version_line() {   # claude file
    local key="" had_key="" had="" out
    [ -x "$1" ] || return 1
    key="$(claude_version_key "$1")" || key=""
    if [ -n "$key" ] && [ -f "$2" ] && [ ! -L "$2" ]; then
        { IFS= read -r had_key && IFS= read -r had; } <"$2" 2>/dev/null || had=""
        if [ "$had_key" = "$key" ] && [[ $had =~ $CLAUDE_VERSION_RE ]]; then printf '%s\n' "$had"; return 0; fi
    fi
    if command -v timeout >/dev/null 2>&1; then out="$(timeout 20 "$1" --version 2>/dev/null </dev/null | head -n 1)" || return 1
    else out="$("$1" --version 2>/dev/null </dev/null | head -n 1)" || return 1; fi
    [ -n "$out" ] || return 1
    if [ -n "$key" ] && [[ $out =~ $CLAUDE_VERSION_RE ]] && [ -d "${2%/*}" ]; then
        { printf '%s\n%s\n' "$key" "$out" >"$2.$$" && mv -f -- "$2.$$" "$2"; } 2>/dev/null || rm -f -- "$2.$$" 2>/dev/null
    fi
    printf '%s\n' "$out"
}
