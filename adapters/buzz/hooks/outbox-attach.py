#!/usr/bin/env python3
"""The outbox attach's logic: the hook (outbox-attach, next to this file) and
gp-attach (tools/attach/) both run it. Why and the rules: see outbox-attach.

  outbox-attach.py                 the PreToolUse hook: hook input JSON on stdin
  outbox-attach.py attach [--socket <folder>] <file>
                                   gp-attach: stages one file, prints the path to send

On a key service, Block's buzz-mcp runs as the key's user and reads a file
argument only inside its root, /srv/ghost-protocol/<name>/files (BUZZ_MCP_ROOT),
which the session cannot write. The session's way in is the outbox,
/srv/ghost-protocol/<name>/outbox, from which the key service's copy step
(install/keyservice/outbox-copy) moves each file into files/. This takes a
path the agent wrote (~/report.md, a path in its home, a relative path) and
puts the file through the outbox:

  1. the file is opened as the agent (a link is followed: it is the agent's own
     path), and must be a regular file of at most MAX_BYTES; the name it gets,
     <8 hex>-<its name>, must be one outbox-copy takes (NAME_RE), and files/
     must have room for it (the quota, as outbox-copy counts it);
  2. it is copied into the outbox under a name starting with a dot (the copy
     step never takes one), made readable by the group (0640: the outbox is
     setgid to the key's group, and the agent's umask of 077 would leave the
     file 0600, which the copy step cannot open), and then renamed into place;
  3. it waits, at most WAIT_SECONDS, until the copy step has put that file in
     files/ and taken it out of the outbox, and checks that files/ holds the
     same bytes. While it waits it touches the outbox every POKE_SECONDS (a
     dot file made and removed), so a copy step that was already running when
     the file came, and so missed it, runs again;
  4. the path becomes <files>/<8 hex>-<name>.

The hook does this for every file argument of the call (the `path` and each
string in the `files` of send and reply_in_subthread; mem_set's, notes_set's
and canvas_set's `path`),
and hands Claude Code back the whole input with only those paths replaced
(updatedInput). It sets no permission decision: the call then goes through the
session's permission rules as it would have. A path already inside files/ (or
a relative one that is there and not in the session's folder) is left as it is.

A copy that fails (a file it cannot read, a name the copy step would refuse, a
file over the limit, a full files/ folder, a copy step that did not take it in
time) refuses the call, with one reason that names the file and what to do,
so nothing is sent half done. What it put in the outbox is taken back out
again (a file the copy step has already moved into files/ stays there: only
the key's user writes that folder, and it removes files after seven days).

Without a key service (the plugin's buzz_key_socket option is empty, names no
key service, or that key service has no outbox and files folder) it prints
nothing and the call runs as it was. An error before any file was chosen for
the outbox (input it cannot read, say) lets the call through unchanged, which
buzz-mcp then refuses on its own if the path is outside its root; an error after
that refuses the call, as a failed copy does.

Stopped by SIGTERM, SIGHUP or SIGINT (Claude Code's timeout or an interrupt),
it ends through SystemExit, so it still takes back what it put in the outbox.

The log holds the decision, counts and the prefix, never a file's name or
contents. Python 3.9 compatible.
"""
import errno
import hashlib
import json
import os
import re
import secrets
import signal
import stat
import sys
import time

OPT = "CLAUDE_PLUGIN_OPTION_"
# The tools of buzz-mcp (block/buzz-app src/buzz-mcp/tools.ts at the pinned
# commit) that read a file by path, through its read() against BUZZ_MCP_ROOT:
# send and reply_in_subthread (`path`, and each string in `files`), mem_set,
# notes_set and canvas_set (`path`). hooks/hooks.json's matcher is this one.
TOOL_RE = re.compile(r"^mcp__.*buzz__(send|reply_in_subthread|mem_set|notes_set|canvas_set)$")
FILES_TOOLS = ("send", "reply_in_subthread")

# Where a key service lives (install/lib/keyservice.sh: KS_RUN and KS_SRV).
RUN_BASE = os.environ.get("GP_OUTBOX_ATTACH_RUN_BASE") or "/run/ghost-protocol-key"
SRV_BASE = os.environ.get("GP_OUTBOX_ATTACH_SRV_BASE") or "/srv/ghost-protocol"
KS_NAME_RE = re.compile(r"^[a-z0-9][a-z0-9-]*$")
# The key process of a GHOST Protocol container (docker/keeper/gp-keeper): its folders are SRV_BASE/gp-key.
CONTAINER_KEY = "/run/gp-key"

