// The updates the agent takes by itself: which release and when (autoupdate.mjs), what its owner hears (watch.mjs), and the update helper's swap (updater.mjs)
// against the agent's real side (update.mjs, status.mjs) on a stand-in for Docker that can be cut off after any one step.
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const data = mkdtempSync(join(tmpdir(), "gp-auto-"));
process.env.GP_DATA = data;
process.env.GP_IMAGE_VERSION = "1.0.0";
const { L, GPDIR } = await import("../layout.mjs");
const { readJson, writeJson } = await import("../files.mjs");
const { update, updateState } = await import("../update.mjs");
const { collect } = await import("../status.mjs");
const { check, dueNotes, watch } = await import("../watch.mjs");
const { change, writeOwner } = await import("../owner.mjs");
const { autoRequest, autoState, listReleases, pick } = await import("../autoupdate.mjs");
const { CHECK_MS, Helper, RUNNING_MS, STEADY_MS, UPDATE_LABEL } = await import("../updater.mjs");
test.after(() => rmSync(data, { recursive: true, force: true }));

const REPO = "ghcr.io/0xnfrith/ghost-protocol";
const HOUR = 60 * 60 * 1000;
const NOW = Date.parse("2030-01-10T12:00:00Z");
const digest = (v) => `sha256:${v.replace(/\D/g, "").padEnd(64, "0")}`;
const pin = (v, repo = REPO) => `${repo}:${v}@${digest(v)}`;
const release = (v, hours, more = {}) => ({ tag_name: `v${v}`, prerelease: false, draft: false, published_at: new Date(NOW - hours * HOUR).toISOString(), ...more });
const setUpdates = (value) => writeOwner(change({}, value === undefined ? ["unset", "updates"] : ["set", "updates", value]));
const reset = () => {
  rmSync(GPDIR, { recursive: true, force: true });
  mkdirSync(GPDIR, { recursive: true });
  process.env.GP_IMAGE_VERSION = "1.0.0";
  writeJson(L.config, { relay_url: "wss://relay.example.com", owner: "ab".repeat(32) });
};
beforeEach(reset);
const round = (list, o = {}) => autoRequest({ repo: REPO, current: "1.0.0", newest: "1.9.0", helper: true, digestOf: async (_r, v) => digest(v), now: NOW, releases: async () => list, ...o });
const gp = async (argv, opts = {}) => {
  let text = "";
  const code = await update(argv, { header() {}, kv: (k, v) => (text += `GP_${k}=${v}\n`), log() {} }, { idle: () => ({ idle: true }), now: NOW, ...opts }).catch((e) => ((text += `GP_ERROR=${e.code}\n`), 1));
  return { code, stdout: text };
};

test("the release to take: a day old, the highest, never a withdrawn one, a pre-release or a lower one", () => {
  const got = (...list) => pick(list, { current: "1.0.0", now: NOW }).version;
  assert.equal(got(release("1.1.0", 23)), null, "23 hours");
  assert.equal(got(release("1.1.0", 25)), "1.1.0", "25 hours");
  assert.equal(got(release("1.2.0", 2), release("1.1.0", 30)), "1.1.0", "a younger one holds no older one back");
  assert.equal(got(release("1.9.0", 90), release("1.10.0", 80), release("1.2.0", 99)), "1.10.0", "by number");
  assert.equal(got(release("1.2.0", 90, { prerelease: true }), release("1.1.0", 99)), "1.1.0", "withdrawn: a pre-release again");
  assert.equal(got(release("1.2.0", 90, { draft: true }), release("1.0.0", 99), release("0.9.0", 99)), null);
  assert.equal(got(release("1.2.0-rc.1", 90), { tag_name: "v1.3.0" }, release("1.3.0", 90, { published_at: null }), null), null);
  assert.equal(pick({ message: "rate limit" }, { current: "1.0.0", now: NOW }).version, null);
});

