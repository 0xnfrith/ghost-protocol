// Tests of the outbox attach (hooks/outbox-attach, hooks/outbox-attach.py) and
// of gp-attach (tools/attach/gp-attach and the plugin's bin/gp-attach), run
// from outside Claude Code.
//
// A key service is made in a temporary folder: <tmp>/run/<name> stands in for
// /run/ghost-protocol-key/<name> (the plugin's buzz_key_socket option) and
// <tmp>/srv/<name>/{outbox,files} for /srv/ghost-protocol/<name>. The hook is
// pointed there with GP_OUTBOX_ATTACH_RUN_BASE and GP_OUTBOX_ATTACH_SRV_BASE.
// The copy step is the REAL install/keyservice/outbox-copy, run by a loop that
// stands in for its path unit (or by a watcher that, as systemd's path unit,
// runs it once per change and misses a change made while it runs). No sudo,
// no systemd, no other user: the outbox's group is this user's own, so the
// group-read step is checked by the file's mode.
//
// Nothing touches a real relay or a model. With GP_TEST_BUZZ_MCP set to a
// built buzz-mcp.mjs (scripts/build-buzz-mcp.sh), one more test hands the
// hook's edited input to the real buzz-mcp, whose root is files/, and checks
// what it posts to the fake relay (test/fake-relay.mjs). Needs python3 (3.9 or
// later).
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, truncateSync, utimesSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { after, test } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { generateSecretKey } from "nostr-tools/pure";
import { bytesToHex } from "nostr-tools/utils";
import { startFakeRelay } from "./fake-relay.mjs";
import { ADAPTER, tempDir as makeTempDir } from "./helpers.mjs";

const REPO = join(ADAPTER, "..", "..");
const HOOK = join(ADAPTER, "hooks", "outbox-attach");
const PY = join(ADAPTER, "hooks", "outbox-attach.py");
const OUTBOX_COPY = join(REPO, "install", "keyservice", "outbox-copy");
const GP_ATTACH = join(REPO, "tools", "attach", "gp-attach");
const BIN_ATTACH = join(REPO, "bin", "gp-attach");
const SEND = "mcp__plugin_ghost-protocol_buzz__send";
const REPLY_IN_SUBTHREAD = "mcp__plugin_ghost-protocol_buzz__reply_in_subthread";

const made = [];
const children = [];
function tempDir(label) {
  const dir = makeTempDir(label);
  made.push(dir);
  return dir;
}
after(() => {
  for (const c of children) stop(c);
  for (const dir of made) {
    spawnSync("chmod", ["-R", "u+rwx", dir]);
    rmSync(dir, { recursive: true, force: true });
  }
});

let n = 0;
/** A key service in a temporary folder, with the agent's home beside it. */
function keyService(name = "demo") {
  n += 1;
  const top = tempDir(`outbox-attach${n}`);
  const ks = {
    name,
    top,
    socket: join(top, "run", name),
    outbox: join(top, "srv", name, "outbox"),
    files: join(top, "srv", name, "files"),
    home: join(top, "home"),
    data: join(top, "data"),
    copyLog: join(top, "copy.log"),
  };
  for (const d of [ks.socket, ks.outbox, ks.files, ks.home, ks.data]) mkdirSync(d, { recursive: true });
  chmodSync(ks.outbox, 0o2770);
  chmodSync(ks.files, 0o2750);
  return ks;
}

function env(ks, options = {}, extra = {}) {
  const e = {
    PATH: process.env.PATH,
    HOME: ks.home,
    LANG: "C",
    CLAUDE_PLUGIN_DATA: ks.data,
    GP_OUTBOX_ATTACH_RUN_BASE: join(ks.top, "run"),
    GP_OUTBOX_ATTACH_SRV_BASE: join(ks.top, "srv"),
    ...extra,
  };
  for (const [k, v] of Object.entries(options)) e[`CLAUDE_PLUGIN_OPTION_${k.toUpperCase()}`] = v;
  return e;
}

/** The real copy step, again and again, as its path unit would run it. */
function copyLoop(ks, args = []) {
  const script = `while :; do python3 -I -B "$0" "$1" "$2" ${args.join(" ")} >>"$3" 2>&1; sleep 0.2; done`;
  const c = spawn("bash", ["-c", script, OUTBOX_COPY, ks.outbox, ks.files, ks.copyLog], { detached: true, stdio: "ignore" });
  children.push(c);
  return c;
}

/** The copy step run as a path unit runs it: once per change of the outbox,
 * and blind to a change made while it runs. It starts watching from now. */
function copyOnChange(ks) {
  const py = `
import os, subprocess, sys, time
o, f, prog, logf = sys.argv[1:5]
last = os.stat(o).st_mtime_ns
while True:
    now = os.stat(o).st_mtime_ns
    if now != last:
        with open(logf, "a") as lf:
            subprocess.run([sys.executable, "-I", "-B", prog, o, f], stdout=lf, stderr=lf)
        last = os.stat(o).st_mtime_ns
    time.sleep(0.05)
`;
  const c = spawn("python3", ["-c", py, ks.outbox, ks.files, OUTBOX_COPY, ks.copyLog], { detached: true, stdio: "ignore" });
  children.push(c);
  return c;
}

function stop(c) {
  try {
    process.kill(-c.pid, "SIGKILL");
  } catch {
    // gone
  }
}

/** Runs the hook on a call; resolves with its output, parsed. */
function runHook(ks, toolInput, { tool = SEND, options, extraEnv = {}, cwd, stdin } = {}) {
  const input =
    stdin ??
    JSON.stringify({
      session_id: "fixture-session",
      transcript_path: "/nonexistent.jsonl",
      cwd: cwd ?? ks.home,
      hook_event_name: "PreToolUse",
      tool_name: tool,
      tool_input: toolInput,
      tool_use_id: "toolu_01",
    });
  const opts = options ?? { buzz_key_socket: ks.socket };
  return new Promise((resolve) => {
    const c = spawn(HOOK, [], { env: env(ks, opts, extraEnv), cwd: cwd ?? ks.home });
    let out = "";
    let err = "";
    c.stdout.on("data", (d) => (out += d));
    c.stderr.on("data", (d) => (err += d));
    c.on("close", (rc) => {
      let json = null;
      if (out.trim()) json = JSON.parse(out);
      resolve({ out, err, rc, json });
    });
    // A hook that is off exits without reading its input: no EPIPE for that.
    c.stdin.on("error", () => {});
    c.stdin.end(input);
  });
}

