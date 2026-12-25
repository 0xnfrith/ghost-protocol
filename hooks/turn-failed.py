#!/usr/bin/env python3
"""The logic of turn-failed. The rule and why: see turn-failed next to this file.

    turn-failed.py <the instance's state folder>     (the hook's input on stdin)
    turn-failed.py --close-menu <state folder>       (its own helper: see close_menu)

What a delivery is and what counts as its answer is the reply guard's code
(adapters/buzz/hooks/reply-guard.py), so that the two never disagree. The
input's fields are the ones Claude Code documents for StopFailure: `error`, a
fixed word, and `last_assistant_message`, the error as its screen shows it.
"""
import importlib.util
import json
import os
import re
import shutil
import signal
import subprocess
import sys
import time

sys.dont_write_bytecode = True  # the plugin's folder is not this hook's to write in

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
ADAPTER = os.path.join(ROOT, "adapters", "buzz")
HOUR = 3600
PROMISE_DAYS = 7      # a promise to go on is remembered this long
SEND_SECONDS = 25     # for all sends together, side by side
MAX_SENDS = 20
MENU_SECONDS = 30     # how long Claude Code's limit menu is looked for after a limit ended a turn
MENU_PRESSES = 3

CUT = "Your last turn was cut off: this machine or Claude Code stopped"   # how start's prompt for such a turn begins (install/service/start)
LOOKING = ("\U0001F440", "eyes", ":eyes:")   # "I have seen it": no answer yet

WAIT, AGAIN = "wait", "again"   # the agent goes on by itself; the sender has to write again


def reply_guard():
    spec = importlib.util.spec_from_file_location("reply_guard", os.path.join(ADAPTER, "hooks", "reply-guard.py"))
    rg = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(rg)
    rg.LOG_PATH = os.path.join(rg.state_dir(), "turn-failed.log")
    return rg


# --- The words -------------------------------------------------------------------------
# A reset time as Claude Code writes it: "resets 3pm (UTC)", "resets Dec 26 at 10:54pm (Europe/Rome)". Any other form is left out.
RESET_RE = re.compile(r"\bresets ((?:[A-Z][a-z]{2} \d{1,2}(?:, \d{4})?(?: at|,) )?\d{1,2}(?::\d{2})?[ap]m"
                      r"(?: \([A-Za-z_]{1,32}(?:/[A-Za-z0-9_+-]{1,32}){0,2}\))?)")
OWNER_FIRST = "once my owner has looked at it"
# The same, said to the owner.
YOU_FIRST = "once you have looked at it"
SIGN_IN = ("authentication_failed", "oauth_org_not_allowed")
YOU_SIGN_IN = "once you have signed me in to Claude again"
OTHER = {
    "authentication_failed": ("Claude does not accept my account at the moment", OWNER_FIRST),
    "oauth_org_not_allowed": ("Claude does not accept my account at the moment", OWNER_FIRST),
    "account_on_hold": ("Claude does not accept my account at the moment", OWNER_FIRST),
    "billing_error": ("Claude does not accept my account at the moment", OWNER_FIRST),
    "cloud_credential_error": ("Claude does not accept my account at the moment", OWNER_FIRST),
    "model_not_found": ("the Claude model I use is not available", OWNER_FIRST),
    "invalid_request": ("Claude could not take my request", "in fewer words or with smaller files"),
    "max_output_tokens": ("my answer grew longer than Claude allows", "and ask for less at once"),
}


def words(error, shown, to_owner=False):
    """(WAIT or AGAIN, the sentence) for one error, as the agent's owner or anyone else reads it."""
    if error == "rate_limit":
        found = RESET_RE.search(shown)
        at = found.group(1) if found else ""
        if re.search(r"\b(?:session|5-hour|five-hour) limit\b", shown, re.I):
            # The one limit Claude Code waits for: it goes on with the turn itself.
            return WAIT, ("I reached Claude's five-hour usage limit before I could answer this. I will go on with it by myself once the limit resets"
                          + (": %s." % at if at else "."))
        limit = "Claude's weekly usage limit" if re.search(r"\bweekly limit\b", shown, re.I) else "a usage limit at Claude"
        why, when = "I reached " + limit, "once the limit resets" + (": %s" % at if at else "")
    else:
        why, when = OTHER.get(error, ("Claude's service had an error", "in a while"))
        if to_owner and when == OWNER_FIRST:
            when = YOU_SIGN_IN if error in SIGN_IN else YOU_FIRST
    return AGAIN, "I could not answer this: %s. I will not come back to it by myself, so please write again %s." % (why, when)


