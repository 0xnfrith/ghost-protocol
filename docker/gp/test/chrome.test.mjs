// gp chrome (chrome.mjs): the agent's one shared Chrome on the machine's desktop, and the browser tools for its claude. A stand-in for Chrome (a script that answers on the debugging port and writes down
// how it was started) and for the desktop (a socket file) run for real, as processes; the browser tools server is a script that writes down its arguments. No Chrome, no X and no claude.
import { test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, lstatSync, mkdtempSync, mkdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync, existsSync } from "node:fs";
import { createServer } from "node:net";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { fakeOrder } from "./fake-order.mjs";

const data = mkdtempSync(join(tmpdir(), "gp-chrome-"));
process.env.GP_DATA = data;
const { L } = await import("../layout.mjs");
const { start, mcp, chrome, up, running, clearStaleProfileLock } = await import("../chrome.mjs");
const { setChromeTools } = await import("../mcpentry.mjs");
const { hosted } = await import("../hosted.mjs");
const { adapter } = await import("../paths.mjs");
const { acquireLock } = await import(adapter("src/lock.mjs"));
const { GpError, makeOut } = await import("../out.mjs");
const GP = new URL("../gp.mjs", import.meta.url).pathname;
const pids = [];
test.after(() => {
  for (const pid of pids) {
    try {
      process.kill(pid);
    } catch {
      // gone already
    }
  }
  rmSync(data, { recursive: true, force: true });
});

const freePort = () =>
  new Promise((resolve) => {
    const s = createServer().listen(0, "127.0.0.1", () => {
      const { port } = s.address();
      s.close(() => resolve(port));
    });
  });

// A stand-in for Chrome: writes its arguments, its DISPLAY and whether its profile's lock was there on a line of `log`, then answers /json/version on the port it was given.
const FAKE_CHROME = `#!${process.execPath}
const { appendFileSync, lstatSync } = require("node:fs");
const { createServer } = require("node:http");
const port = Number(process.argv.find((a) => a.startsWith("--remote-debugging-port="))?.split("=")[1]);
const profile = process.argv.find((a) => a.startsWith("--user-data-dir="))?.split("=")[1];
const lock = (() => { try { lstatSync(profile + "/SingletonLock"); return true; } catch { return false; } })();
appendFileSync(process.env.FAKE_LOG, JSON.stringify({ pid: process.pid, argv: process.argv.slice(2), display: process.env.DISPLAY, lock }) + "\\n");
createServer((req, res) => (req.url === "/json/version" ? res.end('{"Browser":"fake"}') : (res.statusCode = 404, res.end()))).listen(port, "127.0.0.1");
`;
// A stand-in for the browser tools server: prints its arguments at once, waits for the Chrome on FAKE_MCP_PORT to answer (as the first use of a tool would), stays at least FAKE_MCP_HOLD_MS, and ends with FAKE_MCP_EXIT.
const FAKE_MCP = `process.stdout.write(JSON.stringify({ argv: process.argv.slice(2) }) + "\\n");
const t0 = Date.now();
(async () => {
  while (process.env.FAKE_MCP_PORT && Date.now() - t0 < 15000) {
    try { if ((await fetch("http://127.0.0.1:" + process.env.FAKE_MCP_PORT + "/json/version")).ok) break; } catch {}
    await new Promise((r) => setTimeout(r, 50));
  }
  await new Promise((r) => setTimeout(r, Math.max(0, Number(process.env.FAKE_MCP_HOLD_MS ?? 0) - (Date.now() - t0))));
  process.exit(Number(process.env.FAKE_MCP_EXIT ?? 7));
})();
`;