test("the request: with the helper alone, pinned by the digest, and handed to the helper", async () => {
  assert.equal(await round([release("1.1.0", 25)], { helper: false }), null);
  assert.equal(readJson(L.updateRequest, null), null, "without the helper nothing is asked for");
  assert.equal(await round([release("1.1.0", 25)]), "1.1.0");
  const { stdout } = await gp(["poll"]);
  assert.match(stdout, /^GP_UPDATE_REQUEST=update$/m);
  assert.ok(stdout.includes(`GP_UPDATE_IMAGE=${pin("1.1.0")}\n`));
  // Still waiting, and withdrawn meanwhile: it is not taken any more.
  assert.equal(await round([release("1.1.0", 26, { prerelease: true })]), null);
  assert.equal(readJson(L.updateRequest, null), null);
  await assert.rejects(round([release("1.1.0", 25)], { newest: "1.9.1", digestOf: async () => undefined }), /no digest/);
  assert.equal(readJson(L.updateRequest, null), null);
});

test("the list of releases is read only when an update could be due, and a refusal is no news for anyone", async () => {
  let asked = 0;
  const releases = async () => (asked++, [release("1.1.0", 20)]);
  await round(null, { releases, newest: undefined });
  await round(null, { releases, helper: false });
  assert.equal(asked, 0);
  await round(null, { releases });
  await round(null, { releases, now: NOW + HOUR });
  assert.equal(asked, 1, "nothing is old enough before 4 hours from now");
  await round(null, { releases, now: NOW + HOUR, newest: "1.9.1" });
  assert.equal(asked, 2, "a newer version is out: another look");
  assert.equal(await round(null, { releases, now: NOW + 3 * HOUR, newest: "1.9.1" }), null);
  assert.equal(asked, 2);
  assert.equal(await round(null, { releases, now: NOW + 4 * HOUR, newest: "1.9.1" }), "1.1.0", "at a day old, on the hour");
  await assert.rejects(listReleases(REPO, { fetchFn: async () => ({ status: 403 }) }), /answered 403/);
  assert.equal(await listReleases("ghcr.io/somebody/else"), null);
  reset();
  await assert.rejects(round(null, { releases: () => listReleases(REPO, { fetchFn: async () => ({ status: 403 }) }) }));
  assert.deepEqual([readJson(L.updateRequest, null), dueNotes({ current: "1.0.0", helper: true })], [null, []]);
});

test("a busy agent is not touched, and never two updates in 24 hours", async () => {
  await round([release("1.1.0", 25)]);
  assert.match((await gp(["begin"], { idle: () => ({ idle: false, why: "busy" }) })).stdout, /GP_UPDATE=busy/);
  assert.equal(updateState(), null);
  assert.match((await gp(["begin"])).stdout, /GP_UPDATE=begun/);
  rmSync(L.updateState);
  const later = (h) => round([release("1.2.0", 25)], { now: NOW + h * HOUR });
  assert.equal(await later(23), null);
  assert.equal(await later(25), "1.2.0");
  // One that already waited when another swap began.
  writeJson(L.updateAuto, { last: new Date(NOW + 25 * HOUR).toISOString() });
  assert.match((await gp(["begin"], { now: NOW + 26 * HOUR })).stdout, /GP_UPDATE=dropped/);
  assert.equal(readJson(L.updateRequest, null), null);
  writeJson(L.updateAuto, { last: "2099-01-01T00:00:00Z" });
  assert.equal(await later(25), "1.2.0", "a clock that was wrong does not stop the updates for ever");
});

test("the owner's own request goes first: it takes the place of one that waits, and is never replaced", async () => {
  await round([release("1.1.0", 25)]);
  await gp(["poll"]);
  await gp(["offer", "1.2.0", "--image", pin("1.2.0")]);
  assert.match((await gp(["request"])).stdout, /GP_UPDATE_VERSION=1\.2\.0/);
  assert.equal(await round([release("1.1.0", 25)]), null);
  const r = readJson(L.updateRequest);
  assert.deepEqual([r.to, r.auto, r.image], ["1.2.0", undefined, pin("1.2.0")]);
  assert.match((await gp(["request"])).stdout, /GP_ERROR=update-in-progress/);
});

