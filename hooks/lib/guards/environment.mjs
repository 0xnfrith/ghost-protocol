// Guard 2: a shell command that prints the environment, which often holds live keys.
//
// It reads the command as a shell would, so only what really runs counts: a commit message, a search pattern, a comment or a heredoc
// that mentions `env` passes, while `bash -c`, `ssh host`, `$(...)`, backticks and `docker exec` are read as commands of their own.
// Names and counts are fine; values are not.
//
// This guard refuses when it can't read its input. It can't see what a script file does, a value printed by name (`echo $TOKEN`,
// which is also how a key is rightly passed to a program), a dump in a language other than JavaScript or Python, or a command hidden
// on purpose. It catches forgetting, not evasion.

import { PASS, refuse } from "./types.mjs";

// Options: secretName (a RegExp: names of settings whose value may not be printed on its own, `printenv NAME`), strictNames (true: also
// refuse `env | cut -d= -f1` and its awk twin, which print names only while every value is one line: a value with line breaks, such as a
// private key, comes through from its second line on).

export const SECRET_NAME =
  /^(?!XDG_|SSH_AUTH_SOCK$).*(?:TOKEN|KEY|SECRET|PASS|PASSWD|PASSWORD|PASSPHRASE|AUTH|CRED|CREDS|CREDENTIAL|COOKIE|SESSION|PAT|DSN|DATABASE_URL)S?(?=_|\d*$)/i;

// ---- a small shell reader ----
// A command: { words, out (files its output goes to), from (files it reads with <), stdin (heredoc and here-string bodies) }.

class Unreadable extends Error {}

const newCmd = () => ({ words: [], out: [], from: [], stdin: [] });

/** Collects every pipeline in a command line, those inside `$(...)`, backticks and `<(...)` included. */
class Reader {
  constructor(s, depth = 0) {
    this.i = 0;
    this.pipelines = [];
    this.heredocs = [];
    this.s = s;
    this.depth = depth;
  }

