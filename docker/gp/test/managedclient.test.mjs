// The client drop-in of managed settings (managed.mjs): the owner's model and effort on a box whose managed settings set the model, its check, the root helper's install of it beside the
// baseline, setup's way with its own defaults there (setup.mjs), gp claude model's way to it (claude.mjs), and the profile tool given by a plugin (mcpentry.mjs).
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const data = mkdtempSync(join(tmpdir(), "gp-client-"));
const etc = join(data, "etc-managed-settings.d");
process.env.GP_DATA = data;
process.env.GP_MANAGED_DIR = etc;
const { L } = await import("../layout.mjs");
const M = await import("../managed.mjs");
const { setup, pluginOptions, CLAUDE_DEFAULTS, migrateOwnerChoice, settleClient } = await import("../setup.mjs");
const { model } = await import("../claude.mjs");
const { readJson, writeJson } = await import("../files.mjs");
const OWNER = "ab".repeat(32);
const ENV = { GP_RELAY_KEY: "cd".repeat(32), BUZZ_RELAY_URL: "ws://127.0.0.1:9", BUZZ_ALLOWED_PUBKEYS: OWNER, GP_NAME: "Ada" };
const BASE = { ...ENV, GP_MANAGED_BASELINE: "1", GP_MANAGED_DIR: etc };
const mode = (p) => statSync(p).mode & 0o777;
const IMAGE = { model: "claude-opus-5-5", modelSettings: { "claude-opus-5-5": { effortLevel: "medium" } } };

test.after(() => rmSync(data, { recursive: true, force: true }));
function empty() {
  for (const f of readdirSync(data)) rmSync(join(data, f), { recursive: true, force: true });
}
/** The image's own drop-in, which sets the model. */
const imageDropIn = (obj = IMAGE) => {
  mkdirSync(etc, { recursive: true });
  writeFileSync(join(etc, "30-image.json"), JSON.stringify(obj));
};
const writeClient = (text) => {
  mkdirSync(M.candidateDir(), { recursive: true });
  writeFileSync(M.clientCandidatePath(), typeof text === "string" ? text : M.textOf(text), { mode: 0o644 });
};
const writeBaseline = (obj = M.baseline(pluginOptions({ relay_url: "wss://relay.example.com", owner: OWNER }))) => {
  mkdirSync(M.candidateDir(), { recursive: true });
  writeFileSync(M.candidatePath(), typeof obj === "string" ? obj : M.textOf(obj), { mode: 0o644 });
};
function capture() {
  let out = "";
  let err = "";
  return { o: { header: () => {}, kv: (k, v) => (out += `GP_${k}=${v}\n`), log: (l) => (err += l + "\n") }, get out() { return out; }, get err() { return err; } };
}
const settings = () => readJson(L.claudeSettings);

test("the client check takes the model, the effort and the per-model effort, and {}", () => {
  assert.equal(M.CLIENT, "90-client.json");
  assert.equal(M.clientCandidatePath(), join(data, ".gp", "managed", "90-client.json"));
  for (const ok of [
    {},
    { model: "claude-sonnet-5-5" },
    { effortLevel: "xhigh" },
    { model: "claude-opus-5-5", effortLevel: "high", modelSettings: { "claude-opus-5-5": { effortLevel: "high" } } },
    { modelSettings: {} },
    { modelSettings: { "claude-haiku-4.5": {} } },
    { model: "claude-opus-5-5[1m]", effortLevel: "high", modelSettings: { "claude-opus-5-5": { effortLevel: "high" } } },
    ...["low", "medium", "high", "xhigh"].map((e) => ({ effortLevel: e })),
  ])
    assert.deepEqual(M.checkClient(ok), [], JSON.stringify(ok));
});