test("a request that takes another's place after the helper's poll is not begun with the image of the first", async () => {
  await due("1.1.0");
  const w = world();
  const { pull } = w.d;
  w.d.pull = async (...a) => {
    await pull(...a);
    if (w.pulls.length > 1) return;
    await gp(["offer", "1.2.0"]);
    assert.match((await gp(["request"])).stdout, /GP_UPDATE=requested/);
  };
  const h = w.helper();
  assert.equal(await h.step(), "busy");
  assert.deepEqual([w.agent(), updateState()], [ONE("1.0.0"), null]);
  assert.equal(await h.step(), "updated");
  assert.deepEqual(w.agent(), ONE("1.2.0"));
});

test("updates ask: today's way; auto, also when it is not set: no question, but with no helper the note as before", async () => {
  await gp(["offer", "1.1.0", "--image", pin("1.1.0")]);
  const texts = (helper) => dueNotes({ current: "1.0.0", helper }).map((n) => n.text);
  assert.deepEqual(texts(true), []);
  assert.match(texts(false)[0], /has no update helper, so they update by hand/);
  await round([release("1.1.0", 25)]);
  setUpdates("ask");
  assert.match(texts(true)[0], /whether to update now/);
  assert.match((await gp(["begin"])).stdout, /GP_UPDATE=dropped/, "one that waited is dropped");
  assert.equal(await round([release("1.1.0", 25)]), null);
  setUpdates("auto");
  assert.equal(await round([release("1.1.0", 25)]), "1.1.0");
  assert.throws(() => setUpdates("never"), /must be one of auto, ask/);
  setUpdates(undefined);
  assert.deepEqual(texts(true), []);
});

test("the watch asks for a due release once the helper is there, also when that is after its check, and a failure there stops nothing", async () => {
  const lines = [];
  const stop = new Error("stop");
  // The helper is first seen in round `seenIn`; the watch ends after 4 rounds, in all of which there is one check.
  const run = async (auto, seenIn) => {
    let turns = 0;
    let checks = 0;
    rmSync(L.updaterSeen, { force: true });
    const seen = () => turns === seenIn && writeFileSync(L.updaterSeen, new Date().toISOString() + "\n");
    seen();
    await assert.rejects(watch({ log: (l) => lines.push(l), sleep: async () => { if (++turns === 4) throw stop; seen(); }, nudgeNow() {}, checkNow: async () => (checks++, { version: "1.2.0", image: "x" }), auto }), stop);
    assert.equal(checks, 1);
  };
  const got = [];
  const auto = async (o) => (got.push(o), "1.1.0");
  await run(auto, 9);
  assert.equal(got.length, 0, "no helper: not a word");
  await run(auto, 0);
  await run(auto, 2);
  assert.equal(got.length, 2, "once a check");
  for (const o of got) assert.deepEqual([o.newest, o.current, o.helper], ["1.2.0", "1.0.0", true]);
  assert.match(lines.join("\n"), /version 1\.1\.0 is due/);
  await run(async () => { throw new Error("the list of releases answered 403"); }, 0);
  assert.match(lines.at(-1), /answered 403/);
});

