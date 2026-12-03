// gp chrome: the agent's one shared Chrome, and its browser tools. The agent's claude drives a real Chrome on the machine's own desktop (the window its owner can watch, and sign in to a site in once), through
// a browser tools server (chrome-devtools-mcp) that attaches to it. One Chrome serves every conversation: its profile, in the data volume, keeps the owner's sign-ins, and a second Chrome on the same profile
// would fail on Chrome's own profile lock.
//
//   gp chrome start   starts the Chrome if it is not answering (safe to run at any time, from any conversation), and says nothing when it is
//   gp chrome mcp     runs the browser tools server against it over stdio, at once, and starts the Chrome beside it; this is the `chrome` entry of the user-level MCP servers (mcpentry.mjs `setChromeTools`)
//
// The settings are environment variables, which the image gives and a test can point elsewhere: DISPLAY and XAUTHORITY (the desktop it draws on; the container is given the machine's own, which `rp-run` copies in),
// GP_CHROME_BIN (the Chrome), GP_CHROME_MCP_JS (the server's script: no entry and no `mcp` without it), GP_CHROME_PORT (9333, on this container's loopback alone), GP_CHROME_PROFILE (the profile's folder), GP_CHROME_DISPLAY_WAIT_S (how long a start waits for the desktop, 90).
// Chrome runs with its own sandbox, never `--no-sandbox`: it holds the owner's sign-ins, and the container is given the seccomp profile that sandbox needs. A Chrome the agent left open is not work: the order service
// stops a machine that has been quiet, and a browser must not hold it awake (the image's busy programs do not name it).
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readlinkSync, rmSync } from "node:fs";
import { hostname as thisHost } from "node:os";
import { join } from "node:path";
import { GpError } from "./out.mjs";
import { L } from "./layout.mjs";
import { adapter } from "./paths.mjs";

const pause = (ms) => new Promise((r) => setTimeout(r, ms));
const cancelled = () => new GpError("cancelled", "the command that asked for the browser has ended");
const USAGE = "usage: gp chrome start | gp chrome mcp";

/** A wait in seconds from the environment (0 to 600), as milliseconds; the default when it is not set. */
function waitMs(value, seconds) {
  const n = value === undefined || value === "" ? seconds : Number(value);
  if (!Number.isInteger(n) || n < 0 || n > 600) throw new GpError("bad-wait", "GP_CHROME_DISPLAY_WAIT_S is not a number of seconds from 0 to 600");
  return n * 1000;
}

function settings(env = process.env) {
  const port = Number(env.GP_CHROME_PORT ?? 9333);
  if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new GpError("bad-port", "GP_CHROME_PORT is not a port from 1024 to 65535");
  return {
    port,
    bin: env.GP_CHROME_BIN || "/usr/bin/google-chrome-stable",
    mcp: env.GP_CHROME_MCP_JS || "",
    profile: env.GP_CHROME_PROFILE || L.chromeProfile,
    display: env.DISPLAY || ":0",
    socketDir: env.GP_X11_DIR || "/tmp/.X11-unix",
    displayWaitMs: waitMs(env.GP_CHROME_DISPLAY_WAIT_S, 90),
    env,
  };
}

/** Whether a Chrome answers on the port: its own `/json/version`. */
export async function up(port, fetchImpl = fetch, signal) {
  try {
    const r = await fetchImpl(`http://127.0.0.1:${port}/json/version`, { signal: signal ? AbortSignal.any([AbortSignal.timeout(2000), signal]) : AbortSignal.timeout(2000) });
    return r.ok;
  } catch {
    return false;
  }
}

/** The desktop's socket for a display such as `:0` or `:1.0`, or null for a display that is not a local one. */
const socketOf = (display, dir) => {
  const m = /^:(\d+)(?:\.\d+)?$/.exec(display);
  return m ? `${dir}/X${m[1]}` : null;
};

/** Whether a process with this pid runs here. A process of another user answers EPERM and counts as running: the lock of a pid that is not this container's is left to Chrome. */
export const running = (pid, kill = (p, sig) => process.kill(p, sig)) => {
  try {
    kill(pid, 0);
    return true;
  } catch (err) {
    return err.code === "EPERM";
  }
};

/**
 * Chrome lets one browser at a time have a profile by a link in the profile's folder, `SingletonLock`, to `<machine name>-<pid>` of the browser that holds it, with a socket and a cookie beside it. A browser that
 * ended with its machine leaves them behind, and one that finds the link of another machine name refuses the profile ("in use by another computer"), which a machine that wakes under another name meets on its
 * first start. A link whose machine name is not this one's, or whose process is not running, is no one's: the caller holds the start lock and no Chrome of this machine answers. A link of this machine whose
 * process runs is left to Chrome, which tells its own browser from another program that took the pid. Returns whether it took them away.
 */
export function clearStaleProfileLock(profile, { host = thisHost(), alive = running, log = () => {} } = {}) {
  let target;
  try {
    target = readlinkSync(join(profile, "SingletonLock"));
  } catch {
    return false; // none, or not the link Chrome makes
  }
  const m = /^(.+)-(\d+)$/.exec(target);
  if (!m) return false;
  if (m[1] === host && alive(Number(m[2]))) return false;
  for (const f of ["SingletonLock", "SingletonSocket", "SingletonCookie"]) rmSync(join(profile, f), { force: true });
  log(m[1] === host ? `the profile's lock was left by a browser that is not running (process ${m[2]}): taken off` : `the profile's lock was left under another machine name (${m[1]}): taken off`);
  return true;
}