# outbox-copy's rules (install/keyservice/outbox-copy); the tests check that
# they are the same.
NAME_RE = re.compile(r"^[A-Za-z0-9_][A-Za-z0-9 ._+=,@()-]{0,199}$")
MAX_BYTES = 64 * 1024 * 1024
MAX_FILES = 1000
MAX_TOTAL = 1024 * 1024 * 1024
KEEP_SECONDS = 7 * 24 * 3600
SETTLE_SECONDS = 2

# The wait for the copy step: its two-second settle, and a second pass of it,
# with room to spare. hooks/hooks.json gives the hook longer than this.
WAIT_SECONDS = 20
POKE_SECONDS = 2.5
POLL_SECONDS = 0.1
PREFIX_HEX = 4  # bytes: 8 hex characters
# This hook's own dot files in the outbox (a copy under way, a poke): one an
# earlier run left (stopped mid-copy at its timeout) is removed after an hour.
LEFTOVER_RE = re.compile(r"^\.(?:poke-[0-9a-f]{8}$|[0-9a-f]{8}-)")
LEFTOVER_SECONDS = 3600
CHUNK = 1024 * 1024


class Refusal(Exception):
    """A copy that failed: the reason the agent gets."""


STOP_SIGNALS = (signal.SIGTERM, signal.SIGHUP, signal.SIGINT)
_stopping = []


def _on_stop(signum, _frame):
    # Once: a second signal (Claude Code signals the process group, and the
    # wrapper passes the signal on too) must not cut the take-back short.
    if _stopping:
        return
    _stopping.append(signum)
    raise SystemExit(128 + signum)


def stop_on_signals():
    """A hook Claude Code stops (an interrupt, its timeout) or a gp-attach the
    user stops ends through SystemExit, so the except and finally blocks run:
    what it put in the outbox is taken back out, and is not sent later."""
    for s in STOP_SIGNALS:
        signal.signal(s, _on_stop)


def option(name):
    v = os.environ.get(OPT + name.upper())
    return v.strip() if isinstance(v, str) else ""


def wait_seconds():
    """WAIT_SECONDS, or GP_OUTBOX_ATTACH_WAIT (whole seconds, 1 to WAIT_SECONDS), for the tests."""
    v = os.environ.get("GP_OUTBOX_ATTACH_WAIT", "")
    if re.match(r"^[0-9]{1,3}$", v) and 1 <= int(v) <= WAIT_SECONDS:
        return int(v)
    return WAIT_SECONDS


def state_dir():
    data = os.environ.get("CLAUDE_PLUGIN_DATA")
    if data:
        return os.path.join(data, "hooks")
    xdg = os.environ.get("XDG_STATE_HOME") or os.path.join(os.path.expanduser("~"), ".local", "state")
    return os.path.join(xdg, "ghost-protocol", "hooks")


def log(session, decision, **kv):
    """One line per decision: counts and the prefix, never a file's name or contents."""
    try:
        path = os.path.join(state_dir(), "outbox-attach.log")
        os.makedirs(os.path.dirname(path), exist_ok=True)
        parts = [time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()), "session=" + (session or "-")[:8],
                 "decision=" + decision]
        for k, v in kv.items():
            if v is not None and v != "":
                parts.append("%s=%s" % (k, str(v).replace(" ", "_")))
        fd = os.open(path, os.O_WRONLY | os.O_APPEND | os.O_CREAT, 0o600)
        with os.fdopen(fd, "a") as f:
            f.write(" ".join(parts) + "\n")
    except Exception:
        pass


class KeyService:
    def __init__(self, name, srv):
        self.name = name
        self.outbox = os.path.join(srv, "outbox")
        self.files = os.path.join(srv, "files")
        self.files_real = os.path.realpath(self.files)


def key_service(socket_folder):
    """The key service a socket folder (/run/ghost-protocol-key/<name>) names,
    when its outbox and files folders are there; else None."""
    if not socket_folder:
        return None
    name = os.path.basename(socket_folder.rstrip("/"))
    if not KS_NAME_RE.match(name):
        return None
    ks = KeyService(name, os.path.join(SRV_BASE, name))
    if not os.path.isdir(ks.outbox) or not os.path.isdir(ks.files):
        return None
    return ks