/** Starts the hook (or gp-attach) in its own process group, as Claude Code
 * starts a hook, and leaves it running. `done` resolves with its output. */
function startHook(ks, toolInput, { bin = HOOK, args = [], extraEnv = {} } = {}) {
  const input = JSON.stringify({ session_id: "fixture-session", cwd: ks.home, hook_event_name: "PreToolUse", tool_name: SEND, tool_input: toolInput });
  const c = spawn(bin, args, { env: env(ks, { buzz_key_socket: ks.socket }, extraEnv), cwd: ks.home, detached: true });
  let out = "";
  let err = "";
  c.stdout.on("data", (d) => (out += d));
  c.stderr.on("data", (d) => (err += d));
  const done = new Promise((resolve) => c.on("close", (rc, signal) => resolve({ out, err, rc, signal })));
  c.stdin.on("error", () => {});
  c.stdin.end(input);
  return { child: c, done };
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Waits until the outbox holds a file under its final (prefixed) name; returns that name. */
async function inOutbox(ks) {
  for (let i = 0; i < 200; i += 1) {
    const name = ls(ks.outbox).find((x) => PREFIXED.test(x));
    if (name) return name;
    await sleep(25);
  }
  assert.fail("the file never reached the outbox");
}

function runAttach(ks, args, { extraEnv = {}, options = {}, bin = GP_ATTACH, cwd } = {}) {
  return new Promise((resolve) => {
    const c = spawn(bin, args, { env: env(ks, options, extraEnv), cwd: cwd ?? ks.home });
    let out = "";
    let err = "";
    c.stdout.on("data", (d) => (out += d));
    c.stderr.on("data", (d) => (err += d));
    c.on("close", (rc) => resolve({ out, err, rc }));
  });
}

function home(ks, name, content = `the bytes of ${name}\n`) {
  const p = join(ks.home, name);
  mkdirSync(dirname(p), { recursive: true });
  writeFileSync(p, content);
  return p;
}

const PREFIXED = /^[0-9a-f]{8}-/;
const ls = (d) => readdirSync(d).sort();

/** The rewritten input, checked: a pass-through (no decision), with updatedInput. */
function rewritten(r) {
  assert.equal(r.rc, 0, r.err);
  assert.ok(r.json, `no output: ${r.err}`);
  const h = r.json.hookSpecificOutput;
  assert.equal(h.hookEventName, "PreToolUse");
  assert.equal(h.permissionDecision, undefined, "no permission decision: the session's rules still apply");
  assert.ok(h.updatedInput && typeof h.updatedInput === "object");
  return h.updatedInput;
}

/** The refusal, checked; returns its reason. */
function refused(r, ...musts) {
  assert.equal(r.rc, 0, r.err);
  assert.ok(r.json, `no output: ${r.err}`);
  const h = r.json.hookSpecificOutput;
  assert.equal(h.permissionDecision, "deny", r.out);
  const reason = h.permissionDecisionReason;
  assert.match(reason, /^Outbox attach: /);
  assert.match(reason, / Nothing was sent\.$/);
  assert.ok(!reason.includes("\n"), "one line");
  for (const m of musts) assert.ok(m instanceof RegExp ? m.test(reason) : reason.includes(m), `${m} in: ${reason}`);
  return reason;
}

function passedThrough(r) {
  assert.equal(r.rc, 0, r.err);
  assert.equal(r.out, "", "prints nothing: the call runs as written");
}

/** In files/, the same bytes as the agent's file. */
function landed(ks, path, source) {
  assert.equal(dirname(path), ks.files);
  assert.match(path.slice(ks.files.length + 1), PREFIXED);
  assert.deepEqual(readFileSync(path), readFileSync(source));
}

const outboxClean = (ks) => assert.deepEqual(ls(ks.outbox), [], "nothing of the hook's is left in the outbox");

// ---------------------------------------------------------------- the rewrite

test("a home path in files becomes its files/ path; every other field is passed through as it was", async () => {
  const ks = keyService();
  const src = home(ks, "report.md");
  copyLoop(ks);
  const input = { channel: "c1", reply: "e1", text: "here", files: ["~/report.md"], mentions: ["k1"], audience: "everyone", final: true, extra: { kept: [1, 2] } };
  const r = await runHook(ks, input);
  const out = rewritten(r);
  assert.equal(out.files.length, 1);
  landed(ks, out.files[0], src);
  assert.match(out.files[0], /\/[0-9a-f]{8}-report\.md$/);
  assert.deepEqual({ ...out, files: input.files }, input, "only the paths changed");
  outboxClean(ks);
  assert.match(readFileSync(ks.copyLog, "utf8"), /outbox-copy: ready to send: [0-9a-f]{8}-report\.md/);
  const log = readFileSync(join(ks.data, "hooks", "outbox-attach.log"), "utf8");
  assert.match(log, /decision=rewrite prefix=[0-9a-f]{8} files=1/);
  assert.ok(!log.includes("report"), "the log holds no file name");
});

test("send's path is rewritten too, and so is the path of reply_in_subthread, mem_set, notes_set and canvas_set", async () => {
  const ks = keyService();
  const src = home(ks, "notes/body.md");
  copyLoop(ks);
  for (const [tool, input] of [
    [SEND, { channel: "c1", path: "~/notes/body.md", audience: "everyone" }],
    [REPLY_IN_SUBTHREAD, { parent: "ab".repeat(32), path: "~/notes/body.md", audience: "everyone" }],
    ["mcp__plugin_ghost-protocol_buzz__mem_set", { slug: "s", path: `${ks.home}/notes/body.md` }],
    ["mcp__plugin_ghost-protocol_buzz__notes_set", { name: "runbook", path: "  ~/notes/body.md  " }],
    ["mcp__buzz__canvas_set", { channel: "c1", path: "notes/body.md" }],
  ]) {
    const out = rewritten(await runHook(ks, input, { tool }));
    landed(ks, out.path, src);
    assert.match(out.path, /-body\.md$/);
    assert.deepEqual({ ...out, path: input.path }, input, tool);
  }
  outboxClean(ks);
});

test("reply_in_subthread's files are rewritten like send's, and the old canvas tool is not this hook's", async () => {
  const ks = keyService();
  const a = home(ks, "a.txt");
  const b = home(ks, "b.md");
  copyLoop(ks);
  const input = { parent: "cd".repeat(32), text: "t", files: ["~/a.txt", "~/b.md"], audience: "agents" };
  const out = rewritten(await runHook(ks, input, { tool: REPLY_IN_SUBTHREAD }));
  landed(ks, out.files[0], a);
  landed(ks, out.files[1], b);
  assert.deepEqual({ ...out, files: input.files }, input, "only the paths changed");
  outboxClean(ks);
  // `canvas` is not a tool of the pinned build; it is the name of the one before the rename.
  const old = await runHook(ks, { channel: "c1", path: "~/a.txt" }, { tool: "mcp__buzz__canvas" });
  assert.equal(old.out.trim(), "", "a tool the matcher does not name is left alone");
});

test("several files: each one rewritten in its place, under one prefix; the same path twice is one copy", async () => {
  const ks = keyService();
  const a = home(ks, "a.txt");
  const b = home(ks, "sub/b.png", Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 1, 2]));
  const c = home(ks, "c d (1).csv");
  copyLoop(ks);
  const files = ["~/a.txt", "~/sub/b.png", 42, "~/c d (1).csv", "~/a.txt"];
  const out = rewritten(await runHook(ks, { channel: "c1", text: "t", files, audience: "everyone" }));
  assert.equal(out.files.length, 5);
  landed(ks, out.files[0], a);
  landed(ks, out.files[1], b);
  assert.equal(out.files[2], 42, "an entry that is not a string is left as it is");
  landed(ks, out.files[3], c);
  assert.equal(out.files[4], out.files[0]);
  const prefixes = new Set([out.files[0], out.files[1], out.files[3]].map((p) => p.slice(ks.files.length + 1, ks.files.length + 9)));
  assert.equal(prefixes.size, 1);
  assert.equal(ls(ks.files).length, 3);
  outboxClean(ks);
});

