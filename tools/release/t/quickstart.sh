#!/usr/bin/env bash
# The quick start (docs/quick-start.md), README.md and AGENTS.md against the tree: the parts the plan names are there, every gp command
# and installer option it shows exists, the way a stranger takes is told the same in each, and they pass the scan's public words.
# No network, no secret.
# The checks hand small scripts to bash -c in single quotes, with their values as arguments: that is on purpose.
# shellcheck disable=SC2016
set -u
ROOT=$(cd "$(dirname "${BASH_SOURCE[0]}")/../../.." && pwd)
DOC=$ROOT/docs/quick-start.md
pass=0
fail=0
check() {
  local n=$1
  shift
  if "$@" >/dev/null 2>&1; then pass=$((pass + 1)); echo "ok    $n"; else fail=$((fail + 1)); echo "FAIL  $n"; fi
}
[ -f "$DOC" ] || { echo "FAIL  docs/quick-start.md is missing"; exit 1; }

for h in "What you need" "Install, the Buzz way" "Install, the terminal way" "The relay setting: owner attestations on" "Docker Desktop on a laptop" "The model and the workspace" "Update" "The way back" "Stop, restart, remove"; do
  check "has the section: $h" grep -qx "## $h" "$DOC"
done
check "says the agent does not read forum channels yet, and the channel asks the relay for no forum post" bash -c 'grep -qF "It does not read forum channels yet." "$1" && grep -qF "KIND_MESSAGE = 9;" "$2" && ! grep -qE "4500[13]" "$2"' _ "$DOC" "$ROOT/adapters/buzz/src/relay.mjs"
check "has no work-in-progress label" bash -c "! grep -qi 'work in progress' '$DOC'"

# The Buzz way is enough for someone who has only the Buzz app: where the plugin is, the form as the plugin draws it, the agent's
# names in Docker, and what Delete removes.
BUZZ=$(sed -n '/^## Install, the Buzz way$/,/^## Install, the terminal way$/p' "$DOC")
check "the Buzz way says it needs the desktop app" grep -q 'Buzz \*\*desktop\*\* app' <<<"$BUZZ"
check "the Buzz way gives the plugin's repository" grep -qF 'https://github.com/0xnfrith/buzz-plugins' <<<"$BUZZ"
check "the Buzz way gives the install's buttons" bash -c "grep -q 'Manage plugins' <<<\"\$1\" && grep -q 'Install plugin' <<<\"\$1\"" _ "$BUZZ"
check "the Buzz way names the Harness" grep -q 'as the \*\*Harness\*\*' <<<"$BUZZ"
# at <text>: the number of the Buzz section's first line holding <text> (empty when none does).
at() { grep -nF -e "$1" <<<"$BUZZ" | head -n 1 | cut -d: -f1; }
claude_q=$(at '**Your Claude account**')
update_q=$(at '**Let GHOST Protocol update itself?**')
press=$(at 'Press **Create agent**')
check "the Buzz way names the button Create agent, never a bare Create" bash -c "[ -n \"\$1\" ] && ! grep -qF '**Create**' <<<\"\$2\"" _ "$press" "$BUZZ"
check "the Buzz way asks the Claude and update questions before Create agent is pressed" \
  bash -c "[ -n \"\$1\" ] && [ -n \"\$2\" ] && [ -n \"\$3\" ] && [ \"\$1\" -lt \"\$3\" ] && [ \"\$2\" -lt \"\$3\" ]" _ "$claude_q" "$update_q" "$press"
check "the Buzz way says Create agent waits for both questions" grep -qF '**Create agent** is held back until both are answered' <<<"$BUZZ"
check "the Buzz way names the container and the volume" bash -c "grep -qF '\`gp-<name>\`' <<<\"\$1\" && grep -qF '\`gp-<name>-data\`' <<<\"\$1\"" _ "$BUZZ"
check "the Buzz way says, on Delete agent's own line, that it removes the memory" grep -qE '^\*\*Delete agent\*\* .*data volume.*memory' <<<"$BUZZ"
check "the Buzz way says Delete leaves the container and volume when Buzz lost the name" \
  bash -c "grep -E '^\*\*Delete agent\*\* ' <<<\"\$1\" | grep -qF 'Delete leaves the container and the volume in Docker'" _ "$BUZZ"

# What a stranger needs, said in the quick start itself: a paid Claude plan, where a relay comes from and the relay admin's step, when
# Claude is connected, and the links to the plugin's README and to AGENTS.md.
NEED=$(sed -n '/^## What you need$/,/^## Install, the Buzz way$/p' "$DOC")
RELAY=$(sed -n '/^## The relay setting: owner attestations on$/,/^## Docker Desktop on a laptop$/p' "$DOC")
check "What you need: a paid Claude plan, not the free plan" \
  bash -c 'grep -qF "**A paid Claude plan**: Pro, Max, Ultra, Team or Enterprise. The free plan does not include Claude Code" <<<"$1"' _ "$NEED"
check "What you need: where a relay comes from" \
  bash -c 'grep -qF "**Or create a community** in Buzz (it needs an account)" <<<"$1" && grep -qF "(https://github.com/block/buzz#i-want-my-own-hosted-relay)" <<<"$1"' _ "$NEED"
check "What you need: the relay must have owner attestations on (off by default); a relay without it is not supported yet" \
  bash -c 'grep -qF "The relay must have owner attestations on: its admin sets \`BUZZ_ALLOW_NIP_OA_AUTH=true\`, which is off by default" <<<"$1" && grep -qF "A relay without it is not supported yet" <<<"$1"' _ "$NEED"
check "the relay setting names the relay's option" grep -qF '`BUZZ_ALLOW_NIP_OA_AUTH=true`' <<<"$RELAY"
check "the relay setting says owner attestations are needed, and a relay without them is not supported yet" \
  bash -c 'grep -qF "GHOST Protocol needs a relay with owner attestations on" <<<"$1" && grep -qF "A relay without it is not supported yet." <<<"$1"' _ "$RELAY"
check "the relay setting keeps the symptom: not a relay member, refused-not-member" \
  bash -c 'grep -qF "is refused with \"not a relay member\"" <<<"$1" && grep -qF "GP_RELAY=refused-not-member" <<<"$1"' _ "$RELAY"
check "the relay setting gives one cure: turn owner attestations on, then restart the agent" \
  bash -c 'grep -qF "The cure is to **turn owner attestations on** at the relay" <<<"$1" && grep -qF "docker restart gp-my-agent" <<<"$1"' _ "$RELAY"
check "the relay setting has no numbered list of ways out" bash -c '! grep -qE "^[0-9]+\. " <<<"$1"' _ "$RELAY"
check "every link to the relay setting points at its heading" \
  bash -c 'grep -qF "](#the-relay-setting-owner-attestations-on)" "$1" && ! grep -oE "\]\(#the-relay-setting[a-z-]*\)" "$1" | grep -qvF "(#the-relay-setting-owner-attestations-on)"' _ "$DOC"
check "the Buzz way says when Claude is connected, for each way" \
  bash -c 'grep -qF "**When Claude is connected:** with a setup token pasted in the form, **Create agent** signs the agent in to Claude itself, after it hands the agent your attestation" <<<"$1" && grep -qF "With the address, **Create agent** leaves the agent waiting for Claude" <<<"$1"' _ "$BUZZ"
# Claude's own sign-in at an address leads, because only with it does Claude Code load the owner's claude.ai connectors; a setup token is the
# fallback, and says so (Claude Code's authentication page: a long-lived token cannot fetch claude.ai connectors).
check "the Buzz way leads with the sign-in at an address, and says a setup token brings no claude.ai connectors" \
  bash -c 'grep -qF "**Your Claude account**: sign in at an address (recommended, and chosen when the form opens: your claude.ai connectors load)" <<<"$1" && grep -qF "or paste a setup token (run \`claude setup-token\` on a computer with Claude Code; no claude.ai connectors)" <<<"$1"' _ "$BUZZ"
check "the terminal way's sign-in leads with gp claude login, and the token is the fallback with no claude.ai connectors" \
  bash -c 'grep -qF "**Sign in with a code (recommended).**" "$1" && grep -qF "**Or paste a setup token (no claude.ai connectors).**" "$1" && [ "$(grep -nF "**Sign in with a code (recommended).**" "$1" | cut -d: -f1)" -lt "$(grep -nF "**Or paste a setup token" "$1" | cut -d: -f1)" ]' _ "$DOC"