  /** Reads commands to the end, or to the `)` that closes this one. */
  commands(closed = false) {
    if (++this.depth > 200) throw new Unreadable();
    let pipe = [];
    let cmd = newCmd();
    let word = "";
    let has = false;
    let to = null;
    const endWord = () => {
      if (has) {
        if (to === null) cmd.words.push(word);
        else if (to !== "ignore") cmd[to].push(word);
        to = null;
      }
      word = "";
      has = false;
    };
    const endCmd = () => {
      endWord();
      if (cmd.words.length || cmd.from.length) pipe.push(cmd);
      cmd = newCmd();
    };
    const endPipe = () => {
      endCmd();
      if (pipe.length) this.pipelines.push(pipe);
      pipe = [];
    };
    const add = (t) => {
      word += t;
      has = true;
    };
    const s = this.s;
    while (this.i < s.length) {
      const c = s[this.i];
      const d = s[this.i + 1];
      if (c === "\\") {
        if (d !== "\n") add(d ?? "");
        this.i += 2;
      } else if (c === " " || c === "\t" || c === "\r") {
        endWord();
        this.i++;
      } else if (c === "\n") {
        // `a |` at a line's end goes on below; anything else ends here.
        if (!has && !cmd.words.length && pipe.length) endWord();
        else endPipe();
        this.i++;
        this.bodies();
      } else if (c === "#" && !has) {
        while (this.i < s.length && s[this.i] !== "\n") this.i++;
      } else if (c === "'") {
        const end = s.indexOf("'", this.i + 1);
        if (end < 0) throw new Unreadable();
        add(s.slice(this.i + 1, end));
        this.i = end + 1;
      } else if (c === "$" && d === "'") {
        let k = this.i + 2;
        while (k < s.length && s[k] !== "'") k += s[k] === "\\" ? 2 : 1;
        if (k >= s.length) throw new Unreadable();
        add(s.slice(this.i + 2, k));
        this.i = k + 1;
      } else if (c === '"') {
        this.i++;
        add(this.quoted(true));
      } else if ((c === "$" || (c === "(" && !has)) && this.arithmetic(c === "$" ? 3 : 2)) {
        add("0");
      } else if ((c === "$" || c === "<" || c === ">") && d === "(") {
        this.i += 2;
        this.commands(true);
        add("$()");
      } else if (c === "`") {
        this.backticks();
        add("$()");
      } else if (c === "(") {
        endPipe();
        this.i++;
        this.commands(true);
      } else if (c === ")") {
        this.i++;
        endPipe();
        if (closed) {
          this.depth--;
          return this;
        }
      } else if (c === "&" && d === ">") {
        endWord();
        this.i += s[this.i + 2] === ">" ? 3 : 2;
        to = "out";
      } else if (c === "|" && d !== "|") {
        endCmd();
        this.i += d === "&" ? 2 : 1;
      } else if (c === ";" || c === "&" || c === "|") {
        endPipe();
        this.i++;
        if (s[this.i] === c) this.i++;
      } else if (c === "<" || c === ">") {
        const fd = /^\d+$/.test(word) ? word : "";
        if (fd) {
          word = "";
          has = false;
        } else endWord();
        if (s.startsWith("<<<", this.i)) {
          this.i += 3;
          to = "stdin";
        } else if (s.startsWith("<<", this.i)) {
          const m = /^<<(-?)[ \t]*(?:'([^'\n]*)'|"([^"\n]*)"|(\\?)([\w.-]+))/.exec(s.slice(this.i));
          if (!m) throw new Unreadable();
          this.heredocs.push({ delim: m[2] ?? m[3] ?? m[5], tabs: m[1] === "-", quoted: m[5] === undefined || m[4] === "\\", cmd });
          this.i += m[0].length;
        } else {
          this.i++;
          while (s[this.i] === ">" || s[this.i] === "|") this.i++;
          const dup = /^&(?:\d+|-)/.exec(s.slice(this.i));
          if (dup) this.i += dup[0].length;
          else to = c === "<" ? "from" : fd === "" || fd === "1" ? "out" : "ignore";
        }
      } else {
        add(c);
        this.i++;
      }
    }
    endPipe();
    if (closed) throw new Unreadable();
    this.depth--;
    return this;
  }

  /** Reads to the closing double quote (or to the end), running what a shell would run inside it. */
  quoted(closing) {
    let text = "";
    while (this.i < this.s.length) {
      const c = this.s[this.i];
      if (c === "\\") {
        const next = this.s[this.i + 1] ?? "";
        text += /["\\$`]/.test(next) ? next : c + next;
        this.i += 2;
      } else if (c === '"' && closing) {
        this.i++;
        return text;
      } else if (c === "$" && this.arithmetic(3)) {
        text += "0";
      } else if (c === "$" && this.s[this.i + 1] === "(") {
        this.i += 2;
        this.commands(true);
        text += "$()";
      } else if (c === "`") {
        this.backticks();
        text += "$()";
      } else {
        text += c;
        this.i++;
      }
    }
    if (closing) throw new Unreadable();
    return text;
  }

  /** Skips `$((1 << 2))` or `((n <<= 1))`, whose `<<` is no heredoc, but reads a `$(...)` in it. False when it is not arithmetic. */
  arithmetic(open) {
    if (this.s.slice(this.i, this.i + open) !== (open === 3 ? "$((" : "((")) return false;
    let depth = 2;
    let k = this.i + open;
    while (k < this.s.length && depth > 0) {
      if (this.s[k] === "(") depth++;
      else if (this.s[k] === ")") depth--;
      k++;
    }
    if (depth > 0 || this.s[k - 2] !== ")") return false;
    const inner = new Reader(this.s.slice(this.i + open, k - 2), this.depth);
    inner.quoted(false);
    this.pipelines.push(...inner.pipelines);
    this.i = k;
    return true;
  }

  backticks() {
    let k = this.i + 1;
    while (k < this.s.length && this.s[k] !== "`") k += this.s[k] === "\\" ? 2 : 1;
    if (k >= this.s.length) throw new Unreadable();
    this.pipelines.push(...new Reader(this.s.slice(this.i + 1, k).replace(/\\([\\$`])/g, "$1"), this.depth).commands().pipelines);
    this.i = k + 1;
  }

  /** The heredoc bodies that start here. With an unquoted delimiter the shell still runs a `$(...)` in the body. */
  bodies() {
    for (const h of this.heredocs.splice(0)) {
      const body = [];
      let ended = false;
      while (this.i < this.s.length) {
        const nl = this.s.indexOf("\n", this.i);
        const line = this.s.slice(this.i, nl < 0 ? undefined : nl);
        this.i = nl < 0 ? this.s.length : nl + 1;
        if ((h.tabs ? line.replace(/^\t+/, "") : line) === h.delim) {
          ended = true;
          break;
        }
        body.push(line);
      }
      if (!ended) throw new Unreadable(); // or the rest of the command would go unread
      h.cmd.stdin.push(body.join("\n"));
      if (!h.quoted) {
        const inner = new Reader(body.join("\n"), this.depth);
        inner.quoted(false);
        this.pipelines.push(...inner.pipelines);
      }
    }
  }
}

// ---- what a command prints ----

const SHELL = /^(?:ba|z|da|k|a)?sh$/;
const KEYWORDS = new Set(["if", "then", "elif", "else", "while", "until", "do", "{", "!", "time"]);
const ENVIRON = /^\/proc\/[^/]+\/(?:task\/[^/]+\/)?environ$/;

// Programs that run the command after them, with their options that take a value.
const RUNNERS = {
  sudo: /^(?:-[ugCDhpRrT]|--user|--group|--chdir|--host|--prompt)$/,
  doas: /^-[uC]$/,
  command: /^$/,
  builtin: /^$/,
  exec: /^-a$/,
  nohup: /^$/,
  nice: /^(?:-n|--adjustment)$/,
  timeout: /^(?:-[sk]|--signal|--kill-after)$/,
  stdbuf: /^-[ioe]$/,
  xargs: /^-[adEILnPs]$/,
};
const SSH_VALUE = /^-[BbcDEeFIiJLlmOoPpQRSWw]$/;
const CONTAINER_VALUE = /^(?:-[ceunw]|--(?:container|env|env-file|user|workdir|namespace|context|index))$/;

/** Skips options (and the values some take) from index i. */
const skipOptions = (w, i, takesValue) => {
  while (i < w.length && w[i].startsWith("-") && w[i] !== "-") {
    if (w[i] === "--") return i + 1;
    i += takesValue.test(w[i]) ? 2 : 1;
  }
  return i;
};

// JavaScript and Python that print the whole environment. One named setting, or the names alone, pass.
const JS_DUMP =
  /\b(?:console\.\w+|JSON\.stringify|(?:util\.)?inspect|Object\.(?:entries|values)|stdout\.write)\s*\((?:[^()]*,)?\s*(?:\{\s*\.\.\.)?(?:process|Bun)\.env\b(?!\s*(?:\??\.|\[))|\bDeno\.env\.toObject\s*\(/;
const JS_WHOLE = /^\s*(?:process|Bun)\.env\s*;?\s*$/;
const PY_DUMP =
  /\b(?:print|pprint|pp|dumps|write)\s*\((?:[^()]*,)?\s*(?:(?:dict|str|repr|sorted|list)\s*\(\s*)?os\.environ\b(?!\s*(?:\[|\.(?:get|keys)\b))|\bos\.environ\.(?:items|values)\s*\(/;

/** What a command prints of the environment ("all" or "named"), with toFile: at least part of it goes to a file, so no later filter helps. */
function printed(cmd, options, depth) {
  const secret = options.secretName ?? SECRET_NAME;
  const secretNamed = (names) => names.some((n) => new RegExp(secret.source, secret.flags.replace(/[gy]/g, "")).test(n));
  const found = (hit, toFile = false) => (hit ? { hit, toFile: toFile || cmd.out.some((f) => f !== "/dev/null") } : null);
  const nested = (code) => found(scan(code, options, depth + 1), code.includes(">"));

  if ([...cmd.words.slice(1), ...cmd.from].some((x) => ENVIRON.test(x))) return found("all");

  const w = cmd.words;
  let i = 0;
  for (;;) {
    while (i < w.length && (KEYWORDS.has(w[i]) || /^[A-Za-z_]\w*\+?=/.test(w[i]))) i++;
    if (i >= w.length) return null;
    const prog = w[i].split("/").pop();
    const args = w.slice(i + 1);
    const plain = args.filter((a) => !a.startsWith("-"));

    if (prog === "env") {
      if (args.some((a) => a === "--help" || a === "--version")) return null;
      let k = i + 1;
      let empty = false;
      while (k < w.length && (w[k].startsWith("-") || /^[^=\s]+=/.test(w[k]))) {
        if (/^-[a-z0]*i|^-$|^--ignore-environment$/.test(w[k])) empty = true;
        k += /^(?:-[uC]|--unset|--chdir)$/.test(w[k]) ? 2 : 1;
      }
      // With no program after it, `env` prints; `env FOO=1` and `env -u FOO` too. After -i only what was set on the line is left.
      if (k >= w.length) return found(empty ? null : "all");
      i = k;
      continue;
    }
    if (Object.hasOwn(RUNNERS, prog)) {
      if (prog === "command" && /^-[vV]$/.test(args[0] ?? "")) return null; // a lookup
      i = skipOptions(w, i + 1, RUNNERS[prog]);
      if (prog === "timeout") i++; // its duration
      continue;
    }

    if (prog === "printenv") return found(plain.length ? (secretNamed(plain) ? "named" : null) : args.some((a) => /^--(?:help|version)$/.test(a)) ? null : "all");
    if (prog === "set") return found(args.length ? null : "all");
    if (prog === "export") return found(plain.length ? null : "all");
    if (prog === "declare" || prog === "typeset") {
      if (args.some((a) => /^-\w*[fF]/.test(a))) return null; // functions
      if (!plain.length) return found("all");
      return found(args.some((a) => /^-\w*p/.test(a)) && secretNamed(plain) ? "named" : null);
    }
    if (prog === "eval") return nested(args.join(" "));
    if (SHELL.test(prog) || prog === "su") {
      const c = args.findIndex((a) => /^-[a-z]*c$/.test(a));
      if (c >= 0) return nested(args[c + 1] ?? "");
      return prog !== "su" && !plain.length && cmd.stdin.length ? nested(cmd.stdin.join("\n")) : null;
    }
    if (prog === "ssh") {
      const k = skipOptions(args, 0, SSH_VALUE);
      const remote = args.slice(k + 1).join(" ");
      return remote || cmd.stdin.length ? nested([remote, ...cmd.stdin].join("\n")) : null;
    }
    if (/^(?:docker|podman|kubectl)$/.test(prog) && args.includes("exec")) {
      const k = skipOptions(args, args.indexOf("exec") + 1, CONTAINER_VALUE) + 1; // past the container's name
      const inside = args.slice(args[k] === "--" ? k + 1 : k);
      return inside.length ? printed({ ...cmd, words: inside }, options, depth + 1) : null;
    }
    const js = /^(?:node|nodejs|bun|deno)$/.test(prog);
    if (js || /^python[\d.]*$/.test(prog)) {
      const code = args.filter((_, n) => /^(?:-[a-zA-Z]*[cep]|--eval|--print|eval)$/.test(args[n - 1] ?? "")).concat(cmd.stdin);
      const shows = js && args.some((a) => /^(?:-[a-z]*p[a-z]*|--print)$/.test(a));
      return found(code.some((x) => (js ? JS_DUMP.test(x) || (shows && JS_WHOLE.test(x)) : PY_DUMP.test(x))) ? "all" : null);
    }
    return null;
  }
}

/** A filter right after the dump that lets through only names or a count. */
function safeFilter(cmd, options) {
  if (!cmd) return false;
  const [prog, ...args] = cmd.words;
  if (prog === "wc") return true;
  if (prog === "grep") return args.some((a) => /^-[a-zA-Z]*[cq]|^--(?:count|quiet|silent)$/.test(a));
  if (options.strictNames) return false;
  // The first field exactly: -f1,2 and -f1- print values.
  if (prog === "cut") return /^(?:-d=-f1|-f1-d=)$/.test(args.filter((a) => a !== "-s").join(""));
  if (prog === "awk") return /^-F=\{\s*print\s+\$1\s*;?\s*\}$/.test(args.join(""));
  return false;
}

function scan(command, options, depth) {
  const mentions = /\b(?:env|printenv|environ)\b/.test(command);
  if (depth > 6) return mentions ? "all" : null;
  let pipelines;
  try {
    pipelines = new Reader(command).commands().pipelines;
  } catch (e) {
    if (!(e instanceof Unreadable)) throw e;
    return mentions ? "all" : null; // can't be read as shell, and it names the environment
  }
  for (const pipe of pipelines) {
    for (let n = 0; n < pipe.length; n++) {
      const p = printed(pipe[n], options, depth);
      if (p && (p.toFile || !safeFilter(pipe[n + 1], options))) return p.hit;
    }
  }
  return null;
}

// Code that prints the whole environment, in a file the agent writes: a test or a script whose log then holds it. Printing alone: code that reads,
// filters or passes on process.env is what most programs do.
const WRITTEN_JS =
  /\b(?:console\.\w+|(?:stdout|stderr)\.write|log(?:ger)?(?:\.\w+)?)\s*\((?:[^()\n]*,)?\s*(?:(?:JSON\.stringify|(?:util\.)?inspect|Object\.(?:entries|values))\s*\(\s*)?(?:\{\s*\.\.\.)?(?:process|Bun)\.env\b(?!\s*(?:\??\.|\[))/g;
const WRITTEN_PY =
  /\b(?:print|pprint|pp|log(?:ger|ging)?\.\w+|(?:stdout|stderr)\.write)\s*\((?:[^()\n]*,)?\s*(?:(?:dict|str|repr|sorted|list|json\.dumps)\s*\(\s*)*os\.environ\b(?!\s*(?:\[|\.(?:get|keys)\b))/g;

/** The same for code written to a file: `path` says the language (JavaScript, TypeScript or Python; any other passes). */
export function writtenCodeGuard(code, path) {
  if (typeof code !== "string" || typeof path !== "string") return PASS;
  const re = /\.[cm]?[jt]sx?$/i.test(path) ? WRITTEN_JS : /\.(?:py|ipynb)$/i.test(path) ? WRITTEN_PY : null;
  if (!re) return PASS;
  // Inside a string or a comment it is an example: an odd number of one kind of quote before it on its line, or a comment's start.
  const example = (at) => {
    const before = code.slice(code.lastIndexOf("\n", at - 1) + 1, at);
    return /^\s*(?:\/\/|#|\*)/.test(before) || ["'", '"', "`"].some((q) => before.split(q).length % 2 === 0);
  };
  if (![...code.matchAll(re)].some((m) => !example(m.index))) return PASS;
  return refuse("This code prints the whole environment, which can hold live keys, into its output or log.", "Print one setting by its name, the names alone, or only whether a setting is there.");
}

export function environmentGuard(command, options = {}) {
  if (command === undefined || command === null || command === "") return PASS;
  if (typeof command !== "string") return refuse("This command can't be read, so it can't be checked for an environment dump.", "Send it as plain text.");
  const hit = scan(command, options, 0);
  if (!hit) return PASS;
  if (hit === "named") {
    return refuse("This command prints the value of a setting that looks like a secret.", 'Check only that it is set, with `[ -n "$NAME" ] && echo set`.');
  }
  return refuse(
    "This command prints the environment, which can hold live keys.",
    "Read one setting by its name (`printenv HOME`), or list the names alone with `awk 'BEGIN { for (k in ENVIRON) print k }'`.",
  );
}
