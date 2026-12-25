import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, existsSync, readFileSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import http from "node:http";

const data = mkdtempSync(join(tmpdir(), "gp-update-"));
process.env.GP_DATA = data;
process.env.GP_IMAGE_VERSION = "1.0.0";
const { L } = await import("../layout.mjs");
const { readJson, writeJson } = await import("../setup.mjs");
const { update, finish } = await import("../update.mjs");
const { Helper, replaceHelper, parseRef, gpLines, recreateConfig, dataKnown, sameMounts } = await import("../updater.mjs");
const { docker, demux } = await import("../dockerapi.mjs");
mkdirSync(join(data, ".gp"), { recursive: true });
test.after(() => rmSync(data, { recursive: true, force: true }));
const DIGEST = "sha256:" + "5e".repeat(32);
const PIN = `ghcr.io/0xnfrith/ghost-protocol:1.1.0@${DIGEST}`;

function capture() {
  const c = { out: "" };
  c.o = { header: () => { if (!c.out) c.out = "GP_INTERFACE=1\n"; }, kv: (k, v) => (c.out += `GP_${k}=${v}\n`), log: () => {}, raw: (x) => (c.out += x), error: () => {} };
  c.kv = (k) => c.out.match(new RegExp(`^GP_${k}=(.*)$`, "m"))?.[1];
  return c;
}
const gp = async (argv, opts) => {
  const c = capture();
  try {
    c.rc = await update(argv, c.o, opts);
  } catch (e) {
    c.rc = e.exitCode;
    c.code = e.code;
  }
  return c;
};

test("an update: asked, waited for idle, swapped, finished by the new version", async () => {
  assert.equal((await gp(["request"])).code, "no-updater", "no helper seen: no buttons");
  assert.equal((await gp(["poll"])).kv("UPDATE_REQUEST"), "none");
  assert.equal((await gp(["request"])).code, "no-update-available");
  assert.equal((await gp(["rollback"])).code, "no-previous-version");
  assert.equal((await gp(["offer", "1.1.0"])).kv("UPDATE_AVAILABLE"), "yes");
  assert.deepEqual(readJson(L.updateAvailable), { version: "1.1.0" }, "a test's offer, unpinned");
  assert.equal((await gp(["offer", "1.1.0", "--image", "r/ghost-protocol:1.1.0"])).rc, 2, "a bare tag is refused");
  assert.equal((await gp(["offer", "1.1.0", "--image", PIN.replace("1.1.0@", "1.2.0@")])).rc, 2, "another version's image is refused");
  assert.equal((await gp(["offer", "1.1.0", "--image", PIN])).kv("UPDATE_AVAILABLE"), "yes");
  assert.deepEqual(readJson(L.updateAvailable), { version: "1.1.0", image: PIN, digest: DIGEST });
  const r = await gp(["request"]);
  assert.equal(r.rc, 0);
  assert.equal(r.kv("UPDATE"), "requested");
  assert.equal(r.kv("UPDATE_VERSION"), "1.1.0");
  assert.equal((await gp(["request"])).code, "update-in-progress");
  const p = await gp(["poll"]);
  assert.deepEqual([p.kv("VERSION"), p.kv("UPDATE_REQUEST"), p.kv("UPDATE_VERSION")], ["1.0.0", "update", "1.1.0"]);
  // Busy: nothing changes, the helper asks again.
  assert.equal((await gp(["begin"], { idle: () => ({ idle: false, why: "the turn marker says busy" }) })).kv("UPDATE"), "busy");
  assert.ok(existsSync(L.updateRequest) && !existsSync(L.updateState));
  assert.equal((await gp(["begin"], { idle: () => ({ idle: true }) })).kv("UPDATE"), "begun");
  assert.equal(readJson(L.updateState).state, "updating");
  assert.equal((await gp(["request"])).code, "update-in-progress");
  assert.equal(finish({ version: "1.0.0" }), null, "the old version does not finish it");
  // The new container: done.
  assert.equal(finish({ version: "1.1.0" }), "done");
  assert.equal(readFileSync(L.previousVersion, "utf8").trim(), "1.0.0");
  assert.ok(!existsSync(L.updateAvailable) && !existsSync(L.updateState));
  assert.deepEqual((({ action, from, to, result }) => ({ action, from, to, result }))(readJson(L.handoff)), { action: "update", from: "1.0.0", to: "1.1.0", result: "done" });
});

