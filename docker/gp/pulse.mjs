// What a hosted agent tells its order service about its work: `busy` while it is working and `idle` once it stopped (docs/hosted.md). An order service that stops an agent's machine
// when it has been quiet reads these, so a machine is never stopped under a turn, a long job or a sign-in that waits for its owner. This file decides what the agent is doing and
// when a report is due; `gp hosted pulse` (hosted.mjs) keeps the last report and sends it. Nothing here reads a message or a prompt: only whether there is work.
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { L } from "./layout.mjs";

/** A `busy` report is repeated this often, because the order service stops a machine whose last `busy` is older than its quiet spell. */
export const REPEAT_MS = 60_000;
/** A turn marker older than this is a turn that never ended (Claude Code ended without its Stop hook), not work. The order service's own cap is eight hours. */
const TURN_MAX_MS = (Number(process.env.GP_BUSY_MAX_MINUTES) || 480) * 60_000;

const read = (p) => {
  try {
    return readFileSync(p, "utf8");
  } catch {
    return "";
  }
};
const regex = (source) => {
  if (!source) return null;
  try {
    return new RegExp(source);
  } catch {
    return null;
  }
};

/** Whether the agent's conversation is in a turn: the marker that the turn-state hook keeps, `busy <prompt id>` from a prompt until its Stop. */
function inTurn(now) {
  const marker = join(L.startState, "turn");
  if (!/^busy\b/.test(read(marker))) return false;
  try {
    return now - statSync(marker).mtimeMs < TURN_MAX_MS;
  } catch {
    return false;
  }
}

/**
 * A program of the work a turn leaves running (a render, a transcription, a browser): a process whose name matches GP_BUSY_PROGRAMS, or whose first three words match
 * GP_BUSY_SCRIPTS. Both are regular expressions the image's maker sets; with neither set nothing counts. `proc` is /proc, a test's own tree otherwise.
 */
function heavyWork(env, proc, self) {
  return workPids(env, proc, self).length > 0;
}

/** The pids of those jobs (the same test), which a stop ends. */
export function workPids(env = process.env, proc = "/proc", self = process.pid) {
  const programs = regex(env.GP_BUSY_PROGRAMS);
  const scripts = regex(env.GP_BUSY_SCRIPTS);
  if (!programs && !scripts) return [];
  let pids;
  try {
    pids = readdirSync(proc).filter((d) => /^\d+$/.test(d) && Number(d) !== self);
  } catch {
    return [];
  }
  return pids.filter(
    (pid) => (programs && programs.test(read(join(proc, pid, "comm")).trim())) || (scripts && scripts.test(read(join(proc, pid, "cmdline")).split("\0").slice(0, 3).join(" "))),
  ).map(Number);
}

/**
 * How long a session's background work holds the machine awake, from the session's last change of status: six hours, below the order service's own cap of eight, so a record that
 * never changes again (a session that hangs) cannot hold a machine for good. GP_TASKS_MAX_MINUTES overrides it.
 */
export const TASKS_MAX_MS = (Number(process.env.GP_TASKS_MAX_MINUTES) || 360) * 60_000;

/**
 * Whether a Claude Code session of the agent still runs work after its turn ended: a background shell, agent or workflow. The turn marker says `idle` at the Stop, and a background
 * agent or workflow runs inside claude itself, so no process of GP_BUSY_PROGRAMS or GP_BUSY_SCRIPTS shows it. Claude Code keeps a record of each session it runs,
 * `~/.claude/sessions/<pid>.json`, whose `status` is `busy` in a turn, `shell` once the turn ended with background work still running, and `idle` with none: any status but `idle`
 * counts, for a session whose process is still running (its pid is in `proc`) and whose status changed less than TASKS_MAX_MS ago.
 */
function backgroundTasks(now, proc) {
  let names;
  try {
    names = readdirSync(L.claudeSessions);
  } catch {
    return false;
  }
  return names.some((name) => {
    const pid = /^(\d+)\.json$/.exec(name)?.[1];
    if (pid === undefined || !existsSync(join(proc, pid))) return false;
    let record;
    try {
      record = JSON.parse(read(join(L.claudeSessions, name)));
    } catch {
      return false;
    }
    const at = Number(record?.statusUpdatedAt);
    return typeof record?.status === "string" && record.status !== "idle" && Number.isFinite(at) && now - at < TASKS_MAX_MS;
  });
}

/** How long a brand change that could not be saved yet holds the machine awake, so that a push is not left for days on a machine that sleeps. */
const BRAND_AWAKE_MS = 5 * 60_000;

/** Whether the brand has a change that is not on the relay yet and has waited less than BRAND_AWAKE_MS (brand-sync.json, kept by `gp brand watch`). */
function brandUnsaved(now) {
  try {
    const since = JSON.parse(read(L.brandSync)).unsavedSince;
    return Number.isFinite(since) && since > 0 && now - since < BRAND_AWAKE_MS;
  } catch {
    return false;
  }
}

/** Why the agent is busy, as words: `signin` (waiting for its owner's Claude sign-in), `turn`, `tasks` (background work a turn left running in claude), `work`, `brand` (a brand change not saved yet). An empty list is idle. */
export function busyReasons({ env = process.env, now = Date.now(), proc = "/proc", self = process.pid } = {}) {
  const reasons = [];
  if (/^needs-claude\b/.test(read(L.agentState))) reasons.push("signin");
  if (inTurn(now)) reasons.push("turn");
  if (backgroundTasks(now, proc)) reasons.push("tasks");
  if (heavyWork(env, proc, self)) reasons.push("work");
  if (brandUnsaved(now)) reasons.push("brand");
  return reasons;
}

/**
 * The report that is due, or null. `last` is the last report the order service took, `{ status, at }`. `busy` is sent when it is new and again every REPEAT_MS; `idle` is sent
 * once, after a `busy`, because an idle agent's order service has nothing to wait for.
 */
export function due(last, busy, now) {
  if (busy) return last?.status === "busy" && now - last.at < REPEAT_MS ? null : "busy";
  return last?.status === "busy" ? "idle" : null;
}
