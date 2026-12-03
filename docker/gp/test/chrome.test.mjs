// gp chrome (chrome.mjs): the agent's one shared Chrome on the machine's desktop, and the browser tools for its claude. A stand-in for Chrome (a script that answers on the debugging port and writes down
// how it was started) and for the desktop (a socket file) run for real, as processes; the browser tools server is a script that writes down its arguments. No Chrome, no X and no claude.
import { test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync, existsSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { fakeOrder } from "./fake-order.mjs";

const data = mkdtempSync(join(tmpdir(), "gp-chrome-"));
process.env.GP_DATA = data;
const { L } = await import("../layout.mjs");
const { start, mcp, chrome, up } = await import("../chrome.mjs");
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

// A stand-in for Chrome: writes its arguments and its DISPLAY on a line of `log`, then answers /json/version on the port it was given.
const FAKE_CHROME = `#!${process.execPath}
const { appendFileSync } = require("node:fs");
const { createServer } = require("node:http");
const port = Number(process.argv.find((a) => a.startsWith("--remote-debugging-port="))?.split("=")[1]);
appendFileSync(process.env.FAKE_LOG, JSON.stringify({ pid: process.pid, argv: process.argv.slice(2), display: process.env.DISPLAY }) + "\\n");
createServer((req, res) => (req.url === "/json/version" ? res.end('{"Browser":"fake"}') : (res.statusCode = 404, res.end()))).listen(port, "127.0.0.1");
`;
const FAKE_MCP = `process.stdout.write(JSON.stringify({ argv: process.argv.slice(2) }) + "\\n"); process.exit(Number(process.env.FAKE_MCP_EXIT ?? 7));\n`;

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

test("mcp starts the Chrome, then runs the browser tools server against it with its own arguments, and gives its exit code", async () => {
  const w = await world();
  const r = spawnSync(process.execPath, [GP, "chrome", "mcp"], { env: w.env, encoding: "utf8" });
  await settle(w);
  assert.equal(r.status, 7, r.stderr);
  assert.deepEqual(JSON.parse(r.stdout), { argv: ["--browserUrl", `http://127.0.0.1:${w.port}`, "--no-usage-statistics", "--no-performance-crux"] });
  assert.equal(r.stdout.trim().split("\n").length, 1, "stdout is the server's alone: nothing of gp's own is on it");
  assert.match(r.stderr, /gp-chrome: starting /);
  assert.equal(w.spawns().length, 1);
});

test("mcp still runs the tools when the Chrome did not start, and says why on stderr", async () => {
  const w = await world({ DISPLAY: ":9", GP_CHROME_DISPLAY_WAIT_S: "1", FAKE_MCP_EXIT: "0" });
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
