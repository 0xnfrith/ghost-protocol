#!/usr/bin/env bash
# The test of what an update downloads: tools/release/ci/run itself releases made-up versions, one after the other, for amd64 and
# arm64, into a registry on this machine, and the layers of the images it pushed are compared. ci/run makes a new builder each
# time, so what one release reuses of another comes through the registry, as on GitHub's runners.
#
# Real: ci/run, docker/Dockerfile, install/install-claude-code.sh, buildx, the registry, both platforms (BuildKit's own emulation
# runs the arm64 steps). Made up: the versions, and what the steps would download. The base image is Debian and Node with
# stand-ins for apt-get, curl, npm and corepack; the one for apt-get writes other bytes each time, as the real one does. ci/run's
# checks after the push are answered by a stand-in, as in ci-run.sh. Needs Docker with buildx, git, jq and the network (the base
# image, the registry's and BuildKit's own).
set -u
ROOT=$(cd "$(dirname "${BASH_SOURCE[0]}")/../../.." && pwd)
pass=0
fail=0
ok() { pass=$((pass + 1)); echo "ok    $1"; }
bad() { fail=$((fail + 1)); echo "FAIL  $1"; printf '      %s\n' "$2"; }
same() { if [ -n "$2" ] && [ "$2" = "$3" ]; then ok "$1"; else bad "$1" "got '$2' and '$3', wanted the same layer"; fi; }
differs() { if [ -n "$2" ] && [ -n "$3" ] && [ "$2" != "$3" ]; then ok "$1"; else bad "$1" "got '$2' and '$3', wanted two layers"; fi; }
# On a person's machine a missing tool skips the test. In CI it fails: a test that never runs there holds nothing.
missing() { if [ -n "${CI:-}" ]; then echo "FAIL  $1"; exit 1; fi; echo "SKIP  $1"; exit 0; }
for tool in git jq docker curl sha256sum; do command -v "$tool" >/dev/null || missing "$tool is not installed"; done
docker info >/dev/null 2>&1 || missing "no Docker daemon answers here"
docker buildx version >/dev/null 2>&1 || missing "docker buildx is not installed"
export GIT_AUTHOR_NAME="Dev" GIT_AUTHOR_EMAIL="dev@example.com" GIT_COMMITTER_NAME="Dev" GIT_COMMITTER_EMAIL="dev@example.com"
export GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_SYSTEM=/dev/null

T=$(mktemp -d)
name=gp-image-reuse-$$
export BUILDX_CONFIG=$T/buildx # builders of this test alone, whatever the machine has
cleanup() {
  docker buildx rm "$name" >/dev/null 2>&1
  docker buildx rm gp-release >/dev/null 2>&1 # ci/run removes its own; this is for a run that was stopped
  docker rm -fv "$name" >/dev/null 2>&1
  rm -rf "$T"
}
trap cleanup EXIT
trap 'exit 130' INT TERM

# The registry, on a port Docker picks.
docker run -d --name "$name" -p 127.0.0.1::5000 registry:2 >/dev/null || { echo "FAIL  the registry did not start"; exit 1; }
port=$(docker port "$name" 5000/tcp | sed -n '1s/.*://p')
registry=localhost:$port
for _ in $(seq 30); do curl -fsS "http://127.0.0.1:$port/v2/" >/dev/null 2>&1 && break; sleep 1; done
image=$registry/acme/ghost-protocol