// --- The helper on a stand-in for Docker, with the agent's real update.mjs and status.mjs in the containers.
const KEY = "11".repeat(32);
const LOCAL = "r/ghost-protocol";
class Killed extends Error {}
/** cutAfter: from that many steps that change something on, nothing answers any more (the helper was stopped). bad: versions that never get back to running. */
function world({ bad = [], dead = [], cutAfter = Infinity, images = [], running = true } = {}) {
  const w = { containers: new Map(), steps: 0, cutAfter, pulls: [], removed: [], ids: 0 };
  const add = (name, c) => w.containers.set(name, { Id: `id${++w.ids}`, Name: name, Mounts: [{ Type: "volume", Name: "v", Destination: "/data", RW: true }], HostConfig: { Binds: ["v:/data"], RestartPolicy: { Name: "unless-stopped" } }, Labels: {}, Status: "created", ...c });
  add("gp-a", { Image: `${LOCAL}:1.0.0`, Status: "running" });
  add("gp-a.updater", { Image: `${LOCAL}:1.0.0`, Status: "running", HostConfig: { Binds: ["sock:/var/run/docker.sock"] } });
  const find = (n) => w.containers.get(n) ?? [...w.containers.values()].find((c) => c.Id === n);
  const versionOf = (c) => c.Image.match(/:([^:@/]+)(@|$)/)[1];
  const alive = () => {
    if (w.steps >= w.cutAfter) throw new Killed("stopped");
  };
  const changes = (f) => async (...a) => {
    alive();
    const r = await f(...a);
    w.steps++;
    return r;
  };
  w.d = {
    async inspect(n) {
      alive();
      const c = find(n === "self" ? "gp-a.updater" : n);
      return c ? { Id: c.Id, Name: `/${c.Name}`, Image: `img ${c.Image}`, State: { Running: c.Status === "running", Status: c.Status }, Config: { Image: c.Image, Env: [], Labels: c.Labels }, Mounts: c.Mounts, HostConfig: c.HostConfig } : null;
    },
    async imageInspect(ref) {
      return { Config: { Env: [`GP_IMAGE_VERSION=${w.says ?? images.find((i) => i.Id === ref)?.v ?? ref.match(/:([^:@/]+)(@|$)/)?.[1]}`], Labels: { "ghost-protocol.key": "hidden" } } };
    },
    async images() { return images; },
    async containers() { return [...w.containers.values()].map((c) => ({ ImageID: c.ImageID })); },
    async removeImage(id) { w.removed.push(id); if (w.moved) w.removedAfterMove = true; },
    async pull(repo, tag) { alive(); w.pulls.push(`${repo} ${tag}`); },
    rename: changes(async (n, to) => {
      const c = find(n);
      assert.ok(c && !w.containers.has(to), `rename ${n} ${to}`);
      w.containers.delete(c.Name);
      c.Name = to;
      w.containers.set(to, c);
    }),
    stop: changes(async (n) => { find(n).Status = "exited"; }),
    remove: changes(async (n) => { w.containers.delete(find(n)?.Name); }),
    create: changes(async (n, cfg) => {
      assert.ok(!w.containers.has(n));
      if (!n) return (w.moved = cfg.Image);
      add(n, { Image: cfg.Image, Labels: cfg.Labels, HostConfig: cfg.HostConfig });
      return find(n).Id;
    }),
    start: changes(async (n) => {
      if (n === w.moved) return (find("gp-a.updater").Image = w.moved);
      const c = find(n);
      c.Status = "running";
      c.ImageID ??= "";
      assert.equal([...w.containers.values()].filter((x) => x.Status === "running" && x.Name !== "gp-a.updater").length, 1, "never two agents at once");
    }),
    async exec(n, cmd) {
      alive();
      if (cmd[0] !== "gp") return { code: 0, stdout: "" };
      const c = find(n);
      if (c?.Status !== "running") throw new Error("not running");
      const version = versionOf(c);
      process.env.GP_IMAGE_VERSION = version;
      if (cmd[1] === "status") {
        if (dead.includes(version)) throw new Error("no answer");
        const s = await w.status();
        if (w.miss?.()) throw new Error("no answer this once");
        return { code: 0, stdout: JSON.stringify({ ...s, state: s.state === "running" && (bad.includes(version) || !running) ? "connecting" : s.state }) };
      }
      const r = await gp(cmd.slice(2), { now: w.now ?? NOW });
      if (cmd[2] === "begin" || cmd[2] === "failed") {
        w.steps++;
      }
      return r;
    },
  };
  w.status = () => collect({ now: w.now ?? Date.now(), probe: async () => "connected", claude: () => true });
  w.helper = () => new Helper({ target: "gp-a", d: w.d, log() {}, sleep: async () => {}, checkMs: 15, runningMs: 30, steadyMs: 0, self: "self" });
  w.agent = () => ({ version: versionOf(w.containers.get("gp-a")), names: [...w.containers.keys()].sort(), running: w.containers.get("gp-a").Status });
  return w;
}
const ONE = (version) => ({ version, names: ["gp-a", "gp-a.updater"], running: "running" });
async function due(v, o = {}) {
  writeFileSync(L.key, KEY + "\n");
  writeFileSync(L.tag, "[]\n");
  writeFileSync(L.agentState, "running 2030-01-01T00:00:00Z\n");
  assert.equal(await autoRequest({ repo: REPO, current: "1.0.0", newest: v, helper: true, digestOf: async () => digest(v), now: NOW, releases: async () => [release(v, 25)], ...o }), v);
  const r = readJson(L.updateRequest);
  writeJson(L.updateRequest, { ...r, image: pin(v, LOCAL) }, 0o644); // the stand-in's own repository
}

