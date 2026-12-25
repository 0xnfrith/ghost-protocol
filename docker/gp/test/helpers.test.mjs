// The agent's own helpers, as docker/entrypoint.sh starts them. When memory runs out the kernel ends one process and only that one, so each helper that is killed must come back by itself, with the agent left running.
// The real entrypoint runs here, in a folder of its own: its paths are put there, its waits are cut short, and gp, claude and node are stand-ins that log who they are and stay up.
import test from "node:test";
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { spawn } from "node:child_process";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

// The checkout's docker/entrypoint.sh; in the image, the file it was installed as (docker/Dockerfile: /usr/local/bin/gp-entrypoint).
const source = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "entrypoint.sh");
const ENTRYPOINT = existsSync(source) ? source : "/usr/local/bin/gp-entrypoint";
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(what, f, ms = 15_000) {
  for (const end = Date.now() + ms; Date.now() < end; await wait(40)) {
    const v = f();
    if (v) return v;
  }
  throw new Error(`not in time: ${what}`);
}
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };

function box({ hosted = true, before = false, bootFile = false } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "entrypoint-"));
  const p = (...x) => join(dir, ...x);
  for (const d of ["bin", "gp", "data", "root/install/service"]) mkdirSync(p(d), { recursive: true });
  const put = (path, text) => { writeFileSync(path, text); chmodSync(path, 0o755); };
  // stays up: what a helper is until it is killed. ends: a call that does its work and returns.
  put(p("bin", "gp"), `#!/bin/bash
echo "$$ $*" >>"${p("log")}"
case "$*" in
  "update watch" | "stop watch" | "guard watch" | "brand watch" | "claude signin-buzz" | "hosted gifs") exec sleep 600 ;;
  has-agent) [ -e "${p("agent-made")}" ]; exit ;;
  "profile publish --retry") [ -e "${p("published")}" ] && exit "$(cat "${p("published")}")"; exec sleep 600 ;;
esac
exit 0
`);
  put(p("bin", "claude"), "#!/bin/bash\nexit 0\n");
  put(p("bin", "node"), "#!/bin/bash\necho ok\n");
  put(p("bin", "tmux"), "#!/bin/bash\nexit 0\n");
  put(p("root", "install/service/start"), `#!/bin/bash\necho "$$ agent" >>"${p("log")}"\nexec sleep 600\n`);
  if (hosted) writeFileSync(p("gp", "hosted.json"), "{}");
  if (before) writeFileSync(p("gp", "plugin-ready"), "an earlier start\n");
  const text = readFileSync(ENTRYPOINT, "utf8")
    .replace("GPDIR=/data/.gp", `GPDIR=${p("gp")}`)
    .replace("ROOT=/data/work", `ROOT=${p("data")}`)
    .replace('if [ "$(id -u)" = 0 ]', "if false")
    .replaceAll("/data/.claude", p("data", ".claude"))
    .replaceAll("/data/.config", p("data", ".config"))
    .replace(/sleep [35]\b/g, "sleep 0.1");
  put(p("entrypoint.sh"), text);
  const child = spawn("bash", [p("entrypoint.sh"), "agent"], { env: { PATH: `${p("bin")}:/usr/bin:/bin`, HOME: p("data"), GP_ROOT: p("root"), ...(bootFile ? { GP_BOOT_FILE: p("boot.env") } : {}) }, stdio: "ignore", detached: true });
  const pids = (what) => (existsSync(p("log")) ? readFileSync(p("log"), "utf8").split("\n") : []).filter((l) => l.replace(/^\d+ /, "") === what).map((l) => Number(l.split(" ")[0]));
  const end = async () => {
    const over = new Promise((r) => child.once("exit", r));
    try { process.kill(-child.pid, "SIGKILL"); } catch {}
    await over;
    rmSync(dir, { recursive: true, force: true });
  };
  return { p, pids, child, end, signIn: () => writeFileSync(p("gp", "claude-token"), "x") };
}
/** Kills the newest process of a helper, as the kernel does, and waits for another. */
async function comesBack(b, what) {
  const had = await until(`${what} is up`, () => b.pids(what).at(-1));
  process.kill(had, "SIGKILL");
  const next = await until(`${what} comes back`, () => (b.pids(what).at(-1) !== had ? b.pids(what).at(-1) : 0));
  assert.ok(alive(next), `${what} is up again`);
}

test("each helper of a hosted agent that is killed comes back, and the agent keeps its process", async () => {
  const b = box();
  try {
    // the one that asks the owner to sign in is up only until the agent is signed in
    await comesBack(b, "claude signin-buzz");
    b.signIn();
    const agent = await until("the agent is up", () => b.pids("agent").at(-1), 40_000);
    for (const what of ["update watch", "stop watch", "guard watch", "brand watch", "profile publish --retry", "hosted gifs"]) await comesBack(b, what);
    assert.deepEqual(b.pids("agent"), [agent]);
    assert.ok(alive(agent));
  } finally {
    await b.end();
  }
});

