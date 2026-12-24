// backupstate.mjs: what a hosted agent's machine keeps about its own backups, in small files of .gp, and what it says of them. backuprun.mjs and restore.mjs write
// them; the pulse (hosted.mjs, pulse.mjs), `gp status` and `gp backup status` read them, so nothing here loads the pack, the encryption or the network.
//
//   the hold      while a restore on this machine is open or has failed, no backup is made, not by the pulse and not by hand: a machine with half of its agent, or with
//                 none of it, must never write over the agent's good copy. A restore that is over (taken back, or another machine took its place) holds for good.
//   the lock      .gp/backup-running.json: { pid, start, at, look? }. One run at a time. The pulse takes it for the run it starts, with the run's own pid, before the run
//                 has looked at anything; a run started by hand takes it itself. `look`: the run is only finding out whether a backup is due, which is no work yet.
//   the failures  .gp/backup-failed.json: { step, count, since, at }, the failures in a row. The next run waits, longer after each. A count of 0 is no failure: only the
//                 wait of an agent the order service has no place for yet.
//   the last one  .gp/backup-state.json: the last good backup, whether the order service has confirmed it, and what its pack left out.
import { existsSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { readJson, writeJson } from "./files.mjs";
import { GPDIR, L } from "./layout.mjs";

/** A run holds its lock for at most this long: a run that hangs neither keeps the machine awake nor stops the next one for good. */
export const BACKUP_MAX_MS = 2 * 60 * 60 * 1000;
// After a failed run the next waits BACKOFF_FIRST_MS, doubled after each failure in a row, at most BACKOFF_MAX_MS; a good run clears it.
export const BACKOFF_FIRST_MS = 30 * 60 * 1000;
export const BACKOFF_MAX_MS = 24 * 60 * 60 * 1000;
/** The step of a good backup that the order service has not confirmed: only its report is sent again, so its wait stays short and never holds up the next day's backup. */
export const REPORT_STEP = "backup-report";
export const REPORT_BACKOFF_MS = 60 * 60 * 1000;
/** Where a run writes its pack. */
export const OUT_DIR = join(GPDIR, "backup-out");

// --- the hold ---

/** Why no backup is made on this machine because of a restore, `{ why: "restore-open" | "restore-failed", step?, path?, at?, over? }`, or null. */
export function backupHold() {
  if (existsSync(L.restoreFailed)) {
    const f = readJson(L.restoreFailed, {});
    return { why: "restore-failed", step: typeof f.step === "string" ? f.step : "unknown", ...(typeof f.path === "string" ? { path: f.path } : {}), ...(typeof f.at === "string" ? { at: f.at } : {}), over: f.over === true };
  }
  return existsSync(L.restoreRun) ? { why: "restore-open" } : null;
}
/** The same as one word, or null. */
export const backupHeld = () => backupHold()?.why ?? null;

// --- the lock ---

// When a process began, as the kernel counts it, with the machine's own boot: after a restart another process may have the pid, and it is not the run. "dead" for one
// that ended and was not collected yet; null where /proc does not say, and then the pid alone counts.
function beganAt(pid) {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    const f = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
    if (f[0] === "Z" || f[0] === "X") return "dead";
    return `${readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim()}:${f[19]}`;
  } catch {
    return null;
  }
}

// A lock that was made and not written yet reads as nothing: for this long it is the lock of a run that is starting.
const WRITING_MS = 10_000;

// The lock as it stands: null for none, else { pid, at, look, live, why }, where `why` says what became of a run that is not live.
function lockNow(now, file = L.backupLock) {
  if (!existsSync(file)) return null;
  const lock = readJson(file, {});
  if (!Number.isInteger(lock.pid) || lock.pid < 1 || !Number.isFinite(lock.at)) {
    let age = Infinity;
    try { age = Date.now() - statSync(file).mtimeMs; } catch { return null; }
    return { pid: 0, look: true, live: age < WRITING_MS, why: "killed" };
  }
  const is = { pid: lock.pid, at: lock.at, look: lock.look === true };
  if (now - lock.at > BACKUP_MAX_MS) return { ...is, live: false, why: "too-long" };
  try { process.kill(lock.pid, 0); } catch { return { ...is, live: false, why: "killed" }; }
  const began = beganAt(lock.pid);
  const same = began !== "dead" && (typeof lock.start !== "string" || began === null || began === lock.start);
  return { ...is, live: same, why: "killed" };
}

/** Whether a run holds the lock. */
export const lockHeld = (now) => lockNow(now)?.live === true;
/** Whether a backup is under way, which keeps the machine awake: a run that only looks whether one is due does not, or each look would be work that ends in another look. */
export function backupRunning(now) {
  const lock = lockNow(now);
  return lock !== null && lock.live && !lock.look;
}

/** Takes the lock for `pid`: made new or not at all, so two runs never both have it. True when it is that process's now, also when the pulse took it for this one before. */
export function takeLock(pid, now) {
  const text = JSON.stringify({ pid, start: beganAt(pid), at: now, look: true }) + "\n";
  try {
    writeFileSync(L.backupLock, text, { mode: 0o600, flag: "wx" });
    return true;
  } catch (e) {
    if (e?.code !== "EEXIST") {
      if (lockNow(now)?.pid === 0) rmSync(L.backupLock, { force: true }); // made, and the disk had no room for its text
      throw e;
    }
  }
  const lock = lockNow(now);
  return lock !== null && lock.live && lock.pid === pid;
}

/** The run of this process found something to do: from here on it is work. */
export const lockWorks = (now) => writeJson(L.backupLock, { pid: process.pid, start: beganAt(process.pid), at: now });