// Every kind of input the check must refuse: whatever passes becomes managed settings the agent could not write otherwise.
const refused = {
  "permissions": { permissions: { allow: ["Bash"] } },
  "hooks": { hooks: { PreToolUse: [] } },
  "env": { env: { ANTHROPIC_BASE_URL: "http://x" } },
  "apiKeyHelper": { apiKeyHelper: "/bin/sh" },
  "enabledPlugins": { enabledPlugins: { "x@y": true } },
  "availableModels": { availableModels: ["claude-opus-5-5"] },
  "modelSettings.x.other": { modelSettings: { "claude-opus-5-5": { effortLevel: "high", other: 1 } } },
  "modelSettings.x.autoCompactWindow": { modelSettings: { "claude-opus-5-5": { autoCompactWindow: 1 } } },
  "a model alias": { model: "opus" },
  "a model with [2m]": { model: "claude-opus-5-5[2m]" },
  "a model with [1m] twice": { model: "claude-opus-5-5[1m][1m]" },
  "a model with [1m] not at the end": { model: "claude-opus-5-5[1m]x" },
  "a model that is [1m] alone": { model: "[1m]" },
  "a model with [1M]": { model: "claude-opus-5-5[1M]" },
  "a modelSettings key with [1m]": { modelSettings: { "claude-opus-5-5[1m]": { effortLevel: "high" } } },
  "a model in upper case": { model: "Claude-opus" },
  "a model with a space": { model: "claude-opus 5" },
  "a model too long": { model: `claude-${"a".repeat(65)}` },
  "a model that is a number": { model: 5 },
  "a model that is null": { model: null },
  "an effort outside the set": { effortLevel: "huge" },
  "the effort max": { effortLevel: "max" },
  "a per-model effort of max": { modelSettings: { "claude-opus-5-5": { effortLevel: "max" } } },
  "an effort that is a number": { effortLevel: 3 },
  "a modelSettings key that is not a model": { modelSettings: { opus: { effortLevel: "high" } } },
  "a per-model effort outside the set": { modelSettings: { "claude-opus-5-5": { effortLevel: "auto" } } },
  "a per-model entry that is a string": { modelSettings: { "claude-opus-5-5": "high" } },
  "a per-model entry that is null": { modelSettings: { "claude-opus-5-5": null } },
  "a per-model entry that is a list": { modelSettings: { "claude-opus-5-5": ["high"] } },
  "modelSettings that is a list": { modelSettings: [] },
  "modelSettings that is null": { modelSettings: null },
  "an array": [],
  "null": null,
  "a string": "claude-opus-5-5",
};
for (const [name, v] of Object.entries(refused)) {
  test(`the client check refuses ${name}`, () => {
    const bad = M.checkClient(v);
    assert.ok(bad.length > 0, `${name} passed`);
    assert.ok(!bad.join("\n").includes("http://x") && !bad.join("\n").includes("/bin/sh"), "a reason names a value");
  });
}

test("the root helper installs the client candidate alone, mode 0644, and the same again is no change", () => {
  empty();
  writeClient({ model: "claude-sonnet-5-5" });
  assert.equal(M.installClient(), "installed");
  const f = join(etc, M.CLIENT);
  assert.equal(mode(f), 0o644);
  assert.deepEqual(JSON.parse(readFileSync(f, "utf8")), { model: "claude-sonnet-5-5" });
  assert.deepEqual(readdirSync(etc), [M.CLIENT], "no temporary file is left");
  assert.equal(M.installClient(), "unchanged");
});

test("a client candidate that is refused, a link, a folder, too big or not JSON changes nothing", () => {
  empty();
  writeClient({ model: "claude-sonnet-5-5" });
  M.installClient();
  const before = readFileSync(join(etc, M.CLIENT));
  const bad = [
    () => writeClient("{not json"),
    () => writeClient({ model: "claude-sonnet-5-5", hooks: {} }),
    () => writeClient(`${M.textOf({})}${" ".repeat(70000)}`),
    () => {
      const real = join(M.candidateDir(), "real.json");
      writeFileSync(real, M.textOf({}));
      symlinkSync(real, M.clientCandidatePath());
    },
    () => mkdirSync(M.clientCandidatePath()),
  ];
  for (const make of bad) {
    rmSync(M.clientCandidatePath(), { recursive: true, force: true });
    make();
    assert.throws(() => M.installClient(), (e) => e.code === "bad-candidate" && /client candidate/.test(e.message));
    assert.deepEqual(readFileSync(join(etc, M.CLIENT)), before);
    assert.deepEqual(readdirSync(etc), [M.CLIENT]);
  }
});