test("an update by itself: pulled by its digest, the helper moves along, its owner hears of the first one only", async () => {
  await due("1.1.0");
  const w = world();
  assert.equal(await w.helper().step(), "updated");
  assert.deepEqual(w.agent(), ONE("1.1.0"));
  assert.deepEqual(w.pulls, [`${LOCAL} ${digest("1.1.0")}`]);
  assert.equal(w.containers.get("gp-a").Image, pin("1.1.0", LOCAL));
  assert.equal(w.containers.get("gp-a.updater").Image, pin("1.1.0", LOCAL));
  const [n, ...more] = dueNotes({ current: "1.1.0", helper: true });
  assert.equal(more.length, 0);
  assert.match(n.text, /updated yourself from version 1\.0\.0 to 1\.1\.0.*gp owner set updates ask/);
  n.mark();
  assert.deepEqual(dueNotes({ current: "1.1.0", helper: true }), []);
  writeJson(L.updateState, { state: "updating", action: "update", from: "1.0.0", to: "1.1.0", auto: true, at: new Date(NOW).toISOString() });
  process.env.GP_IMAGE_VERSION = "1.1.0";
  await w.status();
  assert.equal(readJson(L.handoff).told, false, "(a later one)");
  assert.deepEqual(dueNotes({ current: "1.1.0", helper: true }), [], "silent from then on");
});

test("an image of another repository in the agent's files is not pulled: the version is, from the agent's own", async () => {
  await due("1.1.0");
  writeJson(L.updateRequest, { ...readJson(L.updateRequest), image: pin("1.1.0", "evil/ghost-protocol") });
  const w = world();
  assert.equal(await w.helper().step(), "updated");
  assert.deepEqual(w.pulls, [`${LOCAL} 1.1.0`]);
});

test("an image that is not the version it is noted as is not swapped in", async () => {
  await due("1.1.0");
  const w = world();
  w.says = "0.9.0";
  assert.equal(await w.helper().step(), "failed");
  assert.deepEqual([w.agent(), updateState(), readJson(L.updateRequest, null)], [ONE("1.0.0"), null, null]);
});

test("a tag that names another image than when the release came out is not asked for", async () => {
  await gp(["offer", "1.1.0", "--image", pin("1.1.0")]);
  await assert.rejects(round([release("1.1.0", 25)], { digestOf: async () => digest("6.6.6") }), /another image/);
  assert.equal(readJson(L.updateRequest, null), null);
});