test("the way back: the previous version, then the one it left is on offer again", async () => {
  process.env.GP_IMAGE_VERSION = "1.1.0";
  await gp(["poll"]);
  const r = await gp(["rollback"]);
  assert.equal(r.kv("UPDATE"), "rollback-requested");
  assert.equal(r.kv("UPDATE_VERSION"), "1.0.0");
  await gp(["begin"], { idle: () => ({ idle: true }) });
  assert.equal(finish({ version: "1.0.0" }), "done");
  assert.ok(!existsSync(L.previousVersion));
  assert.deepEqual(readJson(L.updateAvailable), { version: "1.1.0", image: PIN, digest: DIGEST }, "on offer again, pinned as before");
  process.env.GP_IMAGE_VERSION = "1.0.0";
});

test("a failed swap: back on the old version, the handoff says so; a stuck one is dropped", async () => {
  await gp(["poll"]);
  await gp(["request"]);
  await gp(["begin"], { idle: () => ({ idle: true }) });
  const f = await gp(["failed", "--reason", "1.1.0 did not start"]);
  assert.equal(f.kv("UPDATE"), "failed");
  assert.ok(!existsSync(L.updateState) && !existsSync(L.updateRequest));
  assert.equal(readJson(L.handoff).result, "failed");
  assert.deepEqual(readJson(L.updateAvailable), { version: "1.1.0", image: PIN, digest: DIGEST }, "still on offer");
  const { collect } = await import("../status.mjs");
  writeJson(L.config, { relay_url: "wss://relay.example.com", owner: "ab".repeat(32) });
  writeFileSync(L.key, "11".repeat(32) + "\n");
  const st = await collect({ probe: async () => "connected", claude: () => true });
  assert.equal(st.state, "error");
  assert.equal(st.error.code, "update-failed");
  assert.equal((await collect({ now: Date.now() + 11 * 60 * 1000, probe: async () => "connected", claude: () => true })).error, null, "shown for a while only");
  writeJson(L.updateState, { state: "updating", action: "update", from: "1.0.0", to: "1.1.0", at: "2020-01-01T00:00:00Z" });
  assert.equal(finish({ version: "1.0.0" }), "stale");
  assert.ok(!existsSync(L.updateState));
  // An old poll: the helper is gone.
  writeJson(L.updateRequest, {});
  rmSync(L.updateRequest);
  assert.equal((await gp(["request"], { now: Date.now() + 5 * 60 * 1000 })).code, "no-updater");
});

test("image references, GP_ lines, and the create request that keeps the docker run's settings", () => {
  assert.deepEqual(parseRef("ghcr.io/o/ghost-protocol:0.1.0"), { repo: "ghcr.io/o/ghost-protocol", tag: "0.1.0" });
  assert.deepEqual(parseRef("localhost:5000/ghost-protocol:1"), { repo: "localhost:5000/ghost-protocol", tag: "1" });
  assert.equal(parseRef("localhost:5000/ghost-protocol"), null);
  assert.deepEqual(parseRef(`ghcr.io/o/ghost-protocol:0.1.0@sha256:${"a".repeat(64)}`), { repo: "ghcr.io/o/ghost-protocol", tag: "0.1.0" }, "pinned, as get.sh runs it");
  assert.deepEqual(parseRef(`localhost:5000/ghost-protocol:1@sha256:${"a".repeat(64)}`), { repo: "localhost:5000/ghost-protocol", tag: "1" });
  assert.equal(parseRef("x@sha256:" + "a".repeat(64)), null);
  assert.equal(parseRef("localhost:5000/ghost-protocol@sha256:" + "a".repeat(64)), null, "a digest alone");
  assert.equal(parseRef("sha256:" + "a".repeat(64)), null);
  assert.deepEqual(gpLines("GP_INTERFACE=1\nlog\nGP_UPDATE=begun\n"), { INTERFACE: "1", UPDATE: "begun" });
  const c = {
    Config: { Env: ["PATH=/x", "GP_IMAGE_VERSION=1.0.0", "TZ=UTC"], Cmd: ["agent"], Entrypoint: ["/e"], Labels: { a: "1", mine: "y" } },
    HostConfig: { Binds: ["gp-a-data:/data"], RestartPolicy: { Name: "unless-stopped" }, NetworkMode: "default" },
  };
  const img = { Config: { Env: ["PATH=/x", "GP_IMAGE_VERSION=1.0.0"], Cmd: ["agent"], Entrypoint: ["/e"], Labels: { a: "1" } } };
  assert.deepEqual(recreateConfig(c, "r/ghost-protocol:1.1.0", img), {
    Image: "r/ghost-protocol:1.1.0",
    Env: ["TZ=UTC"],
    Labels: { mine: "y" },
    HostConfig: { Binds: ["gp-a-data:/data"], RestartPolicy: { Name: "unless-stopped" }, NetworkMode: "default" },
  });
});

