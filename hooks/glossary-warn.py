"""glossary-warn.py: the logic of hooks/glossary-warn (see that file).

Reads the hook input on stdin and the glossary file, and prints at most one
JSON object: a PreToolUse output with additionalContext and no permission
decision, so the call runs exactly as it would without the hook.

The glossary file is JSON: {"version": 1, "warn": [...], "keep": [...]}, and any
other key is ignored. Each item of "warn" is {"word": the retired name,
"instead": the name to use, "why": optional, a few words of where the ruling
came from}. "keep" lists live names that contain a retired word ("clean-up
ledger" holds "ledger"): an occurrence of one of them is never a hit.

A name matches as the glossary matches names: case, a hyphen, an underscore or
a run of spaces between its words, and a plural of its last word ignored, and
only as whole words: a hyphen joins words, so "vm-gates" is no hit for "gates".
"""
import json
import os
import re
import sys
import time

TEXT_TOOLS = {"Write": ("content",), "Edit": ("new_string",), "NotebookEdit": ("new_source",)}
BUZZ = re.compile(r"^mcp__.*(?:buzz|buzz-megatech)__(send|reply_in_subthread|edit)$")
MAX_WORDS = 2000
MAX_TEXT = 1_000_000


def glossary_path():
    p = os.environ.get("GLOSSARY_FILE", "").strip()
    if p:
        return os.path.expanduser(p)
    base = os.environ.get("CLAUDE_CONFIG_DIR") or os.path.join(os.path.expanduser("~"), ".claude")
    return os.path.join(base, "glossary.json")


def texts_of(tool, inp):
    """The text the call would write, and the file it writes (None for a Buzz message)."""
    if not isinstance(inp, dict):
        return [], None
    if tool in TEXT_TOOLS:
        out = [inp.get(k) for k in TEXT_TOOLS[tool]]
        return [t for t in out if isinstance(t, str)], inp.get("file_path") or inp.get("notebook_path")
    if tool == "MultiEdit":
        edits = inp.get("edits") if isinstance(inp.get("edits"), list) else []
        return [e.get("new_string") for e in edits if isinstance(e, dict) and isinstance(e.get("new_string"), str)], inp.get("file_path")
    if BUZZ.match(tool):
        t = inp.get("text")
        return ([t] if isinstance(t, str) else []), None
    return [], None


def plural(last):
    """A pattern for a word in its singular and its plural, given either: "gate" and "gates", "policy" and "policies", "box" and "boxes", "class" and "classes"."""
    w = last
    if re.search(r"[^aeiou]ies$", w, re.I):
        return re.escape(w[:-3]) + "(?:y|ies)"
    if re.search(r"(ss|x|z|ch|sh)es$", w, re.I):
        return re.escape(w[:-2]) + "(?:es)?"
    if re.search(r"s$", w, re.I) and not re.search(r"(ss|us|is)$", w, re.I) and len(w) > 3:
        return re.escape(w[:-1]) + "s?"
    if re.search(r"[^aeiou]y$", w, re.I):
        return re.escape(w[:-1]) + "(?:y|ies)"
    if re.search(r"(ss|us|is|x|z|ch|sh)$", w, re.I):
        return re.escape(w) + "(?:es)?"
    return re.escape(w) + "s?"


def pattern(name):
    words = [w for w in re.split(r"[-_\s]+", name.strip()) if w]
    if not words:
        return None
    body = r"[-_\s]+".join([re.escape(w) for w in words[:-1]] + [plural(words[-1])])
    return re.compile(r"(?<![\w-])" + body + r"(?![\w-])", re.I)


def load(path):
    with open(path, encoding="utf-8") as f:
        g = json.load(f)
    if not isinstance(g, dict) or not isinstance(g.get("warn"), list):
        return [], []
    warn = [w for w in g["warn"][:MAX_WORDS] if isinstance(w, dict) and isinstance(w.get("word"), str) and isinstance(w.get("instead"), str) and w["word"].strip()]
    keep = [k for k in (g.get("keep") or [])[:MAX_WORDS] if isinstance(k, str) and k.strip()]
    return warn, keep


def seen_file(state, session):
    if not state or not re.fullmatch(r"[A-Za-z0-9_.-]{1,128}", session or ""):
        return None
    return os.path.join(state, session + ".json")


def read_seen(path):
    try:
        with open(path, encoding="utf-8") as f:
            v = json.load(f)
        return set(v) if isinstance(v, list) else set()
    except Exception:
        return set()


def write_seen(state, path, seen):
    try:
        os.makedirs(state, mode=0o700, exist_ok=True)
        now = time.time()
        for n in os.listdir(state):
            p = os.path.join(state, n)
            if n.endswith(".json") and os.path.isfile(p) and now - os.path.getmtime(p) > 7 * 86400:
                os.remove(p)
        tmp = path + ".tmp"
        with open(tmp, "w", encoding="utf-8") as f:
            json.dump(sorted(seen), f)
        os.replace(tmp, path)
    except Exception:
        pass


def main():
    try:
        inp = json.load(sys.stdin)
    except Exception:
        return
    if not isinstance(inp, dict) or inp.get("hook_event_name", "PreToolUse") != "PreToolUse":
        return
    texts, target = texts_of(str(inp.get("tool_name", "")), inp.get("tool_input"))
    if not texts:
        return
    path = glossary_path()
    # The glossary, and a file named like it, hold the retired names on purpose.
    if isinstance(target, str) and os.path.basename(target).lower().startswith("glossary"):
        return
    try:
        warn, keep = load(path)
    except Exception:
        return
    if not warn:
        return
    text = "\n".join(texts)[:MAX_TEXT]
    for k in keep:
        p = pattern(k)
        if p is not None:
            text = p.sub(" ", text)
    state = os.environ.get("GLOSSARY_STATE", "")
    sf = seen_file(state, str(inp.get("session_id", "")))
    seen = read_seen(sf) if sf else set()
    hits = []
    for w in warn:
        p = pattern(w["word"])
        if p is None:
            continue
        m = p.search(text)
        if m is None or w["word"].lower() in seen:
            continue
        seen.add(w["word"].lower())
        hits.append((m.group(0), w))
    if not hits:
        return
    if sf:
        write_seen(state, sf, seen)
    lines = []
    for found, w in hits:
        why = w.get("why") if isinstance(w.get("why"), str) and w.get("why").strip() else None
        lines.append(f'- "{found}" is retired: write "{w["instead"]}" instead' + (f" ({why.strip()})." if why else "."))
    where = "this message" if target is None else os.path.basename(str(target))
    head = f"Glossary: {where} uses {'a retired name' if len(hits) == 1 else str(len(hits)) + ' retired names'}."
    tail = ("The call went ahead as written. If the old name is meant (a quote, a file or a tool still called that), leave it; "
            "otherwise change it with your next call. Each name is flagged once per session.")
    ctx = "\n".join([head, *lines, tail])
    print(json.dumps({"hookSpecificOutput": {"hookEventName": "PreToolUse", "additionalContext": ctx}}))


if __name__ == "__main__":
    try:
        main()
    except Exception:
        pass
