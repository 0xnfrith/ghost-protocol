// What a hosted agent tells its order service about its work: `busy` while it is working and `idle` once it stopped (docs/hosted.md). An order service that stops an agent's machine
// when it has been quiet reads these, so a machine is never stopped under a turn, a long job or a sign-in that waits for its owner. This file decides what the agent is doing and
// when a report is due; `gp hosted pulse` (hosted.mjs) keeps the last report and sends it. Nothing here reads a message or a prompt: only whether there is work.
import { readFileSync, readdirSync, statSync } from "node:fs";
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
 * How long the work a turn left running holds the machine awake, from the last Stop (the ledger's time, else the turn marker's): six hours, below the order service's own cap of eight, so a ledger
 * that never changes again (a session that hangs, a job that ended without a turn) cannot hold a machine for good. GP_TASKS_MAX_MINUTES overrides it.
 */
export const TASKS_MAX_MS = (Number(process.env.GP_TASKS_MAX_MINUTES) || 360) * 60_000;
/** How much earlier than the turn marker a ledger may be and still be the same Stop's: the two hooks of a Stop run side by side, and a date without milliseconds rounds down. */
export const LEDGER_SKEW_MS = 3_000;

/**
 * Whether work that a turn left running may still run in the agent's claude (`tasks`): a background shell, agent, monitor or workflow after the Stop. The turn marker says `idle` at the Stop, and a
 * background agent or workflow runs inside claude itself, so no process of GP_BUSY_PROGRAMS or GP_BUSY_SCRIPTS shows it. Claude Code's own list of what is in flight comes with a Stop and a SubagentStop, and
 * the work-ledger hook keeps the last one (hooks/work-ledger): `tasks` is true after a Stop, that is while the marker says `idle`, when
 *   - the ledger is this Stop's (its `session` is the one in start's session-id file, and it was written no earlier than LEDGER_SKEW_MS before the marker, which the turn-state hook writes at the
 *     same Stop: an older one is the ledger of an earlier turn, and this Stop's write did not happen), its list is known and names work, and it is less than TASKS_MAX_MS old; or
 *   - the ledger's list is unknown (a StopFailure, or a Stop whose input had no list: nothing is known about the work), and it is less than TASKS_MAX_MS old; or
 *   - there is no ledger of this Stop (none, another session's or an earlier turn's, one that does not read, another version's): nothing is known either, for TASKS_MAX_MS from the marker's own time.
 * Before a session has ended a turn there is no `idle` marker (start removes it), and a turn that runs is the `turn` reason, so there is no work to wait for. A known and empty list is idle.
 */
function backgroundTasks(now) {
  const marker = join(L.startState, "turn");
  if (!/^idle\b/.test(read(marker))) return false;
  let markedAt;
  try {
    markedAt = statSync(marker).mtimeMs;
  } catch {
    return false;
  }
  let ledger = null;
  try {
    ledger = JSON.parse(read(L.workLedger));
  } catch {
    ledger = null;
  }
  const session = read(join(L.startState, "session-id")).trim();
  const own =
    ledger !== null && typeof ledger === "object" && ledger.v === 1 && typeof ledger.session === "string" && ledger.session === session && Number.isFinite(ledger.at) && ledger.at >= markedAt - LEDGER_SKEW_MS;
  if (!own) return now - markedAt < TASKS_MAX_MS;
  if (now - ledger.at >= TASKS_MAX_MS) return false;
  if (ledger.known !== true || !Array.isArray(ledger.tasks)) return true;
  return ledger.tasks.length > 0;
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

// A backup under way (gp backup run, backuprun.mjs): its lock names its process, and counts while that process lives and for at most BACKUP_MAX_MS, so that a box is not
// stopped in the middle of one.
export const BACKUP_MAX_MS = 2 * 60 * 60 * 1000;
function backupRunning(now) {
  try {
    const lock = JSON.parse(readFileSync(L.backupLock, "utf8"));
    if (!Number.isInteger(lock.pid) || !Number.isFinite(lock.at) || now - lock.at > BACKUP_MAX_MS) return false;
    process.kill(lock.pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** Why the agent is busy, as words: `signin` (waiting for its owner's Claude sign-in), `turn`, `tasks` (background work a turn left running in claude, or none known about after a turn), `work`, `brand` (a brand change not saved yet), `backup` (a backup under way). An empty list is idle. */
export function busyReasons({ env = process.env, now = Date.now(), proc = "/proc", self = process.pid } = {}) {
  const reasons = [];
  if (/^needs-claude\b/.test(read(L.agentState))) reasons.push("signin");
  if (inTurn(now)) reasons.push("turn");
  if (backgroundTasks(now)) reasons.push("tasks");
  if (heavyWork(env, proc, self)) reasons.push("work");
  if (brandUnsaved(now)) reasons.push("brand");
  if (backupRunning(now)) reasons.push("backup");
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
