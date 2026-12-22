// A box whose image locks the model and effort (managed.mjs managedLock): gp claude model shows them and refuses a pick (claude.mjs), setup stages no owner's pick (setup.mjs) and the root
// helper places none (managed.mjs). On every other box today's behaviour holds: managedclient.test.mjs and workspace.test.mjs hold it, and the near-locks here take the same ways.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { join } from "node:path";

const data = mkdtempSync(join(tmpdir(), "gp-lock-"));
const etc = join(data, "etc-managed-settings.d");
process.env.GP_DATA = data;
process.env.GP_MANAGED_DIR = etc;
const { L } = await import("../layout.mjs");
const M = await import("../managed.mjs");
const { setup, migrateOwnerChoice } = await import("../setup.mjs");
const { model } = await import("../claude.mjs");
const { readJson } = await import("../files.mjs");
const GP = fileURLToPath(new URL("../gp.mjs", import.meta.url));
const OWNER = "ab".repeat(32);
const ENV = { GP_RELAY_KEY: "cd".repeat(32), BUZZ_RELAY_URL: "ws://127.0.0.1:9", BUZZ_ALLOWED_PUBKEYS: OWNER, GP_NAME: "Ada" };
const BASE = { ...ENV, GP_MANAGED_BASELINE: "1", GP_MANAGED_DIR: etc };
const LOCK = { ANTHROPIC_MODEL: "claude-made-up-1", CLAUDE_CODE_EFFORT_LEVEL: "high" };
const PICKS = [["claude-sonnet-5-5"], ["claude-sonnet-5-5", "--effort", "low"], ["--effort", "low"], ["default"], ["--effort", "default"], ["default", "--effort", "default"], ["opus"], [LOCK.ANTHROPIC_MODEL], ["--effort", "huge"]];

test.after(() => rmSync(data, { recursive: true, force: true }));
function empty() {
  for (const f of readdirSync(data)) rmSync(join(data, f), { recursive: true, force: true });
}
const dropIn = (obj, name = "30-image.json") => {
  mkdirSync(etc, { recursive: true });
  writeFileSync(join(etc, name), typeof obj === "string" ? obj : JSON.stringify(obj));
};
const writeClient = (text) => {
  mkdirSync(M.candidateDir(), { recursive: true });
  writeFileSync(M.clientCandidatePath(), text);
};
/** Every file under the data folder, with its bytes and its time: what "no file changes" is held to. */
function snapshot(dir = data, out = {}) {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isDirectory()) snapshot(p, out);
    else if (e.isFile()) out[p] = `${statSync(p).mtimeMs}:${readFileSync(p).toString("base64")}`;
  }
  return out;
}
function capture() {
  const c = { out: "", err: "" };
  c.o = { header: () => {}, kv: (k, v) => (c.out += `GP_${k}=${v}\n`), log: (l) => (c.err += l + "\n") };
  return c;
}
const noRestart = () => assert.fail("a restart was asked for");

test("a box is locked when the image's drop-ins set both variables, and by nothing less", () => {
  const lock = { model: LOCK.ANTHROPIC_MODEL, effort: LOCK.CLAUDE_CODE_EFFORT_LEVEL };
  const is = (want, files, why) => {
    empty();
    for (const [n, v] of Object.entries(files)) dropIn(v, n);
    assert.deepEqual(M.managedLock(), want, why);
  };
  is(null, {}, "no folder");
  is(lock, { "30-image.json": { env: LOCK } });
  is(lock, { "20-a.json": { env: { ANTHROPIC_MODEL: LOCK.ANTHROPIC_MODEL } }, "30-b.json": { env: { CLAUDE_CODE_EFFORT_LEVEL: "high" } } }, "one in each of two drop-ins");
  is({ ...lock, model: "claude-made-up-2" }, { "20-a.json": { env: LOCK }, "30-b.json": { env: { ANTHROPIC_MODEL: "claude-made-up-2" } } }, "the later drop-in wins");
  is(null, { "30-image.json": { env: { ANTHROPIC_MODEL: LOCK.ANTHROPIC_MODEL } } }, "the model alone");
  is(null, { "30-image.json": { env: { CLAUDE_CODE_EFFORT_LEVEL: "high" } } }, "the effort alone");
  is(null, { "30-image.json": { env: { ...LOCK, CLAUDE_CODE_EFFORT_LEVEL: "" } } }, "an empty value is no value");
  is(null, { "20-a.json": { env: LOCK }, "30-b.json": { env: { ANTHROPIC_MODEL: "" } } }, "a later drop-in unsets it");
  is(null, { "30-image.json": { env: { ANTHROPIC_MODEL: 5, CLAUDE_CODE_EFFORT_LEVEL: null } } }, "not text");
  is(null, { "30-image.json": { availableModels: ["claude-made-up-1"], model: "claude-made-up-1", effortLevel: "high" } }, "one allowed model is no lock");
  is(null, { "30-image.json": "{", "31-list.json": [], "32-env.json": { env: "x" }, ".40-hidden.json": { env: LOCK }, "50-image.json.bak": { env: LOCK } }, "what Claude Code does not read");
  is(null, { [M.NAME]: { env: LOCK }, [M.CLIENT]: { env: LOCK } }, "the two drop-ins the agent asks for are not the image's");
  // the environment of the command itself is no lock: a person may have either variable set
  empty();
  assert.equal(M.managedLock({ ...LOCK, GP_MANAGED_DIR: etc }), null);
});