const KEY = "ab".repeat(32);
const HASH = "d".repeat(64);
const vol = (Name, Destination = "/data", RW = true) => ({ Type: "volume", Name, Source: `/var/lib/docker/volumes/${Name}/_data`, Destination, RW });
/** How an agent's container can have its data attached: what docker inspect says of it, and the volume it is. */
const ATTACHED = {
  "-v, a named volume": { HostConfig: { Binds: ["gp-a-data:/data"] }, Mounts: [vol("gp-a-data")], data: "gp-a-data" },
  "no -v, a nameless volume": { HostConfig: { Binds: null }, Mounts: [vol(HASH)], data: HASH },
  "--mount, a named volume": { HostConfig: { Mounts: [{ Type: "volume", Source: "gp-a-data", Target: "/data" }] }, Mounts: [vol("gp-a-data")], data: "gp-a-data" },
  "--mount, no source": { HostConfig: { Mounts: [{ Type: "volume", Target: "/data" }] }, Mounts: [vol(HASH)], data: HASH },
};

// A stand-in for Docker: one agent container whose gp answers like update.mjs's. As Docker does, it gives a container with
// nothing at /data a new, empty volume; the agent's key is in the volume `attached` has.
function fakeDocker({ newWorks = true, pullFails = false, busyTimes = 0, image = "r/ghost-protocol:1.0.0", attached = ATTACHED["-v, a named volume"], newKey, createFails } = {}) {
  const keys = { [attached.data]: KEY };
  const st = { data: attached.data, HostConfig: attached.HostConfig, Mounts: attached.Mounts, image, version: "1.0.0", request: "update", to: "1.1.0", running: true, calls: [], busy: busyTimes, failed: null };
  const d = {
    st,
    async inspect(n) {
      if (n === "me") return { Id: "me1", Config: { Image: "r/ghost-protocol:1.0.0", Cmd: ["updater", "--target", "gp-a"] }, HostConfig: { Binds: ["/var/run/docker.sock:/var/run/docker.sock"] } };
      if (n === "gp-a.before-update" || !st.running) return n === "gp-a.before-update" && st.kept ? { Id: "a1", Name: `/${n}`, Config: { Image: st.kept.image }, State: { Running: false } } : null;
      return { Id: st.kept ? "a2" : "a1", Name: "/gp-a", Image: "sha:old", State: { Running: true }, Config: { Image: st.image, Env: [], Cmd: ["agent"], Labels: st.labels }, Mounts: st.Mounts, HostConfig: { ...st.HostConfig, RestartPolicy: { Name: "unless-stopped" } } };
    },
    async imageInspect(ref) {
      return ref === "r/ghost-protocol:1.1.0" || ref === "sha:old" ? { Config: { Env: [], Cmd: ["agent"] } } : null;
    },
    async pull(repo, tag) {
      st.calls.push(`pull ${repo}:${tag}`);
      if (pullFails) throw new Error("no such host");
    },
    async rename(n, to) {
      st.calls.push(`rename ${n} ${to}`);
      if (to === "gp-a") Object.assign(st, st.kept, { kept: null, running: true, version: st.kept.image.split(":")[1].split("@")[0] });
      else Object.assign(st, { kept: { image: st.image, data: st.data, labels: st.labels }, running: false });
    },
    async containers() { return []; },
    async images() { return []; },
    async stop(n) { st.calls.push(`stop ${n}`); },
    async remove(n, o) { st.calls.push(`rm ${n}${o?.volumes ? " and its nameless volumes" : ""}`); if (n === "gp-a.before-update") st.kept = null; else st.running = false; },
    async create(n, cfg) { st.calls.push(`create ${n || "-"} ${cfg.Image}`); if (createFails && cfg.Image.endsWith(createFails)) throw new Error("invalid mount config");
      if (n === "gp-a") {
        st.image = cfg.Image;
        st.labels = cfg.Labels;
        const m = cfg.HostConfig.Mounts?.find((x) => x.Target === "/data");
        st.data = cfg.HostConfig.Binds.find((b) => b.endsWith(":/data"))?.split(":")[0] ?? m?.Source ?? `empty-${st.calls.length}`;
      }
      return "id-" + st.calls.length; },
    async start(n) { if (n === "gp-a.before-update") return void st.calls.push(`start ${n}`); st.calls.push(`start ${n}`); if (n === "gp-a") { st.running = true; st.version = st.image.split(":")[1].split("@")[0]; } },
    async exec(n, cmd) {
      const a = cmd.slice(1).join(" ");
      if (a === "update poll") return { code: 0, stdout: `GP_INTERFACE=1\nGP_VERSION=${st.version}\nGP_UPDATE_REQUEST=${st.request}\n${st.request === "none" ? "" : `GP_UPDATE_VERSION=${st.to}\n`}` };
      if (a === "update begin 1.1.0") {
        if (st.busy-- > 0) return { code: 0, stdout: "GP_UPDATE=busy\n" };
        st.request = "none";
        return { code: 0, stdout: "GP_UPDATE=begun\n" };
      }
      if (a.startsWith("update failed")) { st.failed = a; return { code: 0, stdout: "GP_UPDATE=failed\n" }; }
      if (a === "status --json") {
        if (st.version === "1.1.0" && !newWorks) throw new Error("is not running");
        return { code: 0, stdout: JSON.stringify({ version: st.version, state: "running", agent_pubkey: (st.version === "1.1.0" && newKey) || (keys[st.data] ?? null) }) };
      }
      throw new Error(`unexpected exec ${a}`);
    },
  };
  return d;
}
/** The same agent with a keeper (docker/keeper/gp-keeper), which answers `key` when it is asked to put the key back; `hidden`: the new image keeps the key from the agent too. */
function withKeeper(d, { hidden, key }) {
  const { exec, imageInspect } = d;
  d.asked = [];
  d.imageInspect = async (ref) => {
    const i = await imageInspect(ref);
    return i && ref.endsWith(":1.1.0") && hidden ? { Config: { ...i.Config, Labels: { "ghost-protocol.key": "hidden" } } } : i;
  };
  d.exec = async (n, cmd, opts) => {
    if (cmd[0] !== "/usr/local/lib/gp/gp-keeper") {
      assert.deepEqual(opts, { user: "node", env: ["GP_RELAY_KEY="] }, "the agent's user gets no key from the container's environment");
      return exec(n, cmd, opts);
    }
    d.asked.push([...cmd.slice(1), opts.user].join(" "));
    return { code: key === "refused" ? 1 : 0, stdout: `GP_KEY=${key}\n${key === "refused" ? "GP_KEY_WHY=only its owner can\n" : ""}` };
  };
  return d;
}