const run = async (env = { GP_MANAGED_DIR: etc }) => {
  const c = capture();
  let err = null;
  try {
    await M.managed(["install"], c.o, { env });
  } catch (e) {
    err = e;
  }
  return { out: c.out, log: c.err, err };
};

test("gp managed install: the client alone is installed, and exits 0 with no baseline line", async () => {
  empty();
  writeClient({ model: "claude-sonnet-5-5" });
  const r = await run();
  assert.equal(r.err, null);
  assert.equal(r.out, "GP_MANAGED_CLIENT=installed\n");
  assert.ok(existsSync(join(etc, M.CLIENT)));
  assert.ok(!existsSync(join(etc, M.NAME)));
});

test("gp managed install: neither candidate is no failure", async () => {
  empty();
  const r = await run();
  assert.equal(r.err, null);
  assert.equal(r.out, "GP_MANAGED_CLIENT=none\n");
});

test("gp managed install: both installed, each said", async () => {
  empty();
  writeBaseline();
  writeClient({});
  const r = await run();
  assert.equal(r.err, null);
  assert.equal(r.out, "GP_MANAGED=installed\nGP_MANAGED_CLIENT=installed\n");
  assert.deepEqual(readdirSync(etc).sort(), [M.NAME, M.CLIENT].sort());
});

test("gp managed install: a refused client does not stop the baseline, and fails naming the client, never its text", async () => {
  empty();
  writeBaseline();
  writeClient({ model: "claude-sonnet-5-5", apiKeyHelper: "/bin/secret-helper" });
  const r = await run();
  assert.equal(r.out, "GP_MANAGED=installed\nGP_MANAGED_CLIENT=refused\n");
  assert.ok(r.err, "a refused client must end in a failure");
  assert.equal(r.err.code, "bad-candidate");
  assert.match(r.err.message, /^the client candidate is refused: /);
  assert.ok(!r.err.message.includes("secret-helper"));
  assert.ok(existsSync(join(etc, M.NAME)));
  assert.ok(!existsSync(join(etc, M.CLIENT)));
});

test("gp managed install: a refused baseline does not stop the client", async () => {
  empty();
  writeBaseline({ hooks: {} });
  writeClient({ model: "claude-sonnet-5-5" });
  const r = await run();
  assert.equal(r.out, "GP_MANAGED_CLIENT=installed\n");
  assert.ok(r.err && /candidate baseline is refused/.test(r.err.message));
  assert.ok(existsSync(join(etc, M.CLIENT)));
  assert.ok(!existsSync(join(etc, M.NAME)));
});

test("the drop-ins' model merges in name order, modelSettings key by key", () => {
  empty();
  assert.equal(M.managedSetsModel(), false);
  imageDropIn();
  writeFileSync(join(etc, "20-other.json"), JSON.stringify({ modelSettings: { "claude-sonnet-5-5": { effortLevel: "low" } } }));
  writeFileSync(join(etc, "25-broken.json"), "{");
  assert.equal(M.managedSetsModel(), true);
  assert.deepEqual(M.managedModel(), { model: "claude-opus-5-5", effortLevel: undefined, modelSettings: { "claude-opus-5-5": { effortLevel: "medium" }, "claude-sonnet-5-5": { effortLevel: "low" } } });
  assert.equal(M.managedModel(process.env, { over: { model: "claude-sonnet-5-5" } }).model, "claude-sonnet-5-5");
});

test("a managed model: setup takes out the defaults it set itself, and writes none", () => {
  empty();
  assert.equal(setup(ENV), "ok");
  assert.equal(settings().model, CLAUDE_DEFAULTS.model);
  imageDropIn();
  writeJson(L.claudeSettings, { ...settings(), theme: "dark" });
  assert.equal(setup(ENV), "ok");
  const s = settings();
  assert.equal(s.model, undefined);
  assert.equal(s.modelSettings, undefined);
  assert.equal(s.theme, "dark");
  // a new volume on such a box: nothing written, and nothing recorded
  empty();
  imageDropIn();
  assert.equal(setup(ENV), "ok");
  assert.equal(settings().model, undefined);
  assert.equal(settings().modelSettings, undefined);
  assert.equal(existsSync(L.claudeDefaults), false);
});