test("a hosted agent whose sign-in ends waits for a new one and goes on with it, and one that is told to stop while it waits stops, with the helper that asks", async () => {
  const b = box();
  const signOut = async () => {
    const [agent, asked] = [b.pids("agent").at(-1), b.pids("claude signin-buzz").length];
    rmSync(b.p("gp", "claude-token"));
    // The stand-in for tmux ends nothing: this is what its kill-server does.
    process.kill(agent, "SIGTERM");
    await until("the agent asks for a sign-in", () => b.pids("claude signin-buzz").length > asked);
    return agent;
  };
  try {
    b.signIn();
    await until("the agent is up", () => b.pids("agent").at(-1), 40_000);
    assert.ok(existsSync(b.p("gp", "signed-in")), "it is kept that the agent was signed in");
    const agent = await signOut();
    assert.match(readFileSync(b.p("gp", "agent-state"), "utf8"), /^needs-claude /);
    const asks = b.pids("claude signin-buzz").at(-1);
    // The helper says that it is done, and ends.
    b.signIn();
    await wait(300);
    process.kill(asks, "SIGTERM");
    await until("the agent is up again", () => b.pids("agent").at(-1) !== agent, 40_000);
    await signOut();
    const over = new Promise((r) => b.child.once("exit", (code) => r(code)));
    b.child.kill("SIGTERM");
    assert.equal(await Promise.race([over, wait(10_000)]), 0, "it stops in time");
    await until("the helper is gone", () => !alive(b.pids("claude signin-buzz").at(-1)));
    assert.match(readFileSync(b.p("gp", "agent-state"), "utf8"), /^stopped /);
  } finally {
    if (b.child.exitCode === null) await b.end();
    else {
      try { process.kill(-b.child.pid, "SIGKILL"); } catch {} // the stand-ins that a container's end takes with it
      rmSync(b.p(), { recursive: true, force: true });
    }
  }
});

test("on a volume that has started before, the helpers begin once claude is launched; the pulse and the owner's stop and allow do not wait", async () => {
  const b = box({ before: true });
  const helpers = ["update watch", "brand watch", "profile publish --retry", "hosted gifs"];
  try {
    b.signIn();
    await until("the agent is up", () => b.pids("agent").at(-1), 40_000);
    for (const h of ["hosted pulse", "stop watch", "guard watch"]) await until(h, () => b.pids(h).at(-1));
    await wait(1000);
    assert.deepEqual(helpers.filter((h) => b.pids(h).length), [], "none while the start is under way");
    // what install/service/start does when it has launched claude
    rmSync(b.p("gp", "start-unfinished"));
    for (const h of helpers) await until(h, () => b.pids(h).at(-1));
  } finally {
    await b.end();
  }
});

test("an agent of one's own: the update watch and the profile come back too, and a profile that ended by itself, well or not, is not published again", async () => {
  for (const code of [0, 2]) {
    const b = box({ hosted: false });
    try {
      b.signIn();
      const agent = await until("the agent is up", () => b.pids("agent").at(-1));
      await comesBack(b, "update watch");
      await comesBack(b, "profile publish --retry");
      writeFileSync(b.p("published"), String(code));
      process.kill(b.pids("profile publish --retry").at(-1), "SIGKILL");
      const n = b.pids("profile publish --retry").length;
      await until("the last publish", () => b.pids("profile publish --retry").length > n);
      await wait(600);
      assert.equal(b.pids("profile publish --retry").length, n + 1);
      assert.deepEqual(b.pids("agent"), [agent]);
    } finally {
      await b.end();
    }
  }
});

test("a start with a boot file waits while there is no agent, no earlier boot and nothing in the file, and it asks the agent's signer, never the key file", async () => {
  for (const [what, ends] of [
    ["the file has its values", (b) => writeFileSync(b.p("boot.env"), "x")],
    ["the signer says there is an agent", (b) => writeFileSync(b.p("agent-made"), "")],
    ["the volume has booted", (b) => writeFileSync(b.p("gp", "hosted.json"), "{}")],
  ]) {
    const b = box({ hosted: false, bootFile: true });
    try {
      await until("the wait", () => b.pids("has-agent").length >= 2);
      writeFileSync(b.p("gp", "agent.key"), "not looked at");
      const asked = b.pids("has-agent").length;
      await until("the wait goes on", () => b.pids("has-agent").length >= asked + 2);
      assert.equal(b.pids("hosted start").length, 0, "no start yet");
      ends(b);
      await until(`the start, once ${what}`, () => b.pids("hosted start").length === 1);
    } finally {
      await b.end();
    }
  }
  const ready = box({ hosted: true, bootFile: true });
  try {
    await until("the start", () => ready.pids("hosted start").length === 1);
    assert.equal(ready.pids("has-agent").length, 0, "a volume that has booted asks nothing");
  } finally {
    await ready.end();
  }
});