test("the helper that swapped nothing ends the owner's word, and takes a key it had put back away again", async () => {
  const noPull = withKeeper(fakeDocker({ pullFails: true }), { hidden: false, key: "put-back" });
  noPull.imageInspect = async () => null;
  assert.equal(await helper(noPull).step(), "failed");
  assert.deepEqual(noPull.asked, ["no-swap root"]);
  const stuck = withKeeper(fakeDocker(), { hidden: false, key: "put-back" });
  stuck.stop = async () => {
    throw new Error("docker does not answer");
  };
  await assert.rejects(helper(stuck).step(), /does not answer/);
  assert.deepEqual(stuck.asked, ["put-back --asked-for 1.1.0 root", "no-swap root"]);
});

test("the helper and the agent's key: a version that hides it needs nothing; an older one gets it back first, or is not started", async () => {
  const forward = withKeeper(fakeDocker(), { hidden: true, key: "refused" });
  assert.equal(await helper(forward).step(), "updated");
  assert.deepEqual(forward.asked, []);
  const back = withKeeper(fakeDocker(), { hidden: false, key: "put-back" });
  assert.equal(await helper(back).step(), "updated");
  assert.deepEqual(back.asked, ["put-back --asked-for 1.1.0 root"]);
  const refused = withKeeper(fakeDocker(), { hidden: false, key: "refused" });
  assert.equal(await helper(refused).step(), "failed");
  assert.equal(refused.st.failed, "update failed --reason only its owner can");
  assert.deepEqual([refused.st.version, refused.st.calls.filter((c) => !c.startsWith("pull"))], ["1.0.0", []], "the agent's container is not touched");
});
const helper = (d) => new Helper({ target: "gp-a", d, log: () => {}, sleep: async () => {}, checkMs: 50, runningMs: 80, steadyMs: 0, self: "me" });