check "the quick start says gp claude login removes a setup token the agent had (docker/gp/claude.mjs)" \
  bash -c 'grep -qF "a setup token the agent had is removed, so the new sign-in is the one it uses" "$1" && grep -qF "unlinkSync(L.token)" "$2"' _ "$DOC" "$ROOT/docker/gp/claude.mjs"
# The other account, a Claude Console one: what it means is said before the command that chooses it, in each doc and in the owner's DM, and no doc says that a key can be pasted.
check "the quick start, README and AGENTS.md say a Console account costs by use and brings no claude.ai connectors, and name its command" \
  bash -c 'for f in "$@"; do grep -qF "gp claude login --console" "$f" && grep -qF "costs by use, billed to" "$f" && grep -qE "claude.ai connectors( \(mail, calendar, files\))? do not load with it" "$f" || exit 1; done' _ "$DOC" "$ROOT/README.md" "$ROOT/AGENTS.md"
check "the terminal way says what a Console account means before its command, after the two ways of a plan" \
  bash -c 'n() { grep -nF "$1" "$2" | head -1 | cut -d: -f1; }; [ "$(n "**Or paste a setup token" "$1")" -lt "$(n "**Or sign in with your own Claude Console account (costs by use).** Know this first:" "$1")" ]' _ "$DOC"
check "gp claude login --console is Claude Code's own Console sign-in, and the plan's is the default" grep -qF '["auth", "login", byUse ? "--console" : "--claudeai"]' "$ROOT/docker/gp/claude.mjs"
check "the docs say the image takes no API key that is pasted, and nothing in it reads one" \
  bash -c 'grep -qF "the agent takes no API key that you paste" "$1/docs/quick-start.md" && grep -qF "The image takes no API key that you paste" "$1/README.md" && grep -qF "the image takes no API key that somebody pastes" "$1/AGENTS.md" && ! grep -rqF ANTHROPIC_API_KEY "$1"/docker/gp/*.mjs "$1/docker/entrypoint.sh" "$1/docker/Dockerfile"' _ "$ROOT"
check "a Console sign-in's key is where the quick start says, and the entrypoint and signedin.mjs both count it" \
  bash -c 'grep -qF "/data/.claude.json" "$1/docs/quick-start.md" && grep -qF ".primaryApiKey" "$1/docker/entrypoint.sh" && grep -qF "readJson(L.claudeJson).primaryApiKey" "$1/docker/gp/signedin.mjs"' _ "$ROOT"
check "the quick start and AGENTS.md say how the owner changes over" bash -c 'grep -qF "gp claude logout" "$1" && grep -qF "gp claude logout" "$2"' _ "$DOC" "$ROOT/AGENTS.md"
check "AGENTS.md says how an agent on a token switches to the sign-in that loads claude.ai connectors" \
  grep -qF "**An agent signed in by token that should have its claude.ai connectors** switches once" "$ROOT/AGENTS.md"
check "README and AGENTS.md lead with the sign-in at an address" \
  bash -c 'grep -qF "by signing in at an address (recommended: the one way your claude.ai connectors load in the agent)" "$1" && grep -qF "by signing in at an address the agent shows (recommended:" "$2"' _ "$ROOT/README.md" "$ROOT/AGENTS.md"
check "the Buzz way links the plugin's README" grep -qF '](https://github.com/0xnfrith/buzz-plugins/tree/main/plugins/ghost-protocol)' <<<"$BUZZ"
check "the Buzz way links AGENTS.md" grep -qF '](../AGENTS.md)' <<<"$BUZZ"

# Every `gp <command>` it shows is one that gp has.
cmds=$(sed -n '/^const COMMANDS = {/,/^};/p' "$ROOT/docker/gp/gp.mjs" | sed -n 's/^  "\{0,1\}\([a-z-]*\)"\{0,1\}: .*/\1/p')
for c in $(grep -oE '(docker exec( -i)? gp-[a-z-]+ gp|docker run --rm [^ ]+ gp) [a-z-]+' "$DOC" | awk '{print $NF}' | sort -u); do
  check "gp has the command '$c'" grep -qx "$c" <<<"$cmds"
done
# The updates an agent takes by itself: what the quick start says of them is what the code does.
UPD=$(sed -n '/^## Update$/,/^## The way back$/p' "$DOC")
check "quick start: a release is taken a day after it came out, at most once in 24 hours, as the code has it" \
  bash -c 'grep -qF "a day after it came out" <<<"$1" && grep -qF "at most once in 24 hours" <<<"$1" && grep -qF "export const DAY_MS = 24 * 60 * 60 * 1000;" "$2" && grep -qF "r.at <= now" "$2" && grep -qF "abs(now - last) >= DAY_MS" "$2"' _ "$UPD" "$ROOT/docker/gp/autoupdate.mjs"
check "quick start: both sides of the switch are values the settings take" \
  bash -c 'grep -qx " *docker exec gp-my-agent gp owner set updates ask" <<<"$1" && grep -qF "gp owner set updates auto" <<<"$1" && grep -qF "UPDATES = [\"auto\", \"ask\"]" "$2"' _ "$UPD" "$ROOT/hooks/lib/owner-settings.mjs"
check "quick start: after a restart of the computer the agent waits for the owner's sign-in" grep -qF 'the agent comes back once you have signed in and Docker Desktop has started' <<<"$UPD"
check "both installers ask with what a yes means: by itself, a day later, between two tasks, a way back, a switch" \
  bash -c 'for f in "$@"; do for w in "by itself" "a day after it came out" "between two tasks" "goes back when one does not work" "ask you first"; do grep "Let GHOST Protocol update itself?" "$f" | grep -qF "$w" || exit 1; done; done' _ "$ROOT/docker/get.sh" "$ROOT/docker/get.ps1"
for w in request rollback; do check "gp update $w exists" grep -q "$w" "$ROOT/docker/gp/update.mjs"; done
for w in login logout token status; do check "gp claude $w exists" grep -q "$w" "$ROOT/docker/gp/claude.mjs"; done
check "gp auth-tag set exists" grep -q "set" "$ROOT/docker/gp/authtag.mjs"
check "gp claude model exists" grep -q 'sub === "model"' "$ROOT/docker/gp/claude.mjs"

# The model and effort the docs name are the ones the image sets, and the efforts are the ones gp claude model takes.
DEFAULTS=$(grep -m1 '^export const CLAUDE_DEFAULTS = ' "$ROOT/docker/gp/setup.mjs")
MW=$(sed -n '/^## The model and the workspace$/,/^## Update$/p' "$DOC")
check "the image's defaults are claude-opus-5-5 at medium" grep -qF '{ model: "claude-opus-5-5", effort: "medium" }' <<<"$DEFAULTS"
check "the quick start says Opus 5.5 at medium effort, unless the owner picks otherwise" grep -qF '**Claude Opus 5.5 at medium effort** (`claude-opus-5-5`), unless you pick otherwise' <<<"$MW"
check "AGENTS.md says Opus 5.5 at medium effort, and how the owner picks otherwise" bash -c 'grep -qF -e "$1" "$3" && grep -qF -e "$2" "$3"' _ '**Claude Opus 5.5 at medium effort** (`claude-opus-5-5`), unless its owner picks otherwise' 'gp claude model <model> --effort <level>' "$ROOT/AGENTS.md"
check "the quick start shows how to pick another model and effort" grep -qF 'docker exec gp-my-agent gp claude model claude-sonnet-5-5 --effort high' <<<"$MW"
check "the quick start says an effort needs a model, and names the error" bash -c 'grep -qF "so an effort needs a model" <<<"$1" && grep -qF "\`--effort\` alone fails with \`effort-needs-model\` when no model is set" <<<"$1" && grep -q "\"effort-needs-model\"" "$2"' _ "$MW" "$ROOT/docker/gp/claude.mjs"
check "AGENTS.md says an effort needs a model, and names the error" grep -qF '`--effort` alone fails with `effort-needs-model` when no model is set' "$ROOT/AGENTS.md"
check "the quick start and AGENTS.md say a full model id, not an alias, as gp claude model takes" bash -c 'grep -qF "An alias such as \`opus\` is refused" <<<"$1" && grep -qF "not an alias such as \`opus\`" "$2" && grep -qF "an alias is not taken" "$3"' _ "$MW" "$ROOT/AGENTS.md" "$ROOT/docker/gp/claude.mjs"
check "the efforts the quick start names are the ones gp claude model takes" bash -c 'grep -qF "export const EFFORTS = [\"low\", \"medium\", \"high\", \"xhigh\", \"max\"];" "$1" && grep -qF "An effort is \`low\`, \`medium\`, \`high\`, \`xhigh\` or \`max\`" <<<"$2"' _ "$ROOT/docker/gp/claude.mjs" "$MW"
check "the quick start names the layout's shared folders, the installer's" bash -c 'for d in $(sed -n "s/^LAYOUT_DIRS=\"\(.*\)\"$/\1/p" "$1"); do grep -qF "\`$d/\`" <<<"$2" || exit 1; done' _ "$ROOT/install/lib/instance.sh" "$MW"
check "the quick start says the home has a CLAUDE.md that describes the layout" grep -qF '**A `CLAUDE.md` in its home** (`/data/work/agent/CLAUDE.md`) that describes that layout' <<<"$MW"
check "the home's CLAUDE.md comes from the image's persona/agent-workspace.md" bash -c 'test -s "$1/persona/agent-workspace.md" && grep -qF "persona\", \"agent-workspace.md\"" "$1/docker/gp/setup.mjs"' _ "$ROOT"