def found_key_service():
    """gp-attach without --socket: GP_KEY_SOCKET, else the plugin's option
    (in a hook's environment), else the one key service on this machine whose
    outbox this user may write. Raises Refusal when there are several."""
    for v in (os.environ.get("GP_KEY_SOCKET", ""), option("buzz_key_socket")):
        if v.strip():
            return key_service(v.strip())
    found = []
    try:
        names = sorted(os.listdir(RUN_BASE))
    except OSError:
        names = []
    for n in names:
        ks = key_service(os.path.join(RUN_BASE, n))
        if ks and os.access(ks.outbox, os.W_OK | os.X_OK):
            found.append(ks)
    if len(found) > 1:
        raise Refusal("this machine has %d key services (%s): name yours with --socket /run/ghost-protocol-key/<name>."
                      % (len(found), ", ".join(k.name for k in found)))
    return found[0] if found else None


def inside(real, folder_real):
    return real == folder_real or real.startswith(folder_real.rstrip("/") + "/")


def shown(path):
    """A path as the agent wrote it, for a reason: one line, at most 200 characters."""
    s = "".join(ch if ch.isprintable() else "?" for ch in path)
    return s if len(s) <= 200 else s[:197] + "..."


def plan(ks, written, cwd):
    """What to do with one path argument: ("keep", None) to leave it as it is,
    ("use", <path>) to send that path in files/ instead, or ("stage", <path>)
    to put that agent-side file through the outbox."""
    p = os.path.expanduser(written)
    full = os.path.normpath(p if os.path.isabs(p) else os.path.join(cwd or os.getcwd(), p))
    try:
        real = os.path.realpath(full)
    except ValueError:
        return "stage", full  # a NUL byte: open_source refuses it, by name
    if inside(real, ks.files_real):
        # Already in files/. Spelled inside files/, buzz-mcp reads it as it is;
        # through a link elsewhere (in the home, which buzz-mcp cannot see on a
        # key service), it gets the real path.
        if inside(full, os.path.normpath(ks.files)) or inside(full, ks.files_real):
            return "keep", None
        return "use", real
    if not os.path.lexists(full) and not os.path.isabs(p):
        # buzz-mcp reads a relative path from its root: one that is there, and
        # not in the session's folder, already names a file it can send.
        there = os.path.realpath(os.path.join(ks.files, p))
        if inside(there, ks.files_real) and os.path.isfile(there):
            return "keep", None
    return "stage", full


class Staged:
    def __init__(self, written, final, digest, size):
        self.written = written
        self.final = final
        self.digest = digest
        self.size = size
        self.ino = None
        self.done = False


def open_source(written, full):
    """The agent's file, open, and its size. A link is followed (it is the
    agent's own path); a FIFO does not hold it up (O_NONBLOCK)."""
    try:
        fd = os.open(full, os.O_RDONLY | os.O_NONBLOCK | os.O_NOCTTY | getattr(os, "O_CLOEXEC", 0))
    except OSError as e:
        raise Refusal("could not read %s (%s). Check the path, or attach a file you can read."
                      % (shown(written), os.strerror(e.errno) if e.errno else type(e).__name__))
    except ValueError:
        raise Refusal("could not read %s (the path holds a NUL byte, which no file name can)."
                      " Check the path." % shown(written))
    st = os.fstat(fd)
    if not stat.S_ISREG(st.st_mode):
        os.close(fd)
        raise Refusal("%s is not a regular file (a folder, a device or a pipe cannot be attached)."
                      " Attach a file; for a folder, attach an archive of it." % shown(written))
    if st.st_size > MAX_BYTES:
        os.close(fd)
        raise Refusal("%s is %d bytes, over the key service's limit of %d bytes (64 MiB) for one file."
                      " Attach a smaller file, or split it." % (shown(written), st.st_size, MAX_BYTES))
    return fd, st.st_size


def plain_name(name):
    """The name with each letter the copy step does not take as _."""
    return re.sub(r"[^A-Za-z0-9 ._+=,@()-]", "_", name)[:200].lstrip(" .-") or "file"


def final_name(written, full, prefix, plain=False):
    base = os.path.basename(full.rstrip("/")) or "file"
    if plain:  # in a container any name goes, as it did before the copy step
        base = plain_name(base)[:200 - len(prefix) - 1]
    name = "%s-%s" % (prefix, base)
    if not NAME_RE.match(name):
        raise Refusal("the name of %s is one the key service's copy step does not take: a name may hold only"
                      " letters, digits, spaces and . _ + = , @ ( ) - and be at most %d characters long."
                      " Copy the file to a name like that (for example report.md) and attach the copy."
                      % (shown(written), 200 - len(prefix) - 1))
    return name