test("a tag that is pushed again stays refused through the hourly checks, which note its new image for the owner's Update", async () => {
  const again = digest("6.6.6");
  const hourly = async (tags, digestOf) => {
    const v = await check({ repo: REPO, current: "1.0.0", list: async () => tags, digestOf });
    return round([release("1.1.0", 25)], { newest: v.version, digestOf });
  };
  const now = async (_r, v) => (v === "1.1.0" ? again : digest(v));
  await check({ repo: REPO, current: "1.0.0", list: async () => ["1.1.0"], digestOf: async (_r, v) => digest(v) });
  for (let i = 0; i < 3; i++) await assert.rejects(hourly(["1.1.0"], now), /another image/);
  assert.equal(readJson(L.updateAvailable).digest, again);
  // Many other tags in between do not make it forget the first one.
  for (let i = 0; i < 30; i++) await check({ repo: REPO, current: "1.0.0", list: async () => [`2.0.${i}`], digestOf: now });
  await assert.rejects(hourly(["1.1.0"], now), /another image/);
  assert.equal(readJson(L.updateRequest, null), null);
  assert.equal(await hourly(["1.1.0"], async (_r, v) => digest(v)), "1.1.0", "the first image again: taken");
});

test("the image an older version of the agent noted counts as the first one seen", async () => {
  writeJson(L.releaseImages, { "1.1.0": { image: pin("1.1.0"), digest: digest("1.1.0") } });
  const digestOf = async () => digest("6.6.6");
  await check({ repo: REPO, current: "1.0.0", list: async () => ["1.1.0"], digestOf });
  await assert.rejects(round([release("1.1.0", 25)], { newest: "1.1.0", digestOf }), /another image/);
});

test("a request that waits holds only while the list was read lately: a computer that slept does not take a release withdrawn meanwhile", async () => {
  const list = [release("1.1.0", 25)];
  const poll = async (h) => (await gp(["poll"], { now: NOW + h * HOUR })).stdout;
  await round(list);
  assert.match(await poll(1), /REQUEST=update/);
  await round(list, { now: NOW + HOUR });
  assert.match(await poll(2), /REQUEST=update/, "looked up again: it goes on waiting");
  assert.match((await gp(["begin", "1.1.0"], { now: NOW + 9 * HOUR })).stdout, /GP_UPDATE=dropped/);
  assert.equal(await round([release("1.1.0", 34, { prerelease: true })], { now: NOW + 9 * HOUR }), null);
  assert.equal(await round(list, { now: NOW + 9 * HOUR, newest: "1.9.1" }), "1.1.0", "and one that is still out is asked for again");
});

test("a version that is not running again goes back: the same container, the status as before, one line for the owner, and not again", async () => {
  await due("1.1.0");
  const w = world({ bad: ["1.1.0"] });
  const id = w.containers.get("gp-a").Id;
  assert.equal(await w.helper().step(), "reverted");
  assert.deepEqual([w.agent(), w.containers.get("gp-a").Id], [ONE("1.0.0"), id]);
  const s = await w.status();
  assert.deepEqual([s.state, s.error, s.version, s.previous_version], ["running", null, "1.0.0", null]);
  const [n, ...more] = dueNotes({ current: "1.0.0", helper: true });
  assert.equal(more.length, 0);
  assert.match(n.text, /tried to update yourself to version 1\.1\.0, and it did not work.*in one line/);
  n.mark();
  assert.deepEqual(dueNotes({ current: "1.0.0", helper: true }), []);
  const at = NOW + 48 * HOUR;
  assert.equal(await round([release("1.1.0", 25)], { now: at }), null, "not again");
  assert.equal(await round([release("1.1.0", 25), release("1.1.1", 0)], { now: at, newest: "1.9.1" }), "1.1.1", "the next one is");
});

test("a version the owner left with the way back is not taken again by itself, and stays on offer for the Update button", async () => {
  await due("1.1.0");
  const w = world();
  await w.helper().step();
  await gp(["poll"]);
  assert.match((await gp(["rollback"])).stdout, /rollback-requested/);
  assert.equal(await w.helper().step(), "updated");
  assert.deepEqual(w.agent(), ONE("1.0.0"));
  assert.equal(readJson(L.updateAvailable).version, "1.1.0");
  const at = NOW + 48 * HOUR;
  assert.equal(await round([release("1.1.0", 25)], { now: at }), null);
  assert.equal(await round([release("1.2.0", 0)], { now: at, newest: "1.9.1" }), "1.2.0");
});