test("a locked box: a model, an effort and default are each refused, no file changes and no restart is asked for", () => {
  for (const env of [BASE, { GP_MANAGED_DIR: etc }]) {
    empty();
    assert.equal(setup(env === BASE ? BASE : ENV), "ok");
    dropIn({ model: "claude-made-up-1", env: LOCK });
    writeClient(M.textOf({ model: "claude-haiku-4-5" }));
    const before = snapshot();
    for (const argv of PICKS) {
      const c = capture();
      assert.throws(() => model(argv, c.o, { restart: noRestart, env }), (e) => e.code === "model-locked" && e.exitCode === 1 && /set by whoever runs this box/.test(e.message) && !/[\n`]/.test(e.message), argv.join(" "));
      assert.equal(c.out + c.err, "", "a refused pick says nothing else");
    }
    assert.deepEqual(snapshot(), before);
    // a line that is not the command's is still a usage error
    assert.throws(() => model(["a", "b"], capture().o, { restart: noRestart, env }), (e) => e.code === "usage");
  }
});

test("a locked box: gp claude model shows the locked values, whatever the settings and an earlier pick say", () => {
  empty();
  dropIn({ model: "claude-other-1", effortLevel: "low", env: LOCK });
  dropIn({ model: "claude-haiku-4-5", effortLevel: "low" }, M.CLIENT);
  writeClient(M.textOf({ model: "claude-sonnet-5-5" }));
  const c = capture();
  assert.equal(model([], c.o, { restart: noRestart, env: BASE }), 0);
  assert.equal(c.out, "GP_CLAUDE_MODEL=claude-made-up-1\nGP_CLAUDE_EFFORT=high\nGP_CLAUDE_MODEL_LOCKED=yes\n");
  assert.match(c.err, /set by whoever runs this box/);
  for (const auto of ["auto", "unset"]) {
    dropIn({ env: { ...LOCK, CLAUDE_CODE_EFFORT_LEVEL: auto } });
    const a = capture();
    model([], a.o, { restart: noRestart, env: BASE });
    assert.match(a.out, /^GP_CLAUDE_EFFORT=default$/m);
  }
});

test("a locked box, as the agent and its owner see it: the program's own lines and exit codes", () => {
  empty();
  assert.equal(setup(BASE), "ok");
  dropIn({ env: LOCK });
  const gp = (...a) => spawnSync(process.execPath, [GP, ...a], { env: { PATH: process.env.PATH, HOME: data, GP_DATA: data, GP_MANAGED_DIR: etc, GP_MANAGED_BASELINE: "1" }, encoding: "utf8" });
  const no = gp("claude", "model", "claude-sonnet-5-5", "--effort", "high");
  assert.equal(no.status, 1);
  assert.match(no.stdout, /^GP_INTERFACE=1\nGP_ERROR=model-locked\nGP_ERROR_MESSAGE=The model and effort of this agent are set by whoever runs this box, .*nothing was changed\.\n$/);
  const show = gp("claude", "model");
  assert.equal(show.status, 0);
  assert.equal(show.stdout, "GP_INTERFACE=1\nGP_CLAUDE_MODEL=claude-made-up-1\nGP_CLAUDE_EFFORT=high\nGP_CLAUDE_MODEL_LOCKED=yes\n");
});

test("a locked box: setup stages no owner's pick, and leaves one staged before as it is", () => {
  empty();
  assert.equal(setup(ENV), "ok");
  model(["claude-sonnet-5-5", "--effort", "high"], capture().o, { restart: () => false, env: {} });
  dropIn({ model: "claude-made-up-1", env: LOCK });
  dropIn({}, M.CLIENT);
  const record = readFileSync(L.claudeDefaults, "utf8");
  assert.equal(setup(BASE), "ok");
  assert.equal(migrateOwnerChoice(BASE), null);
  assert.deepEqual(readdirSync(M.candidateDir()), [M.NAME], "only the baseline is staged");
  assert.equal(readFileSync(L.claudeDefaults, "utf8"), record, "the owner's record stays, for a box that is unlocked again");
  writeClient("an old candidate\n");
  assert.equal(setup(BASE), "ok");
  assert.equal(readFileSync(M.clientCandidatePath(), "utf8"), "an old candidate\n");
  // the same volume once the lock is gone: today's way
  rmSync(M.clientCandidatePath());
  dropIn({ model: "claude-made-up-1" });
  assert.equal(setup(BASE), "ok");
  assert.equal(readJson(M.clientCandidatePath()).model, "claude-sonnet-5-5");
});

test("a locked box: the root helper leaves a client candidate from before the lock unread, says so, and still installs the baseline", async () => {
  const run = async () => {
    const c = capture();
    await M.managed(["install"], c.o, { env: { GP_MANAGED_DIR: etc } });
    return c;
  };
  const good = M.textOf({ model: "claude-sonnet-5-5" });
  // one the helper would take, one it would refuse, one it could not open as a file, and none at all: none is looked at
  for (const make of [() => writeClient(good), () => writeClient("{not json"), () => mkdirSync(M.clientCandidatePath(), { recursive: true }), () => {}]) {
    empty();
    assert.equal(setup(BASE), "ok");
    dropIn({ env: LOCK });
    dropIn("{}\n", M.CLIENT);
    make();
    const c = await run();
    assert.equal(c.out, "GP_MANAGED=installed\nGP_MANAGED_CLIENT=locked\n");
    assert.match(c.err, /left unread/);
    assert.equal(readFileSync(join(etc, M.CLIENT), "utf8"), "{}\n");
  }
  // the lock gone, the same candidate is installed as ever
  empty();
  assert.equal(setup(BASE), "ok");
  dropIn({ env: { ANTHROPIC_MODEL: "claude-made-up-1" } });
  writeClient(good);
  assert.equal((await run()).out, "GP_MANAGED=installed\nGP_MANAGED_CLIENT=installed\n");
  assert.equal(readFileSync(join(etc, M.CLIENT), "utf8"), good);
});

test("a managed model with one variable alone, and no managed settings at all: a pick is taken as before, with no word of a lock", () => {
  empty();
  assert.equal(setup(BASE), "ok");
  dropIn({ model: "claude-made-up-1", env: { ANTHROPIC_MODEL: "claude-made-up-1" } });
  let c = capture();
  assert.equal(model(["claude-sonnet-5-5", "--effort", "high"], c.o, { restart: noRestart, env: BASE }), 0);
  assert.equal(c.out, "GP_CLAUDE_MODEL=claude-sonnet-5-5\nGP_CLAUDE_EFFORT=high\n");
  assert.equal(readJson(M.clientCandidatePath()).model, "claude-sonnet-5-5");
  // a person's own computer
  empty();
  assert.equal(setup(ENV), "ok");
  let restarts = 0;
  c = capture();
  assert.equal(model(["claude-sonnet-5-5", "--effort", "max"], c.o, { restart: () => (restarts++, true), env: { ...LOCK, GP_MANAGED_DIR: etc } }), 0);
  assert.equal(c.out, "GP_CLAUDE_MODEL=claude-sonnet-5-5\nGP_CLAUDE_EFFORT=max\n");
  assert.equal(restarts, 1);
  assert.equal(readJson(L.claudeSettings).model, "claude-sonnet-5-5");
});