def room_left(ks, sizes):
    """Refuses when files/ would go over the copy step's quota with these files.
    Counts as outbox-copy does, leaving out what it would prune first."""
    try:
        names = os.listdir(ks.files)
    except OSError:
        return  # the copy step's own check holds; the wait then says so
    now = time.time()
    count = total = 0
    for n in names:
        try:
            st = os.stat(os.path.join(ks.files, n), follow_symlinks=False)
        except OSError:
            continue
        if not stat.S_ISREG(st.st_mode):
            continue
        old = now - st.st_mtime
        if old > KEEP_SECONDS or (n.startswith(".in-") and old > 3600):
            continue
        count += 1
        total += st.st_size
    if count + len(sizes) > MAX_FILES or total + sum(sizes) > MAX_TOTAL:
        raise Refusal("the key service's files folder is full (%d files, %d bytes; its limit is %d files and"
                      " %d bytes in all), so the file was not put through. Files there are removed after seven"
                      " days; ask your operator to remove old ones sooner, then send again."
                      % (count, total, MAX_FILES, MAX_TOTAL))


def write_dot(ks, src_fd, final, staged=None):
    """Copies the open file into the outbox as .<final>, mode 0640, then renames
    it to <final>. Returns (sha256, size, inode). With `staged` (a Staged), its
    inode is set before the rename, so take_back finds the file however soon
    after the rename the run is stopped."""
    dot = "." + final
    out_dir = os.open(ks.outbox, os.O_RDONLY | os.O_DIRECTORY | getattr(os, "O_CLOEXEC", 0))
    try:
        if os.path.lexists(os.path.join(ks.outbox, final)) or os.path.lexists(os.path.join(ks.files, final)):
            raise FileExistsError(errno.EEXIST, "taken")
        out = os.open(dot, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW | getattr(os, "O_CLOEXEC", 0),
                      0o640, dir_fd=out_dir)
        h = hashlib.sha256()
        size = 0
        try:
            try:
                while True:
                    chunk = os.read(src_fd, CHUNK)
                    if not chunk:
                        break
                    size += len(chunk)
                    if size > MAX_BYTES:
                        raise Refusal("over")
                    h.update(chunk)
                    view = memoryview(chunk)
                    while view:
                        view = view[os.write(out, view):]
                # The umask (077 for the agent) took the group's read off: the
                # copy step, as the key's user, reads it through the group.
                os.fchmod(out, 0o640)
                os.fsync(out)
                ino = os.fstat(out).st_ino
                if staged is not None:
                    staged.ino = ino
            finally:
                os.close(out)
            os.rename(dot, final, src_dir_fd=out_dir, dst_dir_fd=out_dir)
        except BaseException:
            try:
                os.unlink(dot, dir_fd=out_dir)
            except OSError:
                pass
            raise
        return h.hexdigest(), size, ino
    finally:
        os.close(out_dir)


def same_bytes(path, digest, size):
    try:
        fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK | getattr(os, "O_CLOEXEC", 0))
    except OSError:
        return False
    try:
        st = os.fstat(fd)
        if not stat.S_ISREG(st.st_mode) or st.st_size != size:
            return False
        h = hashlib.sha256()
        while True:
            chunk = os.read(fd, CHUNK)
            if not chunk:
                break
            h.update(chunk)
        return h.hexdigest() == digest
    finally:
        os.close(fd)


def poke(ks, prefix):
    """A change in the outbox (a dot file made and removed), so its path unit
    starts the copy step again."""
    p = os.path.join(ks.outbox, ".poke-" + prefix)
    try:
        os.close(os.open(p, os.O_WRONLY | os.O_CREAT | os.O_NOFOLLOW, 0o600))
        os.unlink(p)
    except OSError:
        pass


def sweep(ks):
    """Removes this user's own leftovers from the outbox: dot files of this
    hook's (LEFTOVER_RE) older than LEFTOVER_SECONDS. The copy step never takes
    a dot file, so nothing else would."""
    try:
        names = os.listdir(ks.outbox)
    except OSError:
        return
    now = time.time()
    for n in names:
        if not LEFTOVER_RE.match(n):
            continue
        p = os.path.join(ks.outbox, n)
        try:
            st = os.lstat(p)
            if stat.S_ISREG(st.st_mode) and st.st_uid == os.getuid() and now - st.st_mtime > LEFTOVER_SECONDS:
                os.unlink(p)
        except OSError:
            pass


