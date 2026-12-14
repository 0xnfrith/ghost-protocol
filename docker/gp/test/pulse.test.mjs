// What a hosted agent says about its work (pulse.mjs, and `gp hosted pulse`): `busy` while there is a turn, a job or a sign-in that waits, repeated every minute, and `idle` once
// after it. The turn marker and the volume's state are files in a volume made new for each test, and /proc is a tree of the test's own.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, readdirSync, writeFileSync, mkdirSync, utimesSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fakeOrder } from "./fake-order.mjs";

const data = mkdtempSync(join(tmpdir(), "gp-pulse-"));
process.env.GP_DATA = data;
const { L } = await import("../layout.mjs");
const { hosted, pulse } = await import("../hosted.mjs");
const { busyReasons, due, REPEAT_MS, TASKS_MAX_MS, LEDGER_SKEW_MS } = await import("../pulse.mjs");
const { GpError, makeOut } = await import("../out.mjs");
const { readJson } = await import("../files.mjs");
test.after(() => rmSync(data, { recursive: true, force: true }));

const reset = () => readdirSync(data).forEach((f) => rmSync(join(data, f), { recursive: true, force: true }));
const publicHost = async () => [{ address: "93.184.216.34" }];
const turn = join(L.startState, "turn");
const SID = "0b1c2d3e-4f50-4612-8a7b-9c0d1e2f3a4b";
/** The work ledger the work-ledger hook keeps (hooks/work-ledger): this session's, with a list of tasks (known), or none known about (`known: false`). */
const setLedger = (tasks = [], { known = true, session = SID, ageMs = 0, v = 1 } = {}) => {
  mkdirSync(L.startState, { recursive: true });
  writeFileSync(join(L.startState, "session-id"), `${SID}\n`);
  writeFileSync(L.workLedger, `${JSON.stringify({ v, at: Date.now() - ageMs, session, event: "Stop", known, tasks })}\n`);
};
/** The marker the turn-state hook keeps. An `idle` one comes with an empty ledger of the session, as a Stop leaves both, unless `ledger` is false. */
const setTurn = (line, ageMs = 0, ledger = true) => {
  mkdirSync(L.startState, { recursive: true });
  writeFileSync(turn, `${line}\n`);
  const t = new Date(Date.now() - ageMs);
  utimesSync(turn, t, t);
  writeFileSync(join(L.startState, "session-id"), `${SID}\n`);
  if (ledger && /^idle\b/.test(line)) setLedger([]);
};
const setState = (line) => (mkdirSync(join(data, ".gp"), { recursive: true }), writeFileSync(L.agentState, `${line}\n`));
// A /proc of the test's own: each process is a folder with a comm and a cmdline (NUL between words, as the kernel gives it).
const procOf = (list) => {
  const root = mkdtempSync(join(tmpdir(), "gp-proc-"));
  list.forEach(([pid, comm, ...argv]) => {
    mkdirSync(join(root, String(pid)));
    writeFileSync(join(root, String(pid), "comm"), `${comm}\n`);
    writeFileSync(join(root, String(pid), "cmdline"), argv.join("\0") + "\0");
  });
  mkdirSync(join(root, "self"));
  return root;
};
async function booted() {
  reset();
  const s = await fakeOrder();
  const out = makeOut({ write() {} }, { write() {} });
  await hosted(["start"], out, { env: { GP_BOOT_TOKEN: s.token, GP_ORDER_URL: s.origin }, lookup: publicHost });
  return s;
}
const none = mkdtempSync(join(tmpdir(), "gp-noproc-"));

test("an agent that is in a turn, signing in or running a job is busy, and one that is none of them is idle", () => {
  reset();
  const at = Date.now();
  assert.deepEqual(busyReasons({ env: {}, now: at, proc: none }), []);
  setTurn("busy p1");
  assert.deepEqual(busyReasons({ env: {}, now: at, proc: none }), ["turn"]);
  setTurn("idle p1");
  assert.deepEqual(busyReasons({ env: {}, now: at, proc: none }), []);
  // The words of a marker or a state are read from their start: another word that holds `busy` or `needs-claude` is not one.
  setTurn("idle busy-1");
  assert.deepEqual(busyReasons({ env: {}, now: at, proc: none }), []);
  setState("error needs-claude");
  assert.deepEqual(busyReasons({ env: {}, now: at, proc: none }), []);
  setState("needs-claude 2026-12-02T00:00:00Z");
  assert.deepEqual(busyReasons({ env: {}, now: at, proc: none }), ["signin"]);
  setState("running 2026-12-02T00:00:00Z");
  assert.deepEqual(busyReasons({ env: {}, now: at, proc: none }), []);
  setState("needs-claude 2026-12-02T00:00:00Z");
  setTurn("busy p2");
  assert.deepEqual(busyReasons({ env: {}, now: at, proc: none }), ["signin", "turn"]);
});