test("a managed model: the owner's values, those setup kept, and a value changed since stay", () => {
  // the owner's (gp claude model before the box had a managed model)
  empty();
  assert.equal(setup(ENV), "ok");
  model(["claude-sonnet-5-5", "--effort", "high"], capture().o, { restart: () => false, env: {} });
  imageDropIn();
  assert.equal(setup(ENV), "ok");
  assert.equal(settings().model, "claude-sonnet-5-5");
  assert.equal(settings().modelSettings["claude-sonnet-5-5"].effortLevel, "high");
  // kept: set before the image's first look
  empty();
  mkdirSync(join(data, ".claude"), { recursive: true });
  writeJson(L.claudeSettings, IMAGE);
  assert.equal(setup(ENV), "ok");
  assert.equal(readJson(L.claudeDefaults).model.kept, "claude-opus-5-5");
  imageDropIn();
  assert.equal(setup(ENV), "ok");
  assert.deepEqual([settings().model, settings().modelSettings], [IMAGE.model, IMAGE.modelSettings]);
  // set by the image, then changed by hand
  empty();
  assert.equal(setup(ENV), "ok");
  writeJson(L.claudeSettings, { ...settings(), model: "claude-haiku-4-5", modelSettings: { "claude-opus-5-5": { effortLevel: "max" } } });
  imageDropIn();
  assert.equal(setup(ENV), "ok");
  assert.equal(settings().model, "claude-haiku-4-5");
  assert.equal(settings().modelSettings["claude-opus-5-5"].effortLevel, "max");
});

test("gp claude model on a box with the baseline and a managed model: the pick goes to the client candidate, and the user's settings are left", () => {
  empty();
  assert.equal(setup(BASE), "ok");
  imageDropIn();
  const before = JSON.stringify(settings());
  const env = { GP_MANAGED_BASELINE: "1", GP_MANAGED_DIR: etc };
  let restarts = 0;
  const c = capture();
  assert.equal(model(["claude-sonnet-5-5", "--effort", "high"], c.o, { restart: () => (restarts++, true), env }), 0);
  assert.deepEqual(JSON.parse(readFileSync(M.clientCandidatePath(), "utf8")), { model: "claude-sonnet-5-5", effortLevel: "high", modelSettings: { "claude-sonnet-5-5": { effortLevel: "high" } } });
  assert.equal(mode(M.clientCandidatePath()), 0o644);
  assert.equal(JSON.stringify(settings()), before, "the user's settings changed");
  assert.equal(readJson(L.claudeDefaults).model.owner, "claude-sonnet-5-5");
  assert.equal(readJson(L.claudeDefaults).effort.owner, "high");
  assert.match(c.err, /takes effect once the helper installs it/);
  assert.match(c.out, /GP_CLAUDE_MODEL=claude-sonnet-5-5\nGP_CLAUDE_EFFORT=high/);
  // the helper takes it
  assert.equal(M.installClient(), "installed");
  // a model alone: no effort keys
  model(["claude-haiku-4-5"], capture().o, { restart: () => false, env });
  assert.deepEqual(JSON.parse(readFileSync(M.clientCandidatePath(), "utf8")), { model: "claude-haiku-4-5" });
  // an effort alone is for the candidate's model
  model(["--effort", "low"], capture().o, { restart: () => false, env });
  assert.deepEqual(JSON.parse(readFileSync(M.clientCandidatePath(), "utf8")), { model: "claude-haiku-4-5", effortLevel: "low", modelSettings: { "claude-haiku-4-5": { effortLevel: "low" } } });
  // default: an empty drop-in, the image's model shows
  const d = capture();
  model(["default"], d.o, { restart: () => false, env });
  assert.deepEqual(JSON.parse(readFileSync(M.clientCandidatePath(), "utf8")), {});
  assert.match(d.out, /GP_CLAUDE_MODEL=claude-opus-5-5\nGP_CLAUDE_EFFORT=medium/);
  assert.throws(() => model(["--effort", "high"], capture().o, { restart: () => false, env }), (e) => e.code === "effort-needs-model");
  // the one-million-token model: the model as given, the effort under the plain id
  model(["claude-opus-5-5[1m]", "--effort", "high"], capture().o, { restart: () => false, env });
  assert.deepEqual(JSON.parse(readFileSync(M.clientCandidatePath(), "utf8")), { model: "claude-opus-5-5[1m]", effortLevel: "high", modelSettings: { "claude-opus-5-5": { effortLevel: "high" } } });
  assert.throws(() => model(["claude-sonnet-5-5", "--effort", "max"], capture().o, { restart: () => false, env }), (e) => e.code === "bad-effort");
  assert.throws(() => model(["claude-opus-5-5[2m]"], capture().o, { restart: () => false, env }), (e) => e.code === "bad-model");
  assert.equal(JSON.stringify(settings()), before);
});