def take_back(ks, staged):
    """Removes from the outbox what this run put there and the copy step has not taken."""
    for s in staged:
        p = os.path.join(ks.outbox, s.final)
        try:
            st = os.lstat(p)
            if s.ino is not None and st.st_ino == s.ino:
                os.unlink(p)
        except OSError:
            pass
        try:
            os.unlink(os.path.join(ks.outbox, "." + s.final))
        except OSError:
            pass


def wait_for(ks, staged, prefix, seconds):
    """Waits until the copy step has moved each staged file into files/ with
    the same bytes. Raises Refusal when one has not in time."""
    deadline = time.monotonic() + seconds
    next_poke = time.monotonic() + POKE_SECONDS
    while True:
        for s in staged:
            if s.done:
                continue
            if os.path.lexists(os.path.join(ks.outbox, s.final)):
                continue
            target = os.path.join(ks.files, s.final)
            if not os.path.lexists(target):
                continue  # between outbox-copy's checks: it renames in, then removes from the outbox
            if not same_bytes(target, s.digest, s.size):
                raise Refusal("%s reached the key service's files folder, but the file there is not the one sent"
                              " (another file took its name). Send again." % shown(s.written))
            s.done = True
        if all(s.done for s in staged):
            return
        now = time.monotonic()
        if now >= deadline:
            late = [s for s in staged if not s.done]
            left = [s for s in late if os.path.lexists(os.path.join(ks.outbox, s.final))]
            s = (left or late)[0]
            unit = "gp-key-%s-outbox" % ks.name
            if left:
                raise Refusal("%s was put in the key service's outbox, but its copy step had not moved it into the"
                              " files folder after %d seconds: it is not running, or it left the file"
                              " (`journalctl -u %s` says why). The file was taken back out. Send again; if it"
                              " fails again, tell your operator." % (shown(s.written), seconds, unit))
            raise Refusal("%s left the key service's outbox but never reached its files folder within %d seconds"
                          " (`journalctl -u %s` says why). Send again; if it fails again, tell your operator."
                          % (shown(s.written), seconds, unit))
        if now >= next_poke:
            poke(ks, prefix)
            next_poke = now + POKE_SECONDS
        time.sleep(POLL_SECONDS)


def stage_all(ks, wanted, seconds=None, plain=False):
    """Puts each (written, full) path through the outbox, all with one prefix
    and one wait. Returns (prefix, {written: path in files/}). On a Refusal it has taken
    its files back out of the outbox."""
    prefix = secrets.token_hex(PREFIX_HEX)
    sources, names, staged = [], [], []
    try:
        for written, full in wanted:
            fd, size = open_source(written, full)
            sources.append((written, full, fd, size))
        # Every check before anything is written: one refused file sends none.
        for written, full, _fd, _size in sources:
            name, n = final_name(written, full, prefix, plain), 2
            while name in names:  # two files of one name in one call
                name, n = final_name(written, full, "%s-%d" % (prefix, n), plain), n + 1
            names.append(name)
        room_left(ks, [size for _w, _f, _fd, size in sources])
        sweep(ks)
        for (written, _full, fd, _size), name in zip(sources, names):
            s = Staged(written, name, None, None)
            staged.append(s)
            try:
                s.digest, s.size, s.ino = write_dot(ks, fd, name, s)
            except Refusal:
                raise Refusal("%s is over the key service's limit of %d bytes (64 MiB) for one file. Attach a"
                              " smaller file, or split it." % (shown(written), MAX_BYTES))
            except OSError as e:
                raise Refusal("could not put %s in the key service's outbox (%s). Send again; if it fails again,"
                              " run gp-attach on it and tell your operator what it says."
                              % (shown(written), os.strerror(e.errno) if e.errno else type(e).__name__))
        wait_for(ks, staged, prefix, wait_seconds() if seconds is None else seconds)
        return prefix, {s.written: os.path.join(ks.files, s.final) for s in staged}
    except BaseException:
        take_back(ks, staged)
        raise
    finally:
        for _w, _f, fd, _s in sources:
            try:
                os.close(fd)
            except OSError:
                pass