test("the helper: pulls while the agent works, swaps once idle, and moves itself onto the new tag", async () => {
  const d = fakeDocker({ busyTimes: 1 });
  const h = helper(d);
  assert.equal(await h.step(), "busy");
  assert.equal(await h.step(), "updated");
  assert.deepEqual(d.st.calls, [
    "pull r/ghost-protocol:1.1.0",
    "rename a1 gp-a.before-update",
    "stop a1",
    "create gp-a r/ghost-protocol:1.1.0",
    "start gp-a",
    "rm gp-a.before-update",
    "create - r/ghost-protocol:1.1.0",
    "start id-7",
  ]);
  assert.equal(await h.step(), "idle");
});

test("the helper: an agent run pinned by digest (as get.sh runs it) is updated onto the new tag", async () => {
  const d = fakeDocker({ image: `r/ghost-protocol:1.0.0@sha256:${"e".repeat(64)}` });
  assert.equal(await helper(d).step(), "updated");
  assert.deepEqual(d.st.calls.slice(0, 4), ["pull r/ghost-protocol:1.1.0", "rename a1 gp-a.before-update", "stop a1", "create gp-a r/ghost-protocol:1.1.0"]);
});

test("the helper: a new version that fails its check is the way back; a pull that fails changes nothing", async () => {
  const d = fakeDocker({ newWorks: false });
  assert.equal(await helper(d).step(), "reverted");
  assert.equal(d.st.image, "r/ghost-protocol:1.0.0");
  assert.match(d.st.failed, /^update failed --reason 1\.1\.0 did not pass its check$/);
  const d2 = fakeDocker({ pullFails: true });
  d2.imageInspect = async () => null;
  assert.equal(await helper(d2).step(), "failed");
  assert.deepEqual(d2.st.calls, ["pull r/ghost-protocol:1.1.0"]);
  assert.match(d2.st.failed, /could not pull/);
  const d3 = fakeDocker();
  d3.st.running = false;
  assert.equal(await helper(d3).step(), "waiting", "no agent container: it waits");
});

for (const [how, attached] of Object.entries(ATTACHED)) {
  test(`the helper: the agent keeps its volume and key after an update and after the way back: ${how}`, async () => {
    const d = fakeDocker({ attached });
    assert.equal(await helper(d).step(), "updated");
    assert.deepEqual([d.st.version, d.st.data], ["1.1.0", attached.data]);
    const back = fakeDocker({ attached, newWorks: false });
    assert.equal(await helper(back).step(), "reverted");
    assert.deepEqual([back.st.version, back.st.data], ["1.0.0", attached.data]);
    for (const x of [d, back]) assert.ok(!x.st.calls.some((c) => c.includes("volumes")), "the agent's container is never removed with its volumes");
  });
}