test("two files of one name in one call do not collide", async () => {
  const ks = keyService();
  const a = home(ks, "x/report.md", "first\n");
  const b = home(ks, "y/report.md", "second\n");
  copyLoop(ks);
  const out = rewritten(await runHook(ks, { files: ["~/x/report.md", "~/y/report.md"], audience: "everyone" }));
  assert.notEqual(out.files[0], out.files[1]);
  landed(ks, out.files[0], a);
  landed(ks, out.files[1], b);
});

test("unique prefixes: two sends of report.md at once never collide", async () => {
  const ks = keyService();
  home(ks, "report.md", "one\n");
  copyLoop(ks);
  const [r1, r2] = await Promise.all([
    runHook(ks, { files: ["~/report.md"], audience: "everyone" }),
    runHook(ks, { files: ["~/report.md"], audience: "everyone" }),
  ]);
  const p1 = rewritten(r1).files[0];
  const p2 = rewritten(r2).files[0];
  assert.notEqual(p1, p2);
  assert.deepEqual(ls(ks.files).length, 2);
  for (const p of [p1, p2]) assert.equal(readFileSync(p, "utf8"), "one\n");
  outboxClean(ks);
});

test("a relative path is the session's (its cwd), as the agent sees it", async () => {
  const ks = keyService();
  const work = join(ks.home, "work");
  const src = home(ks, "work/out/plot.svg", "<svg/>\n");
  copyLoop(ks);
  const out = rewritten(await runHook(ks, { files: ["out/plot.svg"], audience: "everyone" }, { cwd: work }));
  landed(ks, out.files[0], src);
});

// ---------------------------------------------------------------- left alone

test("paths already in files/ are left alone: nothing printed, nothing in the outbox", async () => {
  const ks = keyService();
  writeFileSync(join(ks.files, "ready.md"), "already there\n");
  for (const files of [[join(ks.files, "ready.md")], [`${ks.files}/../files/ready.md`], ["ready.md"]]) {
    passedThrough(await runHook(ks, { files, audience: "everyone" }));
    passedThrough(await runHook(ks, { path: files[0], audience: "everyone" }));
  }
  outboxClean(ks);
});

test("a link in the home to a file in files/ is sent by its real path (buzz-mcp cannot see the home), with no copy", async () => {
  const ks = keyService();
  writeFileSync(join(ks.files, "ready.md"), "already\n");
  symlinkSync(join(ks.files, "ready.md"), join(ks.home, "link.md"));
  const out = rewritten(await runHook(ks, { files: ["~/link.md"], audience: "everyone" }));
  assert.deepEqual(out.files, [join(ks.files, "ready.md")]);
  outboxClean(ks);
  assert.deepEqual(ls(ks.files), ["ready.md"]);
  const r = await runAttach(ks, ["--socket", ks.socket, "~/link.md"]);
  assert.deepEqual([r.rc, r.out], [0, `${join(ks.files, "ready.md")}\n`]);
});

test("a call with files in files/ and in the home: only the home ones change", async () => {
  const ks = keyService();
  writeFileSync(join(ks.files, "ready.md"), "already\n");
  const src = home(ks, "new.md");
  copyLoop(ks);
  const inFiles = join(ks.files, "ready.md");
  const out = rewritten(await runHook(ks, { path: inFiles, files: [inFiles, "~/new.md"], audience: "everyone" }));
  assert.equal(out.path, inFiles);
  assert.equal(out.files[0], inFiles);
  landed(ks, out.files[1], src);
});

// ---------------------------------------------------------------- the real buzz-mcp