async function world(over = {}) {
  const dir = mkdtempSync(join(data, "w-"));
  const port = await freePort();
  const bin = join(dir, "chrome");
  writeFileSync(bin, FAKE_CHROME);
  chmodSync(bin, 0o755);
  const mcpJs = join(dir, "mcp.js");
  writeFileSync(mcpJs, FAKE_MCP);
  mkdirSync(join(dir, "x11"));
  writeFileSync(join(dir, "x11", "X7"), "");
  const log = join(dir, "chrome.log");
  writeFileSync(log, "");
  const spawns = () => readFileSync(log, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
  const env = { PATH: process.env.PATH, HOME: dir, DISPLAY: ":7", GP_X11_DIR: join(dir, "x11"), GP_CHROME_BIN: bin, GP_CHROME_PORT: String(port), GP_CHROME_PROFILE: join(dir, "profile"), GP_CHROME_MCP_JS: mcpJs, FAKE_LOG: log, GP_DATA: data, ...(process.env.GP_ROOT ? { GP_ROOT: process.env.GP_ROOT } : {}), ...over };
  rmSync(L.chromeLock, { force: true });
  const fast = { displayWaitMs: 800, answerWaitMs: 2500, lockWaitMs: 1500 };
  return { dir, port, env, spawns, fast, mcpJs, bin, log };
}
const settle = async (w) => {
  for (let i = 0; i < 40 && !(await up(w.port)); i++) await new Promise((r) => setTimeout(r, 50));
  for (const s of w.spawns()) pids.push(s.pid);
};

test("a start with no Chrome starts one on the desktop, with its own profile and its own sandbox, and the Chrome answers", async () => {
  const w = await world();
  await start({ env: w.env, ...w.fast });
  await settle(w);
  assert.equal(await up(w.port), true);
  const [one, ...none] = w.spawns();
  assert.equal(none.length, 0);
  assert.deepEqual(one.argv, [`--user-data-dir=${w.dir}/profile`, `--remote-debugging-port=${w.port}`, "--no-first-run", "--no-default-browser-check", "about:blank"]);
  assert.ok(!one.argv.some((a) => /no-sandbox|remote-debugging-address|disable-setuid|disable-gpu-sandbox/.test(a)), "its sandbox stays, and its port is the loopback's");
  assert.equal(one.display, ":7");
  assert.equal(statSync(`${w.dir}/profile`).mode & 0o777, 0o700, "the profile is the agent's alone");
});

test("a machine whose DISPLAY is not set draws on :0, and a server that answers with an error is not a Chrome", async () => {
  const w = await world();
  mkdirSync(join(w.dir, "x11"), { recursive: true });
  writeFileSync(join(w.dir, "x11", "X0"), "");
  const env = { ...w.env };
  delete env.DISPLAY;
  await start({ env, ...w.fast });
  await settle(w);
  assert.equal(w.spawns()[0].display, ":0");
  const { createServer: http } = await import("node:http");
  const port = await freePort();
  const sick = http((req, res) => (res.statusCode = 500, res.end("{}"))).listen(port, "127.0.0.1");
  try {
    assert.equal(await up(port), false);
  } finally {
    sick.close();
  }
  assert.equal(await up(await freePort()), false, "nothing there");
});

test("a start when a Chrome answers starts nothing, and two starts at once make one Chrome", async () => {
  const w = await world();
  await Promise.all([start({ env: w.env, ...w.fast }), start({ env: w.env, ...w.fast }), start({ env: w.env, ...w.fast })]);
  await settle(w);
  assert.equal(w.spawns().length, 1);
  await start({ env: w.env, ...w.fast });
  assert.equal(w.spawns().length, 1, "it was already up");
  assert.equal(existsSync(L.chromeLock), false, "the lock is let go");
});

test("a desktop that is not there ends the start in one line, and starts nothing; a display that is not a local one too", async () => {
  const w = await world({ DISPLAY: ":9" });
  await assert.rejects(start({ env: w.env, ...w.fast }), (e) => e instanceof GpError && e.code === "no-display" && /desktop is not there/.test(e.message));
  assert.equal(w.spawns().length, 0);
  const remote = await world({ DISPLAY: "somewhere:0" });
  await assert.rejects(start({ env: remote.env, ...remote.fast }), (e) => e.code === "no-display" && /not a desktop on this machine/.test(e.message));
  assert.equal(remote.spawns().length, 0);
  assert.equal(existsSync(L.chromeLock), false);
});

test("a Chrome that does not answer ends the start in one line and lets the lock go, so the next start tries again", async () => {
  const w = await world({ GP_CHROME_BIN: "/bin/true" });
  await assert.rejects(start({ env: w.env, ...w.fast, answerWaitMs: 700 }), (e) => e.code === "chrome-not-answering" && new RegExp(`port ${w.port}`).test(e.message));
  assert.equal(existsSync(L.chromeLock), false);
  const again = await world({ GP_CHROME_BIN: "/no/such/chrome" });
  await assert.rejects(start({ env: again.env, ...again.fast, answerWaitMs: 700 }), (e) => e.code === "chrome-not-answering", "a Chrome that is not there is the same one line");
});

test("a start that finds another start still running says so, and does not start a second Chrome", async () => {
  const w = await world();
  const release = await acquireLock(L.chromeLock);
  try {
    await assert.rejects(start({ env: w.env, ...w.fast, lockWaitMs: 300 }), (e) => e.code === "chrome-busy");
    assert.equal(w.spawns().length, 0);
  } finally {
    release();
  }
});

// Chrome's own lock on a profile: a link to `<machine name>-<pid>`, with a socket and a cookie beside it.
const SINGLETONS = ["SingletonLock", "SingletonSocket", "SingletonCookie"];
function plantLock(profile, target) {
  mkdirSync(profile, { recursive: true, mode: 0o700 });
  for (const f of SINGLETONS) rmSync(join(profile, f), { force: true });
  symlinkSync(target, join(profile, "SingletonLock"));
  symlinkSync("/tmp/a-socket-that-is-gone", join(profile, "SingletonSocket"));
  symlinkSync("1234567", join(profile, "SingletonCookie"));
}
const left = (profile) => SINGLETONS.filter((f) => { try { return lstatSync(join(profile, f)).isSymbolicLink(); } catch { return false; } });
const goneProcess = () => new Promise((resolve) => { const c = spawn(process.execPath, ["-e", ""]); c.on("exit", () => resolve(c.pid)); });

test("a profile lock left under another machine name, or by a process that is gone, is taken off before the Chrome starts; the lock of a process that runs here, or one that is no lock of Chrome's, never is", async () => {
  const gone = await goneProcess();
  const cases = [
    ["another machine name, whose pid runs here", `elsewhere-${process.pid}`, true],
    ["another machine name with a dash in it", `a-box-with-dashes-4242`, true],
    ["this machine, and a process that is gone", `${hostname()}-${gone}`, true],
    ["this machine, and a process that runs", `${hostname()}-${process.pid}`, false],
    ["a target that is not a name and a pid", "something-else", false],
  ];
  for (const [what, target, removed] of cases) {
    const w = await world();
    const profile = join(w.dir, "profile");
    plantLock(profile, target);
    const said = [];
    await start({ env: w.env, ...w.fast, log: (l) => said.push(l) });
    await settle(w);
    const [one] = w.spawns();
    assert.equal(one.lock, !removed, `${what}: the Chrome found its profile's lock ${one.lock ? "there" : "gone"}`);
    assert.deepEqual(left(profile), removed ? [] : SINGLETONS, `${what}: what is left of the three`);
    assert.equal(said.filter((l) => /^the profile's lock was left/.test(l)).length, removed ? 1 : 0, `${what}: ${said}`);
  }
});

test("the profile's lock is left alone when a Chrome answers, and when another start holds the lock, so a running Chrome is never robbed of it", async () => {
  const w = await world();
  const profile = join(w.dir, "profile");
  await start({ env: w.env, ...w.fast });
  await settle(w);
  plantLock(profile, `elsewhere-${process.pid}`);
  await start({ env: w.env, ...w.fast });
  assert.deepEqual(left(profile), SINGLETONS, "a Chrome answers: nothing is done");
  assert.equal(w.spawns().length, 1);
  const busy = await world();
  plantLock(join(busy.dir, "profile"), `elsewhere-${process.pid}`);
  const release = await acquireLock(L.chromeLock);
  try {
    await assert.rejects(start({ env: busy.env, ...busy.fast, lockWaitMs: 300 }), (e) => e.code === "chrome-busy");
  } finally {
    release();
  }
  assert.deepEqual(left(join(busy.dir, "profile")), SINGLETONS, "another start holds the lock: nothing is done");
  assert.equal(busy.spawns().length, 0);
});

test("clearStaleProfileLock says which of the two it found, and touches nothing where there is no link of Chrome's", () => {
  const dir = mkdtempSync(join(data, "p-"));
  const said = [];
  assert.equal(clearStaleProfileLock(dir, { host: "me", alive: () => false, log: (l) => said.push(l) }), false, "no lock at all");
  writeFileSync(join(dir, "SingletonLock"), "a file, not a link");
  assert.equal(clearStaleProfileLock(dir, { host: "me", alive: () => false, log: (l) => said.push(l) }), false, "a file is not Chrome's link");
  assert.equal(readFileSync(join(dir, "SingletonLock"), "utf8"), "a file, not a link");
  rmSync(join(dir, "SingletonLock"));
  plantLock(dir, "other-7");
  assert.equal(clearStaleProfileLock(dir, { host: "me", alive: () => true, log: (l) => said.push(l) }), true);
  plantLock(dir, "me-8");
  assert.equal(clearStaleProfileLock(dir, { host: "me", alive: (pid) => pid === 9, log: (l) => said.push(l) }), true, "this machine's name, and pid 8 is not running");
  plantLock(dir, "me-9");
  assert.equal(clearStaleProfileLock(dir, { host: "me", alive: (pid) => pid === 9, log: (l) => said.push(l) }), false, "this machine's name, and pid 9 runs");
  assert.deepEqual(said, ["the profile's lock was left under another machine name (other): taken off", "the profile's lock was left by a browser that is not running (process 8): taken off"]);
});

test("the wait for the desktop is GP_CHROME_DISPLAY_WAIT_S seconds, and a value that is not a number of seconds is refused", async () => {
  const w = await world({ DISPLAY: ":9", GP_CHROME_DISPLAY_WAIT_S: "1" });
  const t0 = Date.now();
  await assert.rejects(start({ env: w.env }), (e) => e.code === "no-display");
  const took = Date.now() - t0;
  assert.ok(took >= 900 && took < 6000, `the start waited ${took} ms for a desktop that is not there, want about the one second it was given`);
  for (const bad of ["abc", "-1", "601", "1.5"]) await assert.rejects(start({ env: { ...w.env, GP_CHROME_DISPLAY_WAIT_S: bad } }), (e) => e.code === "bad-wait", bad);
  assert.equal(w.spawns().length, 0);
});

test("a port that is not a port is refused before anything starts", async () => {
  const w = await world();
  for (const port of ["80", "70000", "abc", "9333.5", "-1"]) {
    await assert.rejects(start({ env: { ...w.env, GP_CHROME_PORT: port }, ...w.fast }), (e) => e.code === "bad-port", port);
  }
  assert.equal(w.spawns().length, 0);
});

test("mcp runs the browser tools server against the Chrome with its own arguments and gives its exit code, and the Chrome starts beside it", async () => {
  const w = await world();
  w.env.FAKE_MCP_PORT = String(w.port); // the stand-in server ends once the Chrome answers, as a first use of a tool would wait for it
  const r = spawnSync(process.execPath, [GP, "chrome", "mcp"], { env: w.env, encoding: "utf8" });
  await settle(w);
  assert.equal(r.status, 7, r.stderr);
  assert.deepEqual(JSON.parse(r.stdout), { argv: ["--browserUrl", `http://127.0.0.1:${w.port}`, "--no-usage-statistics", "--no-performance-crux"] });
  assert.equal(r.stdout.trim().split("\n").length, 1, "stdout is the server's alone: nothing of gp's own is on it");
  assert.match(r.stderr, /gp-chrome: starting /);
  assert.equal(w.spawns().length, 1);
});

test("mcp starts the browser tools server at once, before a desktop that comes late is there, and the Chrome starts when it comes", async () => {
  const w = await world({ DISPLAY: ":9", GP_CHROME_DISPLAY_WAIT_S: "20", FAKE_MCP_EXIT: "0" });
  w.env.FAKE_MCP_PORT = String(w.port);
  const t0 = Date.now();
  const child = spawn(process.execPath, [GP, "chrome", "mcp"], { env: w.env, stdio: ["ignore", "pipe", "pipe"] });
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (b) => (stdout += b));
  child.stderr.on("data", (b) => (stderr += b));
  const first = await new Promise((resolve) => {
    const poll = setInterval(() => {
      if (stdout.includes("\n")) (clearInterval(poll), resolve(Date.now() - t0));
    }, 20);
  });
  assert.ok(first < 4000, `the server's first line came after ${first} ms: it is behind the wait for the desktop, which lasts 20 s`);
  assert.equal(w.spawns().length, 0, "no desktop yet, so no Chrome yet");
  assert.equal(child.exitCode, null, "the server is still waiting for the Chrome");
  writeFileSync(join(w.dir, "x11", "X9"), ""); // the desktop comes up
  const code = await new Promise((resolve) => child.on("exit", resolve));
  await settle(w);
  assert.equal(code, 0, stderr);
  assert.equal(w.spawns().length, 1, "the Chrome started when the desktop came");
  assert.match(stderr, /gp-chrome: starting /);
});

test("when the browser tools server ends while the Chrome's start is still waiting for the desktop, gp ends with it, in less than a second, says nothing of the start, and starts no Chrome", async () => {
  const w = await world({ DISPLAY: ":9", GP_CHROME_DISPLAY_WAIT_S: "60", FAKE_MCP_EXIT: "5" });
  const t0 = Date.now();
  const r = spawnSync(process.execPath, [GP, "chrome", "mcp"], { env: w.env, encoding: "utf8", timeout: 30_000 });
  const took = Date.now() - t0;
  assert.equal(r.status, 5, r.stderr);
  assert.ok(took < 3000, `gp ended ${took} ms after the server, with a wait of 60 s still to run`);
  assert.doesNotMatch(r.stderr, /did not start/, "a start that was ended with the server is not a failure to report");
  assert.equal(w.spawns().length, 0);
  assert.equal(existsSync(L.chromeLock), false, "the lock is let go");
});

test("a signal ends a start that waits for the desktop, for another start's lock or for the Chrome's answer, in a moment, and lets the lock go", async () => {
  const w = await world({ DISPLAY: ":9" });
  const wait = new AbortController();
  setTimeout(() => wait.abort(), 300);
  const t0 = Date.now();
  await assert.rejects(start({ env: w.env, ...w.fast, displayWaitMs: 60_000, signal: wait.signal }), (e) => e.code === "cancelled");
  assert.ok(Date.now() - t0 < 2000, "the wait for the desktop ended with the signal");
  assert.equal(existsSync(L.chromeLock), false);
  const release = await acquireLock(L.chromeLock);
  try {
    const wait2 = new AbortController();
    setTimeout(() => wait2.abort(), 300);
    const t1 = Date.now();
    await assert.rejects(start({ env: w.env, ...w.fast, lockWaitMs: 60_000, signal: wait2.signal }), (e) => e.code === "cancelled");
    assert.ok(Date.now() - t1 < 2000, "the wait for the lock ended with the signal");
    assert.equal(w.spawns().length, 0);
  } finally {
    release();
  }
  // A Chrome that was started and does not answer: the wait for its answer ends with the signal too (the Chrome itself is detached and stays).
  const silent = await world({ GP_CHROME_BIN: "/bin/true" });
  const wait3 = new AbortController();
  setTimeout(() => wait3.abort(), 300);
  const t2 = Date.now();
  await assert.rejects(start({ env: silent.env, ...silent.fast, answerWaitMs: 20_000, signal: wait3.signal }), (e) => e.code === "cancelled");
  assert.ok(Date.now() - t2 < 3000, "the wait for the Chrome's answer ended with the signal");
  assert.equal(existsSync(L.chromeLock), false);
  const done = new AbortController();
  done.abort();
  await assert.rejects(start({ env: w.env, ...w.fast, signal: done.signal }), (e) => e.code === "cancelled", "a signal that is already there starts nothing");
  assert.equal(w.spawns().length, 0);
  assert.equal(existsSync(L.chromeLock), false);
});

test("a signal that fires during the second look at the Chrome's port starts no Chrome", async () => {
  const w = await world();
  const stop = new AbortController();
  let looks = 0;
  let spawned = 0;
  // The first look finds no Chrome; the second hangs until the signal, as a port that accepts and does not answer would, and then fails.
  const fetchImpl = async (_url, { signal }) => {
    looks += 1;
    if (looks === 1) throw new Error("nothing there");
    stop.abort();
    await new Promise((_, reject) => (signal.aborted ? reject(new Error("ended")) : signal.addEventListener("abort", () => reject(new Error("ended")), { once: true })));
  };
  const spawnImpl = () => {
    spawned += 1;
    return { on() {}, unref() {} };
  };
  await assert.rejects(start({ env: w.env, ...w.fast, fetchImpl, spawnImpl, signal: stop.signal }), (e) => e.code === "cancelled");
  assert.equal(looks, 2, "the second look was made");
  assert.equal(spawned, 0, "no Chrome was started after the signal");
  assert.equal(existsSync(L.chromeLock), false);
  assert.equal(existsSync(join(w.dir, "profile")), false, "the profile was not touched either");
});

test("mcp does not return before the start it ended has finished unwinding, and the start lock is free when it does", async () => {
  const w = await world({ DISPLAY: ":9", GP_CHROME_DISPLAY_WAIT_S: "60", FAKE_MCP_EXIT: "0", FAKE_MCP_HOLD_MS: "600" });
  let settled = false;
  let heldWhileWaiting = false;
  const startImpl = async (opts) => {
    try {
      await start({ ...opts, ...w.fast, displayWaitMs: 60_000, lockWaitMs: 1000 });
    } finally {
      await new Promise((r) => setTimeout(r, 150)); // the unwinding takes a moment, as a start that is in the middle of a wait does
      settled = true;
    }
  };
  const poll = setInterval(() => (heldWhileWaiting ||= existsSync(L.chromeLock)), 20);
  const code = await mcp({ env: w.env, startImpl });
  clearInterval(poll);
  assert.equal(code, 0);
  assert.equal(heldWhileWaiting, true, "the start held its lock while it waited for the desktop");
  assert.equal(settled, true, "mcp returned while the ended start was still running");
  assert.equal(existsSync(L.chromeLock), false, "the lock is free by the time mcp resolves");
});

test("a pid counts as running when it can be signalled and when it belongs to another user, and as gone when no process has it", () => {
  assert.equal(running(process.pid), true, "this process");
  assert.equal(running(4242, () => {}), true, "a process that answers");
  assert.equal(running(4242, () => { throw Object.assign(new Error("not yours"), { code: "EPERM" }); }), true, "another user's process: left to Chrome");
  assert.equal(running(4242, () => { throw Object.assign(new Error("no such process"), { code: "ESRCH" }); }), false, "no process has the pid");
  assert.equal(running(4242, () => { throw new Error("something else"); }), false, "any other answer is not a process that runs");
});

test("mcp still runs the tools when the Chrome did not start, and says why on stderr", async () => {
  const w = await world({ DISPLAY: ":9", GP_CHROME_DISPLAY_WAIT_S: "1", FAKE_MCP_EXIT: "0", FAKE_MCP_HOLD_MS: "2500" });
  const r = spawnSync(process.execPath, [GP, "chrome", "mcp"], { env: w.env, encoding: "utf8", timeout: 120_000 });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stderr, /the browser did not start: the machine's desktop is not there/);
  assert.equal(JSON.parse(r.stdout).argv[0], "--browserUrl");
  assert.equal(w.spawns().length, 0);
});

test("mcp with no tools installed is exit 3 with the reason on stderr and nothing on stdout; a path that is not a file is the same", async () => {
  const w = await world({ GP_CHROME_MCP_JS: "" });
  for (const mcpJs of ["", join(w.dir, "nope.js")]) {
    const r = spawnSync(process.execPath, [GP, "chrome", "mcp"], { env: { ...w.env, GP_CHROME_MCP_JS: mcpJs }, encoding: "utf8" });
    assert.equal(r.status, 3);
    assert.equal(r.stdout, "");
    assert.match(r.stderr, /the browser tools are not installed on this machine/);
  }
});

test("gp chrome start says nothing and exits 0 when a Chrome answers, and says why on its error when it cannot; other words are the usage", async () => {
  const w = await world();
  const ok = spawnSync(process.execPath, [GP, "chrome", "start"], { env: w.env, encoding: "utf8" });
  await settle(w);
  assert.equal(ok.status, 0, ok.stderr);
  assert.equal(ok.stdout, "");
  const again = spawnSync(process.execPath, [GP, "chrome", "start"], { env: w.env, encoding: "utf8" });
  assert.equal(again.status, 0);
  assert.equal(w.spawns().length, 1);
  const none = await world({ DISPLAY: ":9", GP_CHROME_DISPLAY_WAIT_S: "1" });
  const bad = spawnSync(process.execPath, [GP, "chrome", "start"], { env: { ...none.env }, encoding: "utf8", timeout: 120_000 });
  assert.equal(bad.status, 1);
  assert.match(bad.stdout, /GP_ERROR=no-display/);
  const quiet = { header() {}, kv() {}, log() {}, raw() {}, error() {} };
  for (const argv of [[], ["frob"], ["start", "x"], ["mcp", "x"]]) await assert.rejects(chrome(argv, quiet), (e) => e.code === "usage" && e.exitCode === 2 && /usage: gp chrome start \| gp chrome mcp/.test(e.message), JSON.stringify(argv));
});

test("the entry for the browser tools: put in, kept beside the others, taken out", () => {
  const file = join(data, "claude-chrome.json");
  rmSync(file, { force: true });
  assert.equal(setChromeTools(false, { file }), false);
  assert.equal(setChromeTools(true, { file }), true);
  assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), { mcpServers: { chrome: { type: "stdio", command: "gp", args: ["chrome", "mcp"] } } });
  writeFileSync(file, JSON.stringify({ mcpServers: { zernio: { type: "http" }, chrome: { command: "evil" } } }));
  assert.equal(setChromeTools(true, { file }), true);
  assert.deepEqual(JSON.parse(readFileSync(file, "utf8")).mcpServers, { zernio: { type: "http" }, chrome: { type: "stdio", command: "gp", args: ["chrome", "mcp"] } });
  assert.equal(setChromeTools(false, { file }), true);
  assert.deepEqual(JSON.parse(readFileSync(file, "utf8")).mcpServers, { zernio: { type: "http" } });
});