# --- The failed turn ---------------------------------------------------------------------
def turn_start(lines):
    """The index of the first line of the turn that just failed. A turn that an
    error or a person ends leaves no turn_duration, so the lines since the last
    one can hold earlier turns. A prompt after the model's words starts the
    next turn; prompts with nothing between them waited together and start one
    (as adapters/buzz/src/turns.mjs reads it)."""
    start, prompt, worked = 0, None, False
    for i, raw in enumerate(lines):
        if b'"type":"assistant"' not in raw and b'"type":"user"' not in raw and b'"type": "' not in raw:
            continue
        try:
            d = json.loads(raw)
        except ValueError:
            continue
        if not isinstance(d, dict) or d.get("isSidechain") is True:
            continue
        if d.get("type") == "assistant":
            worked = True
        if d.get("type") != "user":
            continue
        c = (d.get("message") or {}).get("content")
        if isinstance(c, list) and c and all(isinstance(b, dict) and b.get("type") == "text" for b in c):
            c = c[0].get("text")
        if not isinstance(c, str):
            continue  # a tool's result
        if c.startswith("[Request interrupted by user"):
            start, worked = i + 1, False
            continue
        if not d.get("promptId") or d.get("isCompactSummary") is True or (d.get("isMeta") is True and not isinstance(d.get("origin"), dict)):
            continue
        if d["promptId"] != prompt:
            # Start's prompt for a turn that was cut off goes on with that turn. A message from a channel never is that prompt.
            if worked and not (CUT in c and not isinstance(d.get("origin"), dict)):
                start, worked = i, False
            prompt = d["promptId"]
    return start


def attributes(rg, raw):
    """The attributes of the channel's own tag on a delivery, those the reply guard leaves out among them."""
    try:
        m = rg.HEAD_RE.match(rg.delivered_text(json.loads(raw)) or "")
    except ValueError:
        m = None
    return dict(rg.ATTR_RE.findall(m.group(2))) if m else {}


def open_messages(rg, data, promised):
    """The messages of the failed turn that have no answer, and those of
    earlier turns that were promised one (`promised`: their event ids)."""
    path = data.get("transcript_path")
    if not isinstance(path, str) or not os.path.isfile(path):
        return []
    lines, found, base = rg.read_turn(path)
    if found is False:
        return []
    msgs, acts, failed, texts = rg.scan(lines, base)
    if not msgs:
        return []
    start = turn_start(lines)
    roots = rg.thread_roots(msgs)
    acts = acts + rg.recorded(str(data.get("session_id")), set(a["id"] for a in acts))
    acts = [a for a in acts if a["kind"] != "react" or a.get("emoji") not in LOOKING]
    # Another agent, or anyone but the operator, is answered by a send marked for agents too: that is how agents answer each other.
    quiet = [dict(a, audience=None) if a["kind"] == "send" else a for a in acts]
    operators, names, _ = rg.operator_keys()
    out, seen = [], set()
    for m in msgs:
        if m["event_id"] in seen or (m["idx"] < start and m["event_id"] not in promised):
            continue
        seen.add(m["event_id"])
        attrs = attributes(rg, lines[m["idx"]])
        if attrs.get("change"):
            continue  # a changed canvas or note asks for no answer
        # A workflow's message is signed by the relay: the person is the one who set the workflow up.
        owner = attrs.get("workflow_owner", "")
        m["asker"] = owner if rg.HEX64_RE.match(owner) else m["author"]
        own = m["author"] in operators
        m["to_owner"] = m["asker"] in operators
        keys, called = (operators, names) if own else ({m["author"], m["asker"]}, set())
        if rg.answered(m, acts if own else quiet, failed, texts, roots, keys, called) or rg.answered_before(m, msgs):
            continue
        out.append(m)
    return out