test("a turn marker that is hours old is a turn that never ended", () => {
  reset();
  setTurn("busy p1", 479 * 60_000);
  assert.deepEqual(busyReasons({ env: {}, proc: none }), ["turn"]);
  setTurn("busy p1", 481 * 60_000);
  assert.deepEqual(busyReasons({ env: {}, proc: none }), []);
});

const SHELL = { id: "task-001", type: "shell", status: "running", description: "tail logs" };

test("work a turn left running in claude is busy (`tasks`) while the ledger of the session lists it after a Stop, and idle once a later Stop lists none", () => {
  reset();
  // the turn ends with a background shell and a subagent still running: the marker says idle, the ledger lists them
  setTurn("idle p1", 0, false);
  setLedger([SHELL, { id: "a1", type: "subagent", status: "running", description: "review", agent_type: "Explore" }]);
  assert.deepEqual(busyReasons({ env: {}, proc: none }), ["tasks"]);
  // a finished job starts a turn of its own, and that turn's Stop lists the rest, then none
  setLedger([SHELL]);
  assert.deepEqual(busyReasons({ env: {}, proc: none }), ["tasks"]);
  setLedger([]);
  assert.deepEqual(busyReasons({ env: {}, proc: none }), []);
  // in a turn the reason is the turn's; the ledger of the Stop before it is not asked
  setTurn("busy p2", 0, false);
  setLedger([SHELL]);
  assert.deepEqual(busyReasons({ env: {}, proc: none }), ["turn"]);
});

test("nothing is known about the work after a turn when the ledger is not this Stop's, or does not read, or says so: busy, for TASKS_MAX_MS from the ledger's time or the marker's", () => {
  reset();
  assert.equal(TASKS_MAX_MS, 360 * 60_000);
  const minute = 60_000;
  // A Stop, ageMs ago: the marker and the ledger it wrote.
  const stop = (tasks, ageMs = 0, opts = {}) => (setTurn("idle p1", ageMs, false), setLedger(tasks, { ageMs, ...opts }));
  // before the first Stop of a session there is no idle marker: no ledger, and not busy
  assert.deepEqual(busyReasons({ env: {}, proc: none }), []);
  setLedger([SHELL]);
  assert.deepEqual(busyReasons({ env: {}, proc: none }), [], "a ledger with no turn marker is the ledger of a session that did not end a turn");
  // a ledger that says nothing is known (a StopFailure, a Stop whose input had no list)
  stop([], 0, { known: false });
  assert.deepEqual(busyReasons({ env: {}, proc: none }), ["tasks"]);
  stop([], 359 * minute, { known: false });
  assert.deepEqual(busyReasons({ env: {}, proc: none }), ["tasks"]);
  stop([], 361 * minute, { known: false });
  assert.deepEqual(busyReasons({ env: {}, proc: none }), [], "the cap holds a machine for six hours, below the order service's eight");
  // a known list holds a machine for the same time from its Stop, and no longer
  stop([SHELL], 359 * minute);
  assert.deepEqual(busyReasons({ env: {}, proc: none }), ["tasks"]);
  stop([SHELL], 361 * minute);
  assert.deepEqual(busyReasons({ env: {}, proc: none }), []);
  // no ledger of this Stop after a turn ended: another session's, none at all, one that does not read, a version this code does not know, a ledger with no list
  stop([], 0, { session: "1c2d3e4f-5061-4723-9b8c-0d1e2f3a4b5c" });
  assert.deepEqual(busyReasons({ env: {}, proc: none }), ["tasks"], "another session's ledger");
  rmSync(L.workLedger);
  assert.deepEqual(busyReasons({ env: {}, proc: none }), ["tasks"], "no ledger");
  writeFileSync(L.workLedger, "{not json");
  assert.deepEqual(busyReasons({ env: {}, proc: none }), ["tasks"], "a ledger that does not read");
  stop([], 0, { v: 2 });
  assert.deepEqual(busyReasons({ env: {}, proc: none }), ["tasks"], "another version");
  stop([], 0);
  writeFileSync(L.workLedger, JSON.stringify({ v: 1, at: Date.now(), session: SID, known: true }) + "\n");
  assert.deepEqual(busyReasons({ env: {}, proc: none }), ["tasks"], "a known ledger with no list");
  // the same when the marker is old: no ledger, and the marker six hours old
  rmSync(L.workLedger);
  setTurn("idle p1", 359 * minute, false);
  assert.deepEqual(busyReasons({ env: {}, proc: none }), ["tasks"]);
  setTurn("idle p1", 361 * minute, false);
  assert.deepEqual(busyReasons({ env: {}, proc: none }), []);
});