/**
 * Starts the Chrome unless one answers. One start at a time (the lock): the second finds the first's Chrome up. On a box that was resumed the desktop comes up a few seconds after the services, so it waits
 * for the desktop's socket, and then for the Chrome to answer. Resolves when a Chrome answers, or throws a GpError that says why in one line. A signal ends the waiting (a Chrome already started stays: it is
 * detached), and the error is `cancelled`.
 */
export async function start({ env = process.env, spawnImpl = spawn, fetchImpl = fetch, displayWaitMs, answerWaitMs = 30_000, lockWaitMs = 60_000, signal, log = () => {} } = {}) {
  const s = settings(env);
  const displayWait = displayWaitMs ?? s.displayWaitMs;
  if (await up(s.port, fetchImpl, signal)) return;
  const { acquireLock } = await import(adapter("src/lock.mjs"));
  const release = await acquireLock(L.chromeLock, { waitMs: lockWaitMs, signal });
  if (signal?.aborted) {
    release?.();
    throw cancelled();
  }
  if (!release) throw new GpError("chrome-busy", "another start of the browser is still running");
  try {
    if (await up(s.port, fetchImpl, signal)) return;
    const socket = socketOf(s.display, s.socketDir);
    if (socket === null) throw new GpError("no-display", `DISPLAY is ${JSON.stringify(s.display)}, which is not a desktop on this machine`);
    for (let waited = 0; !existsSync(socket); waited += 500) {
      if (signal?.aborted) throw cancelled();
      if (waited >= displayWait) throw new GpError("no-display", "the machine's desktop is not there");
      await pause(500);
    }
    // The signal may have fired while a look or a wait above was going on: no Chrome is started for a command that has ended.
    if (signal?.aborted) throw cancelled();
    mkdirSync(s.profile, { recursive: true, mode: 0o700 });
    clearStaleProfileLock(s.profile, { log });
    log(`starting ${s.bin} on ${s.display}`);
    // Chrome ignores the debugging port on its default profile folder, so the profile is always named. It is started on its own, so that it outlives this command and every conversation.
    const child = spawnImpl(s.bin, [`--user-data-dir=${s.profile}`, `--remote-debugging-port=${s.port}`, "--no-first-run", "--no-default-browser-check", "about:blank"], {
      detached: true,
      stdio: "ignore",
      env: { ...s.env, DISPLAY: s.display },
    });
    child.on("error", () => {});
    child.unref();
    for (let waited = 0; waited < answerWaitMs; waited += 500) {
      if (await up(s.port, fetchImpl, signal)) return;
      if (signal?.aborted) throw cancelled();
      await pause(500);
    }
    throw new GpError("chrome-not-answering", `the browser did not answer on port ${s.port}`);
  } finally {
    release();
  }
}

/**
 * Runs the browser tools server against the Chrome, over this process's stdio, and resolves with its exit code. The server is started first and at once, and the Chrome starts beside it: Claude Code waits a
 * limited time (30 seconds unless MCP_TIMEOUT says more) for a stdio server's first answer and never asks it again, so a server that answered only after the Chrome had started (a desktop that is up late takes
 * up to 90 seconds, and the Chrome 30 more) would be given up on for the whole conversation. The server attaches to the Chrome at the first use of a tool, and again at each next use, so the Chrome can come up
 * after it. A Chrome that did not start is no reason to leave the agent without the tools: they then say the browser is not reachable, and it can run `gp chrome start`. When the server ends, a start that is still
 * waiting is ended with it.
 */
export async function mcp({ env = process.env, spawnImpl = spawn, startImpl = start, log = () => {} } = {}) {
  const s = settings(env);
  if (!s.mcp || !existsSync(s.mcp)) throw new GpError("no-browser-tools", "the browser tools are not installed on this machine", 3);
  const child = spawnImpl(process.execPath, [s.mcp, "--browserUrl", `http://127.0.0.1:${s.port}`, "--no-usage-statistics", "--no-performance-crux"], { stdio: "inherit", env });
  const ended = new AbortController();
  const starting = Promise.resolve()
    .then(() => startImpl({ env, log, signal: ended.signal }))
    .catch((err) => {
      if (!ended.signal.aborted) log(`the browser did not start: ${err.message}`);
    });
  for (const sig of ["SIGTERM", "SIGINT"]) process.on(sig, () => child.kill(sig));
  const code = await new Promise((resolve) => {
    child.on("error", () => resolve(1));
    child.on("exit", (code, signal) => resolve(code ?? (signal ? 1 : 0)));
  });
  ended.abort();
  await starting;
  return code;
}

export async function chrome(argv, out, deps = {}) {
  const [sub, ...rest] = argv;
  if (!["start", "mcp"].includes(sub) || rest.length) throw new GpError("usage", USAGE, 2);
  // stdout belongs to the browser tools server (JSON-RPC lines), so everything said here goes to stderr.
  const log = (line) => process.stderr.write(`gp-chrome: ${line}\n`);
  if (sub === "start") {
    try {
      await start({ log, ...deps });
    } catch (err) {
      if (err instanceof GpError) throw new GpError(err.code, err.message, 1);
      throw err;
    }
    return 0;
  }
  try {
    return await mcp({ log, ...deps });
  } catch (err) {
    if (!(err instanceof GpError)) throw err;
    log(err.message);
    return err.exitCode;
  }
}