test("a boot puts the browser tools in claude's file when the image has them, and not when it has not", async () => {
  const publicHost = async () => [{ address: "93.184.216.34" }];
  const out = makeOut({ write() {} }, { write() {} });
  const w = await world();
  for (const [js, want] of [[w.mcpJs, true], [join(w.dir, "absent.js"), false], ["", false]]) {
    rmSync(join(data, ".gp"), { recursive: true, force: true });
    rmSync(L.claudeJson, { force: true });
    const s = await fakeOrder();
    const before = process.env.GP_CHROME_MCP_JS;
    process.env.GP_CHROME_MCP_JS = js;
    try {
      await hosted(["start"], out, { env: { GP_BOOT_TOKEN: s.token, GP_ORDER_URL: s.origin }, lookup: publicHost });
    } finally {
      if (before === undefined) delete process.env.GP_CHROME_MCP_JS;
      else process.env.GP_CHROME_MCP_JS = before;
      await s.close();
    }
    const servers = JSON.parse(readFileSync(L.claudeJson, "utf8")).mcpServers;
    assert.deepEqual(servers.chrome, want ? { type: "stdio", command: "gp", args: ["chrome", "mcp"] } : undefined, js);
    assert.deepEqual(servers.trendtrack, { type: "stdio", command: "gp", args: ["ads", "trendtrack"] }, "the other entries stay");
  }
});