test("a ledger that is older than its Stop's marker is an earlier turn's: the write of this Stop's did not happen, and the work is not known", () => {
  reset();
  assert.equal(LEDGER_SKEW_MS, 3_000);
  // the Stop before this one said: nothing running. This turn's Stop ended with work running, and its ledger was not written.
  setTurn("idle p2", 0, false);
  setLedger([], { ageMs: 10 * 60_000 });
  assert.deepEqual(busyReasons({ env: {}, proc: none }), ["tasks"], "a ledger ten minutes older than the marker");
  setLedger([], { ageMs: 4_000 });
  assert.deepEqual(busyReasons({ env: {}, proc: none }), ["tasks"], "four seconds older");
  // the two hooks of a Stop run side by side, and a ledger written a moment before the marker is the same Stop's
  setLedger([], { ageMs: 2_000 });
  assert.deepEqual(busyReasons({ env: {}, proc: none }), [], "two seconds older: the same Stop's, and it says nothing runs");
  setLedger([SHELL], { ageMs: 2_000 });
  assert.deepEqual(busyReasons({ env: {}, proc: none }), ["tasks"]);
  // and one written after it, as the hook that is slower
  setLedger([], { ageMs: -500 });
  assert.deepEqual(busyReasons({ env: {}, proc: none }), []);
});

test("a job counts by its program's name or its script's, as the image's maker says, and nothing counts with neither said", () => {
  reset();
  const proc = procOf([[11, "bash", "bash", "-c", "ls"], [12, "ffmpeg", "ffmpeg", "-i", "in.mp4"], [13, "python3", "python3", "/opt/tools/transcribe_words.py", "x.mp4"], [14, "sleep", "sleep", "1"]]);
  assert.deepEqual(busyReasons({ env: {}, proc }), [], "with neither variable nothing is a job");
  assert.deepEqual(busyReasons({ env: { GP_BUSY_PROGRAMS: "^(ffmpeg|whisper)" }, proc }), ["work"]);
  assert.deepEqual(busyReasons({ env: { GP_BUSY_SCRIPTS: "transcribe_words" }, proc }), ["work"]);
  assert.deepEqual(busyReasons({ env: { GP_BUSY_PROGRAMS: "^whisper", GP_BUSY_SCRIPTS: "edit_short" }, proc }), []);
  assert.deepEqual(busyReasons({ env: { GP_BUSY_PROGRAMS: "([" }, proc }), [], "a pattern that is not one counts as none");
  assert.deepEqual(busyReasons({ env: { GP_BUSY_PROGRAMS: "^ffmpeg" }, proc: join(proc, "missing") }), [], "no /proc is no job");
  // The command's own process never counts, even when its own words match.
  const self = procOf([[process.pid, "node", "node", "gp.mjs", "ffmpeg"]]);
  assert.deepEqual(busyReasons({ env: { GP_BUSY_SCRIPTS: "ffmpeg" }, proc: self }), []);
});

test("a busy report is sent when it is new and every minute, and an idle one once after it", () => {
  const t = 1_000_000;
  assert.equal(due(null, true, t), "busy");
  assert.equal(due({ status: "busy", at: t }, true, t + REPEAT_MS - 1), null);
  assert.equal(due({ status: "busy", at: t }, true, t + REPEAT_MS), "busy");
  assert.equal(due({ status: "idle", at: t }, true, t + 1), "busy");
  assert.equal(due({ status: "busy", at: t }, false, t + 1), "idle");
  assert.equal(due({ status: "idle", at: t }, false, t + 10 * REPEAT_MS), null);
  assert.equal(due(null, false, t), null);
});