test("the owner's own update that fails: the helper does not wait for the error that status shows for it to go away", async () => {
  await due("1.1.0");
  writeJson(L.updateRequest, { ...readJson(L.updateRequest), auto: undefined });
  const w = world({ bad: ["1.1.0"] });
  w.now = Date.now();
  assert.equal(await w.helper().step(), "reverted");
  assert.equal((await w.status()).error.code, "update-failed");
});

test("an agent that was not running (no sign-in) needs only an answer from the new version", async () => {
  await due("1.1.0");
  const w = world({ running: false });
  assert.equal(await w.helper().step(), "updated");
  assert.equal(JSON.parse(w.containers.get("gp-a").Labels[UPDATE_LABEL]).running, false);
});

for (const [how, bad, ends] of [["a good version", {}, ["1.0.0", "1.1.0"]], ["a version that fails", { bad: ["1.1.0"] }, ["1.0.0"]], ["a version that never answers", { dead: ["1.1.0"] }, ["1.0.0"]]]) {
  test(`the helper stopped after each single step, ${how}: after its next start one agent runs, with its key, and nothing else is left`, async () => {
    const whole = world(bad);
    await due("1.1.0");
    await whole.helper().step();
    assert.ok(whole.steps >= 7, `${whole.steps} steps`);
    const seen = new Set();
    for (let n = 1; n <= whole.steps; n++) {
      reset();
      await due("1.1.0");
      const w = world({ ...bad, cutAfter: n });
      const cut = await w.helper().step().catch((e) => e);
      w.cutAfter = Infinity;
      const again = w.helper();
      for (let i = 0; i < 3; i++) await again.step();
      const a = w.agent();
      assert.deepEqual(a, ONE(a.version), `cut after step ${n} (${cut})`);
      assert.ok(ends.includes(a.version), `cut after step ${n}: ${a.version}`);
      const s = await w.status();
      assert.deepEqual([s.version, s.state, s.error], [a.version, "running", null], `cut after step ${n}`);
      assert.equal(s.agent_pubkey, (await whole.status()).agent_pubkey);
      const told = dueNotes({ current: a.version, helper: true }).map((x) => x.text).join("\n");
      if (a.version === "1.0.0") assert.doesNotMatch(told, /You updated yourself/, `cut after step ${n}: nobody hears of an update that did not happen`);
      assert.ok(a.version === "1.0.0" || w.containers.get("gp-a.updater").Image === w.containers.get("gp-a").Image, `cut after step ${n}: the helper is on the agent's version`);
      // Once the new version had its time and was stopped for the way back, it is known as failed whenever the helper is cut off.
      if (how !== "a good version" && n >= 6) assert.equal(autoState().floor, "1.1.0", `cut after step ${n}: the failure is kept`);
      seen.add(a.version);
    }
    assert.deepEqual([...seen].sort(), ends);
  });
}

test("a request that the owner overtook by hand is dropped: the agent is never moved to a lower version, nor swapped onto its own", async () => {
  for (const by of ["1.3.0", "1.1.0"]) {
    reset();
    await due("1.1.0");
    process.env.GP_IMAGE_VERSION = by;
    assert.match((await gp(["begin", "1.1.0"])).stdout, /GP_UPDATE=dropped/);
    await due("1.1.0");
    process.env.GP_IMAGE_VERSION = by;
    assert.match((await gp(["poll"])).stdout, /GP_UPDATE_REQUEST=none/);
    assert.equal(readJson(L.updateRequest, null), null);
  }
});

test("the version to go back to outlives an update that failed", async () => {
  await due("1.1.0");
  writeFileSync(L.previousVersion, "0.9.0\n");
  const w = world({ bad: ["1.1.0"] });
  assert.equal(await w.helper().step(), "reverted");
  assert.equal((await w.status()).previous_version, "0.9.0");
});