// A built buzz-mcp is not part of this repository (scripts/build-buzz-mcp.sh
// makes one), so this test runs only when GP_TEST_BUZZ_MCP names one.
const BUZZ_MCP = process.env.GP_TEST_BUZZ_MCP;
test(
  "the real buzz-mcp, with files/ as its root, posts the edited call's attachments: the home files' bytes, under their <8 hex>- names",
  { skip: !BUZZ_MCP && "set GP_TEST_BUZZ_MCP to a built buzz-mcp.mjs to run it" },
  async (t) => {
    const ks = keyService();
    const report = home(ks, "report.md", "# The report\n\nThe numbers, as of today.\n");
    const plot = home(ks, "out/plot.png", Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), randomBytes(512)]));
    copyLoop(ks);
    const relay = await startFakeRelay();
    // buzz-mcp as a key service runs it: BUZZ_MCP_ROOT is files/, and it has
    // its own home and folder, not the agent's.
    const keyHome = join(ks.top, "key-home");
    mkdirSync(keyHome);
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [BUZZ_MCP],
      cwd: keyHome,
      env: { PATH: process.env.PATH, HOME: keyHome, LANG: "C", BUZZ_RELAY_URL: relay.url, BUZZ_PRIVATE_KEY: bytesToHex(generateSecretKey()), BUZZ_MCP_ROOT: ks.files },
      stderr: "pipe",
    });
    const client = new Client({ name: "outbox-attach-test", version: "0.0.0" });
    try {
      await client.connect(transport);
      const channel = randomBytes(16).toString("hex");
      const input = { channel, text: "the report and its plot", files: ["~/report.md", "~/out/plot.png"], audience: "everyone" };
      const textOf = (r) => r.content.map((c) => c.text).join("");

      // The call as the agent wrote it: buzz-mcp cannot read a home path.
      const asWritten = await client.callTool({ name: "send", arguments: input });
      assert.equal(asWritten.isError, true, textOf(asWritten));
      assert.match(textOf(asWritten), /ENOENT|no such file|outside/i);
      assert.equal(relay.stats.uploads.length, 0);

      // The hook's edited call: buzz-mcp uploads both files and posts them.
      const edited = rewritten(await runHook(ks, input));
      const res = await client.callTool({ name: "send", arguments: edited });
      assert.ok(!res.isError, textOf(res));
      const id = textOf(res).match(/^sent ([0-9a-f]{64})$/)?.[1];
      assert.ok(id, textOf(res));
      const posted = relay.stored().find((e) => e.id === id);
      assert.ok(posted, "the relay holds the posted event");
      assert.equal(posted.kind, 9);
      assert.deepEqual(posted.tags.find((x) => x[0] === "h"), ["h", channel]);
      assert.ok(relay.stats.httpEvents.some((h) => h.accepted && h.event.id === id));

      const imetas = posted.tags.filter((x) => x[0] === "imeta").map((x) => Object.fromEntries(x.slice(1).map((f) => [f.slice(0, f.indexOf(" ")), f.slice(f.indexOf(" ") + 1)])));
      assert.equal(imetas.length, 2);
      const names = [];
      for (const [i, src] of [report, plot].entries()) {
        const bytes = readFileSync(src);
        const sum = createHash("sha256").update(bytes).digest("hex");
        const meta = imetas[i];
        assert.equal(meta.x, sum, `the posted attachment's sha256 is the home file's (${basename(src)})`);
        assert.equal(Number(meta.size), bytes.length);
        const upload = relay.stats.uploads.find((u) => u.accepted && u.sha256 === sum);
        assert.ok(upload, "uploaded");
        assert.deepEqual(upload.data, bytes, "the bytes uploaded are the home file's");
        // The name it is posted under is the files/ name, prefix and all.
        assert.equal(meta.filename, basename(edited.files[i]));
        assert.match(meta.filename, new RegExp(`^[0-9a-f]{8}-${basename(src).replace(".", "\\.")}$`));
        assert.ok(posted.content.includes(`[${meta.filename}](<${meta.url}>)`), posted.content);
        names.push(meta.filename);
      }
      assert.equal(imetas[0].m, "application/octet-stream");
      assert.equal(imetas[1].m, "image/png");
      assert.ok(posted.content.includes(`![${names[1]}](`), "the image is embedded, under its prefixed name");
      t.diagnostic(`posted names: ${names.join(", ")}; content: ${JSON.stringify(posted.content)}`);
      outboxClean(ks);
    } finally {
      await client.close().catch(() => {});
      await relay.close();
    }
  },
);

// ---------------------------------------------------------------- no key service

test("no key service: the call passes through unchanged and nothing is written", async () => {
  const ks = keyService();
  home(ks, "report.md");
  const input = { files: ["~/report.md"], path: "~/report.md", audience: "everyone" };
  passedThrough(await runHook(ks, input, { options: {} })); // no buzz_key_socket at all
  passedThrough(await runHook(ks, input, { options: { buzz_key_socket: "" } }));
  passedThrough(await runHook(ks, input, { options: { buzz_key_socket: join(ks.top, "run", "other") } })); // no folders for it
  passedThrough(await runHook(ks, input, { options: { buzz_key_socket: join(ks.top, "run", "Bad_Name") } }));
  outboxClean(ks);
  assert.deepEqual(ls(ks.files), []);
});

test("outbox_attach off: nothing is done, with a key service there", async () => {
  const ks = keyService();
  home(ks, "report.md");
  for (const v of ["off", "OFF", "false", "no", "0", " off "]) {
    passedThrough(await runHook(ks, { files: ["~/report.md"], audience: "everyone" }, { options: { buzz_key_socket: ks.socket, outbox_attach: v } }));
  }
  assert.ok(!existsSync(join(ks.data, "hooks", "outbox-attach.log")), "off writes no log");
  outboxClean(ks);
});

test("other tools, calls with no file argument and input that cannot be read pass through", async () => {
  const ks = keyService();
  home(ks, "report.md");
  for (const tool of ["mcp__plugin_ghost-protocol_buzz__read", "mcp__plugin_ghost-protocol_buzz-channel__status", "Bash", "mcp__other__send_x"]) {
    passedThrough(await runHook(ks, { files: ["~/report.md"], path: "~/report.md" }, { tool }));
  }
  for (const input of [{ text: "no files", audience: "everyone" }, { files: [], path: "  " }, { files: "~/report.md" }, { files: [null, 1, ""] }]) {
    passedThrough(await runHook(ks, input));
  }
  for (const stdin of ["", "not json", "[]", '{"tool_name": 3}', `{"tool_name":"${SEND}","tool_input":"x"}`]) {
    passedThrough(await runHook(ks, null, { stdin }));
  }
  outboxClean(ks);
});