# The installer options it shows are the installers'.
for o in --name --relay --owner --updater; do
  check "$o is in the doc and get.sh" bash -c "grep -q -e '$o' '$DOC' && grep -q -e '$o)' '$ROOT/docker/get.sh'"
done
for o in Name Relay Owner Updater; do
  check "-$o is in the doc and get.ps1" bash -c "grep -q -e '-$o' '$DOC' && grep -q -e '\$$o' '$ROOT/docker/get.ps1'"
done
# The lines it shows are the ones the tools print.
check "GP_AGENT_PUBKEY is what get.sh prints" grep -q 'GP_AGENT_PUBKEY' "$ROOT/docker/get.sh"
for k in STATE RELAY CLAUDE VERSION UPDATE_AVAILABLE; do check "gp status prints GP_$k" grep -q "out.kv(\"$k\"" "$ROOT/docker/gp/status.mjs"; done
for s in needs-auth-tag needs-claude connecting running error refused-not-member unreachable; do check "state or relay '$s' exists" grep -q "$s" "$ROOT/docker/gp/status.mjs"; done

# The public README (P6): no work-in-progress label, the quick start as the install, the licence, both ways to run it, one Claude Code version.
README=$ROOT/README.md
check "README: no work-in-progress label" bash -c "! grep -qi 'work in progress' '$README'"
check "README: links the quick start" grep -q '](docs/quick-start.md)' "$README"
check "README: shows the install line" grep -q 'releases/latest/download/get.sh' "$README"
check "README: names the licence" grep -q 'Elastic License 2.0' "$README"
check "README: the Claude Code version is the pin's, named by its place (the pin moves by itself)" grep -qF '`CLAUDE_CODE_VERSION` in [`install/pins.env`](install/pins.env)' "$README"
check "README: the install text names no Claude Code version of its own" bash -c "! grep -E '^The plugin is for .*Claude Code.* [0-9]+\.[0-9]+\.[0-9]+' '$README'"
# The key service's GitHub App slots (README, "Several slots, one per organisation"): the options it names exist, and the words it
# says a slot cannot be named are the setup's (every unit kind from install/service/key-*, and the words of the slots' names).
SLOTS=$(grep -F '**Several slots, one per organisation.**' "$README")
check "README: names the slots' options" bash -c 'grep -qF -- "--github-slot <organisation>" <<<"$1" && grep -qF -- "--slot <organisation>" <<<"$1"' _ "$SLOTS"
check "README: the setup has --github-slot, and gp-github-review --slot" bash -c 'grep -qF -- "--github-slot)" "$1" && grep -qF "o === \"--slot\"" "$2"' _ "$ROOT/install/keyservice/setup" "$ROOT/adapters/buzz/src/github-review.mjs"
for k in $(for f in "$ROOT"/install/service/key-*; do u=${f##*/key-}; u=${u%.*}; echo "${u%@}"; done | sort -u); do
  check "README: a slot cannot be named like the unit kind $k" grep -qF "\`$k\`" <<<"$SLOTS"
done
for w in app sock conf pem json socket service path; do
  check "README and the setup agree a slot cannot be named $w" bash -c 'grep -qF "\`$1\`" <<<"$2" && grep -qE "case \"\\\$1\" in [a-z|]*\b$1\b" "$3"' _ "$w" "$SLOTS" "$ROOT/install/lib/keyservice.sh"
done

# The way a stranger takes, in README.md and AGENTS.md: the plugin's README linked, a paid Claude plan, the relay's admin step, and
# when Claude is connected. The quick start links back from its Buzz way; the plugin's README links here from its own side.
PLUGIN_README='https://github.com/0xnfrith/buzz-plugins/tree/main/plugins/ghost-protocol'
PLUGINS_README='https://github.com/0xnfrith/buzz-plugins#readme'
QS=$(sed -n '/^## Quick start$/,/^## Design$/p' "$README")
AGENTS=$ROOT/AGENTS.md
# both <text> <text> <file or ->: both texts are in it (fixed strings).
both() { grep -qF -e "$1" "$3" && grep -qF -e "$2" "$3"; }
check "README: the quick start links the plugin's README" grep -qF "]($PLUGIN_README)" <<<"$QS"
check "README: the quick start says a paid Claude plan, and not the free plan" bash -c 'grep -qF "**A paid Claude plan** (Pro, Max, Ultra, Team or Enterprise)" <<<"$1" && grep -qF "The free plan does not include Claude Code" <<<"$1"' _ "$QS"
check "README: the quick start says where a relay comes from" bash -c 'grep -qF "**Or create a community** in Buzz (it needs an account)" <<<"$1" && grep -qF "(https://github.com/block/buzz#i-want-my-own-hosted-relay)" <<<"$1"' _ "$QS"
check "README: the relay must have owner attestations on (off by default); a relay without it is not supported yet" \
  bash -c 'grep -qF "The relay must have owner attestations on: its admin sets \`BUZZ_ALLOW_NIP_OA_AUTH=true\`, and that is off by default." <<<"$1" && grep -qF "A relay without it is not supported yet" <<<"$1" && grep -qF "the one cure is turning owner attestations on" <<<"$1"' _ "$QS"
check "README: links the relay setting by its heading" grep -qF '](docs/quick-start.md#the-relay-setting-owner-attestations-on)' "$README"
check "README: a pasted token is signed in by Create agent, an address afterwards on the tab" \
  bash -c 'grep -qF "**Create agent** signs the agent in to Claude itself" <<<"$1" && grep -qF "you sign in afterwards on the agent'"'"'s **GHOST Protocol** tab" <<<"$1"' _ "$QS"
check "README: the quick start links AGENTS.md" grep -qF '](AGENTS.md)' <<<"$QS"
check "AGENTS.md is there" test -s "$AGENTS"
check "AGENTS.md is public: the export's allowlist takes it" \
  bash -c 'printf "100644 blob %s\tAGENTS.md\n" "$(git -C "$1" hash-object AGENTS.md)" | "$1/tools/publish/export" --filter "$1/tools/publish/allowlist" | grep -q "	AGENTS.md$"' _ "$ROOT"
KEEPER=$ROOT/docker/keeper/gp-keeper
check "quick start: the agent's key: its place, its user and the ten minutes are the keeper's" bash -c 'grep -qF "\`/data/.gp-key/agent.key\`" "$2" && grep -qF "OLD_DIR, KEY_DIR, KEY = \".gp\", \".gp-key\", \"agent.key\"" "$1" && grep -qF "(\`gp-key\`)" "$2" && grep -qF "reuid=gp-key" "$1" && grep -qF "for the first ten minutes" "$2" && grep -qx "GRACE_SECONDS = 600" "$1"' _ "$KEEPER" "$DOC"
check "quick start: what the hidden key does not stop is said, and README points there" bash -c 'grep -qF "**The agent can still have things signed.**" "$1" && grep -qF "**Whoever has root reads the key:**" "$1" && grep -qF "**The agent'"'"'s other secrets stay readable for it:**" "$1" && grep -qF "**A key somebody read before stays known.**" "$1" && grep -qF "](docs/quick-start.md#the-agents-key)" "$2"' _ "$DOC" "$README"
check "quick start: the way back by hand puts the key back first, with a command the image has" bash -c 'grep -qF "docker exec gp-my-agent gp key put-back" "$1" && grep -qF "\"key put-back\"" "$2"' _ "$DOC" "$ROOT/docker/gp/gp"
REMOVE=$(sed -n '/^## Stop, restart, remove$/,/^## /p' "$DOC")
BACK=$(sed -n "/^## Get the agent's data back after an update\$/,/^## Licence\$/p" "$DOC")
check "quick start: the helper is removed with -v, in a command of its own, both times" test "$(grep -cE '^ *docker rm -f -v gp-my-agent\.updater$' <<<"$REMOVE")" = 2
# No command removes the agent's own container with its volumes, in any spelling or order.
check "quick start: no command puts -v on the agent's container" bash -c '! grep -E "docker (container )?rm " "$1" | grep -E "(^| )(-[a-z]*v[a-z]*|--volumes)( |$)" | grep -qE "gp-my-agent( |\`|$)"' _ "$DOC"
check "quick start: getting the data back warns of the clean-up first, before any command" bash -c 'w=$(grep -nF "**First, do not clean up Docker" <<<"$1" | cut -d: -f1); c=$(grep -nE "^ *docker " <<<"$1" | head -n 1 | cut -d: -f1); [ -n "$w" ] && [ -n "$c" ] && [ "$w" -lt "$c" ] && grep -qF "\`docker volume prune\` and \`docker system prune --volumes\`" <<<"$1"' _ "$BACK"
check "quick start: what gp status says while the data is lost, and after, is what it prints" bash -c 'grep -qF "\`the agent is not set up: run init\`" <<<"$1" && grep -qF "message: \"the agent is not set up: run init\"" "$2" && grep -qF "for at most 15 minutes" <<<"$1" && grep -qF "STALE_MS = 15 * 60 * 1000" "$3" && grep -qF "for ten minutes" <<<"$1" && grep -qF "FAILED_SHOWN_MS = 10 * 60 * 1000" "$3"' _ "$BACK" "$ROOT/docker/gp/status.mjs" "$ROOT/docker/gp/update.mjs"
check "AGENTS.md links the quick start and README.md" both '](docs/quick-start.md)' '](README.md)' "$AGENTS"
check "AGENTS.md links the plugin's README and the plugins' README" both "$PLUGIN_README" "$PLUGINS_README" "$AGENTS"
check "AGENTS.md gives the whole chain, in order" bash -c '
  n() { grep -nF -e "$1" "$2" | head -n 1 | cut -d: -f1; }
  f=$1
  a=$(n "| 1. Add the plugin |" "$f"); b=$(n "| 2. Check Docker |" "$f"); c=$(n "| 3. The create form |" "$f"); d=$(n "| 4. Create agent |" "$f"); e=$(n "| 5. Running |" "$f")
  [ -n "$a" ] && [ -n "$b" ] && [ -n "$c" ] && [ -n "$d" ] && [ -n "$e" ] && [ "$a" -lt "$b" ] && [ "$b" -lt "$c" ] && [ "$c" -lt "$d" ] && [ "$d" -lt "$e" ]' _ "$AGENTS"
check "AGENTS.md says a paid Claude plan" both '**A paid Claude plan:** Pro, Max, Ultra, Team or Enterprise.' 'The free plan does not include Claude Code.' "$AGENTS"
check "AGENTS.md: the relay must have owner attestations on (off by default); a relay without it is not supported yet" \
  bash -c 'grep -qF "The relay must have owner attestations on: the relay setting \`BUZZ_ALLOW_NIP_OA_AUTH=true\`, which is **off by default**" "$1" && grep -qF "A relay without it is not supported yet." "$1"' _ "$AGENTS"
check "AGENTS.md: the refusal keeps its symptom and its one cure" \
  both '("not a relay member")' 'The one cure is for the relay'"'"'s admin to turn owner attestations on' "$AGENTS"
check "AGENTS.md: links the relay setting by its heading" grep -qF '](docs/quick-start.md#the-relay-setting-owner-attestations-on)' "$AGENTS"
check "AGENTS.md says when Claude is connected, for each way" \
  both '**Create agent** signs the agent in itself, as step 7' 'step 7 is skipped and the agent waits at `needs-claude`' "$AGENTS"
check "AGENTS.md gives the terminal way" grep -qx '## The other way: a terminal' "$AGENTS"
check "AGENTS.md names the Buzz app's button: Or create a community, which needs an account" grep -qF '**Or create a community** in the Buzz app (it needs an account)' "$AGENTS"
check "AGENTS.md: the relay's refusal ends Create agent with a token; with the address Create agent does not report it, the tab does" \
  bash -c 'row=$(grep -F "| 4. Create agent |" "$1"); grep -qF "With a token, a relay that refuses the attestation ends the wait" <<<"$row" && grep -qF "With the address, Create agent ends at the Claude sign-in (\"Waiting for you to sign in to Claude\") and does not report the refusal." <<<"$row" && grep -qF "the relay row says *Refused: not a member*, with the agent'"'"'s public key, even while the agent still waits for its sign-in" <<<"$row"' _ "$AGENTS"
check "AGENTS.md says the desktop route has not run yet" grep -qF 'the whole Buzz desktop route' "$AGENTS"

# Both ways to run it: on the person's own computer, or hosted. Each doc says so, that it is the same product, and where to get the
# hosted one; and none says again that hosted is still to come. The company's name is in pieces, as this file is scanned too.
HOST_NAME="Mega""tech"
HOSTED_URL="https://mega""tech.systems/buy/personal/"
# says_soon [file]: the lines of the file (or of stdin) that say something is coming soon, whatever the case or the space between.
says_soon() { grep -iE 'coming[[:space:]*_-]+soon|hosted[^.]{0,40}(not (yet )?available|cannot be chosen)' "${1:-/dev/stdin}"; }
never_soon() { [ -s "$1" ] && ! says_soon "$1"; }
for f in "$DOC" "$README" "$AGENTS"; do
  n=${f#"$ROOT"/}
  check "$n: says it runs on your own computer or hosted, the same product" \
    bash -c 'grep -qE "(your|their) own computer" "$1" && grep -qF "hosted by $2" "$1" && grep -qF "the same product" "$1"' _ "$f" "$HOST_NAME"
  check "$n: says where to get the hosted one, on the web and from New agent in Buzz" \
    bash -c 'grep -qF "]($2)" "$1" && grep -qF "New agent" "$1" && grep -qF "**Personal agent, hosted**" "$1"' _ "$f" "$HOSTED_URL"
  check "$n: does not say hosted is coming soon" never_soon "$f"
  check "$n: says a relay can also be had from $HOST_NAME, with owner attestations already on" \
    grep -qF "You can also get one from $HOST_NAME, with owner attestations already on." "$f"
  check "$n: the form as the plugin draws it: the Harness and this computer's choice" \
    bash -c 'grep -qE "\*\*$2\*\* as the (\*\*)?Harness" "$1" && grep -qF "**Personal agent, this computer**" "$1" && ! grep -qE "\*\*GHOST Protocol\*\* as the (\*\*)?Harness" "$1"' _ "$f" "$HOST_NAME"
done
# The check itself: the old words, in each doc's form, must be caught.
for m in "A hosted version is coming soon." "- **Hosted:** coming soon." "(**Hosted** is shown as coming soon and cannot be chosen.)" "Hosted: Coming  Soon"; do
  check "the coming-soon check catches: $m" says_soon <<<"$m"
done

# Owner attestations are required: no doc offers admitting the agent as a relay member as a way that works. A sentence that names that
# way must say, after it, the docs' own words for it: ": that way is not supported for now". Any other "not supported" (one that says
# it works after all, say) does not count. The old anchor and section name of the member fallback are gone everywhere.
MEMBER_WAY='(add|adds|added|adding|make|makes|making|made)\b[^.]{0,30}\b(as )?a (relay )?member\b|\bmembership\b|\bmembers? needs? no tag|member.fallback|auth-tag set` can be skipped|tag is then not needed'
NOT_SUPPORTED=': that way is not supported for now'
# member_offers [file]: the sentences of the file (or of stdin) that name the member way without the docs' words for it after it.
member_offers() {
  sed 's/\([.!?]\) /\1\n/g' "${1:-/dev/stdin}" | grep -iE -e "$MEMBER_WAY" | grep -viE -e "($MEMBER_WAY).*$NOT_SUPPORTED"
}
no_member_offers() { [ -z "$(member_offers "$1")" ]; }
offers_member() { [ -n "$(printf '%s\n' "$1" | member_offers)" ]; }
lets_through() { [ -z "$(printf '%s\n' "$1" | member_offers)" ]; }
# The check itself: these must be caught, and the docs' own sentences must not be.
for m in "Or ask the admin to add the agent as a member: not supported elsewhere but works." \
  "2. **Add the agent as a member.** The tag is then not needed." "Or give the agent membership of the relay." \
  "Members need no tag." "A member needs no tag, so ask the admin." "See the member fallback." \
  "Add it as a relay member: that way is not supported elsewhere."; do
  check "the member check catches: $m" offers_member "$m"
done
for m in "The Buzz plugin's refusal text also suggests making the agent a relay member: that way is not supported for now." \
  "The owner key that signs the attestation must itself be a member of the relay (your own Buzz account there is)."; do
  check "the member check lets through: $m" lets_through "$m"
done
for f in "$DOC" "$README" "$AGENTS"; do
  check "${f#"$ROOT"/}: offers no member admission as a supported way" no_member_offers "$f"
  check "${f#"$ROOT"/}: says a relay without owner attestations is not supported yet" \
    bash -c 'grep -qF "BUZZ_ALLOW_NIP_OA_AUTH=true" "$1" && grep -qF "A relay without it is not supported yet" "$1"' _ "$f"
  check "${f#"$ROOT"/}: says the owner key that signs the attestation must itself be a member of the relay" \
    grep -qiF "owner key that signs the attestation must itself be a member of the relay" "$f"
done
check "the relay setting: gp attest --relay checks the owner's key" \
  bash -c 'grep -qF "\`gp attest\` checks it with \`--relay <relay address>\`: \`GP_RELAY_OWNER=refused-not-member\` means the owner is not a member there" <<<"$1"' _ "$RELAY"
check "gp attest has --relay and prints GP_RELAY_OWNER" bash -c 'grep -qF "\"--relay\"" "$1" && grep -qF "out.kv(\"RELAY_OWNER\"" "$1"' _ "$ROOT/docker/gp/attest.mjs"
check "the relay setting: no restart needed, the agent gets in within about a minute" grep -qF 'then restart the agent, or wait about a minute: `docker restart gp-my-agent`' <<<"$RELAY"
check "AGENTS.md: no restart needed, the agent gets in within about a minute" grep -qF 'then restart the agent, or wait about a minute: `docker restart gp-<name>`' "$AGENTS"
check "What you need: your own key must be a member of the relay" grep -qF 'Your own key, which signs that attestation, must be a member of the relay' <<<"$NEED"

# docs/hosted.md: the commands it shows exist, the values it names are the ones the code reads, and the limits it states are the code's.
HOSTED=$ROOT/docs/hosted.md
check "docs/hosted.md is there" test -f "$HOSTED"
for c in $(grep -oE '(docker exec gp-agent gp|^gp) [a-z-]+' "$HOSTED" | awk '{print $NF}' | sort -u); do
  check "hosted.md: gp has the command '$c'" grep -qx "$c" <<<"$cmds"
done
for w in start sync heartbeat pulse report; do check "hosted.md: gp hosted $w exists" grep -qF "\"$w\"" "$ROOT/docker/gp/hosted.mjs"; done
check "hosted.md: gp order call exists" grep -qF '"call"' "$ROOT/docker/gp/order.mjs"
for r in /v1/machine/media /v1/machine/usage; do check "hosted.md: gp order calls $r" bash -c 'grep -qF "POST $1" "$2" && grep -qF "$1" "$3"' _ "$r" "$ROOT/docker/gp/order.mjs" "$HOSTED"; done
check "hosted.md: the boot file's size limit is the code's" bash -c 'grep -qF "MAX_BYTES = 4096" "$1" && grep -qF "at most 4 KiB" "$2"' _ "$ROOT/docker/gp/bootfile.mjs" "$HOSTED"
check "hosted.md: the turn marker's age limit is the code's" bash -c 'grep -qF "GP_BUSY_MAX_MINUTES) || 480" "$1" && grep -qF "GP_BUSY_MAX_MINUTES\`, 480" "$2"' _ "$ROOT/docker/gp/pulse.mjs" "$HOSTED"
for w in list add remove; do check "hosted.md: gp allow $w exists" grep -qF "\"$w\"" "$ROOT/docker/gp/allow.mjs"; done
for w in show set; do check "hosted.md: gp name $w exists" grep -qF "\"$w\"" "$ROOT/docker/gp/name.mjs"; done
check "hosted.md: a name's length limit is the code's" bash -c 'grep -qF "NAME_MAX = 64" "$1" && grep -qF "1 to 64 characters (code points)" "$2"' _ "$ROOT/docker/gp/name.mjs" "$HOSTED"
check "hosted.md: the owner's message may be a day old at most" bash -c 'grep -qF "SAID_LIFE_S = 24 * 60 * 60" "$1" && grep -qF "no more than a day old" "$2"' _ "$ROOT/docker/gp/name.mjs" "$HOSTED"
check "hosted.md: the owner's message for a name has to be to the agent, as the code says" bash -c 'grep -qF "addressed(m, s," "$1" && grep -qF "or in a room where it mentions the agent" "$2"' _ "$ROOT/docker/gp/name.mjs" "$HOSTED"
check "hosted.md: gp name set calls the order service's name route" bash -c 'grep -qF "/v1/machine/name" "$1" && grep -qF "POST /v1/machine/name" "$2"' _ "$ROOT/docker/gp/name.mjs" "$HOSTED"
for r in bad-name not-said too-old used limit unavailable; do check "hosted.md: gp name refuses with $r" bash -c 'grep -qF "\"$1\"" "$2" && grep -qF "$1" "$3"' _ "$r" "$ROOT/docker/gp/name.mjs" "$HOSTED"; done
for v in GP_BOOT_TOKEN GP_ORDER_URL GP_BOOT_FILE; do check "hosted.md: $v is read by gp hosted" grep -qF "env.$v" "$ROOT/docker/gp/hosted.mjs"; done
for v in GP_BUSY_PROGRAMS GP_BUSY_SCRIPTS; do check "hosted.md: $v is read by gp hosted pulse" bash -c 'grep -qF "env.$1" "$2" && grep -qF "$1" "$3"' _ "$v" "$ROOT/docker/gp/pulse.mjs" "$HOSTED"; done
check "hosted.md: the pack's limits are the code's" bash -c 'grep -qF "64 * 2 ** 20, unpacked: 128 * 2 ** 20, file: 16 * 2 ** 20, files: 2000, depth: 8" "$1" && grep -qF "64 MiB downloaded, 128 MiB unpacked, 2,000 files, 16 MiB in a file or 8 folders deep" "$2"' _ "$ROOT/docker/gp/pack.mjs" "$HOSTED"
check "hosted.md: the entrypoint runs gp hosted start" grep -qF 'gp hosted start' "$ROOT/docker/entrypoint.sh"
check "hosted.md: the entrypoint looks at the agent's work every fifteen seconds" bash -c 'grep -qF "gp hosted pulse" "$1" && grep -qF "sleep 15" "$1" && grep -qF "every fifteen seconds" "$2"' _ "$ROOT/docker/entrypoint.sh" "$HOSTED"
check "hosted.md: the entrypoint waits for a boot file that is not there or is empty, three seconds at a time" bash -c 'grep -qF "waiting-for-boot" "$1" && grep -qF "[ ! -s \"\$GP_BOOT_FILE\" ]" "$1" && grep -qF "sleep 3" "$1" && grep -qF "or while it is empty, waits for it" "$2" && grep -qF "three seconds at a time" "$2"' _ "$ROOT/docker/entrypoint.sh" "$HOSTED"
check "hosted.md: a paused agent is not started, reports idle, and asks every half a minute whether the pause is over, before anything else of a start" bash -c 'awk "/^hosted=0/{h=NR} /paused \/\/ false/{p=NR} /gp hosted report idle/{i=NR} /^    sleep 30\$/&&p&&!s{s=NR} /gp hosted pulse >/{u=NR} END{exit !(h<p && p<i && i<s && s<u)}" "$1" && grep -qF "every half a minute whether the pause is over" "$2"' _ "$ROOT/docker/entrypoint.sh" "$HOSTED"
check "hosted.md: gp claude signin-buzz exists and the entrypoint runs it beside the wait for a sign-in" bash -c 'grep -qF "\"signin-buzz\"" "$1" && grep -qF "        gp claude signin-buzz >/dev/null" "$2" && grep -qF "## The owner'"'"'s Claude sign-in" "$3" && grep -qF "the entrypoint starts \`gp claude signin-buzz\` beside the wait" "$3"' _ "$ROOT/docker/gp/claude.mjs" "$ROOT/docker/entrypoint.sh" "$HOSTED"
check "hosted.md: the owner who writes other words is nudged at most every five minutes" bash -c 'grep -qF "NUDGE_MS = 5 * 60 * 1000" "$1" && grep -qF "at most every five minutes" "$2"' _ "$ROOT/docker/gp/signin.mjs" "$HOSTED"
check "hosted.md: the first link's words say what a Console account means, and the owner chooses it with a word" bash -c 'grep -qF "it costs by use, billed to you by Claude, and Claude'"'"'s own connectors (mail, calendar, files) don'"'"'t load with it" "$1" && grep -qF "it costs by use, billed to them by Claude, and Claude'"'"'s own connectors (mail, calendar, files) don'"'"'t load with it" "$2"' _ "$ROOT/docker/gp/signin.mjs" "$HOSTED"
check "hosted.md: /login console and /login plan change the account, in the owner's direct message alone, and the sign-in there was stays until the new one has worked" bash -c 'grep -qF "[!/]login\\s+(console|plan)" "$1" && grep -qF "mkdtempSync(L.signinBeside)" "$2" && grep -qF "**The old sign-in stays until the new one has worked:**" "$3" && grep -qF "The sign-in the agent has stays, and the agent works on with it, until the new one has worked" "$4"' _ "$ROOT/docker/gp/signin.mjs" "$ROOT/docker/gp/claude.mjs" "$HOSTED" "$DOC"
check "the quick start names each error of a sign-in that failed, as gp claude login gives them" bash -c 'for e in claude-login-failed claude-key-refused claude-no-credit claude-login-unchecked claude-login-refused; do grep -qF "\`$e\`" "$1" && grep -qF "fail(\"$e\"" "$2" || exit 1; done' _ "$DOC" "$ROOT/docker/gp/claude.mjs"
check "hosted.md: the owner's /logout signs out in their direct message alone" bash -c 'grep -qF "(?:!logout|" "$1" && grep -qF "!== (await dm())) return null" "$2" && grep -qF "(in a room it is none)" "$3"' _ "$ROOT/docker/gp/signin.mjs" "$ROOT/docker/gp/stop.mjs" "$HOSTED"
check "hosted.md: a message counts only when its signature checks under the owner's key" bash -c 'grep -qF "verifyEvent(event) === true" "$1" && grep -qF "A message counts only when its signature checks under the owner'"'"'s key" "$2"' _ "$ROOT/docker/gp/signin.mjs" "$HOSTED"
check "hosted.md: what the sign-in handled is kept in signin.json" bash -c 'grep -qF "signin: join(GPDIR, \"signin.json\")" "$1" && grep -qF "/data/.gp/signin.json" "$2"' _ "$ROOT/docker/gp/layout.mjs" "$HOSTED"
check "hosted.md: the onboarding's limits are the code's" bash -c 'grep -qF "value.questions.length < 1 || value.questions.length > 20" "$1" && grep -qF "text(q.text, 2000)" "$1" && grep -qF "1 to 20 questions, every text 1 to 2000 characters" "$2"' _ "$ROOT/docker/gp/onboarding.mjs" "$HOSTED"
check "hosted.md: the Zernio key's shape and file are the code's" bash -c 'grep -qF "ZERNIO_KEY = /^[A-Za-z0-9_.\\-]{16,400}\$/" "$1" && grep -qF "zernioKey: join(GPDIR, \"zernio-key\")" "$2" && grep -qF "16 to 400 letters, digits" "$3" && grep -qF "/data/.gp/zernio-key" "$3"' _ "$ROOT/docker/gp/hosted.mjs" "$ROOT/docker/gp/layout.mjs" "$HOSTED"
check "hosted.md: Zernio's tools are the entry the code writes" bash -c 'grep -qF "https://mcp.zernio.com/mcp" "$1" && grep -qF "https://mcp.zernio.com/mcp" "$2" && grep -qF "an entry \`zernio\` among the user-level MCP servers" "$2"' _ "$ROOT/docker/gp/zernio.mjs" "$HOSTED"
check "hosted.md: onboarding has its three commands" bash -c 'for w in status next answer; do grep -qF "\"$w\"" "$1" || exit 1; done' _ "$ROOT/docker/gp/onboarding.mjs"
check "hosted.md: the stop words are the code's, and the entrypoint runs the watch" bash -c 'grep -qF "!cancel|\/stop" "$1" && grep -qF "that is \`!cancel\` or \`/stop\` and nothing else" "$3" && grep -qF "gp stop watch >/dev/null 2>>\"\$GPDIR/stop.log\"" "$2"' _ "$ROOT/docker/gp/stop.mjs" "$ROOT/docker/entrypoint.sh" "$HOSTED"
check "hosted.md: the stop reads only events whose signature checks" bash -c 'grep -qF "verifyEvent(event) === true" "$1" && grep -qF ".filter(signed)" "$1" && grep -qF "when the message'"'"'s signature checks under that key" "$2"' _ "$ROOT/docker/gp/stop.mjs" "$HOSTED"
check "hosted.md: the stop's look is never later than the clock" bash -c 'grep -qF "Math.min(Number.isInteger(m.created_at) ? m.created_at : 0, Math.floor(now() / 1000)) - LOOK_BACK_S" "$1" && grep -qF "never looks from a time later than its own clock" "$2" && grep -qF "LOOK_BACK_S = 15 * 60" "$1" && grep -qF "looks back 15 minutes" "$2"' _ "$ROOT/docker/gp/stop.mjs" "$HOSTED"
check "hosted.md: the links that may expire unanswered are the code's number" bash -c 'grep -qF "QUIET_LINKS = 3" "$1" && grep -qF "After three links in a row that expired" "$2"' _ "$ROOT/docker/gp/signin.mjs" "$HOSTED"
check "hosted.md: the entrypoint looks for the sign-in every five seconds, and keeps signed-in" bash -c 'grep -qF "while sleep 5; do" "$1" && grep -qF "\$GPDIR/signed-in" "$1" && grep -qF "signedIn: join(GPDIR, \"signed-in\")" "$2" && grep -qF "looks every five seconds" "$3" && grep -qF "/data/.gp/signed-in" "$3"' _ "$ROOT/docker/entrypoint.sh" "$ROOT/docker/gp/layout.mjs" "$HOSTED"
check "quick start: a token that could not be checked is claude-token-unchecked" bash -c 'grep -qF "claude-token-unchecked" "$1" && grep -qF "GP_ERROR=claude-token-unchecked" "$2"' _ "$ROOT/docker/gp/claude.mjs" "$ROOT/docs/quick-start.md"
check "hosted.md: a stop counts in any channel the agent reads" bash -c 'grep -qF "c.query([{ kinds: [KIND_MESSAGE], authors, since: seconds, ...(until === undefined ? {} : { until }), limit: PAGE }])" "$1" && grep -qF "in any channel the agent reads (a direct message or a room it is in)" "$2"' _ "$ROOT/docker/gp/stop.mjs" "$HOSTED"
check "entrypoint: the stop watch runs for a hosted agent only, and is ended with the others" bash -c 'grep -B1 -F "gp stop watch >/dev/null" "$1" | grep -qF "if [ \"\$hosted\" = 1 ]; then" && grep -qF "\${stop_pid:+\"\$stop_pid\"}" "$1"' _ "$ROOT/docker/entrypoint.sh"
check "hosted.md: the guard's destructive tools are the code's, with repo" bash -c 'for t in delete mem_rm notes_rm channel_delete channel_archive channel_leave channel_move member_remove solo_worker_archive solo_worker_stop repo; do grep -qF "\"$t\"" "$1" && grep -qF "\`$t\`" "$2" || exit 1; done' _ "$ROOT/adapters/buzz/src/owner-guard.mjs" "$HOSTED"
check "hosted.md: the owner's signed /allow is checked on every call, and what is not signed by the owner allows nothing" bash -c 'grep -qF "event.pubkey !== owner || event.kind !== KIND_MESSAGE || verifyEvent(event) !== true" "$1" && grep -qF "allowedTools(file, process.env.GP_GUARD_OWNER" "$2" && grep -qF "checks its signature, its kind and its author again on every call" "$3"' _ "$ROOT/adapters/buzz/src/owner-guard.mjs" "$ROOT/adapters/buzz/hooks/hosted-guard.mjs" "$HOSTED"
check "hosted.md: an older /allow never replaces a newer one, and one dated ahead of the clock is not taken" bash -c 'grep -qF "AHEAD_S = 300" "$1" && grep -qF "m.created_at < kept" "$1" && grep -qF "an older message never replaces a newer one, and one dated more than five minutes ahead of the clock is not taken" "$2"' _ "$ROOT/docker/gp/guard.mjs" "$HOSTED"
check "hosted.md: only the owner's signed messages in their direct message with the agent count" bash -c 'grep -qF "const channel = await (deps.openDm ?? openDm)({ owner: s.owner" "$1" && grep -qF "guardTools({ url: s.relay, signer: s.signer, authTag: s.authTag, channel, Client: RelayClient })" "$1" && grep -qF "m.pubkey === owner && tagged(m, channel)" "$1" && grep -qF "\"#h\": [channel], authors, since: seconds" "$1" && grep -qF "signed(m) && tagged(m, channel)" "$1" && grep -qF "in their direct message with the agent: only a message there counts" "$2"' _ "$ROOT/docker/gp/guard.mjs" "$HOSTED"
check "hosted.md: an /allow takes tool names, all alone or none alone and nothing else" bash -c 'grep -qF "words.length === 1 && words[0] === \"all\"" "$1" && grep -qF "words.length === 1 && words[0] === \"none\"" "$1" && grep -qF "asked.unknown.length > 0 || m.created_at < kept" "$2" && grep -qF "takes tool names, \`all\` alone or \`none\` alone and nothing else: any other word changes nothing and is named in the answer" "$3"' _ "$ROOT/adapters/buzz/src/owner-guard.mjs" "$ROOT/docker/gp/guard.mjs" "$HOSTED"
check "hosted.md: a call the hook cannot read is refused" bash -c 'grep -qF "if (typeof name !== \"string\") return refuse(UNREADABLE" "$1" && grep -qF "A call the hook cannot read is refused too" "$2"' _ "$ROOT/adapters/buzz/hooks/hosted-guard.mjs" "$HOSTED"
check "hosted.md: a Buzz tool on no list is refused" bash -c 'grep -qF "classify(tool, c !== null)" "$1" && grep -qF "SAFE.includes(tool) ? \"safe\" : \"off\"" "$2" && grep -qF "A Buzz tool on none of the guard'"'"'s lists is refused as well" "$3"' _ "$ROOT/adapters/buzz/hooks/hosted-guard.mjs" "$ROOT/adapters/buzz/src/owner-guard.mjs" "$HOSTED"
check "entrypoint: the guard watch runs for a hosted agent only, the guard's variables are set for a hosted agent alone, and the watch is ended with the others" bash -c 'grep -B1 -F "gp guard watch >/dev/null" "$1" | grep -qF "if [ \"\$hosted\" = 1 ]; then" && grep -B1 -F "GP_GUARD_FILE=\"\$GPDIR/guard.json\"" "$1" | grep -qF "if [ \"\$hosted\" = 1 ]; then" && grep -qF "GP_GUARD_OWNER=\$(jq -r '"'"'.owner // empty'"'"' \"\$GPDIR/config.json\"" "$1" && grep -qF "unset CLAUDE_CODE_OAUTH_TOKEN BUZZ_AUTH_TAG GP_GUARD_FILE GP_GUARD_OWNER" "$1" && grep -qF "\${guard_pid:+\"\$guard_pid\"}" "$1"' _ "$ROOT/docker/entrypoint.sh"
check "hosted.md: the hook is wired for every Buzz tool and the session's timer, and acts only where GP_GUARD_FILE is set, and destructive-deny stands aside there" bash -c 'grep -qF "\"matcher\": \"^(CronCreate|mcp__.*(buzz|buzz-channel|buzz-megatech)__.+)\$\"" "$1" && grep -qF "adapters/buzz/hooks/hosted-guard" "$1" && grep -qF "[ -z \"\${GP_GUARD_FILE:-}\" ]" "$2" && grep -qF "if (!file) return;" "$3" && grep -qF "os.environ.get(\"GP_GUARD_FILE\")" "$4" && grep -qF "The hook acts only when \`GP_GUARD_FILE\` is set" "$5"' _ "$ROOT/hooks/hooks.json" "$ROOT/adapters/buzz/hooks/hosted-guard" "$ROOT/adapters/buzz/hooks/hosted-guard.mjs" "$ROOT/adapters/buzz/hooks/destructive-deny.py" "$HOSTED"
check "hosted.md: gp guard has its two commands and its two files" bash -c 'for w in watch show; do grep -qF "\"$w\"" "$1" || exit 1; done; grep -qF "guard: join(GPDIR, \"guard.json\")" "$2" && grep -qF "/data/.gp/guard.json" "$3"' _ "$ROOT/docker/gp/guard.mjs" "$ROOT/docker/gp/layout.mjs" "$HOSTED"
check "hosted.md: the ads tools' two sentences are the code's, and a call that did not go through says nothing else" bash -c 'grep -qF "export const UNAVAILABLE = \"The ads tools aren'"'"'t available on this machine right now.\"" "$1" && grep -qF "export const ALLOWANCE_USED = \"This machine has used its ads allowance for this month.\"" "$1" && grep -qF "res.status === 402 ? ALLOWANCE_USED : UNAVAILABLE" "$1" && grep -qF "The ads tools aren'"'"'t available on this machine right now." "$2" && grep -qF "This machine has used its ads allowance for this month." "$2" && grep -qF "What the order service said, a provider'"'"'s name or a key is never passed on" "$2"' _ "$ROOT/docker/gp/ads.mjs" "$HOSTED"
check "hosted.md: gp ads sign takes three providers, a path of a shape and a sha256, and exits 2 or 3" bash -c 'grep -qF "new Set([\"runway\", \"eleven\", \"apify\"])" "$1" && grep -qF "usage: gp ads sign <runway|eleven|apify> </v1/... path>" "$1" && grep -qF "gp ads sign <runway|eleven|apify> </v1/... path> [<sha256 of the body>]" "$2" && grep -qF "(\`/v1/machine/runway\`, \`/v1/machine/eleven\` or \`/v1/machine/apify\`," "$2" && grep -qF "2 for a provider that is none of the three" "$2" && grep -qF "const PATH = /^\\/v[12]\\/\\S{1,1300}\$/;" "$1" && grep -qF "const SHA256 = /^[0-9a-f]{64}\$/;" "$1" && grep -qF "new GpError(\"not-booted\", UNAVAILABLE, 3)" "$1" && grep -qF "a path that is not \`/v1/\` or \`/v2/\` and a word, or a hash that is not a sha256, and 3 when this volume was not made by an order service" "$2"' _ "$ROOT/docker/gp/ads.mjs" "$HOSTED"
check "hosted.md: every paid call is a signed POST with a nonce and the body hash, and the key is not printed" bash -c 'grep -qF "[\"method\", \"POST\"], [\"nonce\", randomBytes(16).toString(\"hex\")]" "$1" && grep -qF "[\"payload\", payload]" "$1" && grep -qF "a random \`nonce\` so that two calls alike in one second are two events" "$2" && ! grep -n "console.log\|process.stdout.write(.*secret" "$1" >/dev/null' _ "$ROOT/docker/gp/ads.mjs" "$HOSTED"
check "hosted.md: the boot puts the Trend Tracker tools in the claude file, through gp ads, with no key" bash -c 'grep -qF "{ type: \"stdio\", command: \"gp\", args: [\"ads\", \"trendtrack\"] }" "$1" && grep -qF "setTrendTrackerTools(true);" "$2" && grep -qF "as \`trendtrack\`, beside Zernio'"'"'s" "$3" && grep -qF "ads: async (argv, out) => (await import(\"./ads.mjs\")).ads(argv, out)," "$4"' _ "$ROOT/docker/gp/mcpentry.mjs" "$ROOT/docker/gp/hosted.mjs" "$HOSTED" "$ROOT/docker/gp/gp.mjs"
check "hosted.md: gp chrome starts one shared Chrome with its own sandbox, in a profile of the volume, one start at a time" bash -c 'grep -qF "\"--no-first-run\", \"--no-default-browser-check\", \"about:blank\"" "$1" && ! grep -qF -e "\"--no-sandbox" -e "\"--remote-debugging-address" "$1" && grep -qF "mkdirSync(s.profile, { recursive: true, mode: 0o700 })" "$1" && grep -qF "acquireLock(L.chromeLock" "$1" && grep -qF "chromeProfile: join(GPDIR, \"chrome-profile\")" "$2" && grep -qF "it is never started with \`--no-sandbox\`" "$3" && grep -qF "(\`/data/.gp/chrome-profile\`, mode 0700" "$3" && grep -qF "(\`/data/.gp/chrome.lock\`)" "$3"' _ "$ROOT/docker/gp/chrome.mjs" "$ROOT/docker/gp/layout.mjs" "$HOSTED"
check "hosted.md: the browser tools run against the Chrome on the container's own loopback, and the boot puts them in claude's file only when the image has them" bash -c 'grep -qF "\"--browserUrl\", \`http://127.0.0.1:\${s.port}\`" "$1" && grep -qF "{ type: \"stdio\", command: \"gp\", args: [\"chrome\", \"mcp\"] }" "$2" && grep -qF "setChromeTools(existsSync(process.env.GP_CHROME_MCP_JS ?? \"\"))" "$3" && grep -qF "of the container'"'"'s own loopback" "$4" && grep -qF "when the image has the server (\`GP_CHROME_MCP_JS\` names its script)" "$4"' _ "$ROOT/docker/gp/chrome.mjs" "$ROOT/docker/gp/mcpentry.mjs" "$ROOT/docker/gp/hosted.mjs" "$HOSTED"
check "hosted.md: the wait for the desktop is the image's setting, and 90 seconds when it sets none" bash -c 'grep -qF "displayWaitMs: waitMs(env.GP_CHROME_DISPLAY_WAIT_S, 90)," "$1" && grep -qF "(90 seconds, or the \`GP_CHROME_DISPLAY_WAIT_S\` the image sets)" "$2"' _ "$ROOT/docker/gp/chrome.mjs" "$HOSTED"
check "hosted.md: gp chrome has its two commands, and stdout is the tools server's alone" bash -c 'for w in start mcp; do grep -qF "\"$w\"" "$1" || exit 1; done; grep -qF "chrome: async (argv, out) => (await import(\"./chrome.mjs\")).chrome(argv, out)," "$2" && grep -qF "stdout belongs to the browser tools server" "$1"' _ "$ROOT/docker/gp/chrome.mjs" "$ROOT/docker/gp/gp.mjs"
check "hosted.md: gp brand has its commands, the repo tool is the owner's to allow, and the commands that call it refuse without it" bash -c 'for w in status name create wait look join media posted sync watch; do grep -qF "sub === \"$w\"" "$1" || grep -qF "\"$w\"" "$1" || exit 1; done; grep -qF "brand: async (argv, out) => (await import(\"./brand.mjs\")).brand(argv, out)," "$2" && grep -qF "await repoAllowed(id, deps);" "$1" && grep -qF "new GpError(\"repo-not-allowed\"" "$1" && grep -qF "unless the owner has sent the agent \`/allow repo\`" "$3"' _ "$ROOT/docker/gp/brand.mjs" "$ROOT/docker/gp/gp.mjs" "$HOSTED"
check "hosted.md: the git pass is a 60-second NIP-98 event in git's environment, with no inherited git setting, and the repo tool's answer is read for its URL alone" bash -c 'grep -qF "kind: 27235" "$1" && grep -qF "[\"u\", url], [\"method\", \"GET\"]" "$1" && grep -qF "if (id.authTag?.length) tags.push([...id.authTag]);" "$1" && grep -qF "!/^GIT_/.test(k)" "$1" && grep -qF "GIT_TERMINAL_PROMPT: \"0\"" "$1" && grep -qF "env[\`GIT_CONFIG_VALUE_\${i}\`] = v;" "$1" && grep -qF "[\"core.symlinks\", \"false\"]" "$1" && ! grep -n "console.log\|process.stdout.write" "$1" >/dev/null && grep -qF "a fresh 60-second pass (NIP-98, kind 27235" "$2" && grep -qF "every git command is told \`core.symlinks=false\`" "$2"' _ "$ROOT/docker/gp/brand.mjs" "$HOSTED"
check "hosted.md: a channel's repository is the one its owners or admins bound to it, and gp brand starts it protected once the agent or its owner leads the channel" bash -c 'grep -qF "export async function repositoriesOf(query, channel, strong = false)" "$1" && grep -qF "export const leads = (roster, author, owner) => roster.some((m) => (m.role === \"owner\" || m.role === \"admin\")" "$1" && grep -qF "[\"buzz-protect\", \"refs/heads/**\", \"no-force-push\", \"no-delete\"]" "$1" && grep -qF "throw new GpError(\"channel-has-repo\"" "$1" && grep -qF "throw new GpError(\"not-admin\"" "$1" && grep -qF "an announcement by a plain member of the channel binds nothing" "$2" && grep -qF "Git access needs Buzz Desktop." "$2"' _ "$ROOT/docker/gp/brand.mjs" "$HOSTED"
check "hosted.md: a round saves at once, merges only while the agent is not working, and keeps both versions of a clash" bash -c 'grep -qF "if (!integrate) return this.after(ahead, \"pending\");" "$1" && grep -qF "\"merge\", \"-q\", \"--no-edit\", \"origin/main\"" "$1" && grep -qF "clashCopy(path, this.o.machine.short, at)" "$1" && grep -qF "[\"checkout\", \"--theirs\", \"--\", path]" "$1" && grep -qF "<name>.from-<machine>-<time>.<ext>" "$2" && grep -qF "merged in only while the agent is not working" "$2" && grep -qF "export const EVERY_MS = 60_000;" "$1" && grep -qF "export const SOON_MS = 15_000;" "$1" && grep -qF "makes a round every minute, and every 15 seconds while a change is unsaved" "$2"' _ "$ROOT/docker/gp/brand.mjs" "$HOSTED"
check "hosted.md: the brand stays out of the repository when it is video, sound, a key or over 2 MiB, and the brand folder is /data/work/brand" bash -c 'grep -qF "const max = this.o.maxFileBytes ?? 2 << 20;" "$1" && grep -qF "\"*.mp4\"" "$1" && grep -qF "\".env\", \"*.env\", \"*.key\", \"*.pem\"" "$1" && grep -qF "brand: join(ROOT, \"brand\")," "$2" && grep -qF "\`/data/work/brand\` is its working tree" "$3" && grep -qF "Files over 2 MiB, video and sound, \`.env\` files and keys stay out of the repository" "$3"' _ "$ROOT/docker/gp/brand.mjs" "$ROOT/docker/gp/layout.mjs" "$HOSTED"
check "hosted.md: unsaved brand changes hold the machine awake for five minutes, a waiting machine is told once by a note, and the owner is told after an hour" bash -c 'grep -qF "const BRAND_AWAKE_MS = 5 * 60_000;" "$1" && grep -qF "if (brandUnsaved(now)) reasons.push(\"brand\");" "$1" && grep -qF "const brand = brandNote({ tell });" "$2" && grep -qF "export const TELL_MS = 60 * 60_000;" "$3" && grep -qF "export const LOOK_MS = 2 * 60_000;" "$3" && grep -qF "hold the machine awake for five minutes" "$4" && grep -qF "looks every 2 minutes" "$4" && grep -qF "the owner is told once, in their direct message" "$4"' _ "$ROOT/docker/gp/pulse.mjs" "$ROOT/docker/gp/watch.mjs" "$ROOT/docker/gp/brand.mjs" "$HOSTED"
check "entrypoint: the brand watch runs for a hosted agent only, and is ended with the others" bash -c 'grep -B1 -F "gp brand watch >/dev/null" "$1" | grep -qF "if [ \"\$hosted\" = 1 ]; then" && [ "$(grep -cF "gp brand watch >/dev/null" "$1")" = 1 ] && grep -qF "\${brand_pid:+\"\$brand_pid\"}" "$1" && grep -qF "The entrypoint starts the watch for a hosted agent alone" "$2"' _ "$ROOT/docker/entrypoint.sh" "$HOSTED"
check "hosted.md: online and error are sent as busy while the agent has work" bash -c 'grep -qF "busyReasons({ env, now, proc }).length > 0 ? \"busy\"" "$1" && grep -qF "\`online\` and \`error\` are sent as \`busy\` too" "$2"' _ "$ROOT/docker/gp/hosted.mjs" "$HOSTED"
check "hosted.md: the entrypoint unsets both values, as the doc says" bash -c 'grep -qF "unset GP_BOOT_TOKEN GP_ORDER_URL" "$1" && grep -qF "unsets both values" "$2"' _ "$ROOT/docker/entrypoint.sh" "$HOSTED"

# The public words: scan the file in a temporary repository.
T=$(mktemp -d)
trap 'rm -rf "$T"' EXIT
if command -v python3 >/dev/null && [ -x "$ROOT/tools/publish/scan" ]; then
  git init -q -b main "$T/r"
  mkdir -p "$T/r/docs"
  cp "$DOC" "$T/r/docs/"
  cp "$HOSTED" "$T/r/docs/"
  cp "$README" "$T/r/"
  [ -f "$AGENTS" ] && cp "$AGENTS" "$T/r/"
  git -C "$T/r" add -A
  git -C "$T/r" -c user.name=t -c user.email=t@example.com commit -q -m t
  check "the quick start, hosted.md, README.md and AGENTS.md pass the scan's public words" bash -c "cd '$T/r' && '$ROOT/tools/publish/scan' --public-only tree HEAD"
fi

echo "$pass passed, $fail failed"
[ "$fail" -eq 0 ]
