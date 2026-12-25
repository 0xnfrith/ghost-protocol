// An agent that ran before starts with the skills it has when the new skills pack is refused (gp hosted start, hosted.mjs). What the owner sees today: they write to their sleeping agent
// and it never answers again.
//   1. The agent runs with the pack it was given. It is put to sleep, and meanwhile the order service's pack is a new one.
//   2. The new pack is refused: it has a skill of a name the agent already made one of itself (docker/gp/pack.mjs:137), or its bytes are not the ones the config names (:125).
//   3. The wake is a start, and `gp hosted start` lets a pack go by that can't be fetched, and not one that is refused (docker/gp/hosted.mjs:349). The entrypoint waits 30 seconds and
//      ends (docker/entrypoint.sh:126-132), so the container starts again, meets the same pack, and so on. Nothing is reported: the pulse and the heartbeat come after this step.
// What is promised: "Nothing is written from a pack that is refused, and the pack that was installed stays" (docs/hosted.md:81). A failed start is meant for an ended order
// ("any other failure, a 401 included, stops it, so an ended order stops the agent", docs/hosted.md:22), and the last test here holds that it still is one.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fakeOrder } from "./fake-order.mjs";
import { skills } from "./tarball.mjs";

const data = mkdtempSync(join(tmpdir(), "gp-refused-pack-"));
process.env.GP_DATA = data;
const { L } = await import("../layout.mjs");
const { hosted } = await import("../hosted.mjs");
const { GpError, makeOut } = await import("../out.mjs");
test.after(() => rmSync(data, { recursive: true, force: true }));

// `gp hosted start`, as the entrypoint runs it: its exit code and the error it prints.
async function start(env = {}) {
  const out = makeOut({ write: () => {} }, { write: () => {} });
  try {
    return { code: await hosted(["start"], out, { env, lookup: async () => [{ address: "93.184.216.34" }] }), error: null };
  } catch (err) {
    if (!(err instanceof GpError)) throw err;
    return { code: err.exitCode, error: err.code };
  }
}
const sha256 = (b) => createHash("sha256").update(b).digest("hex");
const skill = (name) => join(L.skills, name, "SKILL.md");

// An agent that was booted with the pack "hello-skill" and made a skill of its own, "weekly-report".
async function runningAgent(t) {
  for (const f of readdirSync(data)) rmSync(join(data, f), { recursive: true, force: true });
  const order = await fakeOrder({ pack: skills("hello-skill") });
  t.after(() => order.close());
  assert.equal((await start({ GP_BOOT_TOKEN: order.token, GP_ORDER_URL: order.origin })).code, 0, "the first start");
  mkdirSync(join(L.skills, "weekly-report"));
  writeFileSync(skill("weekly-report"), "the agent's own skill\n");
  assert.equal((await start()).code, 0, "a wake with the same pack");
  return order;
}
const offer = (order, bytes, hash = sha256(bytes)) => { order.pack = { ...order.pack, bytes, sha256: hash }; };

test("a new pack that is good is installed at the next wake", async (t) => {
  const order = await runningAgent(t);
  offer(order, skills("hello-skill", "extra"));
  assert.deepEqual(await start(), { code: 0, error: null });
  assert.ok(readFileSync(skill("extra")).length > 0);
});

for (const [what, bytes, hash] of [
  ["has a skill of the same name as one the agent made", skills("hello-skill", "weekly-report")],
  ["does not have the checksum the config names", skills("hello-skill", "extra"), "11".repeat(32)],
]) {
  test(`a new pack that ${what} is refused, and the agent still wakes with the skills it has`, async (t) => {
    const order = await runningAgent(t);
    const before = readFileSync(skill("hello-skill"), "utf8");
    offer(order, bytes, hash);
    const wake = await start();
    assert.equal(readFileSync(skill("hello-skill"), "utf8"), before, "the installed pack stays");
    assert.equal(readFileSync(skill("weekly-report"), "utf8"), "the agent's own skill\n", "and so does the agent's own skill");
    assert.deepEqual(wake, { code: 0, error: null }, "the agent does not wake any more: every start ends on the refused pack, while the good one is still installed, and its owner gets no answer");
  });
}

test("an order that ended still stops the agent", async (t) => {
  const order = await runningAgent(t);
  order.configStatus = 401;
  assert.deepEqual(await start(), { code: 1, error: "config-failed" });
});

test("a new agent whose first pack is refused does not start without its skills, at the first start or a later one", async (t) => {
  for (const f of readdirSync(data)) rmSync(join(data, f), { recursive: true, force: true });
  const order = await fakeOrder({ pack: skills("hello-skill") });
  t.after(() => order.close());
  offer(order, skills("hello-skill"), "11".repeat(32));
  assert.deepEqual(await start({ GP_BOOT_TOKEN: order.token, GP_ORDER_URL: order.origin }), { code: 1, error: "pack-checksum" });
  assert.deepEqual(await start(), { code: 1, error: "pack-checksum" });
});