test("a version that answered has its whole time, also when one answer is missing", async (t) => {
  await due("1.1.0");
  const w = world();
  const h = w.helper();
  let n = 0;
  const { status } = h;
  const key = (await w.status()).agent_pubkey;
  // connecting, then (after the short time) one miss, then running.
  h.status = async () => (process.env.GP_IMAGE_VERSION = "1.1.0", n++ === 0 ? { version: "1.1.0", state: "connecting", agent_pubkey: key } : n === 2 ? null : { version: "1.1.0", state: "running", agent_pubkey: key });
  h.checkMs = 0;
  h.runningMs = 60_000;
  h.steadyMs = 0;
  assert.equal(await h.passes({ to: "1.1.0", key, running: true }), true);
  // Running for a moment (what the old container left, or a Claude that ends at once) is not enough; a missing answer does not end a steady one.
  // The clock is the test's: each wait between two looks moves it on, so a slow machine changes nothing.
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  h.sleep = async (ms) => t.mock.timers.tick(ms);
  Object.assign(h, { steadyMs: STEADY_MS, runningMs: RUNNING_MS, checkMs: CHECK_MS });
  const says = (...states) => {
    let i = 0;
    h.status = async () => {
      const state = states[Math.min(i++, states.length - 1)];
      return state && { version: "1.1.0", state, agent_pubkey: key };
    };
    return h.passes({ to: "1.1.0", key, running: true });
  };
  assert.equal(await says("running", "running", "connecting"), false);
  assert.equal(await says(...Array(500).fill(["running", "starting"]).flat()), false, "a Claude that ends again and again");
  assert.equal(await says("connecting", "running", null, "running"), true);
  assert.equal(await says("running", null), false, "and one that never answers again ends");
  h.status = status;
});

test("a key that cannot be read just now is no failure of the version", async () => {
  await due("1.1.0");
  const w = world();
  const h = w.helper();
  h.agentKey = async () => null;
  assert.equal(await h.step(), "failed");
  assert.deepEqual([w.agent(), autoState().floor, updateState(), dueNotes({ current: "1.0.0", helper: true })], [ONE("1.0.0"), undefined, null, []]);
});

test("the helper is heard while it pulls for long, so nobody is told that there is none", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  await due("1.1.0");
  const w = world();
  const { pull } = w.d;
  w.d.pull = async (...a) => {
    writeFileSync(L.updaterSeen, "2000-01-01T00:00:00Z\n");
    t.mock.timers.tick(20_000);
    await new Promise((r) => setImmediate(r));
    assert.doesNotMatch(readFileSync(L.updaterSeen, "utf8"), /^2000/);
    return pull(...a);
  };
  assert.equal(await w.helper().step(), "updated");
});

test("a container that an installer made while the helper was away stays, and the old one goes", async () => {
  await due("1.1.0");
  const w = world({ cutAfter: 5 });
  await w.helper().step().catch(() => {});
  w.cutAfter = Infinity;
  w.containers.get("gp-a").Labels = {};
  await w.helper().step();
  assert.deepEqual(w.agent(), ONE("1.1.0"));
});

test("after a good update the images older than the one before go, when no container uses them", async () => {
  const img = (v, repo = LOCAL, more = {}) => ({ Id: `i${v}`, v, RepoTags: [`${repo}:${v}`], ...more });
  const images = [img("0.8.0"), img("0.9.0", LOCAL, { RepoTags: null, RepoDigests: [`${LOCAL}@${digest("0.9.0")}`] }), img("0.9.5"), img("1.0.0"), img("1.1.0"), img("0.7.0", "somebody/else"), img("dev")];
  const w = world({ images });
  w.containers.get("gp-a.updater").ImageID = "i0.9.5";
  await due("1.1.0");
  assert.equal(await w.helper().step(), "updated");
  assert.deepEqual(w.removed, ["i0.8.0", "i0.9.0"]);
  assert.equal(w.removedAfterMove, undefined, "before the helper moves itself, which ends it");
  const failed = world({ images, bad: ["1.1.0"] });
  reset();
  await due("1.1.0");
  assert.equal(await failed.helper().step(), "reverted");
  assert.deepEqual(failed.removed, []);
});