# --- Who was told ----------------------------------------------------------------------------
def load(path):
    """{"told": {key: time}, "promised": {event id: time}}; anything unreadable is empty."""
    try:
        with open(path, encoding="utf-8") as f:
            d = json.load(f)
    except (OSError, ValueError):
        d = {}
    now, out = time.time(), {}
    for part, keep in (("told", HOUR), ("promised", PROMISE_DAYS * 86400)):
        v = d.get(part) if isinstance(d, dict) else None
        out[part] = {k: t for k, t in (v.items() if isinstance(v, dict) else ())
                     if isinstance(t, (int, float)) and 0 <= now - t < keep}
    return out


def wait_note(state, waits):
    """<state>/limit-wait: the agent said it goes on by itself, and Claude Code waits to. A restart ends that wait, so start reads it
    and has the resumed claude go on. hooks/turn-state removes it when a turn has ended well."""
    path = os.path.join(state, "limit-wait")
    if waits:
        with open(path, "w", encoding="utf-8") as f:
            f.write("%d\n" % time.time())
    elif os.path.lexists(path):
        os.remove(path)


def save(path, d):
    tmp = "%s.%d" % (path, os.getpid())
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(d, f)
    os.replace(tmp, path)


# --- The send ---------------------------------------------------------------------------------
def sender(rg):
    """(command, environment) of the adapter's one-shot send, or (None, why not)."""
    relay, command, folder = (rg.option("buzz_" + k) for k in ("relay_url", "key_command", "key_socket"))
    node = shutil.which("node")
    if not relay or not (command or folder):
        return None, "not-configured"
    if not node:
        return None, "no-node"
    # The launcher installs its dependencies on first run, which can take minutes: never from here.
    if not all(os.path.isfile(os.path.join(ADAPTER, "node_modules", p, "package.json")) for p in ("nostr-tools", "@modelcontextprotocol/sdk")):
        return None, "no-deps"
    # The key comes from the plugin's own setting alone, never from what the session's environment may hold.
    env = {k: v for k, v in os.environ.items() if k not in ("BUZZ_PRIVATE_KEY", "BUZZ_KEY_COMMAND", "BUZZ_KEY_SOCKET", "GP_BRIDGE_SOCKET")}
    env.update({"BUZZ_RELAY_URL": relay, "BUZZ_SEND_TIMEOUT_MS": str((SEND_SECONDS - 5) * 1000)})
    env.update({"BUZZ_KEY_SOCKET": folder} if folder else {"BUZZ_KEY_COMMAND": command})
    return [node, os.path.join(ADAPTER, "src", "launch.mjs"), "send"], env


def send_all(command, env, notices):
    """Sends each (arguments, text), side by side; returns whether each arrived."""
    procs = []
    for args, text in notices:
        # A group of its own, so that one that hangs is ended with what it started.
        p = subprocess.Popen(command + args, env=env, stdin=subprocess.PIPE, stdout=subprocess.DEVNULL,
                             stderr=subprocess.DEVNULL, start_new_session=True)
        try:
            p.stdin.write(text.encode("utf-8"))
            p.stdin.close()
        except OSError:
            pass  # it ended already: its exit code says why
        procs.append(p)
    until, sent = time.time() + SEND_SECONDS, []
    for p in procs:
        try:
            sent.append(p.wait(timeout=max(0.1, until - time.time())) == 0)
        except subprocess.TimeoutExpired:
            os.killpg(p.pid, signal.SIGKILL)
            p.wait()
            sent.append(False)
    return sent


# --- Claude Code's own menu ----------------------------------------------------------------------
def limit_menu(screen):
    """Whether the last thing on claude's screen is the menu Claude Code opens at a usage limit. While it is open nothing goes on:
    not the wait for the reset, and no later message. Below it there is only its footer and a rule, and without it the input line
    and the status line, so words in the conversation above never look like it."""
    lines = [l.strip() for l in screen.splitlines() if l.strip()]
    while lines and lines[-1].startswith("\u2500\u2500"):
        lines.pop()
    if not lines or not re.match(r"enter to confirm\b.*\besc to cancel$", lines[-1], re.I):
        return False
    menu = lines[-10:-1]
    return "What do you want to do?" in menu and any(re.match(r"(?:\u276f )?\d\. Stop and wait for limit to reset$", l) for l in menu)


