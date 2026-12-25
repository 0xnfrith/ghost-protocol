# GHOST Protocol agent, one Linux image for Linux, macOS and Windows (Docker Desktop).
# Build from the repo root:  docker build -f docker/Dockerfile -t ghost-protocol:dev .

# The base of both stages is one exact image, by its digest: a tag can name another image later, and a build must
# not change without a commit here. The digest is of the index that has every platform. To move it (a newer Node 22,
# or Debian's fixes in the same one), take the tag's digest now and change the line below:
#   docker buildx imagetools inspect node:22-bookworm-slim
ARG NODE_IMAGE=node:22.24.0-bookworm-slim@sha256:c88745c2d38bc82ba20d2bdfdb18423b1d2b8968dbcfc6dbae140044ed14b31e

# --- stage 1: build buzz-mcp from the pinned block/buzz-app commit ---
FROM ${NODE_IMAGE} AS buzzmcp
RUN apt-get update && apt-get install -y --no-install-recommends git ca-certificates \
    && rm -rf /var/lib/apt/lists/*
COPY adapters/buzz/buzz-mcp.pin adapters/buzz/scripts/build-buzz-mcp.sh /src/adapters/buzz/
RUN mkdir -p /src/adapters/buzz/scripts && mv /src/adapters/buzz/build-buzz-mcp.sh /src/adapters/buzz/scripts/ \
    && corepack enable \
    && BUZZ_MCP_CACHE=/out sh /src/adapters/buzz/scripts/build-buzz-mcp.sh \
    && rm -rf /out/buzz-app /out/pnpm-store

# --- stage 2: the runtime ---
FROM ${NODE_IMAGE}
# What changes in every release (its version, its files) stands below the two big steps, the system packages and Claude Code: a
# release then reuses both as they are (tools/release/ci/run), and an update downloads only what changed. Declare no build
# argument above them but the one that is meant to make them new: every RUN below an ARG is a new step when its value changes.
# The agent's toolchain: Python with pip and the libraries for pictures, tables,
# spreadsheets, Word files and PDFs, and ffmpeg, all from Debian. What the agent
# installs itself (pip install, npm install -g) goes to the data volume, so it
# outlives an update: see docker/node-env.sh.
# GP_PACKAGES_WEEK is the week the release builds them for: a new week makes this step new, so the security updates come in.
ARG GP_PACKAGES_WEEK=""
RUN echo "system packages ${GP_PACKAGES_WEEK:-as of this build}" && apt-get update && apt-get install -y --no-install-recommends \
        bash git python3 jq tmux ca-certificates curl procps tini \
        python3-pip python3-venv python3-pil python3-pandas python3-openpyxl python3-docx python3-pypdf ffmpeg \
    && rm -rf /var/lib/apt/lists/*
# node's home is the data volume, and root's stays /root: the image sets no HOME,
# so Docker gives each user its own (docker exec too), and no root process reads
# a file the agent can write (/data/.bashrc, .profile, .gitconfig, .npmrc,
# .config/pip, Python's user site). The entrypoint and the gp wrapper set
# HOME=/data again when they drop to node (setpriv keeps root's).
RUN usermod -d /data node
# The key process's user (docker/keeper/gp-keeper): it signs with the agent's key, which node cannot read. No home, no shell.
RUN useradd --system --user-group --no-create-home --home-dir /nonexistent --shell /usr/sbin/nologin gp-key
# Claude Code: the native build pinned in install/pins.env, checked against its
# sha256 by the installer's own script, outside the data volume (so a new image
# brings its own). The image pins it; an update is a new image tag.
COPY install/pins.env install/install-claude-code.sh /tmp/cc/install/
COPY install/lib/common.sh /tmp/cc/install/lib/
RUN mkdir -p /opt/claude && HOME=/opt/claude bash /tmp/cc/install/install-claude-code.sh --profile vm \
    && ln -s "$(readlink -f /opt/claude/.local/bin/claude)" /usr/local/bin/claude \
    && rm -rf /tmp/cc
# From here on, what is new in every release.
ARG GP_IMAGE_VERSION=dev
# The repository the release pushes this image to (for example
# ghcr.io/<owner>/ghost-protocol): the agent looks there for newer releases.
# Empty in a build of one's own: no release check.
ARG GP_IMAGE_REPO=""
# ghost-protocol.key=hidden: a version that keeps the agent's key from the agent. The update helper gives one without it the key back first (docker/gp/updater.mjs).
LABEL ghost-protocol.key="hidden" \
      org.opencontainers.image.title="ghost-protocol" \
      org.opencontainers.image.version="${GP_IMAGE_VERSION}"
# The plugin, read straight from this folder (a directory marketplace).
COPY --chown=root:root . /opt/ghost-protocol
RUN cd /opt/ghost-protocol/adapters/buzz && npm ci --omit=dev --ignore-scripts && npm cache clean --force \
    && rm -rf /opt/ghost-protocol/.git /opt/ghost-protocol/docker \
    && find /opt/ghost-protocol ! -type l -perm /022 -exec chmod go-w {} +
# (The key process runs only code that root alone can change, and a checkout under umask 002 is writable by its group.)
COPY --from=buzzmcp /out/ /opt/buzz-mcp/
# gp, the image's commands (docker/gp/), with the adapter's dependencies.
COPY docker/gp /opt/gp
# The folder rule's shared vectors, for gp's own tests (docker/gp/test/folders.test.mjs).
COPY docker/folders/vectors.json /opt/folders/vectors.json
RUN ln -s /opt/ghost-protocol/adapters/buzz/node_modules /opt/gp/node_modules \
    && chmod 755 /opt/gp/gp.mjs /opt/gp/gp && ln -s /opt/gp/gp /usr/local/bin/gp
COPY docker/managed-settings.json /etc/claude-code/managed-settings.json
# The auto-mode rules GHOST Protocol ships (settings/automode.json) go into the image's own managed settings, the free build's place for them: managed
# settings merge with the owner's own, and the agent cannot edit them. A box with the managed baseline carries them there instead (docker/gp/managed.mjs).
RUN GP_ROOT=/opt/ghost-protocol node --input-type=module -e 'const m = await import("/opt/gp/managed.mjs"); m.writeImageManaged("/etc/claude-code/managed-settings.json");' \
    && chmod 644 /etc/claude-code/managed-settings.json
COPY docker/entrypoint.sh /usr/local/bin/gp-entrypoint
COPY docker/node-env.sh /usr/local/lib/gp/node-env.sh
COPY --chown=root:root docker/keeper/gp-keeper /usr/local/lib/gp/gp-keeper
RUN chmod 755 /usr/local/bin/gp-entrypoint /usr/local/lib/gp/gp-keeper && chmod 644 /usr/local/lib/gp/node-env.sh && echo "${GP_IMAGE_VERSION}" > /etc/gp-image-version \
    && mkdir -p /data && chown node:node /data
# The image pins Claude Code; an update is a new image tag, so no self-update.
# What install/service/start reads, so that docker exec (start --fresh, say)
# sees what the agent's own start sees.
# PYTHONNOUSERSITE=1: a root python3 (docker exec) imports nothing from a user
# site; node-env.sh turns the user site on again for node.
ENV PYTHONNOUSERSITE=1 BUZZ_MCP_CACHE=/opt/buzz-mcp GP_ROOT=/opt/ghost-protocol DISABLE_AUTOUPDATER=1 \
    GP_IMAGE_VERSION=${GP_IMAGE_VERSION} GP_IMAGE_REPO=${GP_IMAGE_REPO} GP_CLAUDE=/usr/local/bin/claude GP_PERSONA=/data/.gp/persona.md BUZZ_STATE_DIR=/data/.gp/buzz GP_REMOTE_CONTROL=off
# The image's user is root, for the update helper alone (gp updater), which
# must reach the Docker socket under every Docker, and for the keeper, which
# holds the agent's key (docker/keeper/gp-keeper). Everything else, the agent
# and every gp command (also under docker exec), runs as node: the entrypoint
# and the gp wrapper drop to it first.
USER root
VOLUME ["/data"]
ENTRYPOINT ["/usr/bin/tini", "--", "/usr/local/bin/gp-entrypoint"]
CMD ["agent"]