/** Lets the lock go, only when it is this process's own. */
export function releaseLock(pid = process.pid) {
  if (readJson(L.backupLock, {}).pid === pid) rmSync(L.backupLock, { force: true });
}

/** The run whose lock is left but which is gone (killed, or the machine went down), or which has hung: its lock goes, and it counts as a failure, which is returned. Null when there is none. */
export function endDeadRun(now) {
  const lock = lockNow(now);
  if (lock === null || lock.live) return null;
  const aside = `${L.backupLock}.ended-${process.pid}`;
  try { renameSync(L.backupLock, aside); } catch { return null; }
  // Another run took it between the look and the rename: it is put back.
  if (lockNow(now, aside)?.live) {
    if (!existsSync(L.backupLock)) renameSync(aside, L.backupLock);
    else rmSync(aside, { force: true });
    return null;
  }
  rmSync(aside, { force: true });
  return noteFailure(now, `backup-${lock.why}`);
}

/** Removes the packs that runs which are gone have left (a killed run removes nothing): all of them, but for the pack of another run that holds the lock. */
export function clearLeftovers(now) {
  const lock = lockNow(now);
  if (lock?.live && lock.pid === 0) return 0;
  let names = [];
  try { names = readdirSync(OUT_DIR); } catch { return 0; }
  const old = names.filter((n) => !(lock?.live && lock.pid !== process.pid && n.startsWith(`${lock.pid}-`)));
  for (const n of old) rmSync(join(OUT_DIR, n), { recursive: true, force: true });
  return old.length;
}

// --- the failures ---

/** Counts one failure of a run, and returns the failures in a row: { step, count, since, at }. */
export function noteFailure(now, step) {
  const f = readJson(L.backupFailed, {});
  const before = Number.isInteger(f.count) && f.count > 0 ? f.count : 0;
  const since = before > 0 ? [f.since, f.at, now].find(Number.isFinite) : now;
  const next = { at: now, count: before + 1, step: step ?? "unknown", since };
  writeJson(L.backupFailed, next);
  return next;
}

/** Nothing failed, and there is nothing to do yet: the order service has no place for this agent's backups. It has answered, so failures in a row are over, and the next run waits BACKOFF_FIRST_MS, always as long. */
export const notYet = (now) => writeJson(L.backupFailed, { at: now, count: 0, step: "backup-no-place", since: now });

/** The time before which no run starts after failures (or after `notYet`), or null. A forced run (gp backup run --force) does not wait. */
export function backingOff(nowMs) {
  const f = readJson(L.backupFailed, null);
  if (!f || !Number.isFinite(f.at) || !Number.isInteger(f.count) || f.count < 0) return null;
  const until = f.at + Math.min(f.step === REPORT_STEP ? REPORT_BACKOFF_MS : BACKOFF_MAX_MS, BACKOFF_FIRST_MS * 2 ** Math.min(Math.max(f.count - 1, 0), 16));
  return nowMs < until ? until : null;
}

/** A step as the order service and the status name it: a short word, without the `backup-` its error code begins with. */
export function stepWord(step) {
  const word = String(step ?? "").replace(/^backup-/, "").toLowerCase();
  return /^[a-z][a-z0-9-]{0,39}$/.test(word) ? word : "unknown";
}

/** The failures in a row, `{ step, count, since }` with `since` as an ISO time, or null while backups are good. */
export function backupFailing() {
  const f = readJson(L.backupFailed, {});
  if (!Number.isInteger(f.count) || f.count < 1 || !Number.isFinite(f.at)) return null;
  return { step: stepWord(f.step), count: f.count, since: new Date(Number.isFinite(f.since) ? f.since : f.at).toISOString() };
}

// --- the last good backup ---

/** Whether the last good backup has a report the order service has not confirmed. */
export const owesReport = (last) => last.reported === false && Array.isArray(last.objects) && typeof last.sha256 === "string" && Number.isFinite(last.size);

/** Whether an agent with nothing to do has a round to make without having worked: it has no good backup yet, or the order service has not confirmed the last one. */
export function roundOwed() {
  const last = readJson(L.backupState, {});
  return typeof last.date !== "string" || owesReport(last);
}

/** What the machine says of its backups, for a machine whose order service has them on: { state: "on" | "held", held?, last, failing?, left_out? }. */
export function backupStatus() {
  const held = backupHold();
  const failing = backupFailing();
  const last = readJson(L.backupState, {});
  return {
    state: held ? "held" : "on",
    ...(held ? { held } : {}),
    last: typeof last.date === "string" ? last.date : null,
    ...(failing ? { failing } : {}),
    ...(Number.isInteger(last.left_out?.count) ? { left_out: last.left_out.count } : {}),
  };
}

/** Which restore holds the backups and where it stopped, as the keys and values of GP_ lines. */
export function heldLines(hold = backupHold()) {
  if (!hold) return [];
  const lines = [["BACKUP_HELD", hold.why]];
  if (hold.step) lines.push(["BACKUP_HELD_STEP", hold.step]);
  if (hold.path) lines.push(["BACKUP_HELD_PATH", hold.path]);
  if (hold.at) lines.push(["BACKUP_HELD_SINCE", hold.at]);
  return lines;
}

/** backupStatus() as the keys and values of GP_ lines, for `gp backup status` and `gp status`. */
export function backupLines(s = backupStatus()) {
  const lines = [["BACKUP", s.state], ...heldLines(s.held ?? null), ["BACKUP_LAST", s.last ?? "none"]];
  if (s.failing) lines.push(["BACKUP_FAILING", s.failing.step], ["BACKUP_FAILING_SINCE", s.failing.since], ["BACKUP_FAILING_COUNT", s.failing.count]);
  if (s.left_out !== undefined) lines.push(["BACKUP_LEFT_OUT", s.left_out]);
  return lines;
}
