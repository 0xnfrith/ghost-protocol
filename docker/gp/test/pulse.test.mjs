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
const { busyReasons, due, REPEAT_MS, TASKS_MAX_MS } = await import("../pulse.mjs");
const { GpError, makeOut } = await import("../out.mjs");
const { readJson } = await import("../files.mjs");
test.after(() => rmSync(data, { recursive: true, force: true }));

const reset = () => readdirSync(data).forEach((f) => rmSync(join(data, f), { recursive: true, force: true }));
const publicHost = async () => [{ address: "93.184.216.34" }];
const turn = join(L.startState, "turn");
const setTurn = (line, ageMs = 0) => {
  mkdirSync(L.startState, { recursive: true });
  writeFileSync(turn, `${line}\n`);
  const t = new Date(Date.now() - ageMs);
  utimesSync(turn, t, t);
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

// Claude Code's record of a session it runs, as it writes one (the fields pulse reads, and a few it does not). The statuses are the ones a run with a real background shell and a
// real background agent showed after the turn's Stop: `busy` in the turn, `shell` while the background work ran with the turn marker already `idle`, and `idle` once it ended.
const setSession = (pid, status, ageMs = 0) => {
  mkdirSync(L.claudeSessions, { recursive: true });
  writeFileSync(join(L.claudeSessions, `${pid}.json`), JSON.stringify({ pid, sessionId: "s", kind: "interactive", status, statusUpdatedAt: Date.now() - ageMs }));
};

test("background work a turn left running in claude is busy (`tasks`): a shell, agent or workflow after the Stop, while the session runs, and idle once it ends", () => {
  reset();
  const proc = procOf([[4242, "claude", "claude"]]);
  try {
    // the turn ends with a background agent still running: the marker says idle, the session says shell
    setTurn("idle p1");
    setSession(4242, "shell");
    assert.deepEqual(busyReasons({ env: {}, proc }), ["tasks"]);
    // it ends: the session says idle
    setSession(4242, "idle");
    assert.deepEqual(busyReasons({ env: {}, proc }), []);
    // in a turn, both say so
    setTurn("busy p2");
    setSession(4242, "busy");
    assert.deepEqual(busyReasons({ env: {}, proc }), ["turn", "tasks"]);
    setTurn("idle p2");
    // a record whose process is gone (a session that ended without saying so) is no work
    setSession(4242, "idle");
    setSession(5151, "shell");
    assert.deepEqual(busyReasons({ env: {}, proc }), []);
    // what is not a session's record is passed over: another file, a record that does not read, one with no status or no time
    writeFileSync(join(L.claudeSessions, "4242.4dc5.key"), "x");
    writeFileSync(join(L.claudeSessions, "4242.json"), "{not json");
    assert.deepEqual(busyReasons({ env: {}, proc }), []);
    writeFileSync(join(L.claudeSessions, "4242.json"), JSON.stringify({ pid: 4242, status: "shell" }));
    assert.deepEqual(busyReasons({ env: {}, proc }), []);
  } finally {
    rmSync(proc, { recursive: true, force: true });
  }
});

test("background work holds the machine for TASKS_MAX_MS from the session's last change of status, six hours, below the order service's eight", () => {
  reset();
  const proc = procOf([[4242, "claude", "claude"]]);
  try {
    assert.equal(TASKS_MAX_MS, 360 * 60_000);
    setSession(4242, "shell", 359 * 60_000);
    assert.deepEqual(busyReasons({ env: {}, proc }), ["tasks"]);
    setSession(4242, "shell", 361 * 60_000);
    assert.deepEqual(busyReasons({ env: {}, proc }), []);
  } finally {
    rmSync(proc, { recursive: true, force: true });
  }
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
