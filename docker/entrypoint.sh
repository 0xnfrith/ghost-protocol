#!/bin/bash
# gp-entrypoint: run a GHOST Protocol agent inside the container.
#
#   agent    (default) set up the data volume, publish the agent's profile
#            (its name), wait for a Claude sign-in, then
#            hand over to install/service/start: one resumed conversation, the
#            persona, unattended mode with auto permissions, and the plugin's
#            session-id and turn-state hooks. start runs again if it ends.
#   version  print the image version.
#   claude … run claude directly (for checks such as: claude -p "say ok").
#   shell    a bash shell.
#   gp …     one of the image's commands (docker/gp/gp.mjs).
#   init …   set up the agent in the volume: gp init (docker/gp/init.mjs).
#   A container started with GP_BOOT_TOKEN and GP_ORDER_URL is an agent an order
#            service made: agent first runs gp hosted start (docker/gp/hosted.mjs).
#   updater --target <container>   the update helper (docker/gp/updater.mjs),
#            in a container of its own with the Docker socket. It alone runs as
#            root; everything else drops to the user node first.
#
# Started as root, every form but version and updater first starts the keeper
# (docker/keeper/gp-keeper), which holds the agent's key where node cannot read
# it, has it signed with by a user of its own (gp-key), and then runs this script
# again as node, with no way to more rights. Started as another user (docker run
# --user), there is no keeper, and the key stays in its file.
#
# The agent's settings live in the data volume (/data, see docker/gp/layout.mjs).
# A start with an env file still works: GP_RELAY_KEY, BUZZ_RELAY_URL,
# BUZZ_ALLOWED_PUBKEYS, BUZZ_AUTH_TAG, CLAUDE_CODE_OAUTH_TOKEN and GP_NAME seed
# the volume (docker/gp/setup.mjs).
set -euo pipefail

GP_ROOT=${GP_ROOT:-/opt/ghost-protocol}
VERSION=$(cat /etc/gp-image-version 2>/dev/null || echo unknown)
GPDIR=/data/.gp
NAME=agent
ROOT=/data/work
PLUGIN=ghost-protocol@ghost-protocol

log() { printf '%s gp-entrypoint[%s]: %s\n' "$(date -u +%FT%TZ)" "$VERSION" "$*"; }
state() { mkdir -p "$GPDIR" && printf '%s %s\n' "$1" "$(date -u +%FT%TZ)" >"$GPDIR/agent-state.tmp" && mv "$GPDIR/agent-state.tmp" "$GPDIR/agent-state"; }
# How long each step of a start takes, for the one line install/service/start logs just before it launches claude (GP_START_STEPS, "<step>=<milliseconds> ..."; GP_START_BEGAN, when the
# start began): step <name> [<its parts>] notes the time since the step before it. A part has its step's name and a dot before its own (hosted.pull) and is inside that step's time.
# Names and numbers only, so the line can hold no key, token or address.
now_ms() { NOW_MS=${EPOCHREALTIME//[!0-9]/}; NOW_MS=$((NOW_MS / 1000)); }
steps_begin() { now_ms; GP_START_BEGAN=$NOW_MS; STEP_FROM=$NOW_MS; GP_START_STEPS=""; }
step() {
    local p
    now_ms
    GP_START_STEPS="$GP_START_STEPS${GP_START_STEPS:+ }$1=$((NOW_MS - STEP_FROM))"
    STEP_FROM=$NOW_MS
    for p in ${2:-}; do [[ $p =~ ^[a-z-]+=[0-9]+$ ]] && GP_START_STEPS="$GP_START_STEPS $1.$p"; done
    return 0
}
# A helper that runs once and ends: killed by a signal (its exit is 128 or more, as when memory runs out), it is started again; any other end, good or bad, is its own.
again() {
    local rc
    while :; do
        rc=0; "$@" || rc=$?
        [ "$rc" -ge 128 ] || return 0
        sleep 5
    done
}

if [ "$(id -u)" = 0 ] && [ "${1:-agent}" != updater ]; then
    # A machine that runs this script without the image's keeper and its user (one built from the image's release files) drops as it always did.
    if [ "${1:-agent}" != version ] && [ -x /usr/local/lib/gp/gp-keeper ] && id -u gp-key >/dev/null 2>&1; then
        exec /usr/local/lib/gp/gp-keeper run "$0" "$@"
    fi
    exec setpriv --reuid=node --regid=node --init-groups -- "$0" "$@"
fi
# node's environment: HOME=/data (setpriv kept root's), and where the agent's
# own pip and npm installs go (docker/node-env.sh). The updater, which alone
# stays root, never gets it.
# A machine that runs this entrypoint without the file (one built from the
# image's release files, which set their own environment) goes on without it.
# shellcheck source=docker/node-env.sh
if [ "$(id -u)" != 0 ] && [ -r /usr/local/lib/gp/node-env.sh ]; then . /usr/local/lib/gp/node-env.sh; fi

case "${1:-agent}" in
    version) echo "ghost-protocol image $VERSION"; exit 0 ;;
    claude) shift; exec claude "$@" ;;
    shell) shift; exec bash "$@" ;;
    gp) shift; exec gp "$@" ;;
    init) shift; exec gp init "$@" ;;
    updater) shift; exec node /opt/gp/gp.mjs updater "$@" ;;
    agent) ;;
    *) exec "$@" ;;