test("the helper: a new version with another agent's key, or none, is the way back", async () => {
  const other = fakeDocker({ newKey: "cd".repeat(32) });
  assert.equal(await helper(other).step(), "reverted");
  assert.deepEqual([other.st.version, other.st.data], ["1.0.0", "gp-a-data"]);
  const none = fakeDocker();
  const { exec } = none;
  none.exec = async (n, cmd) => (cmd[1] === "status" && none.st.version === "1.1.0" ? { code: 0, stdout: JSON.stringify({ version: "1.1.0", state: "connecting", agent_pubkey: null }) } : exec(n, cmd));
  assert.equal(await helper(none).step(), "reverted");
  assert.equal(none.st.version, "1.0.0");
});

test("the helper: a new container that Docker does not make is the way back", async () => {
  const d = fakeDocker({ createFails: ":1.1.0" });
  assert.equal(await helper(d).step(), "reverted");
  assert.deepEqual([d.st.running, d.st.version, d.st.data], [true, "1.0.0", "gp-a-data"]);
});

test("the helper: an agent whose data or key cannot be told is not updated, and keeps running", async () => {
  const untouched = (d) => assert.deepEqual([d.st.running, d.st.version, d.st.calls], [true, "1.0.0", ["pull r/ghost-protocol:1.1.0"]]);
  const tmpfs = fakeDocker({ attached: { HostConfig: { Tmpfs: { "/data": "" } }, Mounts: [], data: "memory" } });
  assert.equal(await helper(tmpfs).step(), "failed");
  assert.match(tmpfs.st.failed, /cannot be told which volume or folder holds the agent's data/);
  untouched(tmpfs);
  const keyless = fakeDocker({ attached: { ...ATTACHED["-v, a named volume"], data: "elsewhere" } });
  keyless.st.data = "gp-a-data";
  assert.equal(await helper(keyless).step(), "failed");
  assert.match(keyless.st.failed, /public key could not be read/);
  untouched(keyless);
});

test("the mounts of the new container: what was given stays as given, and what Docker made or brought is attached by name", () => {
  const known = (Mounts) => dataKnown({ Mounts });
  assert.ok(known([vol("x")]) && known([{ Type: "bind", Source: "/srv/a", Destination: "/data", RW: true }]));
  assert.ok(!known([]) && !known(undefined) && !known([vol("")]) && !known([{ Type: "tmpfs", Source: "", Destination: "/data" }]) && !known([vol("x"), vol("y")]) && !known([vol("x", "/data/work")]));
  const sub = { Type: "volume", Source: "v", Target: "/data/", VolumeOptions: { Subpath: "a" } };
  assert.deepEqual(sameMounts({ HostConfig: { Mounts: [sub] }, Mounts: [vol("v")] }), { Binds: [], Mounts: [sub] }, "its options too");
  assert.deepEqual(sameMounts({ HostConfig: { Binds: ["C:/x:/host/x:ro", "gp-a-data:/data"], Tmpfs: { "/scratch": "size=1m" } }, Mounts: [vol("gp-a-data"), { Type: "bind", Source: "/x", Destination: "/host/x", RW: false }] }), {
    Binds: ["C:/x:/host/x:ro", "gp-a-data:/data"],
    Tmpfs: { "/scratch": "size=1m" },
  });
  assert.deepEqual(
    sameMounts({ HostConfig: { VolumesFrom: ["other"] }, Mounts: [vol(HASH), vol("cache", "/cache", false), { Type: "bind", Source: "/srv/b", Destination: "/b", RW: true }] }).Mounts,
    [
      { Type: "volume", Source: HASH, Target: "/data", ReadOnly: false },
      { Type: "volume", Source: "cache", Target: "/cache", ReadOnly: true },
      { Type: "bind", Source: "/srv/b", Target: "/b", ReadOnly: false },
    ],
  );
});

test("the helper's replacement removes the old helper with its nameless volume, and runs the same one on the new image", async () => {
  const calls = [];
  const bind = "/var/run/docker.sock:/var/run/docker.sock";
  const old = {
    Id: "old1",
    Name: "/gp-a.updater",
    Image: "sha:old",
    Config: { Image: "r/ghost-protocol:1.0.0", Env: [], Cmd: ["updater", "--target", "gp-a"] },
    HostConfig: { Binds: [bind], RestartPolicy: { Name: "unless-stopped" } },
  };
  const d = {
    async inspect(n) { return n === "old1" ? old : { Id: "me1", Config: { Image: "r/ghost-protocol:1.1.0" } }; },
    async imageInspect() { return { Config: { Env: [], Cmd: ["agent"] } }; },
    async remove(n, o) { calls.push(["rm", n, o]); },
    async rename(n, to) { calls.push(["rename", n, to]); },
    async create(n, cfg) { if (createFails) throw new Error("no space left"); calls.push(["create", n, cfg.Image, cfg.Cmd, cfg.HostConfig.Binds]); return "new1"; },
    async start(n) { calls.push(["start", n]); },
  };
  let createFails = false;
  assert.equal(await replaceHelper("old1", { d, self: "me", log: () => {} }), 0);
  assert.deepEqual(calls, [
    ["rename", "old1", "gp-a.updater.before-update"],
    ["create", "gp-a.updater", "r/ghost-protocol:1.1.0", ["updater", "--target", "gp-a"], [bind]],
    ["start", "gp-a.updater"],
    ["rm", "old1", { volumes: true }],
  ]);
  // Docker does not make the new one: the old one stays the helper.
  calls.length = 0;
  createFails = true;
  await assert.rejects(replaceHelper("old1", { d, self: "me", log: () => {} }), /no space left/);
  assert.deepEqual(calls, [["rename", "old1", "gp-a.updater.before-update"], ["rm", "gp-a.updater", { volumes: true }], ["rename", "old1", "gp-a.updater"]]);
  // Cut off between: the old one, under its other name, moves once more.
  calls.length = 0;
  createFails = false;
  old.Name = "/gp-a.updater.before-update";
  await replaceHelper("old1", { d, self: "me", log: () => {} });
  assert.deepEqual(calls.map((c) => c.slice(0, 2).join(" ")), ["rm gp-a.updater", "create gp-a.updater", "start gp-a.updater", "rm old1"]);
});

test("the Docker API client removes a container's nameless volumes only when asked", async () => {
  const sock = join(data, "docker-rm.sock");
  const seen = [];
  const srv = http.createServer((req, res) => {
    seen.push(`${req.method} ${req.url}`);
    res.writeHead(204).end();
  });
  await new Promise((r) => srv.listen(sock, r));
  try {
    const d = docker(sock);
    await d.remove("gp-a");
    await d.remove("gp-a.updater", { volumes: true });
  } finally {
    srv.close();
  }
  assert.deepEqual(seen, ["DELETE /containers/gp-a?force=true", "DELETE /containers/gp-a.updater?force=true&v=true"]);
});

test("the Docker API client over a unix socket: inspect, a 404, exec's stream", async () => {
  const sock = join(data, "docker.sock");
  const frame = (kind, text) => {
    const b = Buffer.from(text);
    const h = Buffer.alloc(8);
    h[0] = kind;
    h.writeUInt32BE(b.length, 4);
    return Buffer.concat([h, b]);
  };
  const srv = http.createServer((req, res) => {
    if (req.url === "/containers/gp-a/json") return res.end(JSON.stringify({ Name: "/gp-a" }));
    if (req.url === "/containers/gp-a/exec") return res.writeHead(201).end(JSON.stringify({ Id: "e1" }));
    if (req.url === "/exec/e1/start") return res.end(Buffer.concat([frame(1, "GP_X=1\n"), frame(2, "a log\n")]));
    if (req.url === "/exec/e1/json") return res.end(JSON.stringify({ ExitCode: 3 }));
    res.writeHead(404).end(JSON.stringify({ message: "No such container: x" }));
  });
  await new Promise((r) => srv.listen(sock, r));
  try {
    const d = docker(sock);
    assert.deepEqual(await d.inspect("gp-a"), { Name: "/gp-a" });
    assert.equal(await d.inspect("x"), null);
    assert.deepEqual(await d.exec("gp-a", ["gp"]), { code: 3, stdout: "GP_X=1\n", stderr: "a log\n" });
    await assert.rejects(d.start("x"), /No such container/);
  } finally {
    srv.close();
  }
  assert.deepEqual(demux(Buffer.alloc(0)), { stdout: "", stderr: "" });
});
