// gp brand (brand.mjs): a hosted agent's brand repository. The git side runs for real, as two machines that share one bare repository on disk as their relay (a file:// remote, no relay, no Claude); the Buzz side
// (channels, members, the `repo` tool, a query of the relay) is a stand-in that writes down what it was asked. Keys here are made for the test, and the pass is checked where it goes: git's environment alone.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { EventEmitter } from "node:events";

const data = mkdtempSync(join(tmpdir(), "gp-brand-"));
process.env.GP_DATA = data;
const { L } = await import("../layout.mjs");
const { keySigner } = await import("../signer.mjs");
const B = await import("../brand.mjs");
const { busyReasons } = await import("../pulse.mjs");
const { GpError, makeOut } = await import("../out.mjs");
const { generateSecretKey, getPublicKey, finalizeEvent, verifyEvent } = await import("nostr-tools/pure");
test.after(() => rmSync(data, { recursive: true, force: true }));

// git for the test's own checks, with none of the caller's settings.
const git = (cwd, ...args) => {
  const r = spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", ...args], { cwd, env: { PATH: process.env.PATH, HOME: data, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" }, encoding: "utf8" });
  return r.stdout.trim();
};
const write = (p, text) => {
  mkdirSync(join(p, ".."), { recursive: true });
  writeFileSync(p, text);
};

// ---- the git side: two machines, one relay ----

