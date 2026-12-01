// What the instance's own session looks like from inside it, with Node's built-ins alone (so that the
// key service's pipe, which must work before and without the adapter's dependencies, can use it):
// whether this process runs under the instance's own claude (the one start wrote to pane-pid), the
// instance's state folder, and the turn marker that hooks/turn-state keeps there.
import { spawnSync } from "node:child_process";
import { lstatSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export const realClock = {
  now: () => Date.now(),
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: (t) => clearTimeout(t),
  setInterval: (fn, ms) => setInterval(fn, ms),
  clearInterval: (t) => clearInterval(t),
};

const procReader = {
  ppid(pid) {
    try {
      const m = /^PPid:\s*(\d+)/m.exec(readFileSync(`/proc/${pid}/status`, "utf8"));
      return m ? m[1] : "";
    } catch {
      const r = spawnSync("ps", ["-o", "ppid=", "-p", pid], { encoding: "utf8" });
      return r.status === 0 ? r.stdout.replace(/\s/g, "") : "";
    }
  },
  name(pid) {
    try {
      return readFileSync(`/proc/${pid}/comm`, "utf8").split("\n")[0];
    } catch {
      const r = spawnSync("ps", ["-o", "comm=", "-p", pid], { encoding: "utf8" });
      return r.status === 0 ? r.stdout.trim().split("/").pop() : "";
    }
  },
};

/**
 * True when, walking up from `start` (this process's parent), the first claude
 * met is the pid in <stateDir>/pane-pid: the claude start runs in the
 * instance's pane. A process named claude, or named as the pane's process is,
 * met first is another claude (say, a `claude -p` the agent ran). Fails closed.
 */
export function ownClaude(stateDir, { start = process.ppid, proc = procReader } = {}) {
  let pane;
  try {
    const file = join(stateDir, "pane-pid");
    if (!lstatSync(file).isFile()) return false;
    pane = readFileSync(file, "utf8").split("\n")[0].trim();
  } catch {
    return false;
  }
  const isPid = (p) => /^[0-9]+$/.test(p) && p !== "0" && p !== "1";
  if (!isPid(pane)) return false;
  const paneName = proc.name(pane);
  let p = String(start);
  for (let i = 0; i < 64; i += 1) {
    if (!isPid(p)) return false;
    if (p === pane) return true;
    const name = proc.name(p);
    if (name === "claude" || (paneName && name === paneName)) return false;
    p = proc.ppid(p);
  }
  return false;
}

/** The instance's state folder, from GP_INSTANCE_NAME, or null when this is no instance's session. */
export function instanceStateDir(env) {
  const name = env.GP_INSTANCE_NAME ?? "";
  if (!/^[a-z0-9][a-z0-9-]*$/.test(name)) return null;
  const xdg = env.XDG_STATE_HOME || join(homedir(), ".local", "state");
  return join(xdg, "ghost-protocol", name);
}

/**
 * Reads the instance's local inputs every `everyMs`: the turn marker
 * (<state>/turn, "busy <id>" or "idle <id>": only the word is passed on) and
 * the wait file the unattended-deny hook writes (<state>/status-wait,
 * "deny <seconds>": a change is passed on as denied()). A wait file that was
 * there before the start counts for nothing. Returns a stop function.
 */
export function watchInstance({ stateDir, onTurn, onDenied, everyMs = 1000, clock = realClock }) {
  const read = (name) => {
    try {
      return readFileSync(join(stateDir, name), "utf8").split("\n")[0].slice(0, 100);
    } catch {
      return null;
    }
  };
  let turn = null;
  let wait = read("status-wait");
  const tick = () => {
    const t = read("turn");
    if (t !== turn) {
      turn = t;
      const m = /^(busy|idle)(?: |$)/.exec(t ?? "");
      if (m) onTurn(m[1]);
    }
    const w = read("status-wait");
    if (w !== wait) {
      wait = w;
      if (w !== null && /^deny [0-9]+$/.test(w)) onDenied();
    }
  };
  tick();
  const timer = clock.setInterval(tick, everyMs);
  timer?.unref?.();
  return () => clock.clearInterval(timer);
}