def file_args(tool, inp):
    """The file arguments of a call, as [(key, index or None, value)]: `path`,
    and for send and reply_in_subthread each string in `files`. Only strings
    that are not blank."""
    out = []
    p = inp.get("path")
    if isinstance(p, str) and p.strip():
        out.append(("path", None, p.strip()))
    if tool in FILES_TOOLS and isinstance(inp.get("files"), list):
        for i, f in enumerate(inp["files"]):
            if isinstance(f, str) and f:
                out.append(("files", i, f))
    return out


def refuse(reason):
    sys.stdout.write(json.dumps({"hookSpecificOutput": {
        "hookEventName": "PreToolUse",
        "permissionDecision": "deny",
        "permissionDecisionReason": "Outbox attach: " + reason + " Nothing was sent.",
    }}, ensure_ascii=False) + "\n")


# --- In a GHOST Protocol container (docker/) ---------------------------------
# With the container's key process (CONTAINER_KEY is there), buzz-mcp runs as
# the key's user and reads only its files folder. Each file argument passes the
# checks below, and is then put through the outbox, as on a key service; a path
# already in the files folder goes as it is.
# Without it (an image run with a user of its own), buzz-mcp runs as the agent's
# own user, with BUZZ_MCP_ROOT the workspace, /data/work (the plugin's buzz_mcp_root option;
# gp-attach reads GP_ATTACH_ROOT, which docker/node-env.sh sets). The agent's
# key (/data/.gp) and Claude's files (/data/.claude) are outside it. Each file
# argument is checked here, and the call goes out with real paths only:
#   - the path is resolved (a relative one from the session's folder, as the
#     agent meant it, not from the root as buzz-mcp would read it; ~ is HOME),
#     with every link followed (realpath);
#   - it must be a regular file with one name: a hard link, whose other name
#     could be the agent's key, is refused (st_nlink > 1);
#   - inside the root, the call gets the real path;
#   - inside one of the owner's folders (a mount point under /host, from
#     /proc/self/mountinfo), the file is copied into <root>/media/outbox/ and
#     the call gets the copy's path: buzz-mcp reads one root only;
#   - anything else is refused, with the reason.
# A file in the outbox is removed after seven days.
OUTBOX_KEEP_SECONDS = 7 * 24 * 3600
# The tests point these at a temporary folder, as GP_OUTBOX_ATTACH_RUN_BASE does.
MOUNTINFO = os.environ.get("GP_ATTACH_MOUNTINFO") or "/proc/self/mountinfo"
HOST_BASE = (os.environ.get("GP_ATTACH_HOST_BASE") or "/host").rstrip("/")


def container_root():
    """The workspace root buzz-mcp reads from, in a container; else None."""
    v = option("buzz_mcp_root") or (os.environ.get("GP_ATTACH_ROOT") or "").strip()
    return v if v and os.path.isabs(v) else None


def host_mounts():
    """The mount points under /host (the owner's folders), real paths."""
    out = []
    try:
        with open(MOUNTINFO, encoding="utf-8", errors="replace") as f:
            for line in f:
                parts = line.split(" ")
                if len(parts) < 5:
                    continue
                point = re.sub(r"\\([0-7]{3})", lambda m: chr(int(m.group(1), 8)), parts[4])
                if point.startswith(HOST_BASE + "/"):
                    out.append(point)
    except OSError:
        pass
    return out