test("without the baseline, gp claude model writes the user's settings as before, managed model or not", () => {
  empty();
  assert.equal(setup(ENV), "ok");
  imageDropIn();
  model(["claude-sonnet-5-5", "--effort", "high"], capture().o, { restart: () => false, env: { GP_MANAGED_DIR: etc } });
  assert.equal(settings().model, "claude-sonnet-5-5");
  assert.equal(settings().modelSettings["claude-sonnet-5-5"].effortLevel, "high");
  // max is an effort of the user's settings, and taken there
  model(["claude-sonnet-5-5", "--effort", "max"], capture().o, { restart: () => false, env: { GP_MANAGED_DIR: etc } });
  assert.equal(settings().modelSettings["claude-sonnet-5-5"].effortLevel, "max");
  assert.ok(!existsSync(M.clientCandidatePath()));
  // and with the baseline but no managed model
  empty();
  assert.equal(setup(BASE), "ok");
  model(["claude-sonnet-5-5"], capture().o, { restart: () => false, env: { GP_MANAGED_BASELINE: "1", GP_MANAGED_DIR: etc } });
  assert.equal(settings().model, "claude-sonnet-5-5");
  assert.ok(!existsSync(M.clientCandidatePath()));
});

test("setup stages the owner's earlier pick once, on a box with the baseline and a managed model", () => {
  empty();
  assert.equal(setup(ENV), "ok");
  model(["claude-sonnet-5-5"], capture().o, { restart: () => false, env: {} });
  model(["claude-opus-5-5", "--effort", "xhigh"], capture().o, { restart: () => false, env: {} });
  imageDropIn();
  // no baseline: nothing staged
  assert.equal(setup(ENV), "ok");
  assert.ok(!existsSync(M.clientCandidatePath()));
  assert.equal(setup(BASE), "ok");
  assert.deepEqual(JSON.parse(readFileSync(M.clientCandidatePath(), "utf8")), { model: "claude-opus-5-5", effortLevel: "xhigh", modelSettings: { "claude-opus-5-5": { effortLevel: "xhigh" } } });
  // once: a candidate that is there is not staged over
  writeClient({});
  assert.equal(setup(BASE), "ok");
  assert.deepEqual(JSON.parse(readFileSync(M.clientCandidatePath(), "utf8")), {});
  // and none for an owner who picked nothing
  empty();
  assert.equal(setup(ENV), "ok");
  imageDropIn();
  assert.equal(setup(BASE), "ok");
  assert.ok(!existsSync(M.clientCandidatePath()));
});