// ---------------------------------------------------------------- the copy's own steps

test("the file is written under a dot name, made group-readable (0640 under umask 077), then renamed into place", () => {
  const ks = keyService();
  const src = home(ks, "report.md");
  const py = `
import importlib.machinery, json, os, sys
m = importlib.machinery.SourceFileLoader("oa", sys.argv[1]).load_module()
outbox = sys.argv[2]
steps = []
real_open, real_rename = os.open, os.rename
def spy_open(path, flags, mode=0o777, *, dir_fd=None):
    fd = real_open(path, flags, mode, dir_fd=dir_fd)
    if dir_fd is not None:
        steps.append({"step": "open", "name": path, "excl": bool(flags & os.O_EXCL), "nofollow": bool(flags & os.O_NOFOLLOW)})
    return fd
def spy_rename(src, dst, *, src_dir_fd=None, dst_dir_fd=None):
    st = os.stat(src, dir_fd=src_dir_fd)
    steps.append({"step": "rename", "src": src, "dst": dst, "mode": st.st_mode & 0o7777,
                  "dst_before": os.path.lexists(os.path.join(outbox, dst))})
    return real_rename(src, dst, src_dir_fd=src_dir_fd, dst_dir_fd=dst_dir_fd)
os.open, os.rename = spy_open, spy_rename
os.umask(0o077)
ks = m.KeyService("demo", os.path.dirname(outbox))
fd, size = m.open_source(sys.argv[3], sys.argv[3])
digest, n, ino = m.write_dot(ks, fd, "0123abcd-report.md")
final = os.stat(os.path.join(outbox, "0123abcd-report.md"))
print(json.dumps({"steps": steps, "mode": final.st_mode & 0o7777, "n": n, "entries": sorted(os.listdir(outbox))}))
`;
  const r = spawnSync("python3", ["-I", "-B", "-c", py, PY, ks.outbox, src], { encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  const got = JSON.parse(r.stdout);
  assert.deepEqual(got.steps.map((s) => s.step), ["open", "rename"]);
  assert.deepEqual(got.steps[0], { step: "open", name: ".0123abcd-report.md", excl: true, nofollow: true });
  const rn = got.steps[1];
  assert.equal(rn.src, ".0123abcd-report.md");
  assert.equal(rn.dst, "0123abcd-report.md");
  assert.equal(rn.mode, 0o640, "group-readable before the rename: the copy step reads it through the group");
  assert.equal(rn.dst_before, false);
  assert.equal(got.mode, 0o640);
  assert.equal(got.n, readFileSync(src).length);
  assert.deepEqual(got.entries, ["0123abcd-report.md"], "the dot file is gone: renamed, not copied");
});

test("its own dot files an earlier run left in the outbox go after an hour; nothing else of the outbox is touched", async () => {
  const ks = keyService();
  home(ks, "report.md");
  const old = Date.now() / 1000 - 2 * 3600;
  for (const n of [".0123abcd-report.md", ".poke-0123abcd", ".0123abcd-2-x.md", ".fresh-other", ".abcdef01-new.md", "plain.md"]) writeFileSync(join(ks.outbox, n), "x");
  for (const n of [".0123abcd-report.md", ".poke-0123abcd", ".0123abcd-2-x.md", ".fresh-other"]) utimesSync(join(ks.outbox, n), old, old);
  const r = await runHook(ks, { files: ["~/report.md"], audience: "everyone" }, { extraEnv: { GP_OUTBOX_ATTACH_WAIT: "1" } });
  refused(r, "after 1 seconds");
  assert.deepEqual(ls(ks.outbox), [".abcdef01-new.md", ".fresh-other", "plain.md"]);
});

test("the hook's rules are outbox-copy's: the name pattern, the size limit, the quota and the settle", () => {
  const copy = readFileSync(OUTBOX_COPY, "utf8");
  const mine = readFileSync(PY, "utf8");
  const pick = (text, re) => {
    const m = text.match(re);
    assert.ok(m, `${re} in the source`);
    return m[1];
  };
  assert.equal(pick(mine, /^NAME_RE = re\.compile\((r".*")\)$/m), pick(copy, /^NAME = re\.compile\((r".*")\)$/m));
  assert.equal(pick(mine, /^MAX_BYTES = (.*)$/m), pick(copy, /^DEFAULT_MAX = (.*)$/m));
  assert.equal(pick(mine, /^MAX_FILES = (.*)$/m), pick(copy, /^DEFAULT_MAX_FILES = (.*)$/m));
  assert.equal(pick(mine, /^MAX_TOTAL = (.*)$/m), pick(copy, /^DEFAULT_MAX_TOTAL = (.*)$/m));
  assert.equal(pick(mine, /^KEEP_SECONDS = (.*)$/m), pick(copy, /^KEEP_SECONDS = (.*)$/m));
  assert.equal(pick(mine, /^SETTLE_SECONDS = (.*)$/m), pick(copy, /^SETTLE_SECONDS = (.*)$/m));
  // The wait outlasts the settle and a second pass, with room; hooks.json outlasts the wait.
  const wait = Number(pick(mine, /^WAIT_SECONDS = (\d+)$/m));
  const settle = Number(pick(copy, /^SETTLE_SECONDS = (\d+)$/m));
  assert.ok(wait >= 5 * settle, `the wait (${wait} s) outlasts the settle (${settle} s) with margin`);
  const hooks = JSON.parse(readFileSync(join(REPO, "hooks", "hooks.json"), "utf8"));
  const entries = hooks.hooks.PreToolUse.filter((e) => e.hooks.some((h) => h.command.endsWith('/adapters/buzz/hooks/outbox-attach"')));
  assert.equal(entries.length, 1);
  assert.ok(entries[0].hooks[0].timeout >= wait + 15, `hooks.json's timeout (${entries[0].hooks[0].timeout} s) outlasts the wait (${wait} s)`);
  // The matcher is the hook's own, and covers buzz-mcp's tools that read a path.
  assert.equal(entries[0].matcher, pick(mine, /^TOOL_RE = re\.compile\(r"(.*)"\)$/m));
  const matcher = new RegExp(entries[0].matcher);
  for (const t of ["send", "reply_in_subthread", "mem_set", "notes_set", "canvas_set"]) {
    assert.ok(matcher.test(`mcp__plugin_ghost-protocol_buzz__${t}`), t);
    assert.ok(matcher.test(`mcp__buzz__${t}`), t);
  }
  for (const t of [
    "mcp__plugin_ghost-protocol_buzz__read",
    "mcp__plugin_ghost-protocol_buzz-channel__status",
    "mcp__plugin_ghost-protocol_buzz__send_x",
    "mcp__plugin_ghost-protocol_buzz__canvas",
    "mcp__plugin_ghost-protocol_buzz__canvas_get",
  ]) {
    assert.ok(!matcher.test(t), t);
  }
});

// ---------------------------------------------------------------- refusals

test("a file that cannot be read blocks the call, naming it", async () => {
  const ks = keyService();
  copyLoop(ks);
  refused(await runHook(ks, { files: ["~/missing.md"], audience: "everyone" }), "could not read ~/missing.md", "No such file");
  if (process.getuid?.() !== 0) {
    const p = home(ks, "secret.md");
    chmodSync(p, 0);
    refused(await runHook(ks, { files: ["~/secret.md"], audience: "everyone" }), "could not read ~/secret.md", "Permission denied");
  }
  mkdirSync(join(ks.home, "folder"));
  refused(await runHook(ks, { path: "~/folder", audience: "everyone" }), "~/folder is not a regular file", "attach an archive");
  spawnSync("mkfifo", [join(ks.home, "pipe")]);
  if (existsSync(join(ks.home, "pipe"))) {
    refused(await runHook(ks, { files: ["~/pipe"], audience: "everyone" }), "~/pipe is not a regular file");
  }
  outboxClean(ks);
});

test("a name the copy step would refuse blocks the call, with the names it takes", async () => {
  const ks = keyService();
  copyLoop(ks);
  for (const name of ["résumé.md", "a#b.md", "it's.md", `${"n".repeat(192)}.md`]) {
    home(ks, name);
    refused(await runHook(ks, { files: [`~/${name}`], audience: "everyone" }), "does not take", "letters, digits, spaces and . _ + = , @ ( ) -", "Copy the file to a name like that");
  }
  outboxClean(ks);
});

test("a file over 64 MiB blocks the call", async () => {
  const ks = keyService();
  const p = home(ks, "big.bin", "");
  truncateSync(p, 64 * 1024 * 1024 + 1);
  refused(await runHook(ks, { files: ["~/big.bin"], audience: "everyone" }), "~/big.bin is 67108865 bytes, over the key service's limit of 67108864 bytes");
  outboxClean(ks);
});

test("a full files folder blocks the call, before anything goes into the outbox", async () => {
  const ks = keyService();
  for (let i = 0; i < 1000; i += 1) writeFileSync(join(ks.files, `f${i}`), "");
  home(ks, "report.md");
  refused(await runHook(ks, { files: ["~/report.md"], audience: "everyone" }), "files folder is full (1000 files", "removed after seven days");
  outboxClean(ks);
  // A file the copy step would prune first (older than seven days) does not count.
  const old = Date.now() / 1000 - 8 * 24 * 3600;
  utimesSync(join(ks.files, "f0"), old, old);
  copyLoop(ks);
  rewritten(await runHook(ks, { files: ["~/report.md"], audience: "everyone" }));
});

test("one bad file among several sends none of them: the checks come before any copy", async () => {
  const ks = keyService();
  home(ks, "good.md");
  const r = await runHook(ks, { files: ["~/good.md", "~/missing.md"], audience: "everyone" });
  refused(r, "~/missing.md");
  outboxClean(ks);
  assert.deepEqual(ls(ks.files), []);
});

test("the timeout: no copy step running blocks the call, says where to look, and takes the file back out", async () => {
  const ks = keyService();
  home(ks, "report.md");
  const t0 = Date.now();
  const r = await runHook(ks, { files: ["~/report.md"], audience: "everyone" }, { extraEnv: { GP_OUTBOX_ATTACH_WAIT: "3" } });
  const took = Date.now() - t0;
  refused(r, "~/report.md was put in the key service's outbox", "after 3 seconds", "journalctl -u gp-key-demo-outbox", "taken back out", "tell your operator");
  assert.ok(took >= 3000 && took < 10000, `waited ${took} ms`);
  outboxClean(ks);
  assert.deepEqual(ls(ks.files), []);
});

test("a file the copy step leaves in the outbox blocks the call and is taken back out", async () => {
  const ks = keyService();
  home(ks, "report.md");
  copyLoop(ks, [String(64 * 1024 * 1024), "0"]); // the real copy step, with a quota of 0 files: it leaves every file
  const r = await runHook(ks, { files: ["~/report.md"], audience: "everyone" }, { extraEnv: { GP_OUTBOX_ATTACH_WAIT: "4" } });
  refused(r, "had not moved it into the files folder", "it left the file");
  assert.match(readFileSync(ks.copyLog, "utf8"), /outbox-copy: left [0-9a-f]{8}-report\.md: the files folder holds 0 files, its limit/);
  outboxClean(ks);
});

test("a copy step that missed the file (it ran while the file came) is started again by the hook's poke", async () => {
  const ks = keyService();
  const src = home(ks, "report.md");
  const pending = runHook(ks, { files: ["~/report.md"], audience: "everyone" });
  // Wait until the file is in the outbox under its own name; then start a copy
  // step that runs only on a change from now on, as a path unit would.
  for (let i = 0; i < 100 && !ls(ks.outbox).some((x) => PREFIXED.test(x)); i += 1) await new Promise((r) => setTimeout(r, 50));
  assert.ok(ls(ks.outbox).some((x) => PREFIXED.test(x)), "the file reached the outbox");
  copyOnChange(ks);
  const out = rewritten(await pending);
  landed(ks, out.files[0], src);
  outboxClean(ks);
});

test("the wrapper always exits 0, and a missing python3 lets the call through", async () => {
  const ks = keyService();
  home(ks, "report.md");
  // A PATH with bash and the wrapper's own tools, and no python3.
  const bin = join(ks.top, "bin");
  mkdirSync(bin);
  for (const t of ["bash", "dirname", "tr"]) {
    const w = spawnSync("bash", ["-c", `command -v ${t}`], { encoding: "utf8" }).stdout.trim();
    symlinkSync(w, join(bin, t));
  }
  passedThrough(await runHook(ks, { files: ["~/report.md"], audience: "everyone" }, { extraEnv: { PATH: bin } }));
  // Input that is not JSON, and input whose bytes are not UTF-8, let the call through too.
  passedThrough(await runHook(ks, null, { stdin: Buffer.from([0x7b, 0xff, 0xfe, 0x7d]) }));
});

test("a file swapped in the outbox after the rename (other bytes, the same name and size) blocks the call: not the one sent", async () => {
  const ks = keyService();
  home(ks, "report.md", "the agent's own bytes\n");
  // No copy step yet: the file waits in the outbox under its final name.
  const pending = runHook(ks, { files: ["~/report.md"], audience: "everyone" }, { extraEnv: { GP_OUTBOX_ATTACH_WAIT: "15" } });
  const name = await inOutbox(ks);
  // Another process of the agent's (or the key's) user puts other bytes, of
  // the same length, under that name: written beside it, then renamed over it.
  const other = join(ks.outbox, ".swap");
  writeFileSync(other, "someone else's bytes\n".padEnd("the agent's own bytes\n".length, "!"));
  assert.equal(statSync(other).size, Buffer.byteLength("the agent's own bytes\n"), "the same size: only the sha256 tells them apart");
  chmodSync(other, 0o640);
  spawnSync("mv", ["-f", other, join(ks.outbox, name)]);
  copyLoop(ks);
  refused(await pending, "~/report.md reached the key service's files folder, but the file there is not the one sent", "Send again");
  assert.match(readFileSync(ks.copyLog, "utf8"), new RegExp(`ready to send: ${name}`), "the copy step did move the swapped file");
  outboxClean(ks);
});

for (const [how, signal, target] of [
  ["SIGTERM to the hook alone", "SIGTERM", "hook"],
  ["SIGTERM to its process group", "SIGTERM", "group"],
  ["SIGHUP to the hook alone", "SIGHUP", "hook"],
  ["SIGINT to its process group", "SIGINT", "group"],
]) {
  test(`a hook stopped mid-wait (${how}) takes its file back out of the outbox, and nothing reaches files/`, async () => {
    const ks = keyService();
    home(ks, "report.md");
    const t0 = Date.now();
    const { child, done } = startHook(ks, { files: ["~/report.md"], audience: "everyone" });
    await inOutbox(ks);
    await sleep(300); // well into the wait
    process.kill(target === "group" ? -child.pid : child.pid, signal);
    const r = await done;
    assert.ok(Date.now() - t0 < 8000, `it stopped at once, not at the end of its 20 s wait (${Date.now() - t0} ms)`);
    assert.equal(r.rc, 0, `the wrapper still exits 0 (${r.signal ?? ""})`);
    outboxClean(ks);
    // A copy step that runs now finds nothing to send.
    spawnSync("python3", ["-I", "-B", OUTBOX_COPY, ks.outbox, ks.files]);
    assert.deepEqual(ls(ks.files), []);
  });
}

test("gp-attach stopped mid-wait (SIGTERM, SIGINT) takes its file back out of the outbox", async () => {
  for (const signal of ["SIGTERM", "SIGINT"]) {
    const ks = keyService();
    home(ks, "report.md");
    const { child, done } = startHook(ks, null, { bin: GP_ATTACH, args: ["--socket", ks.socket, "~/report.md"] });
    await inOutbox(ks);
    await sleep(300);
    process.kill(child.pid, signal);
    const r = await done;
    assert.notEqual(r.rc, 0, signal);
    assert.equal(r.out, "", "no path printed");
    outboxClean(ks);
  }
});

test("a NUL byte in a path, beside a file it would stage, blocks the call by name: an older file of the same name in files/ is not sent", async () => {
  const ks = keyService();
  writeFileSync(join(ks.files, "report.md"), "an older report, from an earlier manual use of the outbox\n");
  const work = join(ks.home, "work");
  home(ks, "work/report.md", "the new report\n");
  copyLoop(ks);
  const r = await runHook(ks, { files: ["report.md", "a\u0000b"], audience: "everyone" }, { cwd: work });
  refused(r, "could not read a?b (the path holds a NUL byte", "Check the path");
  outboxClean(ks);
  assert.deepEqual(ls(ks.files), ["report.md"], "nothing was copied");
  assert.match(readFileSync(join(ks.data, "hooks", "outbox-attach.log"), "utf8"), /decision=deny why=copy files=2/);
  // Alone, too.
  refused(await runHook(ks, { path: "~/x\u0000.md", audience: "everyone" }), "the path holds a NUL byte");
});

test("an error that is not a refusal, once a file was chosen for the outbox, blocks the call (it does not run as written)", () => {
  const ks = keyService();
  home(ks, "report.md");
  // The hook's own code, with stage_all failing as a disk read (EIO) or a
  // full memory would, and the plan step failing the same way.
  const py = `
import importlib.machinery, io, json, sys
m = importlib.machinery.SourceFileLoader("oa", sys.argv[1]).load_module()
out = []
for where, exc in [("stage_all", OSError(5, "Input/output error")), ("stage_all", MemoryError()), ("plan", RuntimeError("x"))]:
    real = getattr(m, where)
    calls = []
    def broken(*a, real=real, exc=exc, where=where, calls=calls):
        calls.append(1)
        if where == "plan" and len(calls) == 1:
            return real(*a)  # the first file is chosen for staging, then the second fails
        raise exc
    setattr(m, where, broken)
    sys.stdin = io.TextIOWrapper(io.BytesIO(json.dumps({"tool_name": "mcp__buzz__send", "cwd": sys.argv[2],
        "tool_input": {"files": ["~/report.md", "~/report.md2"], "audience": "everyone"}}).encode()))
    buf = io.StringIO(); sys.stdout = buf
    m.hook()
    sys.stdout = sys.__stdout__
    setattr(m, where, real)
    out.append(buf.getvalue())
print(json.dumps(out))
`;
  const r = spawnSync("python3", ["-I", "-B", "-c", py, PY, ks.home], { encoding: "utf8", env: env(ks, { buzz_key_socket: ks.socket }) });
  assert.equal(r.status, 0, r.stderr);
  const outs = JSON.parse(r.stdout);
  assert.equal(outs.length, 3);
  const reasons = outs.map((o) => refused({ rc: 0, out: o, json: JSON.parse(o) }, "a file could not be put through the key service's outbox"));
  assert.match(reasons[0], /\(Input\/output error\)/);
  assert.match(reasons[1], /\(MemoryError\)/);
  assert.match(reasons[2], /\(RuntimeError\)/);
  outboxClean(ks);
});

test("a file that grows past 64 MiB after it was opened is cut off mid-copy and leaves nothing in the outbox", () => {
  const ks = keyService();
  const src = home(ks, "grows.bin", "small\n");
  // open_source checks the size it sees at the open; the file then grows, and
  // write_dot's own count stops the copy.
  const py = `
import importlib.machinery, json, os, sys
m = importlib.machinery.SourceFileLoader("oa", sys.argv[1]).load_module()
ks = m.KeyService("demo", os.path.dirname(sys.argv[2]))
fd, size = m.open_source(sys.argv[3], sys.argv[3])
os.truncate(sys.argv[3], m.MAX_BYTES + 1)
try:
    m.write_dot(ks, fd, "0123abcd-grows.bin")
    print(json.dumps({"raised": None}))
except m.Refusal:
    print(json.dumps({"raised": "Refusal", "size": size, "entries": sorted(os.listdir(sys.argv[2]))}))
`;
  const r = spawnSync("python3", ["-I", "-B", "-c", py, PY, ks.outbox, src], { encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(JSON.parse(r.stdout), { raised: "Refusal", size: 6, entries: [] });
});

// ---------------------------------------------------------------- gp-attach

test("gp-attach stages a file and prints its files/ path; the bin/ shim runs the same", async () => {
  const ks = keyService();
  const src = home(ks, "report.md");
  copyLoop(ks);
  for (const bin of [GP_ATTACH, BIN_ATTACH]) {
    const r = await runAttach(ks, ["--socket", ks.socket, "~/report.md"], { bin });
    assert.equal(r.rc, 0, r.err);
    assert.equal(r.err, "");
    const path = r.out.trim();
    assert.equal(r.out, `${path}\n`, "one line");
    landed(ks, path, src);
  }
  // Without --socket: GP_KEY_SOCKET, else the one key service here.
  const viaEnv = await runAttach(ks, [`${ks.home}/report.md`], { extraEnv: { GP_KEY_SOCKET: ks.socket } });
  landed(ks, viaEnv.out.trim(), src);
  const found = await runAttach(ks, ["report.md"]);
  assert.equal(found.rc, 0, found.err);
  landed(ks, found.out.trim(), src);
  outboxClean(ks);
});

test("gp-attach with no key service prints the path as given; a path in files/ too", async () => {
  const ks = keyService();
  home(ks, "report.md");
  const none = await runAttach(ks, ["~/report.md"], { extraEnv: { GP_OUTBOX_ATTACH_RUN_BASE: join(ks.top, "nothing") } });
  assert.deepEqual([none.rc, none.out, none.err], [0, "~/report.md\n", ""]);
  writeFileSync(join(ks.files, "ready.md"), "x");
  const there = await runAttach(ks, ["--socket", ks.socket, join(ks.files, "ready.md")]);
  assert.deepEqual([there.rc, there.out], [0, `${join(ks.files, "ready.md")}\n`]);
  outboxClean(ks);
});

test("gp-attach refuses as the hook does (exit 1, the reason on stderr), and says how to use it (exit 2)", async () => {
  const ks = keyService();
  const r = await runAttach(ks, ["--socket", ks.socket, "~/missing.md"]);
  assert.equal(r.rc, 1);
  assert.equal(r.out, "");
  assert.match(r.err, /^gp-attach: could not read ~\/missing\.md \(No such file or directory\)/);
  home(ks, "report.md");
  const late = await runAttach(ks, ["--socket", ks.socket, "~/report.md"], { extraEnv: { GP_OUTBOX_ATTACH_WAIT: "2" } });
  assert.equal(late.rc, 1);
  assert.match(late.err, /had not moved it into the files folder after 2 seconds/);
  outboxClean(ks);
  for (const args of [[], ["a", "b"], ["--socket"], ["--help"]]) {
    const u = await runAttach(ks, args);
    assert.equal(u.rc, 2, JSON.stringify(args));
    assert.match(u.err, /usage: gp-attach \[--socket <folder>\] <file>/);
  }
  // Two key services here and no --socket: it asks which.
  mkdirSync(join(ks.top, "run", "second"));
  mkdirSync(join(ks.top, "srv", "second", "outbox"), { recursive: true });
  mkdirSync(join(ks.top, "srv", "second", "files"), { recursive: true });
  const two = await runAttach(ks, ["~/report.md"]);
  assert.equal(two.rc, 2);
  assert.match(two.err, /2 key services \(demo, second\): name yours with --socket/);
});

test("gp-attach is the hook's code, not a second copy of it", () => {
  const cmd = readFileSync(GP_ATTACH, "utf8");
  assert.match(cmd, /^py="\$here\/\.\.\/\.\.\/adapters\/buzz\/hooks\/outbox-attach\.py"$/m);
  assert.match(cmd, /^exec python3 -I -B "\$py" attach "\$@"$/m);
  assert.ok(cmd.split("\n").filter((l) => l.trim() && !l.startsWith("#")).length < 12, "a few lines that run the shared code");
  assert.ok(statSync(BIN_ATTACH).mode & 0o111, "bin/gp-attach is executable");
  assert.ok(statSync(GP_ATTACH).mode & 0o111, "tools/attach/gp-attach is executable");
});