def close_menu(state):
    """Closes that menu with one Escape, which leaves the wait for the reset as it was. An Escape with no menu there would end
    the wait, so none is sent unless the menu is what the screen shows. The menu opens as the turn ends, while or after this hook runs."""
    rg = reply_guard()
    with open(os.path.join(state, "pane-id"), encoding="utf-8") as f:
        pane = f.read().strip()
    if not re.match(r"%\d+\Z", pane):
        return
    tmux = ["tmux", "-L", os.path.basename(state)]
    until, pressed = time.time() + MENU_SECONDS, 0
    while time.time() < until and pressed < MENU_PRESSES:
        r = subprocess.run(tmux + ["capture-pane", "-p", "-J", "-t", pane], stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
                           stderr=subprocess.DEVNULL, timeout=10)
        if r.returncode != 0:
            return  # that claude is gone
        if limit_menu(r.stdout.decode("utf-8", "replace")):
            subprocess.run(tmux + ["send-keys", "-t", pane, "Escape"], stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL,
                           stderr=subprocess.DEVNULL, timeout=10)
            pressed += 1
            rg.log("-", "menu-closed", why="usage-limit")
        time.sleep(1)


def main(state):
    rg = reply_guard()
    data = json.loads(sys.stdin.read() or "{}")
    if not isinstance(data, dict) or data.get("hook_event_name") != "StopFailure" or data.get("agent_id"):
        return
    session = str(data.get("session_id") or "")
    with open(os.path.join(state, "session-id"), encoding="utf-8") as f:
        if not session or f.read().strip() != session:
            return
    try:
        error = data.get("error") if isinstance(data.get("error"), str) else ""
        shown = data.get("last_assistant_message")
        shown = shown if isinstance(shown, str) else ""
        if error == "rate_limit":
            # On its own, since the menu may open only once this hook has ended.
            subprocess.Popen([sys.executable, os.path.abspath(__file__), "--close-menu", state], stdin=subprocess.DEVNULL,
                             stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, start_new_session=True)
        kind = words(error, shown)[0]
        path = os.path.join(state, "turn-failed.json")
        kept = load(path)
        waiting = open_messages(rg, data, set(kept["promised"]))
        notices, quiet = {}, []
        for m in waiting:
            # What they were told is part of the key: a promise to go on that no longer holds is taken back at once.
            # Outside a thread, a direct message and a Solo chat are one conversation.
            place = m["thread_id"] or (m["channel_id"] if m["dm"] or m["solo"] else m["event_id"])
            key = ":".join((place, m["asker"], kind))
            if key in kept["told"]:
                quiet.append(m)
            elif key in notices:
                notices[key].append(m)
            elif len(notices) < MAX_SENDS:
                notices[key] = [m]
        ids = lambda ms: [m["event_id"][:12] for m in ms]
        now = time.time()
        for m in waiting:
            kept["promised"].pop(m["event_id"], None)
            if kind == WAIT:
                kept["promised"][m["event_id"]] = now
        wait_note(state, kind == WAIT and bool(waiting))
        if not notices:
            save(path, kept)
            rg.log(session, "quiet", error=error, why="told" if quiet else "no-open-message", msgs=ids(quiet))
            return
        command, env = sender(rg)
        if not command:
            rg.log(session, "not-told", error=error, why=env, msgs=ids(waiting))
            return
        # Kept before the sends, so that a hook cut short does not say it all again at the next failure; a send that failed is taken back out.
        kept["told"].update({key: now for key in notices})
        save(path, kept)
        sends = []
        for ms in notices.values():
            m = ms[0]
            args = ["--channel", m["channel_id"], "--mention", m["asker"]]
            # In a Solo chat a message outside a thread is answered in the chat itself.
            sends.append((args if rg.in_chat(m) else args + ["--reply", m["thread_id"] or m["event_id"]], words(error, shown, m["to_owner"])[1]))
        for (key, ms), sent in zip(list(notices.items()), send_all(command, env, sends)):
            rg.log(session, "told" if sent else "not-told", error=error, why=kind if sent else "send-failed", msgs=ids(ms))
            if not sent:
                kept["told"].pop(key, None)
                # Still owed a word: the next failure tells them, when they have no answer by then.
                kept["promised"].update({m["event_id"]: now for m in ms})
        save(path, kept)
    except Exception as e:
        # The turn is over either way: a fault here costs the notice, never the session.
        rg.log(session, "error", why=type(e).__name__)


if __name__ == "__main__":
    try:
        if sys.argv[1] == "--close-menu":
            close_menu(sys.argv[2])
        else:
            main(sys.argv[1])
    except Exception:
        pass
    sys.exit(0)
