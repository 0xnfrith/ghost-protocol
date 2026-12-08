# node-env.sh: the agent's own environment, for node only. The entrypoint and
# the gp wrapper source it after they drop from root to node (setpriv keeps
# root's environment). Root never gets it: nothing here is on root's PATH or in
# root's Python, so no file the agent writes in /data runs as root.
#
# HOME is the data volume. What the agent installs itself persists there, across
# image updates: pip install goes to Python's user site, /data/.local, and
# Debian's "externally managed" guard is lifted for it, since it never touches
# the image's own packages. pip goes there by itself: the image's site-packages
# is not node's to write, so pip falls back to the user site, while in a venv,
# whose site-packages node can write, it installs into the venv. PIP_USER=1
# would force --user, which a venv refuses. npm install -g goes to
# /data/.npm-global. Their bin folders come after the image's own on PATH, so
# a command the agent installs never takes the place of one of the image's.
[ "$(id -u)" = 0 ] && return 0
export HOME=/data
export PYTHONUSERBASE=/data/.local PIP_BREAK_SYSTEM_PACKAGES=1 NPM_CONFIG_PREFIX=/data/.npm-global
unset PYTHONNOUSERSITE
case ":$PATH:" in
    *:/data/.local/bin:*) ;;
    *) PATH="$PATH:/data/.local/bin:/data/.npm-global/bin" ;;
esac
export PATH
# gp-attach's root in the container: the workspace, which buzz-mcp reads files
# from (the plugin's buzz_mcp_root option; adapters/buzz/hooks/outbox-attach.py).
export GP_ATTACH_ROOT=/data/work