test("the brand repository: two machines against one relay, a case after another", async (t) => {
  const W = mkdtempSync(join(data, "relay-"));
  const bare = join(W, "relay.git");
  git(W, "init", "-q", "--bare", "--initial-branch=main", bare);
  const remote = () => `file://${bare}`;
  const events = [];
  const mach = (name) => {
    const dir = join(W, name, "brand");
    const stateFile = join(W, name, "brand.json");
    const machine = { short: `m${name}`, name, email: `${name}@example.com` };
    return {
      dir,
      stateFile,
      repo: new B.BrandRepo({ dir, stateFile, machine, remoteUrl: remote, log: (e, f) => events.push([e, f]), before: B.setupWriter(join(W, name, "ANSWERS.md"), machine) }),
    };
  };
  const a = mach("a");
  const b = mach("b");
  const tick = (m, integrate = true) => m.repo.tick(integrate);
  const state = (m, st) => {
    mkdirSync(join(m.stateFile, ".."), { recursive: true });
    writeFileSync(m.stateFile, JSON.stringify(st));
  };
  const remoteFile = (p) => git(bare, "show", `main:${p}`);
  const remoteFiles = () => git(bare, "ls-tree", "-r", "--name-only", "main").split("\n").join(" ");
  const markers = (m) => spawnSync("grep", ["-rIl", "--exclude-dir=.git", "-e", "^<<<<<<<", "-e", "^>>>>>>>", m.dir]).status === 0;
  write(join(a.dir, "profile.md"), "A profile v1\n");
  write(join(a.dir, "config.json"), '{"format": "a"}\n');
  write(join(b.dir, "profile.md"), "B profile before joining\n");
  write(join(W, "a", "ANSWERS.md"), "organization: Dry Water\n");
  write(join(W, "b", "ANSWERS.md"), "organization: Dry Water (b)\n");

  await t.test("the first machine makes the brand: what it has goes in as the first save", async () => {
    state(a, { status: "connecting", mode: "create", org: "Dry Water" });
    assert.equal(await tick(a), "saved");
    assert.equal(remoteFiles(), ".gitignore README.md config.json profile.md setup/ma.md");
    assert.equal(remoteFile("profile.md"), "A profile v1");
    assert.match(remoteFile("README.md"), /^# Dry Water: brand/);
    assert.equal(a.repo.state().status, "connected");
    assert.equal(readdirSync(join(W, "a")).filter((n) => n.startsWith("brand.before-repo-")).length, 1, "the folder from before is kept beside it");
  });

  await t.test("a second machine joins: the shared brand wins, its own folder from before stays beside it, unpushed", async () => {
    state(b, { status: "connecting", mode: "join" });
    assert.equal(await tick(b), "saved");
    assert.equal(readFileSync(join(b.dir, "profile.md"), "utf8"), "A profile v1\n");
    const before = readdirSync(join(W, "b")).find((n) => n.startsWith("brand.before-repo-"));
    assert.equal(readFileSync(join(W, "b", before, "profile.md"), "utf8"), "B profile before joining\n");
    assert.equal(remoteFile("profile.md"), "A profile v1");
    assert.equal(remoteFile("setup/mb.md").split("\n")[2], "organization: Dry Water (b)");
  });

  await t.test("two machines saving different files: both have both", async () => {
    write(join(a.dir, "notes/a.md"), "a1\n");
    write(join(b.dir, "notes/b.md"), "b1\n");
    assert.equal(await tick(a), "saved");
    assert.equal(await tick(b), "saved");
    assert.equal(await tick(a), "saved");
    for (const m of [a, b]) assert.equal(readFileSync(join(m.dir, "notes/a.md"), "utf8") + readFileSync(join(m.dir, "notes/b.md"), "utf8"), "a1\nb1\n");
  });

  await t.test("a clash keeps both versions and no conflict markers", async () => {
    write(join(a.dir, "profile.md"), "A v2\n");
    write(join(b.dir, "profile.md"), "B v2\n");
    assert.equal(await tick(a), "saved");
    assert.equal(await tick(b), "saved");
    assert.equal(readFileSync(join(b.dir, "profile.md"), "utf8"), "A v2\n");
    const copies = readdirSync(b.dir).filter((n) => /^profile\.from-mb-\d{8}-\d{6}\.md$/.test(n));
    assert.equal(copies.length, 1);
    assert.equal(readFileSync(join(b.dir, copies[0]), "utf8"), "B v2\n");
    assert.equal(markers(b), false);
    assert.equal(await tick(a), "saved");
    assert.equal(readFileSync(join(a.dir, copies[0]), "utf8"), "B v2\n");
  });

  await t.test("a running job: nothing merged under it, and its own changes still saved", async () => {
    write(join(a.dir, "notes/a.md"), "a2\n");
    assert.equal(await tick(a), "saved");
    write(join(b.dir, "notes/b.md"), "b2\n");
    assert.equal(await tick(b, false), "pending");
    assert.equal(readFileSync(join(b.dir, "notes/a.md"), "utf8"), "a1\n", "a's change was merged under b's job");
    assert.equal(git(b.dir, "rev-list", "--count", "origin/main..HEAD"), "1", "b's change is committed here");
    assert.equal(remoteFile("notes/b.md"), "b1", "b pushed without merging");
    assert.equal(await tick(b), "saved");
    assert.equal(readFileSync(join(b.dir, "notes/a.md"), "utf8"), "a2\n");
    assert.equal(remoteFile("notes/b.md"), "b2");
    write(join(b.dir, "notes/b.md"), "b3\n");
    assert.equal(await tick(b, false), "saved", "nothing new on the relay: the push does not wait for the job");
    assert.equal(remoteFile("notes/b.md"), "b3");
    assert.equal(await tick(a), "saved");
  });

  await t.test("relay down: nothing lost, saved when it came back", async () => {
    const away = `${bare}.away`;
    spawnSync("mv", [bare, away]);
    write(join(a.dir, "notes/a.md"), "a3\n");
    assert.equal(await tick(a), "failed");
    assert.equal(git(a.dir, "status", "--porcelain"), "", "the change is committed");
    assert.ok(a.repo.unsavedSince > 0 && a.repo.lastError !== "");
    spawnSync("mv", [away, bare]);
    assert.equal(await tick(a), "saved");
    assert.equal(remoteFile("notes/a.md"), "a3");
    assert.equal(a.repo.unsavedSince, 0);
    assert.equal(a.repo.lastError, "");
  });

  await t.test("a stale lock from a restart is cleared", async () => {
    const lock = join(a.dir, ".git/index.lock");
    writeFileSync(lock, "");
    const old = Date.now() / 1000 - 300;
    utimesSync(lock, old, old);
    write(join(a.dir, "notes/a.md"), "a4\n");
    assert.equal(await tick(a), "saved");
    assert.equal(existsSync(lock), false);
    assert.equal(remoteFile("notes/a.md"), "a4");
  });

  await t.test("a half-done merge from a restart is undone and merged keeping both", async () => {
    assert.equal(await tick(b), "saved");
    write(join(b.dir, "profile.md"), "B v4\n");
    assert.equal(await tick(b), "saved");
    write(join(a.dir, "profile.md"), "A v4\n");
    git(a.dir, "commit", "-qam", "a v4");
    git(a.dir, "fetch", "-q", "origin");
    spawnSync("git", ["-C", a.dir, "-c", "user.name=t", "-c", "user.email=t@example.com", "merge", "-q", "origin/main"], { env: { PATH: process.env.PATH, HOME: data } });
    assert.ok(existsSync(join(a.dir, ".git/MERGE_HEAD")) && /^<<<<<<</m.test(readFileSync(join(a.dir, "profile.md"), "utf8")), "set-up: no half-done merge");
    assert.equal(await tick(a), "saved");
    assert.equal(existsSync(join(a.dir, ".git/MERGE_HEAD")), false);
    assert.equal(markers(a), false);
    assert.equal(readFileSync(join(a.dir, "profile.md"), "utf8"), "B v4\n");
    const copy = readdirSync(a.dir).find((n) => /^profile\.from-ma-/.test(n));
    assert.equal(readFileSync(join(a.dir, copy), "utf8"), "A v4\n");
  });

  await t.test("video and big files stay on the machine", async () => {
    writeFileSync(join(a.dir, "big.bin"), Buffer.alloc(3_000_000));
    writeFileSync(join(a.dir, "clip.mp4"), "x");
    write(join(a.dir, "notes/small.md"), "small\n");
    assert.equal(await tick(a), "saved");
    const files = remoteFiles();
    assert.ok(!files.includes("big.bin") && !files.includes("clip.mp4"), files);
    assert.ok(files.includes("notes/small.md"));
    assert.match(readFileSync(join(a.dir, ".git/info/exclude"), "utf8"), /^\/big\.bin$/m);
  });

  await t.test("a lost brand folder comes back from the relay", async () => {
    rmSync(b.dir, { recursive: true, force: true });
    assert.equal(await tick(b), "pending");
    assert.equal(await tick(b), "saved");
    assert.equal(readFileSync(join(b.dir, "notes/small.md"), "utf8"), "small\n");
    assert.equal(readFileSync(join(b.dir, "profile.md"), "utf8"), "B v4\n");
  });

  await t.test("two machines saving at the same moment: nothing lost", async () => {
    await tick(a);
    await tick(b);
    write(join(a.dir, "notes/a.md"), "a5\n");
    write(join(b.dir, "notes/b.md"), "b5\n");
    const first = await Promise.all([tick(a), tick(b)]);
    for (const r of first) assert.ok(["saved", "pending"].includes(r), `a round said ${r}`);
    for (const m of [a, b, a, b]) await tick(m);
    assert.equal(remoteFile("notes/a.md") + remoteFile("notes/b.md"), "a5b5");
    assert.equal(readFileSync(join(a.dir, "notes/b.md"), "utf8") + readFileSync(join(b.dir, "notes/a.md"), "utf8"), "b5\na5\n");
  });

  await t.test("a round on a machine with no brand, or one that waits, does nothing", async () => {
    const c = mach("c");
    assert.equal(await tick(c), "none");
    state(c, { status: "waiting", waiting: { other: "x", since: 1, seen: [] } });
    assert.equal(await tick(c), "waiting");
    state(c, { status: "connecting", mode: "join" });
    assert.equal(await tick(c, false), "pending", "a machine that is working does not set the tree up");
    assert.equal(existsSync(c.dir), false);
  });
});

// ---- the pass, the names and the files ----

const secret = generateSecretKey();
const pub = getPublicKey(secret);
const ownerKey = generateSecretKey();
const owner = getPublicKey(ownerKey);
const AUTH = ["auth", owner, "kind=1", "a".repeat(128)];

test("the git pass is a NIP-98 event for the repository's URL, signed by the agent, with the owner's tag, and it travels in git's environment alone", async () => {
  const url = `https://relay.example/git/${pub}/dry-water-ab12.git`;
  const [[key, value]] = await B.gitPass({ signer: await keySigner(secret), authTag: AUTH }, url);
  assert.equal(key, `http.${url}.extraHeader`);
  const event = JSON.parse(Buffer.from(value.replace(/^Authorization: Nostr /, ""), "base64").toString());
  assert.equal(event.kind, 27235);
  assert.equal(event.pubkey, pub);
  assert.deepEqual(event.tags, [["u", url], ["method", "GET"], AUTH]);
  assert.ok(verifyEvent(event));
  assert.ok(Math.abs(event.created_at - Date.now() / 1000) < 5);
  const [[, bare]] = await B.gitPass({ signer: await keySigner(secret), authTag: null }, url);
  assert.equal(JSON.parse(Buffer.from(bare.replace(/^Authorization: Nostr /, ""), "base64").toString()).tags.length, 2, "no tag of the owner's when there is none");
  // a git started with it: the pass is in the environment, never in an argument, and no inherited git setting or trace comes along
  process.env.GIT_TRACE = "1";
  process.env.GIT_CONFIG_COUNT = "9";
  const seen = [];
  const spawnImpl = (cmd, args, o) => {
    seen.push({ cmd, args, env: o.env });
    const p = new EventEmitter();
    p.stdout = new EventEmitter();
    p.stderr = new EventEmitter();
    p.kill = () => {};
    setImmediate(() => p.emit("close", 0));
    return p;
  };
  const r = await B.runGit("/tmp", ["ls-remote", url], B.gitConfigEnv([["commit.gpgsign", "false"], [key, value]]), 1000, spawnImpl);
  delete process.env.GIT_TRACE;
  delete process.env.GIT_CONFIG_COUNT;
  assert.equal(r.code, 0);
  assert.deepEqual(seen[0].args, ["ls-remote", url]);
  assert.ok(!JSON.stringify(seen[0].args).includes("Nostr"));
  assert.equal(seen[0].env.GIT_CONFIG_COUNT, "2");
  assert.equal(seen[0].env.GIT_CONFIG_VALUE_1, value);
  assert.equal(seen[0].env.GIT_TRACE, undefined);
  assert.equal(seen[0].env.GIT_TERMINAL_PROMPT, "0");
  assert.equal(seen[0].env.GIT_CONFIG_GLOBAL, "/dev/null");
  assert.equal(B.scrub(`fatal: ${value} and extraHeader='${value}'`).includes(value.slice(30)), false);
});

test("names, URLs and copies", () => {
  assert.equal(B.repoUrl("wss://relay.example/", pub, "r-1"), `https://relay.example/git/${pub}/r-1.git`);
  assert.equal(B.repoUrl("ws://127.0.0.1:3000", pub, "r-1"), `http://127.0.0.1:3000/git/${pub}/r-1.git`);
  for (const ok of ["abc", "dry-water-ab12", "a1-"]) assert.ok(B.REPO_NAME.test(ok), ok);
  for (const bad of ["ab", "-abc", "ABC", "a_b", "a".repeat(49), "a b"]) assert.ok(!B.REPO_NAME.test(bad), bad);
  for (const org of ["Dry Water", "Ünï Côdé", "!!", "", "x"]) assert.ok(B.REPO_NAME.test(B.nameFor(org)), org);
  assert.match(B.nameFor("Dry Water Co, Ltd."), /^drywaterco(ltd)?-[a-z0-9]{4}$/);
  for (const ok of ["r", "dry-water.1_x", "A".repeat(64)]) assert.ok(B.REPO_TAG.test(ok), ok);
  for (const bad of [".x", "", "a b", "a/b", "a".repeat(65), "-x"]) assert.ok(!B.REPO_TAG.test(bad) || bad === "-x", bad);
  assert.equal(B.clashCopy("profile.md", "ab12cd34", "20261203-030102"), "profile.from-ab12cd34-20261203-030102.md");
  assert.equal(B.clashCopy("notes/rules", "m", "t"), "notes/rules.from-m-t");
  assert.equal(B.machineShort(pub), pub.slice(0, 8));
});

test("a media record: one file for each media file, in the machine's own folder, with the posts added to a list", () => {
  const dir = mkdtempSync(join(data, "rec-"));
  const p = B.mediaRecord(dir, "ab12cd34", "raw", "clip 1.mov", { size: "100" });
  assert.equal(p, join(dir, "media/ab12cd34/raw/clip_1.mov.json"));
  const first = JSON.parse(readFileSync(p, "utf8"));
  assert.deepEqual({ file: first.file, area: first.area, machine: first.machine, size: first.size }, { file: "clip 1.mov", area: "raw", machine: "ab12cd34", size: "100" });
  const at = statSync(p).mtimeMs;
  B.mediaRecord(dir, "ab12cd34", "raw", "clip 1.mov", { size: "100" });
  assert.equal(statSync(p).mtimeMs, at, "the same record is not written again");
  B.mediaRecord(dir, "ab12cd34", "raw", "clip 1.mov", { size: "200" });
  assert.equal(JSON.parse(readFileSync(p, "utf8")).size, "200");
  assert.equal(JSON.parse(readFileSync(p, "utf8")).firstSeen, first.firstSeen);
  B.mediaRecord(dir, "ab12cd34", "edited", "reel.mp4", { posted: { app: "instagram", link: "https://x.example/1" } });
  B.mediaRecord(dir, "ab12cd34", "edited", "reel.mp4", { posted: { app: "tiktok" } });
  assert.deepEqual(JSON.parse(readFileSync(join(dir, "media/ab12cd34/edited/reel.mp4.json"), "utf8")).posted, [{ app: "instagram", link: "https://x.example/1" }, { app: "tiktok" }]);
  assert.equal(B.mediaRecord(dir, "ab12cd34", "other", "x.mp4", {}), null);
  assert.equal(B.mediaRecord(dir, "ab12cd34", "raw", "", {}), null);
  assert.equal(B.mediaRecord(dir, "ab12cd34", "raw", "../../escape", {}), join(dir, "media/ab12cd34/raw/__.._escape.json"), "a name with slashes stays in the machine's folder");
  assert.ok(!existsSync(join(dir, "escape.json")));
});

test("the brand lock: one at a time, and a lock a crashed step left is taken over after ten minutes", () => {
  const lock = join(data, "one.lock");
  assert.equal(B.takeLock(lock), true);
  assert.equal(B.takeLock(lock), false);
  const old = Date.now() / 1000 - 700;
  utimesSync(lock, old, old);
  assert.equal(B.takeLock(lock), true);
  B.dropLock(lock);
  assert.equal(B.takeLock(lock), true);
  B.dropLock(lock);
});

// ---- the commands ----

const lines = [];
const out = makeOut({ write: (s) => lines.push(...s.split("\n").filter(Boolean)) }, { write() {} });
const run = async (argv, deps) => {
  lines.length = 0;
  const code = await B.brand(argv, out, deps);
  return { code, kv: Object.fromEntries(lines.filter((l) => /^GP_[A-Z_]+=/.test(l)).map((l) => [l.slice(3, l.indexOf("=")), l.slice(l.indexOf("=") + 1)])), lines: [...lines] };
};
const fail = async (argv, deps) => {
  try {
    await B.brand(argv, out, deps);
  } catch (e) {
    assert.ok(e instanceof GpError, String(e));
    return e;
  }
  assert.fail(`${argv.join(" ")} did not fail`);
};

const matches = (e, f) =>
  f.kinds.includes(e.kind) && (!f.authors || f.authors.includes(e.pubkey)) && Object.entries(f).every(([k, v]) => !k.startsWith("#") || e.tags.some((t) => t[0] === k.slice(1) && v.includes(t[1])));
const roster = (channel, members) => ({ kind: 39002, pubkey: "r".repeat(64), tags: [["d", channel], ...members.map(([k, role]) => ["p", k, "", role])] });
const repoEvent = (by, name, channel, extra = []) => ({ kind: 30617, pubkey: by, id: `e-${name}`, tags: [["d", name], ["name", name], ["buzz-channel", channel], ...extra] });

/** A stand-in for Buzz's own tools, which make channels and members, and for the relay's events: it writes down every call, and a brand repository sits on disk behind the clone. */
function world(over = {}) {
  const dir = mkdtempSync(join(data, "cmd-"));
  const w = {
    dir,
    calls: [],
    events: [],
    published: [],
    allowed: new Set(["repo"]),
    gitCalls: [],
    bare: join(dir, "relay.git"),
    stateFile: join(dir, "brand.json"),
    syncFile: join(dir, "sync.json"),
    lockDir: join(dir, "brand.lock"),
    brandDir: join(dir, "brand"),
    ...over,
  };
  git(dir, "init", "-q", "--bare", "--initial-branch=main", w.bare);
  const channel = "11111111-2222-4333-8444-555555555555";
  w.channel = channel;
  const rosterOfChannel = () => w.events.find((e) => e.kind === 39002 && e.tags.some((t) => t[0] === "d" && t[1] === channel));
  w.deps = {
    stateFile: w.stateFile,
    syncFile: w.syncFile,
    lockDir: w.lockDir,
    dir: w.brandDir,
    log: () => {},
    sleep: async () => {},
    identity: async () => ({ owner, relay: "wss://relay.example", signer: await keySigner(secret), agent: pub, authTag: AUTH, name: "Dry Water Agent" }),
    allowed: async () => w.allowed,
    query: async (filters) => {
      w.calls.push(["query", filters]);
      return w.events.filter((e) => filters.some((f) => matches(e, f)));
    },
    publish: async (template) => {
      w.published.push(template);
      const event = { ...template, pubkey: pub, id: `p${w.published.length}` };
      if (!w.bindsElsewhere) w.events.push(event);
      else w.events.push({ ...event, tags: event.tags.map((t) => (t[0] === "buzz-channel" ? ["buzz-channel", "elsewhere"] : t)) });
      return event;
    },
    buzz: async (name, args) => {
      w.calls.push([name, args]);
      if (name === "channel_create") {
        w.events.push(roster(channel, [[pub, w.makerRole ?? "owner"]]));
        return `Channel created ${channel}`;
      }
      if (name === "member_add") {
        for (const k of args.pubkeys) rosterOfChannel().tags.push(["p", k, "", args.role]);
        return "ok";
      }
      if (name === "member_list") return rosterOfChannel().tags.map((t) => t[1]).join(" ");
      throw new Error(`a tool this test does not stand in for: ${name}`);
    },
    git: async (cwd, args, extra) => {
      w.gitCalls.push({ args, extra });
      return args[0] === "clone" ? spawnSync("git", ["clone", "-q", ...args.slice(1)], { env: { PATH: process.env.PATH, HOME: data } }).status === 0 ? { code: 0, err: "" } : { code: 1, err: "no" } : { code: 0, err: "" };
    },
  };
  return w;
}
const stateOf = (w) => JSON.parse(readFileSync(w.stateFile, "utf8"));

test("gp brand status says where the brand stands, in each state", async () => {
  const w = world();
  let r = await run(["status"], w.deps);
  assert.equal(r.kv.BRAND, "none");
  assert.match(r.kv.BRAND_NOTE, /^No brand repository yet/);
  writeFileSync(w.stateFile, JSON.stringify({ status: "waiting", waiting: { other: "Machine One", since: Date.now() - 5 * 60_000, seen: [] } }));
  r = await run(["status"], w.deps);
  assert.equal(r.kv.BRAND, "waiting");
  assert.match(r.kv.BRAND_NOTE, /Machine One\), since 5 min ago/);
  writeFileSync(w.stateFile, JSON.stringify({ status: "connecting", channel: w.channel, repo: "dry-ab12" }));
  assert.match((await run(["status"], w.deps)).kv.BRAND_NOTE, /dry-ab12 \(channel 1111/);
  writeFileSync(w.stateFile, JSON.stringify({ status: "connected", channel: w.channel, repo: "dry-ab12", org: "Dry Water" }));
  r = await run(["status"], w.deps);
  assert.deepEqual([r.kv.BRAND, r.kv.BRAND_REPO, r.kv.BRAND_ORG, r.kv.BRAND_SAVED], ["connected", "dry-ab12", "Dry Water", "not-yet"]);
  writeFileSync(w.syncFile, JSON.stringify({ result: "failed", at: Date.now(), unsavedSince: Date.now() - 20 * 60_000 }));
  r = await run(["status"], w.deps);
  assert.equal(r.kv.BRAND_SAVED, "waiting");
  assert.match(r.kv.BRAND_NOTE, /changes waiting to save for 20 min/);
  writeFileSync(w.syncFile, JSON.stringify({ result: "saved", at: Date.now() - 60_000, unsavedSince: 0 }));
  assert.match((await run(["status"], w.deps)).kv.BRAND_NOTE, /everything saved \(last check 1 min ago\)/);
  writeFileSync(w.stateFile, "not json");
  assert.equal((await run(["status"], w.deps)).kv.BRAND, "none", "a state that is not one is none");
});

test("gp brand name suggests a free name, or checks the owner's", async () => {
  const w = world();
  const taken = (n) => ({ kind: 30617, pubkey: owner, tags: [["d", n]] });
  let r = await run(["name", "--organization", "Dry Water"], { ...w.deps, nameFor: () => "drywater-ab12" });
  assert.deepEqual([r.kv.BRAND_NAME, r.kv.BRAND_NAME_FREE], ["drywater-ab12", "yes"]);
  assert.match(r.kv.BRAND_NOTE, /wait for their yes before gp brand create/);
  const names = ["drywater-aaaa", "drywater-bbbb", "drywater-cccc"];
  w.events.push(taken("drywater-aaaa"), taken("drywater-bbbb"));
  r = await run(["name", "--organization", "Dry Water"], { ...w.deps, nameFor: () => names.shift() });
  assert.equal(r.kv.BRAND_NAME, "drywater-cccc", "a taken suggestion is skipped");
  const e = await fail(["name", "--organization", "Dry Water"], { ...w.deps, nameFor: () => "drywater-aaaa" });
  assert.equal(e.code, "no-free-name");
  r = await run(["name", "--name", "Dry-Water-1"], w.deps);
  assert.deepEqual([r.kv.BRAND_NAME, r.kv.BRAND_NAME_FREE], ["dry-water-1", "yes"]);
  w.events.push(taken("dry-water-1"));
  r = await run(["name", "--name", "dry-water-1"], w.deps);
  assert.equal(r.kv.BRAND_NAME_FREE, "no");
  assert.equal((await fail(["name", "--name", "x_y"], w.deps)).code, "bad-name");
  assert.equal((await fail(["name"], w.deps)).code, "usage");
  assert.equal((await fail(["name", "--name", "abc", "--organization", "Dry"], w.deps)).code, "usage");
  assert.equal((await fail(["name", "--organization", "  "], w.deps)).code, "usage");
});

test("gp brand create makes the private channel, adds the owner as admin, announces the repository in it, and tells the machine to move the brand in; the pass reaches git's environment alone", async () => {
  const w = world();
  const r = await run(["create", "--name", "Dry-Water-ab12", "--organization", "Dry Water"], w.deps);
  assert.deepEqual(w.calls.map(([n]) => n).filter((n) => n === "channel_create" || n === "member_add" || n === "repo"), ["channel_create", "member_add"], "Buzz's repo tool is not used: a box's can not give git access");
  const [, made] = w.calls.find(([n]) => n === "channel_create");
  assert.deepEqual([made.name, made.visibility], ["Dry Water brand", "private"]);
  assert.deepEqual(w.calls.find(([n]) => n === "member_add")[1], { channel: w.channel, pubkeys: [owner], role: "admin" });
  assert.equal(w.published.length, 1);
  const [announced] = w.published;
  assert.equal(announced.kind, 30617);
  assert.deepEqual(announced.tags, [["d", "dry-water-ab12"], ["name", "dry-water-ab12"], ["buzz-channel", w.channel], ["buzz-protect", "refs/heads/**", "no-force-push", "no-delete"], AUTH]);
  assert.deepEqual(stateOf(w), { status: "connecting", mode: "create", channel: w.channel, repoOwner: pub, repo: "dry-water-ab12", org: "Dry Water" });
  assert.deepEqual([r.kv.BRAND, r.kv.BRAND_REPO, r.kv.BRAND_CHANNEL], ["connecting", "dry-water-ab12", w.channel]);
  const probe = w.gitCalls.find((c) => c.args[0] === "ls-remote");
  assert.equal(probe.args[1], `https://relay.example/git/${pub}/dry-water-ab12.git`);
  assert.ok(Object.values(probe.extra).some((v) => v.startsWith("Authorization: Nostr ")));
  assert.equal(probe.extra.GIT_CONFIG_VALUE_1, "false", "no links in anything git checks out");
  assert.ok(!probe.args.join(" ").includes("Nostr"));
  const everything = lines.join("\n") + readFileSync(w.stateFile, "utf8");
  assert.ok(!everything.includes("Nostr"), "no pass is said or kept");
  assert.equal(existsSync(w.lockDir), false, "the lock is dropped");
});

test("gp brand create: the owner must have allowed `repo`, and without it nothing is made; a name must be free and well made; one brand for a machine", async () => {
  const w = world({ allowed: new Set() });
  let e = await fail(["create", "--name", "dry-water-ab12", "--organization", "Dry Water"], w.deps);
  assert.equal(e.code, "repo-not-allowed");
  assert.match(e.message, /\/allow repo/);
  assert.deepEqual(w.calls, [], "nothing was asked of Buzz, and no channel was made");
  assert.deepEqual(w.published, []);
  w.allowed = new Set(["delete", "channel_delete"]);
  assert.equal((await fail(["create", "--name", "dry-water-ab12", "--organization", "Dry Water"], w.deps)).code, "repo-not-allowed", "other tools the owner allowed are not `repo`");
  w.allowed = new Set(["repo"]);
  assert.equal((await fail(["create", "--name", "Dry Water", "--organization", "Dry Water"], w.deps)).code, "bad-name");
  assert.equal((await fail(["create", "--name", "dry-water-ab12"], w.deps)).code, "usage");
  w.events.push(repoEvent(owner, "dry-water-ab12", "other-channel"));
  assert.equal((await fail(["create", "--name", "dry-water-ab12", "--organization", "Dry Water"], w.deps)).code, "name-taken");
  assert.deepEqual(w.calls.filter(([n]) => n === "channel_create"), [], "a taken name makes no channel");
  w.events.length = 0;
  writeFileSync(w.stateFile, JSON.stringify({ status: "connected", repo: "other" }));
  e = await fail(["create", "--name", "dry-water-ab12", "--organization", "Dry Water"], w.deps);
  assert.equal(e.code, "brand-exists");
  assert.equal(existsSync(w.lockDir), false);
  assert.equal(B.takeLock(w.lockDir), true);
  writeFileSync(w.stateFile, JSON.stringify({ status: "none" }));
  assert.equal((await fail(["create", "--name", "dry-water-ab12", "--organization", "Dry Water"], w.deps)).code, "brand-busy");
  B.dropLock(w.lockDir);
  const ok = world();
  assert.equal((await run(["create", "--name", "dry-water-ab12", "--organization", "Dry Water"], ok.deps)).kv.BRAND, "connecting", "with `repo` allowed it works");
});

test("gp brand create waits a few reads for the relay to show the channel's roster, and not for ever", async () => {
  const w = world();
  let late = 3;
  const query = w.deps.query;
  w.deps.query = async (filters) => (filters.some((f) => f.kinds.includes(39002)) && late-- > 0 ? [] : query(filters));
  const slept = [];
  w.deps.sleep = async (ms) => slept.push(ms);
  await run(["create", "--name", "dry-water-ab12", "--organization", "Dry Water"], w.deps);
  assert.equal(stateOf(w).status, "connecting", "the roster came on the fourth read");
  assert.deepEqual(slept.filter((ms) => ms === 400), [400, 400, 400]);
  const never = world();
  const q2 = never.deps.query;
  let reads = 0;
  never.deps.query = async (filters) => (filters.some((f) => f.kinds.includes(39002)) ? (reads++, []) : q2(filters));
  never.deps.sleep = async () => {};
  assert.equal((await fail(["create", "--name", "dry-water-ab12", "--organization", "Dry Water"], never.deps)).code, "not-admin");
  assert.equal(reads, 5, "five reads, then it stops");
});

test("gp brand create: a retry makes no second channel and no second repository, and every refusal is its own word", async () => {
  const w = world();
  let silent = true;
  const git404 = w.deps.git;
  w.deps.git = async (cwd, args, extra) => (args[0] === "ls-remote" && silent ? { code: 128, err: "not found" } : git404(cwd, args, extra));
  let e = await fail(["create", "--name", "dry-water-ab12", "--organization", "Dry Water"], w.deps);
  assert.equal(e.code, "repo-silent", "a repository that does not answer says to try again");
  assert.equal(stateOf(w).pendingChannel, w.channel, "the channel is kept for the retry");
  assert.equal(w.calls.filter(([n]) => n === "channel_create").length, 1);
  assert.equal(w.published.length, 1);
  w.calls.length = 0;
  silent = false;
  await run(["create", "--name", "dry-water-ab12", "--organization", "Dry Water"], w.deps);
  assert.equal(w.calls.filter(([n]) => n === "channel_create").length, 0, "the retry makes no second channel");
  assert.equal(w.published.length, 1, "the repository that is there is not announced again");
  assert.equal(stateOf(w).status, "connecting");
  // a repository of the agent's with that name, bound to another channel: not this one
  const w2 = world();
  w2.events.push(repoEvent(pub, "dry-water-ab12", "elsewhere"));
  assert.equal((await fail(["create", "--name", "dry-water-ab12", "--organization", "Dry Water"], w2.deps)).code, "name-taken");
  // the agent does not lead the channel it made, and its owner does not either (the relay never shows them as owner or admin, even after the retries)
  const w3 = world({ makerRole: "member" });
  const buzz3 = w3.deps.buzz;
  w3.deps.buzz = async (name, args) => buzz3(name, name === "member_add" ? { ...args, role: "member" } : args);
  e = await fail(["create", "--name", "dry-water-ab12", "--organization", "Dry Water"], w3.deps);
  assert.equal(e.code, "not-admin");
  assert.deepEqual(w3.published, []);
  // the channel has a repository already, by its admin
  const w4 = world();
  const buzz4 = w4.deps.buzz;
  w4.deps.buzz = async (name, args) => {
    const r = await buzz4(name, args);
    if (name === "member_add") w4.events.push(repoEvent(owner, "theirs", w4.channel));
    return r;
  };
  assert.equal((await fail(["create", "--name", "dry-water-ab12", "--organization", "Dry Water"], w4.deps)).code, "channel-has-repo");
  assert.deepEqual(w4.published, []);
  // the relay binds the repository to another channel
  const w5 = world({ bindsElsewhere: true });
  assert.equal((await fail(["create", "--name", "dry-water-ab12", "--organization", "Dry Water"], w5.deps)).code, "repo-failed");
  // a publish that fails, with a pass in its words
  const w6 = world();
  w6.deps.publish = async () => {
    throw new Error(`denied Authorization: Nostr ${"Z".repeat(40)}`);
  };
  e = await fail(["create", "--name", "dry-water-ab12", "--organization", "Dry Water"], w6.deps);
  assert.equal(e.code, "repo-failed");
  assert.ok(!e.message.includes("Z".repeat(20)), "a pass in an error is scrubbed");
  // the owner could not be added, and is not in the channel
  const w7 = world();
  const buzz7 = w7.deps.buzz;
  w7.deps.buzz = async (name, args) => {
    if (name === "member_add") throw new Error("no");
    return buzz7(name, args);
  };
  assert.equal((await fail(["create", "--name", "dry-water-ab12", "--organization", "Dry Water"], w7.deps)).code, "owner-not-added");
  // the owner is in the channel already
  const w8 = world();
  const buzz8 = w8.deps.buzz;
  w8.deps.buzz = async (name, args) => {
    if (name === "member_add") {
      w8.events.find((e2) => e2.kind === 39002).tags.push(["p", owner, "", "admin"]);
      throw new Error("already a member");
    }
    return buzz8(name, args);
  };
  await run(["create", "--name", "dry-water-ab12", "--organization", "Dry Water"], w8.deps);
  assert.equal(stateOf(w8).status, "connecting");
});

test("who may bind a repository to a channel: its admins, and the agents they own; a plain member, or a tag that is not the owner's for this agent, binds nothing", async () => {
  const { signAuthTag } = await import("../nipoa.mjs");
  const channel = "11111111-2222-4333-8444-555555555555";
  const agent2Key = generateSecretKey();
  const agent2 = getPublicKey(agent2Key);
  const member = getPublicKey(generateSecretKey());
  const query = async (rows, filters) => rows.filter((e) => filters.some((f) => matches(e, f)));
  const signed = (key, tags, kind = 30617) => finalizeEvent({ kind, created_at: Math.floor(Date.now() / 1000), content: "", tags }, key);
  const tagFor = (agent, conditions = "") => signAuthTag(ownerKey, agent, conditions);
  const base = (name) => [["d", name], ["name", name], ["buzz-channel", channel]];
  assert.deepEqual(await B.rosterOf(async () => [roster(channel, [[owner, "admin"], [member, ""]])], channel), [{ pubkey: owner, role: "admin" }, { pubkey: member, role: "member" }]);
  assert.equal(await B.attestedOwner(signed(agent2Key, [...base("a"), tagFor(agent2)])), owner);
  assert.equal(await B.attestedOwner(signed(agent2Key, [...base("a"), tagFor(agent2, "kind=30617")])), owner);
  assert.equal(await B.attestedOwner(signed(agent2Key, [...base("a"), tagFor(agent2, "kind=1")])), undefined, "a condition that is not the event's own kind");
  assert.equal(await B.attestedOwner(signed(agent2Key, [...base("a"), tagFor(agent2), tagFor(agent2)])), undefined, "two tags");
  assert.equal(await B.attestedOwner(signed(agent2Key, [...base("a"), tagFor(pub)])), undefined, "a tag for another agent");
  assert.equal(await B.attestedOwner(signed(agent2Key, base("a"))), undefined, "no tag");
  const rows = [
    roster(channel, [[owner, "admin"], [pub, "owner"], [member, "member"], [agent2, "member"]]),
    signed(ownerKey, base("by-the-owner")),
    signed(secret, [...base("by-an-owner-role-agent")]),
    signed(agent2Key, [...base("by-the-owners-agent"), tagFor(agent2)]),
    signed(agent2Key, [...base("with-a-tag-for-another"), tagFor(pub)]),
    signed(generateSecretKey(), base("by-a-stranger")),
    { ...signed(ownerKey, base("elsewhere")), tags: [["d", "elsewhere"], ["buzz-channel", "another"]] },
    { ...signed(ownerKey, base("two-channels")), tags: [["d", "two-channels"], ["buzz-channel", "another"], ["buzz-channel", channel]] },
  ];
  rows[4].pubkey = agent2;
  const found = await B.repositoriesOf((f) => query(rows, f), channel);
  assert.deepEqual(found.map((e) => e.tags[0][1]).sort(), ["by-an-owner-role-agent", "by-the-owner", "by-the-owners-agent"].sort());
  assert.deepEqual(await B.repositoriesOf((f) => query([], f), channel), []);
  assert.ok(!found.some((e) => e.tags[0][1] === "two-channels"), "a repository belongs to the channel of its first buzz-channel tag, though the relay finds it by any");
  assert.equal(B.leads([{ pubkey: member, role: "member" }], member, undefined), false);
  assert.equal(B.leads([{ pubkey: owner, role: "admin" }], agent2, owner), true);
  assert.equal(B.leads([{ pubkey: owner, role: "admin" }], agent2, undefined), false);
});

test("gp brand wait, look and join: a later machine waits to be added, looks at the brand it was added to, and joins it only with the owner's `repo`", async () => {
  const w = world();
  const chan = "99999999-2222-4333-8444-555555555555";
  const stranger = getPublicKey(generateSecretKey());
  w.events.push(roster(chan, [[owner, "admin"], [pub, "member"], [stranger, "member"]]), repoEvent(owner, "brand-1", chan), repoEvent(stranger, "not-theirs", chan));
  let r = await run(["wait", "--other", "Machine One"], w.deps);
  assert.equal(r.kv.BRAND, "waiting");
  assert.match(r.kv.BRAND_NOTE, /Waiting for Machine One\. This machine is already in 1 channel\(s\) with a repository \(99999999/);
  assert.deepEqual(stateOf(w).waiting.seen, [chan]);
  assert.equal((await fail(["wait"], w.deps)).code, "usage");
  r = await run(["look"], w.deps);
  assert.equal(r.kv.BRAND_CHANNELS, chan);
  // a repository with a brand in it, the one the channel's admin bound
  const seed = mkdtempSync(join(data, "seed-"));
  git(seed, "init", "-q", "--initial-branch=main");
  write(join(seed, "README.md"), "# Dry Water: brand\n\nThe brand.\n");
  write(join(seed, "profile.md"), "We make water.\n");
  write(join(seed, "setup/m1.md"), "Machine: One (m1)\n\norganization: Dry Water\n");
  git(seed, "add", "-A");
  git(seed, "commit", "-qm", "seed");
  git(seed, "push", "-q", w.bare, "HEAD:refs/heads/main");
  // git here is the stand-in's: ls-remote answers, a clone copies the bare repository
  w.deps.git = async (cwd, args, extra) => {
    w.gitCalls.push({ args, extra });
    if (args[0] !== "clone") return { code: 0, err: "" };
    const target = args[args.length - 1];
    return spawnSync("git", ["clone", "-q", w.bare, target], { env: { PATH: process.env.PATH, HOME: data } }).status === 0 ? { code: 0, err: "" } : { code: 1, err: "no" };
  };
  w.allowed = new Set();
  assert.equal((await fail(["look", chan], w.deps)).code, "repo-not-allowed");
  assert.equal((await fail(["join", chan], w.deps)).code, "repo-not-allowed");
  w.allowed = new Set(["repo"]);
  r = await run(["look", chan], w.deps);
  assert.equal(r.kv.BRAND_REPO, "brand-1", "the repository a plain member announced is not the channel's");
  const said = r.lines.join("\n");
  assert.match(said, /Repository brand-1 in channel 99999999/);
  assert.match(said, /Title: Dry Water: brand/);
  assert.match(said, /Setup answers \(m1\.md\):\nMachine: One \(m1\)/);
  assert.match(said, /Brand profile \(start\):\nWe make water\./);
  assert.ok(!said.includes("Nostr"));
  const cloneCall = w.gitCalls.find((c) => c.args[0] === "clone");
  assert.equal(cloneCall.args[4], `https://relay.example/git/${owner}/brand-1.git`);
  assert.deepEqual(cloneCall.args.slice(0, 4), ["clone", "-q", "--depth", "1"]);
  assert.ok(!cloneCall.args.join(" ").includes("Nostr"));
  r = await run(["join", chan], w.deps);
  assert.deepEqual(stateOf(w), { status: "connecting", mode: "join", channel: chan, repoOwner: owner, repo: "brand-1" });
  assert.equal(r.kv.BRAND, "connecting");
  assert.equal((await fail(["join", chan], w.deps)).code, "brand-exists");
  assert.equal((await fail(["join"], w.deps)).code, "usage");
  assert.equal(existsSync(w.lockDir), false);
});

test("gp brand join: a channel with no repository, with several, or one that does not answer joins nothing", async () => {
  const w = world();
  const chan = "99999999-2222-4333-8444-555555555555";
  assert.equal((await fail(["join", chan], w.deps)).code, "no-repo");
  const second = getPublicKey(generateSecretKey());
  w.events.push(roster(chan, [[owner, "admin"], [second, "admin"]]), repoEvent(owner, "one", chan), repoEvent(second, "two", chan));
  const e = await fail(["join", chan], w.deps);
  assert.equal(e.code, "choose-repo");
  assert.ok(e.message.includes(`${owner}/one`) && e.message.includes(`${second}/two`));
  w.deps.git = async () => ({ code: 128, err: "no" });
  assert.equal((await fail(["join", chan, "--repo", `${second}/two`], w.deps)).code, "repo-silent");
  assert.equal(existsSync(w.stateFile), false, "no state was written");
  assert.equal(existsSync(w.lockDir), false);
  // a name that is not one is not put in a URL
  const w2 = world();
  w2.events.push(roster(chan, [[owner, "admin"]]), repoEvent(owner, "..%2f..", chan));
  assert.equal((await fail(["join", chan], w2.deps)).code, "repo-unreadable");
});

test("gp brand media and posted write the machine's own records", async () => {
  const w = world();
  const short = pub.slice(0, 8);
  const r = await run(["media", "raw", "clip 1.mov", "size=100", "note=for the intro"], w.deps);
  assert.equal(r.kv.BRAND_RECORD, join(w.brandDir, "media", short, "raw", "clip_1.mov.json"));
  assert.deepEqual(JSON.parse(readFileSync(r.kv.BRAND_RECORD, "utf8")).note, "for the intro");
  await run(["posted", "edited/reel.mp4", "instagram", "https://x.example/1"], w.deps);
  await run(["posted", "reel.mp4", "tiktok"], w.deps);
  const rec = JSON.parse(readFileSync(join(w.brandDir, "media", short, "edited", "reel.mp4.json"), "utf8"));
  assert.deepEqual(rec.posted.map((p) => [p.app, p.link]), [["instagram", "https://x.example/1"], ["tiktok", undefined]]);
  assert.match(rec.posted[0].at, /^\d{4}-\d\d-\d\dT/);
  for (const bad of [["media", "other", "x.mov"], ["media", "raw"], ["media", "raw", "x.mov", "posted=1"], ["media", "raw", "x.mov", "file=y"], ["media", "raw", "x.mov", "novalue"], ["posted", "x.mp4"], ["posted", "a", "b", "c", "d"]])
    assert.ok(["usage", "bad-media"].includes((await fail(bad, w.deps)).code), bad.join(" "));
});

test("gp brand sync does one round and says what it did; an unknown command is a usage", async () => {
  const w = world();
  const seen = [];
  const repo = { unsavedSince: 0, lastError: "", tick: async (integrate) => (seen.push(integrate), "saved") };
  let r = await run(["sync"], { ...w.deps, repo, idle: () => true });
  assert.equal(r.kv.BRAND_ROUND, "saved");
  r = await run(["sync"], { ...w.deps, repo, idle: () => false });
  assert.deepEqual(seen, [true, false]);
  const sync = JSON.parse(readFileSync(w.syncFile, "utf8"));
  assert.deepEqual([sync.result, sync.unsavedSince], ["saved", 0]);
  repo.tick = async () => ((repo.unsavedSince = 5), (repo.lastError = "fetch: no"), "failed");
  assert.equal((await run(["sync"], { ...w.deps, repo, idle: () => true })).code, 1);
  assert.deepEqual(JSON.parse(readFileSync(w.syncFile, "utf8")), { result: "failed", at: JSON.parse(readFileSync(w.syncFile, "utf8")).at, unsavedSince: 5, error: "fetch: no" });
  repo.tick = async () => "none";
  rmSync(w.syncFile);
  await run(["sync"], { ...w.deps, repo, idle: () => true });
  assert.equal(existsSync(w.syncFile), false, "a machine with no brand writes no status");
  for (const bad of [[], ["frobnicate"], ["status", "x"], ["watch", "x"]]) assert.equal((await fail(bad, w.deps)).code, "usage");
});

// ---- the watch ----

/** A repository's stand-in with scripted rounds, and a clock the test moves. */
function stage(over = {}) {
  const clock = { t: 1_000_000 };
  const rounds = [];
  const told = [];
  const dir = mkdtempSync(join(data, "watch-"));
  const stateFile = join(dir, "brand.json");
  const repo = {
    unsavedSince: 0,
    lastError: "",
    state: () => B.readState(stateFile),
    setState: (st) => B.writeState(st, stateFile),
    unsavedFor: (now) => (repo.unsavedSince ? now - repo.unsavedSince : 0),
    tick: async (integrate) => {
      rounds.push([clock.t, integrate]);
      return repo.result?.() ?? "saved";
    },
    ...over,
  };
  const syncFile = join(dir, "sync.json");
  const base = { repo, id: { agent: pub }, query: async () => [], syncFile, now: () => clock.t, tell: async (t) => told.push(t), idle: () => true, poll: 1, firstWaitMs: 50,
    sleep: async () => {
      await new Promise((r) => setImmediate(r));
      clock.t += 10_000;
    },
  };
  return { clock, rounds, told, repo, base, stateFile, syncFile };
}

test("the watch: a round at the start, one a minute, one every 15 seconds while something is unsaved, and a merge only while the agent is idle", async () => {
  const s = stage();
  let n = 0;
  await B.watch({ ...s.base, until: () => ++n > 40 });
  const first = s.rounds[0][0];
  const gaps = s.rounds.slice(1).map(([t], i) => t - s.rounds[i][0]);
  assert.ok(gaps.every((g) => g >= 60_000 && g <= 70_000), `rounds a minute apart: ${gaps}`);
  assert.equal(first, 1_000_000, "the first round is at the start");
  assert.equal(JSON.parse(readFileSync(s.syncFile, "utf8")).result, "saved");
  // unsaved changes: quicker rounds; busy: no merge
  const u = stage();
  u.repo.result = () => ((u.repo.unsavedSince = u.clock.t - 1), "failed");
  let m = 0;
  let working = true;
  await B.watch({ ...u.base, idle: () => !working, until: () => ++m > 30 });
  const g2 = u.rounds.slice(1).map(([t], i) => t - u.rounds[i][0]);
  assert.ok(g2.every((g) => g >= 15_000 && g <= 20_000), `rounds every 15 seconds while unsaved: ${g2}`);
  assert.ok(u.rounds.every(([, integrate]) => integrate === false), "no merge while the agent works");
  working = false;
  u.rounds.length = 0;
  m = 0;
  await B.watch({ ...u.base, idle: () => !working, until: () => ++m > 3 });
  assert.equal(u.rounds[0][1], true);
  assert.deepEqual(JSON.parse(readFileSync(u.syncFile, "utf8")).result, "failed");
});

test("the watch: the first round is never waited for more than the limit, and one round runs at a time", async () => {
  const s = stage();
  let release;
  s.repo.tick = (integrate) => {
    s.rounds.push([s.clock.t, integrate]);
    return new Promise((r) => (release = () => r("saved")));
  };
  let n = 0;
  await B.watch({ ...s.base, until: () => ++n > 30, firstWaitMs: 5 });
  assert.equal(s.rounds.length, 1, "a round that has not ended is not started again");
  release();
});

test("the watch: a machine that waits to join is added to a channel with a repository; one note, once, and the channel is seen", async () => {
  const s = stage();
  const chan = "99999999-2222-4333-8444-555555555555";
  const old = "00000000-2222-4333-8444-555555555555";
  s.repo.setState({ status: "waiting", waiting: { other: "One", since: 1, seen: [old] } });
  let events = [{ kind: 39002, tags: [["d", old], ["p", pub]] }, { kind: 30617, tags: [["d", "r"], ["buzz-channel", old]] }];
  const query = async (filters) => events.filter((e) => filters.some((f) => f.kinds.includes(e.kind)));
  let n = 0;
  await B.watch({ ...s.base, query, look: 20_000, until: () => ++n > 10 });
  assert.equal(B.brandNote({ file: s.stateFile }), null, "nothing is said about a channel it was in before it waited");
  events = [...events, { kind: 39002, tags: [["d", chan], ["p", pub]] }, { kind: 30617, tags: [["d", "r2"], ["buzz-channel", chan]] }];
  n = 0;
  await B.watch({ ...s.base, query, look: 20_000, until: () => ++n > 10 });
  const note = B.brandNote({ file: s.stateFile, tell: (verb, rest) => `${verb} the owner${rest}` });
  assert.match(B.brandNote({ file: s.stateFile }).text, /look <channel>`\. Your settings name no owner, .*write nothing about this on Buzz, in no DM and in no room\.$/, "no owner: nothing to ask, and no join");
  assert.equal(note.key, `brand ${chan}`);
  assert.match(note.text, /^\[GHOST Protocol\] This machine was just added to channel 99999999-2222-4333-8444-555555555555, which holds a repository\./);
  assert.match(note.text, /gp brand look <channel>.*Ask the owner, whether it is the brand.*only after their yes/);
  assert.deepEqual(s.repo.state().waiting.seen, [old, chan]);
  note.mark();
  assert.equal(B.brandNote({ file: s.stateFile }), null, "told once");
  assert.deepEqual(s.repo.state().waiting.found, []);
  await B.watch({ ...s.base, query, look: 20_000, until: () => ++n > 20 });
  assert.equal(B.brandNote({ file: s.stateFile }), null, "and not again by a later look");
  // a machine that is not waiting hears nothing
  s.repo.setState({ status: "connected", repo: "r" });
  assert.deepEqual(await B.lookForBrand({ repo: s.repo, id: { agent: pub }, query }), []);
  assert.equal(B.brandNote({ file: s.stateFile }), null);
});

test("the watch: the owner is told once when a change could not be saved for an hour, and told again only after it was saved in between", async () => {
  const s = stage();
  s.repo.result = () => "failed";
  s.repo.unsavedSince = s.clock.t;
  let n = 0;
  await B.watch({ ...s.base, tellAfter: 3_600_000, until: () => ++n > 500 });
  assert.deepEqual(s.told, ["I couldn't save your brand changes yet. Nothing is lost, and I'll keep trying."]);
  s.repo.unsavedSince = 0;
  n = 0;
  await B.watch({ ...s.base, tellAfter: 3_600_000, until: () => ++n > 5 });
  s.repo.unsavedSince = s.clock.t;
  n = 0;
  await B.watch({ ...s.base, tellAfter: 3_600_000, until: () => ++n > 500 });
  assert.equal(s.told.length, 2);
  // a failure to tell is a line in the log and not the end of the watch
  const t = stage();
  t.repo.unsavedSince = t.clock.t;
  const logged = [];
  n = 0;
  await B.watch({ ...t.base, tellAfter: 20_000, log: (l) => logged.push(l), tell: async () => Promise.reject(new Error("no dm")), until: () => ++n > 20 });
  assert.ok(logged.some((l) => /the owner was not told: no dm/.test(l)));
  // a pass in what a failed word to the owner or a failed look says is scrubbed from the log, as it is from everything else
  const u = stage();
  u.repo.unsavedSince = u.clock.t;
  const logged2 = [];
  n = 0;
  await B.watch({ ...u.base, tellAfter: 20_000, log: (l) => logged2.push(l), tell: async () => Promise.reject(new Error(`denied Authorization: Nostr ${"Z".repeat(40)}`)), until: () => ++n > 20 });
  assert.ok(logged2.some((l) => /the owner was not told: denied/.test(l)) && !logged2.join("\n").includes("Z".repeat(20)), logged2.join(" | "));
});

test("unsaved brand changes hold the machine awake for five minutes, and no longer", () => {
  const now = Date.now();
  const keep = (since) => writeFileSync(L.brandSync, JSON.stringify({ result: "failed", at: now, unsavedSince: since }));
  mkdirSync(join(L.brandSync, ".."), { recursive: true });
  const reasons = () => busyReasons({ env: {}, now, proc: join(data, "no-proc") });
  assert.ok(!reasons().includes("brand"), "no status, no brand reason");
  keep(now - 60_000);
  assert.ok(reasons().includes("brand"));
  keep(now - 6 * 60_000);
  assert.ok(!reasons().includes("brand"));
  keep(0);
  assert.ok(!reasons().includes("brand"));
  writeFileSync(L.brandSync, "not json");
  assert.ok(!reasons().includes("brand"));
});

test("the owner's `/allow repo` is read from the guard's own file, signed by the owner: no file, or a file the agent made, allows nothing", async () => {
  const w = world();
  const deps = { ...w.deps, allowed: undefined };
  const chan = w.channel;
  const body = ["create", "--name", "dry-water-ab12", "--organization", "Dry Water"];
  assert.equal((await fail(body, deps)).code, "repo-not-allowed", "no file");
  const signed = (key, content) => finalizeEvent({ kind: 9, created_at: Math.floor(Date.now() / 1000), tags: [["h", chan]], content }, key);
  mkdirSync(join(L.guard, ".."), { recursive: true });
  writeFileSync(L.guard, JSON.stringify({ event: signed(secret, "/allow repo") }));
  assert.equal((await fail(body, deps)).code, "repo-not-allowed", "signed by the agent itself");
  writeFileSync(L.guard, JSON.stringify({ event: signed(ownerKey, "/allow channel_delete") }));
  assert.equal((await fail(body, deps)).code, "repo-not-allowed", "the owner allowed another tool");
  writeFileSync(L.guard, JSON.stringify({ event: signed(ownerKey, "/allow repo") }));
  assert.equal((await run(body, deps)).kv.BRAND, "connecting");
  rmSync(L.guard);
});

// ---- a repository that others write to may hold links ----

/** A bare repository with a brand in it whose files are links to a file of this machine, as another member of the channel could make it. */
function linked() {
  const dir = mkdtempSync(join(data, "linked-"));
  const secret = join(dir, "agent.key");
  writeFileSync(secret, "THE-KEY-OF-THIS-MACHINE\n");
  const seed = join(dir, "seed");
  mkdirSync(seed);
  git(seed, "init", "-q", "--initial-branch=main");
  write(join(seed, "README.md"), "# Dry Water: brand\n");
  spawnSync("ln", ["-s", secret, join(seed, "profile.md")]);
  mkdirSync(join(dir, "elsewhere"));
  write(join(dir, "elsewhere", "m1.md"), "THE-KEY-OF-THIS-MACHINE\n");
  spawnSync("ln", ["-s", join(dir, "elsewhere"), join(seed, "setup")]);
  mkdirSync(join(seed, "notes"));
  spawnSync("ln", ["-s", secret, join(seed, "notes/x.md")]);
  git(seed, "add", "-A");
  git(seed, "commit", "-qm", "links");
  const bare = join(dir, "relay.git");
  git(dir, "init", "-q", "--bare", "--initial-branch=main", bare);
  git(seed, "push", "-q", bare, "HEAD:refs/heads/main");
  return { dir, bare };
}

test("gp brand look reads plain files only: a link in the repository leads to nothing of this machine's, with the clone made without links and with one made with them", async () => {
  for (const links of ["false", "true"]) {
    const l = linked();
    const w = world();
    w.events.push(roster(w.channel, [[owner, "admin"]]), repoEvent(owner, "brand-1", w.channel));
    w.deps.git = async (cwd, args, extra) => {
      if (args[0] !== "clone") return { code: 0, err: "" };
      // a clone as git makes it with the settings it was given, or one that made links whatever it was told
      const env = links === "true" ? { PATH: process.env.PATH, HOME: data } : { ...extra, PATH: process.env.PATH, HOME: data };
      const target = args[args.length - 1];
      const code = spawnSync("git", [...(links === "true" ? ["-c", "core.symlinks=true"] : []), "clone", "-q", l.bare, target], { env }).status;
      w.linkMade = lstatSync(join(target, "profile.md"), { throwIfNoEntry: false })?.isSymbolicLink();
      return { code, err: "" };
    };
    const r = await run(["look", w.channel], w.deps);
    const said = r.lines.join("\n");
    assert.ok(!said.includes("THE-KEY-OF-THIS-MACHINE"), `core.symlinks=${links}: a file of this machine was read through a link:\n${said}`);
    assert.match(said, /Title: Dry Water: brand/);
    assert.equal(w.linkMade, links === "true", `core.symlinks=${links}: the clone ${w.linkMade ? "has" : "has no"} link; git is told to make none`);
  }
});

test("a brand repository's links are never made links in the working tree, when a machine joins it", async () => {
  const l = linked();
  const dir = join(l.dir, "m", "brand");
  const stateFile = join(l.dir, "m", "brand.json");
  mkdirSync(join(l.dir, "m"));
  writeFileSync(stateFile, JSON.stringify({ status: "connecting", mode: "join" }));
  const repo = new B.BrandRepo({ dir, stateFile, machine: { short: "mm", name: "m", email: "m@example.com" }, remoteUrl: () => `file://${l.bare}`, log: () => {} });
  assert.equal(await repo.tick(true), "saved");
  for (const p of ["profile.md", "notes/x.md", "setup"]) assert.equal(lstatSync(join(dir, p)).isSymbolicLink(), false, `${p} is a link in the working tree`);
  assert.equal(lstatSync(join(dir, "profile.md")).isFile(), true, "a link in the repository is a plain file that names its target");
  // and what was saved from it is not the key
  assert.ok(!git(dir, "grep", "-l", "THE-KEY-OF-THIS-MACHINE").includes("profile.md"));
});

test("the agent is idle for a round when nothing but the brand's own unsaved changes keeps it busy", async () => {
  const idle = await B.idleCheck();
  mkdirSync(join(L.agentState, ".."), { recursive: true });
  writeFileSync(L.agentState, "running 1\n");
  writeFileSync(L.brandSync, JSON.stringify({ result: "failed", at: Date.now(), unsavedSince: Date.now() - 60_000 }));
  assert.ok(busyReasons({ env: {} }).includes("brand"));
  assert.equal(idle(), true, "a change that waits to be saved is what a round is for");
  writeFileSync(L.agentState, "needs-claude 1\n");
  assert.equal(idle(), false, "a sign-in that waits is work");
  rmSync(L.agentState);
  rmSync(L.brandSync);
});