test("pulse tells the service busy, again after a minute, and idle once, and what it sent is kept only after the service took it", async () => {
  const s = await booted();
  const at = Date.now();
  const look = (now, extra = {}) => pulse({ env: {}, now, proc: none, ...extra });
  assert.deepEqual(await look(at), { sent: "quiet", reasons: [] });
  assert.deepEqual(s.statuses, []);
  setTurn("busy p1");
  assert.deepEqual(await look(at + 1_000), { sent: "busy", reasons: ["turn"] });
  assert.deepEqual(await look(at + 20_000), { sent: "quiet", reasons: ["turn"] });
  s.statusRefused = true;
  await assert.rejects(look(at + 61_000), (e) => e.code === "report-failed");
  assert.deepEqual(readJson(L.pulse), { status: "busy", at: at + 1_000 }, "a report the service did not take is not kept");
  s.statusRefused = false;
  assert.equal((await look(at + 62_000)).sent, "busy");
  setTurn("idle p1");
  assert.equal((await look(at + 70_000)).sent, "idle");
  assert.equal((await look(at + 130_000)).sent, "quiet");
  assert.deepEqual(s.statuses, ["busy", "busy", "idle"]);
  await s.close();
});

test("gp hosted pulse prints what it sent and why, and a volume that was not booted has nothing to say", async () => {
  const s = await booted();
  setTurn("busy p1");
  const [so, se] = [[], []];
  const out = makeOut({ write: (t) => so.push(t) }, { write: (t) => se.push(t) });
  assert.equal(await hosted(["pulse"], out, { env: {}, lookup: publicHost }), 0);
  assert.match(so.join(""), /^GP_PULSE=busy$/m);
  assert.match(so.join(""), /^GP_BUSY=turn$/m);
  assert.deepEqual(s.statuses, ["busy"]);
  assert.equal(existsSync(L.pulse), true);
  await s.close();
  reset();
  await assert.rejects(hosted(["pulse"], makeOut({ write() {} }, { write() {} }), { env: {}, lookup: publicHost }), (e) => e instanceof GpError && e.code === "not-booted");
  const usage = await hosted(["pulse", "extra"], makeOut({ write() {} }, { write() {} }), { env: {} }).catch((e) => e);
  assert.equal(usage.code, "usage");
});

test("a beat of the heartbeat, a report at the agent's start and a failed pull do not hide work: the service holds busy at every look", async () => {
  const s = await booted();
  setState("running 2026-12-02T00:00:00Z");
  setTurn("busy p1");
  const say = async (argv) => {
    const [so, se] = [[], []];
    const out = makeOut({ write: (t) => so.push(t) }, { write: (t) => se.push(t) });
    const code = await hosted(argv, out, { env: {}, lookup: publicHost }).catch((e) => (out.error(e.code, e.message), e.exitCode));
    return { code, stdout: so.join("") };
  };
  assert.equal((await pulse({ env: {}, now: Date.now(), proc: none })).sent, "busy");
  const beat = await say(["heartbeat"]);
  assert.deepEqual([beat.code, /^GP_REPORTED=busy$/m.test(beat.stdout)], [0, true]);
  assert.equal((await pulse({ env: {}, now: Date.now() + 30_000, proc: none })).sent, "quiet");
  const start = await say(["report", "online"]);
  assert.deepEqual([start.code, /^GP_REPORTED=busy$/m.test(start.stdout)], [0, true]);
  s.configStatus = 503;
  assert.equal((await say(["heartbeat"])).code, 1);
  s.configStatus = undefined;
  assert.deepEqual(s.statuses, ["busy", "busy", "busy", "busy"], "every report the service took said busy");
  assert.deepEqual(readJson(L.pulse).status, "busy");
  // With no work the same reports say what they are, and the first look after them says idle once.
  setTurn("idle p1");
  assert.deepEqual([(await say(["heartbeat"])).code, s.statuses.at(-1)], [0, "online"]);
  s.configStatus = 503;
  await say(["heartbeat"]);
  assert.equal(s.statuses.at(-1), "error");
  s.configStatus = undefined;
  assert.equal((await say(["report", "stopping"])).code, 0);
  setTurn("busy p2");
  assert.equal((await say(["report", "stopping"])).code, 0);
  assert.equal(s.statuses.at(-1), "stopping", "a stop is said whatever the agent is doing");
  await s.close();
});

test("busy and idle are statuses a person can report too", async () => {
  const s = await booted();
  const out = makeOut({ write() {} }, { write() {} });
  for (const status of ["busy", "idle", "online"]) assert.equal(await hosted(["report", status], out, { env: {} }), 0);
  assert.deepEqual(s.statuses, ["busy", "idle", "online"]);
  await assert.rejects(hosted(["report", "asleep"], out, { env: {} }), (e) => e.code === "usage" && /busy\|idle/.test(e.message));
  await s.close();
});