esac

umask 077
steps_begin
# Claude Code's version, asked once for each installed version (install/lib/claude-version.sh; install/service/start keeps the same file). Without that file it is
# asked at each start.
if [ -r "$GP_ROOT/install/lib/claude-version.sh" ]; then
    # shellcheck source=install/lib/claude-version.sh
    . "$GP_ROOT/install/lib/claude-version.sh"
    claude_version=$(claude_version_line "$(command -v claude)" "/data/.local/state/ghost-protocol/$NAME/claude-version") || claude_version=""
else
    claude_version=$(claude --version 2>/dev/null | head -1) || claude_version=""
fi
log "starting (claude $claude_version)"
state starting
step claude-version
# There from here until claude is launched (install/service/start takes it away): one that is there now says that the last start did not get that far.
START_MARK=$GPDIR/start-unfinished
last_unfinished=0
[ ! -e "$START_MARK" ] || last_unfinished=1
: >"$START_MARK"
# On a machine that has come up since the last start, as after a sleep (another boot id; the uptime of a resumed machine says nothing), nothing is in memory yet, and reading Claude Code's program in is the longest wait of a start. It is read
# beside the steps below, which do not need it, so that the launch finds it there.
boot_id=$(cat /proc/sys/kernel/random/boot_id 2>/dev/null) || boot_id=""
if [ "$boot_id" != "$(cat "$GPDIR/boot-id" 2>/dev/null)" ]; then
    printf '%s\n' "$boot_id" >"$GPDIR/boot-id"
    ( cat "$(readlink -f "$(command -v claude)")" "$GP_ROOT"/install/lib/*.sh "$GP_ROOT/install/service/start" /opt/gp/*.mjs >/dev/null 2>&1 || true ) &
fi
# after_launch: waits until claude is launched and has had a few seconds to come up, at most two minutes. The helpers that run beside the agent and that nothing of
# its start waits for begin with it, so that they do not take the processor from the start. The two that carry the owner's word (gp stop watch, gp guard watch) are not among
# them: a stop or an allow sent while the machine slept is taken as soon as it ever was. On a volume that never started before, nothing is held back.
started_before=0
[ ! -e "$GPDIR/plugin-ready" ] || started_before=1
after_launch() {
    local _
    [ "$started_before" = 1 ] || return 0
    for _ in $(seq 1 240); do [ -e "$START_MARK" ] || break; sleep 0.5; done
    sleep 3
}
# A container an order service made (docker/gp/hosted.mjs) starts with GP_BOOT_TOKEN and GP_ORDER_URL and nothing else. The first start spends the token and keeps the
# agent's key in the volume; every start pulls the config and the skills pack. With neither set and no earlier boot it prints GP_HOSTED=none and changes nothing.
# An order service that puts its two values in a file (GP_BOOT_FILE) may start the container before the file is there, or while it is still empty: wait for it, on a volume
# that has not booted and has no agent (its signer says so: gp has-agent, asked last, because it is a program to start).
while [ -n "${GP_BOOT_FILE:-}" ] && [ ! -e "$GPDIR/hosted.json" ] && [ ! -s "$GP_BOOT_FILE" ] && ! gp has-agent >/dev/null; do
    state waiting-for-boot
    sleep 3
done
step boot-file
if ! h=$(gp hosted start); then
    state error
    log "hosted: $(printf '%s\n' "$h" | sed -n 's/^GP_ERROR=//p' | head -1): $(printf '%s\n' "$h" | sed -n 's/^GP_ERROR_MESSAGE=//p' | head -1)"
    # Slowly, so a container that restarts on exit does not spin.
    sleep 30
    exit 2
fi
unset GP_BOOT_TOKEN GP_ORDER_URL # hosted.json keeps the address
step hosted "$(printf '%s\n' "$h" | sed -n 's/^GP_STEPS=//p' | head -1)"
hosted=0
[ -e "$GPDIR/hosted.json" ] && hosted=1

# A paused agent (docs/hosted.md, "A pause"): its machine should be stopped, so one that something started meanwhile starts no agent and answers nobody. It says that it is up, so that the order service can stop it, and asks again
# every half a minute whether the pause is over.
while [ "$hosted" = 1 ] && [ "$(jq -r '.paused // false' "$GPDIR/hosted.json" 2>/dev/null)" = true ]; do
    state paused
    gp hosted report idle >/dev/null 2>&1 || true
    sleep 30
    gp hosted sync >/dev/null 2>&1 || true
done

# A hosted agent says when it is busy and when it is idle (gp hosted pulse), from here on, so a sign-in that waits for its owner counts as work too.
pulse_pid=""
if [ "$hosted" = 1 ]; then
    ( while :; do gp hosted pulse >/dev/null 2>&1 || true; sleep 15; done ) &
    pulse_pid=$!
fi
# A hosted agent's waking gifs, put once on its own relay (gp hosted gifs): in the background, so neither their upload nor its failure holds up or stops the start.
if [ "$hosted" = 1 ]; then
    ( after_launch; again gp hosted gifs 2>/dev/null | sed -n 's/^GP_GIFS=/waking gifs: /p' >&2 || true ) &
fi
# With GP_SETUP_STEPS=1 the setup prints a line of its parts' times before its result.
r=$(GP_SETUP_STEPS=1 node /opt/gp/setup.mjs) || true
setup_steps=$(printf '%s\n' "$r" | sed -n 's/^steps //p' | head -1)
r=$(printf '%s\n' "$r" | sed '/^steps /d')
if [ "$r" != ok ]; then
    state "error"
    log "setup: $r"
    # Slowly, so a container that restarts on exit does not spin.
    sleep 30
    exit 2
fi
unset GP_RELAY_KEY
step setup "$setup_steps"

# The agent's own Buzz profile, its name from init (docker/gp/profile.mjs):
# sent once the relay takes it, again only after a new name. It runs from
# here, before the Claude sign-in, so the name shows while that waits.
# A Desktop bridge agent (Buzz Desktop holds its key: adapters/buzz/README.md, "Desktop bridge") has no key here to sign
# its profile with: Desktop keeps the name and picture it was made with. Its Buzz servers reach Desktop through the hub
# that `gp bridge` serves at GP_BRIDGE_SOCKET.
bridged=0
[ "$(jq -r '.bridge // false' "$GPDIR/config.json" 2>/dev/null || true)" = true ] && bridged=1
if [ "$bridged" = 1 ]; then
    GP_BRIDGE_SOCKET=${GP_BRIDGE_SOCKET:-/tmp/gp-bridge/hub.sock}
    export GP_BRIDGE_SOCKET
    sleep infinity &
else
    ( after_launch; again gp profile publish --retry 2>>"$GPDIR/profile.log" >/dev/null ) &
fi
profile_pid=$!

# The plugin, from the image's own checkout (a directory marketplace). A new
# image tag brings a new checkout; the refresh picks it up.
#
# These commands need no Anthropic account, but each of them trades the token of
# a workload identity federation sign-in when it can see one (its variables, or
# its profile in Claude Code's Anthropic configuration directory), and a token is
# good for one exchange: the four of them at a start would use up the one that
# the agent's own claude is about to need, and it would be refused. So they run
# with that sign-in hidden: the variables that name it unset, and the
# configuration directory an empty one (it holds profiles; the plugins are in
# ~/.claude, which they still see).
#
# They start Claude Code four times, and they change something only after a first start, another image, another version of the plugin or another Claude Code. So
# what they last ended for is kept (plugin-ready), and a start that finds the same, with the plugin and its marketplace still where Claude Code has them and the
# start before it finished, does not run them. In any doubt they run, as they do when Claude Code's version cannot be read.
plugin_cmd() {
    env -u ANTHROPIC_FEDERATION_RULE_ID -u ANTHROPIC_ORGANIZATION_ID -u ANTHROPIC_IDENTITY_TOKEN_FILE \
        -u ANTHROPIC_IDENTITY_TOKEN -u ANTHROPIC_PROFILE ANTHROPIC_CONFIG_DIR="$plugin_dir" claude plugin "$@"
}
plugin_ready=$GPDIR/plugin-ready
plugin_version=$(jq -r '.version // empty' "$GP_ROOT/.claude-plugin/plugin.json" 2>/dev/null) || plugin_version=""
plugin_want="$VERSION|$plugin_version|$claude_version"
plugin_is_ready() {
    local at plugins=/data/.claude/plugins
    [ "$last_unfinished" = 0 ] && [ -n "$plugin_version" ] && [ -n "$claude_version" ] || return 1
    [ -f "$plugin_ready" ] && [ "$(cat "$plugin_ready")" = "$plugin_want" ] || return 1
    # Claude Code's own records: this version is the one installed, and its marketplace is this checkout.
    # shellcheck disable=SC2016 # jq's own variables
    at=$(jq -rn --arg p "$PLUGIN" --arg v "$plugin_version" --arg r "$GP_ROOT" --slurpfile i "$plugins/installed_plugins.json" --slurpfile m "$plugins/known_marketplaces.json" \
        '$i[0].plugins[$p][0] | select(.version == $v and $m[0]["ghost-protocol"].source.path == $r) | .installPath' 2>/dev/null) || return 1
    [ -n "$at" ] && [ -e "$at/.claude-plugin/plugin.json" ]
}
if ! plugin_is_ready; then
    rm -f "$plugin_ready"
    plugin_dir=$(mktemp -d)
    if ! plugin_cmd marketplace list 2>/dev/null | grep -q ghost-protocol; then
        plugin_cmd marketplace add "$GP_ROOT" >/dev/null
    fi
    if plugin_cmd list 2>/dev/null | grep -q "$PLUGIN"; then
        plugin_cmd marketplace update ghost-protocol >/dev/null 2>&1 || true
        plugin_cmd update "$PLUGIN" >/dev/null 2>&1 || true
    else
        plugin_cmd install "$PLUGIN" >/dev/null
    fi
    rm -rf "$plugin_dir"
    printf '%s\n' "$plugin_want" >"$plugin_ready.tmp" && mv "$plugin_ready.tmp" "$plugin_ready"
fi
step plugins

# A Claude sign-in: a setup token (gp claude token), Claude Code's own
# sign-in (gp claude login) with the owner's plan or their Console account, or
# a workload identity federation sign-in. Until one is there the agent waits,
# at its start and again after a sign-out (gp claude logout).
#
# A Console sign-in is an API key that Claude Code made and keeps in its own
# file (primaryApiKey), or a user_oauth profile with a stored credential.
#
# A federation sign-in is how Claude Code itself reads one (its authentication
# page, "Anthropic profiles and federation credentials"): the variables that
# name the federation rule, the organization and the identity token (a file
# that something else keeps fresh, such as a cloud host's projected token), or
# the active profile of Claude Code's Anthropic configuration directory when
# its authentication type is oidc_federation. Nothing here reads the token or
# trades it: Claude Code does, and again before each access token ends.
federated() {
    local dir profile
    if [ -n "${ANTHROPIC_FEDERATION_RULE_ID:-}" ] && [ -n "${ANTHROPIC_ORGANIZATION_ID:-}" ] \
        && { [ -n "${ANTHROPIC_IDENTITY_TOKEN_FILE:-}" ] || [ -n "${ANTHROPIC_IDENTITY_TOKEN:-}" ]; }; then
        return 0
    fi
    dir=${ANTHROPIC_CONFIG_DIR:-/data/.config/anthropic}
    profile=${ANTHROPIC_PROFILE:-$(head -n 1 "$dir/active_config" 2>/dev/null | tr -d '[:space:]')}
    case ${profile:-default} in *[!A-Za-z0-9._-]*) return 1 ;; esac
    [ "$(jq -r '.authentication.type // empty' "$dir/configs/${profile:-default}.json" 2>/dev/null)" = oidc_federation ]
}
# The active profile, when it is a sign-in of the owner's own (user_oauth) with a stored credential.
own_profile() {
    local dir profile
    dir=${ANTHROPIC_CONFIG_DIR:-/data/.config/anthropic}
    profile=${ANTHROPIC_PROFILE:-$(head -n 1 "$dir/active_config" 2>/dev/null | tr -d '[:space:]')}
    case ${profile:-default} in *[!A-Za-z0-9._-]*) return 1 ;; esac
    [ "$(jq -r '.authentication.type // empty' "$dir/configs/${profile:-default}.json" 2>/dev/null)" = user_oauth ] \
        && jq -e '.access_token // "" | . != ""' "$dir/credentials/${profile:-default}.json" >/dev/null 2>&1
}
signed_in() {
    [ -s "$GPDIR/claude-token" ] && return 0
    [ -n "$(jq -r '.claudeAiOauth.accessToken // empty' /data/.claude/.credentials.json 2>/dev/null)" ] && return 0
    jq -e '.primaryApiKey // "" | . != ""' /data/.claude.json >/dev/null 2>&1 && return 0
    federated || own_profile
}
# After a sign-in a hosted agent keeps that it had one (signed-in), and what the wait for it handled is done with (signin.json): a wait that comes later is a new one, which says that the sign-in
# ended and reads the owner's messages from then on (docker/gp/signin.mjs).
stopping=0
signin_pid=""
wait_for_sign_in() {
    local rc _
    state needs-claude
    log "waiting for a Claude sign-in (gp claude login, which loads claude.ai connectors; gp claude login --console, an account that costs by use, or gp claude token, which do not; a hosted agent also asks its owner on Buzz)"
    # A hosted agent's owner is not at a terminal: gp claude signin-buzz posts the sign-in link in their DM and takes the code they paste back (docker/gp/signin.mjs).
    if [ "$hosted" = 1 ]; then
        gp claude signin-buzz >/dev/null 2>>"$GPDIR/signin.log" &
        signin_pid=$!
    fi
    until signed_in || [ "$stopping" = 1 ]; do
        sleep 3
        # The one that asks the owner, killed (its exit is a signal's), asks again, unless the agent is stopping, which kills it too; one that ended by itself has said all it has to say.
        if [ -n "$signin_pid" ] && ! kill -0 "$signin_pid" 2>/dev/null; then
            rc=0; wait "$signin_pid" || rc=$?
            signin_pid=""
            if [ "$rc" -ge 128 ] && [ "$stopping" = 0 ]; then
                gp claude signin-buzz >/dev/null 2>>"$GPDIR/signin.log" &
                signin_pid=$!
            fi
        fi
    done
    if [ -n "$signin_pid" ]; then
        # A stop that came just as it was started did not have its pid yet: it is ended here, not waited for.
        [ "$stopping" = 0 ] || kill "$signin_pid" 2>/dev/null || true
        # It says it is done and marks the code messages as delivered once the sign-in is there: give it a few seconds for that.
        for _ in $(seq 1 20); do kill -0 "$signin_pid" 2>/dev/null || break; sleep 1; done
        kill "$signin_pid" 2>/dev/null || true
        signin_pid=""
    fi
}
rm -rf "$GPDIR"/signin-beside.* # of a sign-in that a stop cut off
signed_in || wait_for_sign_in
note_sign_in() {
    [ "$hosted" = 1 ] || return 0
    rm -f "$GPDIR/signin.json"
    : >"$GPDIR/signed-in"
}
note_sign_in
# The owner asked to change the Claude account of an agent that is signed in (/login console, docker/gp/stop.mjs): gp claude signin-buzz asks for the new sign-in, and ends when that has worked and is in its place, or when it came
# to nothing (it failed, no code came in 15 minutes, the owner cancelled). The old sign-in stays until then, so either way the agent starts again. Killed, it is started again, as in the wait.
change_sign_in() {
    local rc
    state needs-claude
    log "the owner changes the Claude account; the sign-in there is stays until the new one has worked"
    while [ "$stopping" = 0 ]; do
        gp claude signin-buzz >/dev/null 2>>"$GPDIR/signin.log" &
        signin_pid=$!
        rc=0
        while kill -0 "$signin_pid" 2>/dev/null; do rc=0; wait "$signin_pid" || rc=$?; done
        signin_pid=""
        [ "$rc" -ge 128 ] || break
        sleep 3
    done
    # A stop leaves the note: the next start goes on with it, for what is left of the time.
    [ "$stopping" = 1 ] || rm -f "$GPDIR/signin-change.json"
}
# A sign-in can end while the agent runs (revoked, run out): Claude Code then empties it, and every turn fails without a word to the owner. For a hosted agent this ends claude once there is no sign-in at two looks
# in a row (one look could fall into a file that is being written), and the loop below waits for a new one, as a first start does.
end_when_signed_out() {
    local missed=0
    while sleep 5; do
        if signed_in; then missed=0; continue; fi
        missed=$((missed + 1))
        [ "$missed" -ge 2 ] || continue
        # A session that is not up yet is ended at a later look.
        if tmux -L "$NAME" kill-server 2>/dev/null; then
            log "the Claude sign-in has ended; the agent stops and asks for a new one"
            return 0
        fi
    done
}

step sign-in

# The release check and the agent's notes (docker/gp/watch.mjs): a newer
# version to ask the operator about, and the confirm after an update.
( after_launch; while :; do gp update watch 2>>"$GPDIR/update-watch.log" >/dev/null || true; sleep 5; done ) &
watch_pid=$!

# A hosted agent pulls its config again every few minutes (new senders, a new pack) and tells its order service how it is: error after a failed pull, online after a good one.
sync_pid=""
if [ "$hosted" = 1 ]; then
    ( while :; do sleep 300; gp hosted heartbeat >/dev/null 2>&1 || true; done ) &
    sync_pid=$!
fi

# A hosted agent's owner can stop it from Buzz: `!cancel` or `/stop` ends the turn under way and the jobs it left running, and the owner's `!restart` or `/restart` restarts its session in
# place (gp stop watch, docker/gp/stop.mjs).
stop_pid=""
if [ "$hosted" = 1 ]; then
    ( while :; do gp stop watch >/dev/null 2>>"$GPDIR/stop.log" || true; sleep 5; done ) &
    stop_pid=$!
fi

# A hosted agent's owner decides which Buzz tools that delete something it may use: their signed `/allow <tool>` is kept and answered (gp guard watch, docker/gp/guard.mjs), and the plugin's
# hosted-guard hook checks it on every call. The hook acts only where GP_GUARD_FILE is set, which is below, for a hosted agent alone.
guard_pid=""
if [ "$hosted" = 1 ]; then
    ( while :; do gp guard watch >/dev/null 2>>"$GPDIR/guard.log" || true; sleep 5; done ) &
    guard_pid=$!
fi

# A hosted agent's brand is one Buzz git repository that its machines share: the first round sets the working tree up, then a round every minute saves what changed and brings the others' changes in
# while the agent is not working (gp brand watch, docker/gp/brand.mjs). With no brand repository chosen yet it does nothing.
brand_pid=""
if [ "$hosted" = 1 ]; then
    ( after_launch; while :; do gp brand watch >/dev/null 2>>"$GPDIR/brand.log" || true; sleep 5; done ) &
    brand_pid=$!
fi

pid=""
signed_out_pid=""
# shellcheck disable=SC2317,SC2329 # run by the trap
stop() {
    stopping=1
    log "stopping"
    [ "$hosted" = 0 ] || timeout 5 gp hosted report stopping >/dev/null 2>&1 || true
    [ -z "$pid" ] || kill -TERM "$pid" 2>/dev/null || true
    kill -TERM "$watch_pid" "$profile_pid" ${sync_pid:+"$sync_pid"} ${pulse_pid:+"$pulse_pid"} ${stop_pid:+"$stop_pid"} ${guard_pid:+"$guard_pid"} ${brand_pid:+"$brand_pid"} ${signin_pid:+"$signin_pid"} ${signed_out_pid:+"$signed_out_pid"} 2>/dev/null || true
    tmux -L "$NAME" kill-server 2>/dev/null || true
}
trap stop TERM INT

quick=0
# The start prompt an operator set, if any (install/service/start reads GP_START_PROMPT). The owner's /restart (gp stop watch, docker/gp/stop.mjs) leaves one first prompt for the next start
# alone, so the restarted agent says in the owner's thread what loaded; it is taken here, given to that one start, and gone after it.
base_start_prompt="${GP_START_PROMPT:-}"
while [ "$stopping" = 0 ]; do
    if [ "$hosted" = 1 ] && signed_in && [ -e "$GPDIR/signin-change.json" ]; then
        change_sign_in
        [ "$stopping" = 0 ] || break
        note_sign_in
        quick=0
        step sign-in
    fi
    # The owner signed out (gp claude logout), or the sign-in ended by itself.
    if ! signed_in; then
        rm -f "$GPDIR/signin-change.json"
        wait_for_sign_in
        [ "$stopping" = 0 ] || break
        note_sign_in
        quick=0
        step sign-in
    fi
    if [ -s "$GPDIR/restart-prompt" ]; then
        mv -f "$GPDIR/restart-prompt" "$GPDIR/start-prompt.once"
        GP_START_PROMPT="$GPDIR/start-prompt.once"; export GP_START_PROMPT
    else
        rm -f "$GPDIR/start-prompt.once"
        if [ -n "$base_start_prompt" ]; then GP_START_PROMPT="$base_start_prompt"; export GP_START_PROMPT; else unset GP_START_PROMPT; fi
    fi
    # Read at each start, so a new tag or sign-in reaches the next claude.
    unset CLAUDE_CODE_OAUTH_TOKEN BUZZ_AUTH_TAG GP_GUARD_FILE GP_GUARD_OWNER
    if [ "$hosted" = 1 ]; then
        GP_GUARD_FILE="$GPDIR/guard.json"
        GP_GUARD_OWNER=$(jq -r '.owner // empty' "$GPDIR/config.json" 2>/dev/null || true)
        export GP_GUARD_FILE GP_GUARD_OWNER
    fi
    if [ -s "$GPDIR/claude-token" ]; then CLAUDE_CODE_OAUTH_TOKEN=$(cat "$GPDIR/claude-token"); export CLAUDE_CODE_OAUTH_TOKEN; fi
    if [ -s "$GPDIR/auth-tag" ]; then BUZZ_AUTH_TAG=$(cat "$GPDIR/auth-tag"); export BUZZ_AUTH_TAG; fi
    state running
    # A note for the agent (gp notes) comes with a prompt, as the notes hook's context (an idle agent is typed one fixed line by gp update watch). A start with a note due and no first prompt of any kind (neither the
    # operator's nor the owner's restart) gets one, which only says there is a note, so that the note is acted on without waiting for a message.
    if [ -z "${GP_START_PROMPT:-}" ] && timeout 20 gp notes start-prompt "$GPDIR/start-prompt.once" >/dev/null 2>&1; then
        GP_START_PROMPT="$GPDIR/start-prompt.once"; export GP_START_PROMPT
    fi
    [ "$hosted" = 0 ] || gp hosted report online >/dev/null 2>&1 &
    began=$(date +%s)
    step notes
    GP_START_STEPS="$GP_START_STEPS" GP_START_BEGAN="$GP_START_BEGAN" GP_START_MARK="$START_MARK" "$GP_ROOT/install/service/start" --root "$ROOT" --name "$NAME" &
    pid=$!
    if [ "$hosted" = 1 ]; then
        end_when_signed_out &
        signed_out_pid=$!
    fi
    rc=0
    wait "$pid" || rc=$?
    # A signal ends the first wait early; wait again for start itself.
    while kill -0 "$pid" 2>/dev/null; do wait "$pid" || rc=$?; done
    pid=""
    [ -z "$signed_out_pid" ] || kill "$signed_out_pid" 2>/dev/null || true
    signed_out_pid=""
    [ "$stopping" = 0 ] || break
    if [ $(($(date +%s) - began)) -lt 60 ]; then quick=$((quick + 1)); else quick=0; fi
    if [ "$quick" -ge 3 ]; then
        state error
        : >"$START_MARK" # the next start takes nothing for granted
        log "start ended quickly three times in a row (last exit $rc); giving up, so the container restarts"
        exit 1
    fi
    log "start ended (exit $rc); starting it again"
    steps_begin
    state starting
    sleep 2
done
state stopped
exit 0