const PROFILE = { type: "stdio", command: "gp", args: ["profile", "mcp"] };
test("GP_PROFILE_PLUGIN=1: no user-level profile server, and only GP's own entries are taken out", () => {
  empty();
  assert.equal(setup({ ...ENV, GP_PROFILE_SERVER: "buzz-profile" }), "ok");
  assert.deepEqual(readJson(L.claudeJson).mcpServers["buzz-profile"], PROFILE);
  const cj = readJson(L.claudeJson);
  cj.mcpServers["gp-profile"] = PROFILE; // an earlier version's name
  cj.mcpServers["buzz-megatech"] = PROFILE;
  cj.mcpServers.mine = PROFILE;
  writeJson(L.claudeJson, cj);
  assert.equal(setup({ ...ENV, GP_PROFILE_SERVER: "buzz-profile", GP_PROFILE_PLUGIN: "1" }), "ok");
  assert.deepEqual(readJson(L.claudeJson).mcpServers, { mine: PROFILE }, "another name's entry is not GP's to take");
  // an entry of another shape under GP's names stays
  const other = { ...PROFILE, env: { A: "1" } };
  writeJson(L.claudeJson, { ...readJson(L.claudeJson), mcpServers: { "gp-profile": other, "buzz-megatech": other, "buzz-profile": { ...PROFILE, args: ["x"] } } });
  assert.equal(setup({ ...ENV, GP_PROFILE_SERVER: "buzz-profile", GP_PROFILE_PLUGIN: "1" }), "ok");
  assert.deepEqual(readJson(L.claudeJson).mcpServers, { "gp-profile": other, "buzz-megatech": other, "buzz-profile": { ...PROFILE, args: ["x"] } });
  // a new volume gets none
  empty();
  assert.equal(setup({ ...ENV, GP_PROFILE_PLUGIN: "1" }), "ok");
  assert.equal(readJson(L.claudeJson).mcpServers, undefined);
  // without the variable, as before
  assert.equal(setup(ENV), "ok");
  assert.deepEqual(readJson(L.claudeJson).mcpServers, { "buzz-megatech": PROFILE });
});

test("an installed client drop-in of {} is no choice yet: the owner's earlier pick is staged; one that holds a key is a choice, and nothing is staged", () => {
  const ownerVolume = () => {
    empty();
    assert.equal(setup(ENV), "ok");
    model(["claude-sonnet-5-5"], capture().o, { restart: () => false, env: {} });
    imageDropIn();
  };
  // the box placed {} before setup ran
  ownerVolume();
  writeFileSync(join(etc, M.CLIENT), "{}\n");
  assert.equal(setup(BASE), "ok");
  assert.deepEqual(JSON.parse(readFileSync(M.clientCandidatePath(), "utf8")), { model: "claude-sonnet-5-5" });
  // an installed drop-in with a choice in it
  ownerVolume();
  writeFileSync(join(etc, M.CLIENT), JSON.stringify({ model: "claude-haiku-4-5" }));
  assert.equal(setup(BASE), "ok");
  assert.ok(!existsSync(M.clientCandidatePath()));
  assert.equal(migrateOwnerChoice(), null);
  // one that is not JSON, or not an object, is not taken for an empty one
  for (const text of ["{", "[]", "null"]) {
    writeFileSync(join(etc, M.CLIENT), text);
    assert.equal(migrateOwnerChoice(), null, text);
  }
  // the owner's one-million-token pick, made before: staged with its effort under the plain id
  empty();
  assert.equal(setup(ENV), "ok");
  model(["claude-opus-5-5[1m]", "--effort", "xhigh"], capture().o, { restart: () => false, env: {} });
  imageDropIn();
  assert.equal(setup(BASE), "ok");
  assert.deepEqual(JSON.parse(readFileSync(M.clientCandidatePath(), "utf8")), { model: "claude-opus-5-5[1m]", effortLevel: "xhigh", modelSettings: { "claude-opus-5-5": { effortLevel: "xhigh" } } });
});

test("a client drop-in that setup staged is waited for, as the baseline is, and the wait's end is said", async () => {
  empty();
  assert.equal(setup(ENV), "ok");
  model(["claude-sonnet-5-5"], capture().o, { restart: () => false, env: {} });
  imageDropIn();
  const st = migrateOwnerChoice();
  assert.equal(st.state, "staged");
  const env = { GP_MANAGED_DIR: etc, GP_MANAGED_WAIT_S: "0.05" };
  // nobody installs it: pending
  assert.equal(await settleClient(st, env), "pending");
  // the helper installs it while the run waits
  setTimeout(() => M.installClient(), 40);
  assert.equal(await settleClient(st, { ...env, GP_MANAGED_WAIT_S: "2" }), "installed");
  assert.equal(M.installedSha(env, M.CLIENT), st.want);
  // the wait is for the client's file, not the baseline's
  let asked;
  await settleClient(st, env, async (want, o) => ((asked = o.name), "installed"));
  assert.equal(asked, M.CLIENT);
  // nothing staged, nothing waited for
  assert.equal(await settleClient(null, env, () => assert.fail("waited")), null);
  assert.equal(await settleClient({ state: "unchanged", want: st.want }, env, () => assert.fail("waited")), null);
});