# The base image: the Dockerfile's own, with the stand-ins before everything else on the PATH.
from=$(sed -n 's/^ARG NODE_IMAGE=\(node:[^ ]*@sha256:[0-9a-f]\{64\}\)$/\1/p' "$ROOT/docker/Dockerfile")
[ -n "$from" ] || { echo "FAIL  no ARG NODE_IMAGE=node:...@sha256:... line in docker/Dockerfile"; exit 1; }
mkdir -p "$T/base/bin" "$T/bin"
cat >"$T/base/bin/apt-get" <<'STUB'
#!/bin/sh
case " $* " in *" install "*) head -c 4096 /dev/urandom >/opt/made-up-packages ;; esac
STUB
# What `curl ... -o <file> .../<version>/<platform>/claude` gets: a claude that says its version.
cat >"$T/base/bin/curl" <<'STUB'
#!/bin/sh
while [ $# -gt 0 ]; do case $1 in -o) to=$2; shift ;; https://*) url=$1 ;; esac; shift; done
platform=${url%/claude}; platform=${platform##*/}
version=${url%/*/claude}; version=${version##*/}
printf '#!/bin/sh\n# %s\necho "%s (Claude Code)"\n' "$platform" "$version" >"$to"
STUB
printf '#!/bin/sh\nexit 0\n' >"$T/base/bin/npm"
cp "$T/base/bin/npm" "$T/base/bin/corepack"
chmod 755 "$T/base/bin"/*
# shellcheck disable=SC2016 # $PATH is the image's
printf 'FROM %s\nCOPY bin/ /stand-in/\nENV PATH=/stand-in:$PATH\n' "$from" >"$T/base/Dockerfile"
if ! { docker buildx create --name "$name" --driver docker-container --driver-opt network=host &&
  docker buildx build --builder "$name" --platform linux/amd64,linux/arm64 --provenance=false --tag "$registry/base:1" --push "$T/base"; } >"$T/base.log" 2>&1; then
  tail -n 20 "$T/base.log"
  echo "FAIL  the base image did not build"
  exit 1
fi

# The docker that ci/run calls: buildx is the real one, with the base image in place of the Dockerfile's; the rest is answered.
real=$(command -v docker)
export REAL_DOCKER=$real BASE_CONTEXT="$from=docker-image://$registry/base:1" DOCKER_LOG=$T/docker.log
cat >"$T/bin/docker" <<'STUB'
#!/usr/bin/env bash
echo "docker $*" >>"$DOCKER_LOG"
case "$1 $2" in
  "buildx build") shift 2; exec "$REAL_DOCKER" buildx build --build-context "$BASE_CONTEXT" "$@" ;;
  "buildx "*) exec "$REAL_DOCKER" "$@" ;;
  "image inspect") printf '{"Labels":{"org.opencontainers.image.version":"%s"},"Env":["GP_IMAGE_VERSION=%s","GP_IMAGE_REPO=%s"]}\n' "$MADE_UP_VERSION" "$MADE_UP_VERSION" "$MADE_UP_IMAGE" ;;
  "image rm" | "pull "*) ;;
  "run --rm") case " $* " in *" slug "*) echo "GP_SLUG=release-probe" ;; esac ;;
  *) echo "stand-in docker: unexpected $*" >&2; exit 1 ;;
esac
STUB
chmod +x "$T/bin/docker"
mkdir "$T/binfmt" # the emulation ci/run would register is there: nothing is changed on this machine
printf 'enabled\ninterpreter /usr/bin/qemu-aarch64\nflags: F\n' >"$T/binfmt/qemu-aarch64"

# The tree that is released: this one, without the publish tools (their scan is for the exported tree), and with a made-up mcp
# build, which would clone and build another repository.
mkdir "$T/w"
(cd "$ROOT" && git ls-files -z | while IFS= read -r -d '' f; do if [ -e "$f" ] || [ -L "$f" ]; then printf '%s\0' "$f"; fi; done | tar --null -T - -cf -) | tar -xf - -C "$T/w"
rm -rf "$T/w/tools/publish"
# shellcheck disable=SC2016 # BUZZ_MCP_CACHE is the build's
printf '#!/bin/sh\nmkdir -p "$BUZZ_MCP_CACHE" && echo made-up >"$BUZZ_MCP_CACHE/mcp"\n' >"$T/w/adapters/buzz/scripts/build-buzz-mcp.sh"
git -C "$T/w" init -q -b main

# release <version> <claude version> <week>: that version, released by ci/run.
release() {
  local w=$T/w pins=$T/w/install/pins.env p sum
  jq --arg v "$1" '.version = $v' "$w/.claude-plugin/plugin.json" >"$T/pj" && cp "$T/pj" "$w/.claude-plugin/plugin.json"
  sed -i "s/^CLAUDE_CODE_VERSION=.*/CLAUDE_CODE_VERSION=\"$2\"/" "$pins"
  for p in linux-x64 linux-arm64; do
    sum=$(printf '#!/bin/sh\n# %s\necho "%s (Claude Code)"\n' "$p" "$2" | sha256sum | cut -d' ' -f1)
    sed -i "s/^CLAUDE_CODE_SHA256_$(tr 'a-z-' 'A-Z_' <<<"$p")=.*/CLAUDE_CODE_SHA256_$(tr 'a-z-' 'A-Z_' <<<"$p")=\"$sum\"/" "$pins"
  done
  git -C "$w" add -A && git -C "$w" commit -q -m "Version $1" && git -C "$w" tag -a "v$1" -m "Release v$1"
  if (cd "$w" && PATH="$T/bin:$PATH" MADE_UP_VERSION=$1 MADE_UP_IMAGE=$image GP_BINFMT_DIR=$T/binfmt GP_RELEASE_TAG=v$1 GP_RELEASE_REPO=acme/ghost-protocol \
    GP_RELEASE_REGISTRY=$registry GP_RELEASE_LOGIN=0 GP_RELEASE_GITHUB=0 GP_RELEASE_OUT=$T/out-$1 GP_RELEASE_PACKAGES_WEEK=$3 ./tools/release/ci/run) >"$T/$1.log" 2>&1; then
    ok "$1 is released (Claude Code $2, packages of $3)"
    layers "$1"
  else
    tail -n 40 "$T/$1.log"
    echo "FAIL  $1 was not released"
    exit 1
  fi
}
# layers <version>: every layer of that image, one a line: <arch> <digest> <the step that made it>. Read once, after its release.
layers() {
  local ref=$image:pre-$1 arch
  docker buildx imagetools inspect --format '{{json .Image}}' "$ref" >"$T/config"
  docker buildx imagetools inspect --raw "$ref" >"$T/index"
  for arch in amd64 arm64; do
    docker buildx imagetools inspect --raw "$image@$(jq -r --arg a $arch '.manifests[] | select(.platform.architecture == $a) | .digest' "$T/index")" >"$T/manifest"
    jq -r --arg a $arch --slurpfile m "$T/manifest" '[[."linux/\($a)".history[] | select(.empty_layer | not)], $m[0].layers]
      | if (.[0] | length) == (.[1] | length) then transpose[] | "\($a) \(.[1].digest) \(.[0].created_by | gsub("\\s+"; " "))" else error("history and layers differ") end' "$T/config"
  done >"$T/layers-$1"
}
# layer <version> <arch> <text>: the digest of the one layer whose step has that text; nothing when there are none or more.
layer() { grep "^$2 " "$T/layers-$1" | grep -F -e "$3" | awk '{ d = $2; n++ } END { if (n == 1) print d }'; }
packages() { layer "$1" "$2" "python3-openpyxl"; }
claude() { layer "$1" "$2" "install-claude-code.sh --profile vm"; }
files() { layer "$1" "$2" " . /opt/ghost-protocol "; }

release 1.0.0 9.9.1 2026-W01 # nothing is kept yet
release 1.0.1 9.9.1 2026-W01 # a new version, nothing else
release 1.0.2 9.9.2 2026-W01 # a new Claude Code
release 1.0.3 9.9.2 2026-W02 # a new week
release 1.0.4 9.9.2 2026-W02 # a new version again
# ci/run made a builder of its own for each, and took it away: nothing was reused from this machine.
n=$(grep -c '^docker buildx create --name gp-release ' "$DOCKER_LOG")
if [ "$n" = 5 ]; then ok "each release had a new builder"; else bad "each release had a new builder" "made $n, wanted 5"; fi

for arch in amd64 arm64; do
  same "$arch: a new version keeps the system packages" "$(packages 1.0.0 $arch)" "$(packages 1.0.1 $arch)"
  same "$arch: a new version keeps Claude Code" "$(claude 1.0.0 $arch)" "$(claude 1.0.1 $arch)"
  differs "$arch: a new version brings its own files" "$(files 1.0.0 $arch)" "$(files 1.0.1 $arch)"
  same "$arch: a new Claude Code keeps the system packages" "$(packages 1.0.1 $arch)" "$(packages 1.0.2 $arch)"
  differs "$arch: a new Claude Code is a new layer" "$(claude 1.0.1 $arch)" "$(claude 1.0.2 $arch)"
  differs "$arch: a new week brings fresh system packages" "$(packages 1.0.2 $arch)" "$(packages 1.0.3 $arch)"
  same "$arch: the new week's system packages are kept in turn" "$(packages 1.0.3 $arch)" "$(packages 1.0.4 $arch)"
  same "$arch: and Claude Code with them" "$(claude 1.0.3 $arch)" "$(claude 1.0.4 $arch)"
done
differs "the two platforms have layers of their own" "$(packages 1.0.4 amd64)" "$(packages 1.0.4 arm64)"

echo "$pass passed, $fail failed"
[ "$fail" -eq 0 ]