def container_plan(root_real, written, cwd):
    """("use", <real path>) for a file inside the root, ("copy", <real path>)
    for one in an owner's folder; raises Refusal for anything else."""
    p = os.path.expanduser(written)
    full = os.path.normpath(p if os.path.isabs(p) else os.path.join(cwd or os.getcwd(), p))
    try:
        real = os.path.realpath(full)
        st = os.stat(real)
    except ValueError:
        raise Refusal("%s is not a path." % shown(written))
    except OSError as e:
        raise Refusal("%s cannot be read (%s)." % (shown(written), os.strerror(e.errno) if e.errno else "error"))
    if not stat.S_ISREG(st.st_mode):
        raise Refusal("%s is not a file." % shown(written))
    if st.st_nlink > 1:
        raise Refusal("%s has more than one name (a hard link), so it could be another file than it seems. Copy it (cp) and send the copy." % shown(written))
    if st.st_size > MAX_BYTES:
        raise Refusal("%s is over %d MiB." % (shown(written), MAX_BYTES // (1024 * 1024)))
    if inside(real, root_real):
        return "use", real
    if any(inside(real, m) for m in host_mounts()):
        return "copy", real
    raise Refusal("%s is outside the folders a file can be sent from: %s, and the folders your owner shared (gp folders lists them)."
                  % (shown(written), root_real))


def outbox_sweep(outbox):
    now = time.time()
    try:
        for n in os.listdir(outbox):
            path = os.path.join(outbox, n)
            try:
                st = os.lstat(path)
                if stat.S_ISREG(st.st_mode) and now - st.st_mtime > OUTBOX_KEEP_SECONDS:
                    os.unlink(path)
            except OSError:
                pass
    except OSError:
        pass


def outbox_copy(root_real, real):
    """Copies an owner's file into <root>/media/outbox/<8 hex>-<name>, checking
    that what it opened is the file it checked; returns the copy's path."""
    outbox = os.path.join(root_real, "media", "outbox")
    os.makedirs(outbox, mode=0o700, exist_ok=True)
    outbox_sweep(outbox)
    name = os.path.basename(real)
    if not NAME_RE.match(name):
        name = plain_name(name)
    dest = os.path.join(outbox, "%s-%s" % (secrets.token_hex(PREFIX_HEX), name))
    before = os.stat(real)
    src = os.open(real, os.O_RDONLY | os.O_NOFOLLOW | getattr(os, "O_CLOEXEC", 0))
    try:
        st = os.fstat(src)
        if (st.st_dev, st.st_ino) != (before.st_dev, before.st_ino) or not stat.S_ISREG(st.st_mode) or st.st_nlink > 1:
            raise Refusal("%s changed while it was being sent. Send again." % shown(real))
        out = os.open(dest, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600)
        try:
            total = 0
            while True:
                chunk = os.read(src, CHUNK)
                if not chunk:
                    break
                total += len(chunk)
                if total > MAX_BYTES:
                    raise Refusal("%s is over %d MiB." % (shown(real), MAX_BYTES // (1024 * 1024)))
                os.write(out, chunk)
        except BaseException:
            os.close(out)
            out = None
            os.unlink(dest)
            raise
        finally:
            if out is not None:
                os.close(out)
    finally:
        os.close(src)
    return dest


def container_key(socket_folder):
    """The container's key process, when the socket folder is its; else None."""
    return key_service(socket_folder) if socket_folder.rstrip("/") == CONTAINER_KEY else None


def container_paths(root, values, cwd, ks=None):
    """{written: path to send} for each value; raises Refusal for the first that cannot go."""
    root_real = os.path.realpath(root)
    if ks:
        out, wanted = {}, []
        for v in dict.fromkeys(values):
            kind, path = plan(ks, v, cwd)
            if kind == "stage":
                wanted.append((v, container_plan(root_real, v, cwd)[1]))
            else:
                out[v] = v if kind == "keep" else path
        if wanted:
            out.update(stage_all(ks, wanted, plain=True)[1])
        return out
    plans = [(v, container_plan(root_real, v, cwd)) for v in values]
    out = {}
    for v, (kind, real) in plans:
        if v not in out:
            out[v] = real if kind == "use" else outbox_copy(root_real, real)
    return out


def container_hook(session, inp, args, cwd, root, ks=None):
    try:
        moved = container_paths(root, [v for _k, _i, v in args], cwd, ks)
    except Refusal as e:
        log(session, "deny", why="container", files=len(args))
        refuse(str(e))
        return 0
    except Exception as e:
        log(session, "deny", why="container-error-" + type(e).__name__, files=len(args))
        refuse("a file could not be checked (%s). Send again; if it fails again, run gp-attach on it." % type(e).__name__)
        return 0
    new = dict(inp)
    if "files" in new and isinstance(new["files"], list):
        new["files"] = list(new["files"])
    for key, i, value in args:
        if key == "path":
            new["path"] = moved[value]
        else:
            new["files"][i] = moved[value]
    log(session, "rewrite", why="container", files=len(args))
    sys.stdout.write(json.dumps({"hookSpecificOutput": {
        "hookEventName": "PreToolUse",
        "updatedInput": new,
    }}, ensure_ascii=False) + "\n")
    return 0


def hook():
    stop_on_signals()
    session = ""
    wanted = []
    try:
        data = json.loads(sys.stdin.buffer.read().decode("utf-8") or "{}")
        if not isinstance(data, dict):
            return 0
        session = str(data.get("session_id") or "")
        name = data.get("tool_name")
        m = TOOL_RE.match(name) if isinstance(name, str) else None
        inp = data.get("tool_input")
        if not m or not isinstance(inp, dict):
            return 0
        args = file_args(m.group(1), inp)
        if not args:
            return 0
        inner = container_key(option("buzz_key_socket"))
        if inner and container_root():
            cwd = data.get("cwd") if isinstance(data.get("cwd"), str) else None
            return container_hook(session, inp, args, cwd, container_root(), inner)
        ks = key_service(option("buzz_key_socket"))
        if not ks and container_root():
            cwd = data.get("cwd") if isinstance(data.get("cwd"), str) else None
            return container_hook(session, inp, args, cwd, container_root())
        if not ks:
            log(session, "pass", why="no-key-service")
            return 0
        cwd = data.get("cwd") if isinstance(data.get("cwd"), str) else None
        wanted, todo, moved = [], [], {}
        for key, i, value in args:
            kind, path = plan(ks, value, cwd)
            if kind == "keep":
                continue
            todo.append((key, i, value))
            if kind == "use":
                moved[value] = path
            elif value not in [w for w, _f in wanted]:
                wanted.append((value, path))
        if not todo:
            log(session, "pass", why="in-files", files=len(args))
            return 0
        t0 = time.monotonic()
        prefix = "-"
        if wanted:
            try:
                prefix, staged = stage_all(ks, wanted)
            except Refusal as e:
                log(session, "deny", why="copy", files=len(wanted))
                refuse(str(e))
                return 0
            moved.update(staged)
        new = dict(inp)
        if "files" in new and isinstance(new["files"], list):
            new["files"] = list(new["files"])
        for key, i, value in todo:
            if key == "path":
                new["path"] = moved[value]
            else:
                new["files"][i] = moved[value]
        log(session, "rewrite", prefix=prefix, files=len(todo), ms=int((time.monotonic() - t0) * 1000))
        sys.stdout.write(json.dumps({"hookSpecificOutput": {
            "hookEventName": "PreToolUse",
            "updatedInput": new,
        }}, ensure_ascii=False) + "\n")
        return 0
    except Exception as e:
        if wanted:
            # A file was chosen for the outbox (in the plan, or in stage_all):
            # a copy that did not happen, so the call must not run as written
            # (buzz-mcp could then send an older file of the same name from files/).
            log(session, "deny", why="error-" + type(e).__name__, files=len(wanted))
            refuse(failed(e))
            return 0
        log(session, "pass", why="error-" + type(e).__name__)
        return 0


def failed(e):
    """The reason for an error that is not a Refusal."""
    what = os.strerror(e.errno) if isinstance(e, OSError) and e.errno else type(e).__name__
    return ("a file could not be put through the key service's outbox (%s). Send again; if it fails again,"
            " run gp-attach on each file and tell your operator what it says." % shown(what))


def attach(argv):
    """gp-attach: exit 0 with the path to send on stdout; 1 refused; 2 usage."""
    usage = "usage: gp-attach [--socket <folder>] <file>"
    socket = None
    if len(argv) >= 2 and argv[0] == "--socket":
        socket, argv = argv[1], argv[2:]
    if len(argv) != 1 or not argv[0] or argv[0].startswith("--") or argv[0] == "-h":
        print(usage, file=sys.stderr)
        return 2
    written = argv[0]
    stop_on_signals()
    inner = container_key(CONTAINER_KEY) if socket is None and container_root() else None
    try:
        ks = key_service(socket) if socket is not None else None if inner else found_key_service()
    except Refusal as e:
        print("gp-attach: " + str(e), file=sys.stderr)
        return 2
    if not ks and socket is None and container_root():
        try:
            print(container_paths(container_root(), [written], os.getcwd(), inner)[written])
            return 0
        except Refusal as e:
            print("gp-attach: " + str(e), file=sys.stderr)
            return 1
        except Exception as e:
            print("gp-attach: %s could not be copied (%s)" % (shown(written), type(e).__name__), file=sys.stderr)
            return 1
    if not ks:
        print(written)
        return 0
    try:
        kind, path = plan(ks, written, os.getcwd())
        if kind != "stage":
            print(written if kind == "keep" else path)
            return 0
        _prefix, moved = stage_all(ks, [(written, path)])
    except Refusal as e:
        print("gp-attach: " + str(e), file=sys.stderr)
        return 1
    except Exception as e:
        print("gp-attach: " + failed(e), file=sys.stderr)
        return 1
    print(moved[written])
    return 0


if __name__ == "__main__":
    if len(sys.argv) >= 2 and sys.argv[1] == "attach":
        sys.exit(attach(sys.argv[2:]))
    sys.exit(hook())
