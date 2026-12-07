// The outbox attach in a GHOST Protocol container (hooks/outbox-attach.py, its container part, and gp-attach there): no key service,
// buzz-mcp's root is the workspace (the plugin's buzz_mcp_root option, or GP_ATTACH_ROOT for gp-attach), and the owner's folders are
// mounts under /host. A temporary folder stands in for each: <tmp>/data/work is the root, <tmp>/data/.gp holds a stand-in key, and
// <tmp>/host/... is an owner's folder, listed as a mount point in a fake mountinfo (GP_ATTACH_MOUNTINFO, GP_ATTACH_HOST_BASE).
// The stand-in key is random bytes made at run time.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { linkSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, test } from "node:test";
import { ADAPTER, tempDir } from "./helpers.mjs";

const HOOK = join(ADAPTER, "hooks", "outbox-attach");
const GP_ATTACH = join(ADAPTER, "..", "..", "tools", "attach", "gp-attach");
const SEND = "mcp__plugin_ghost-protocol_buzz__send";

const made = [];
after(() => {
  for (const d of made) rmSync(d, { recursive: true, force: true });
});

function box() {
  const top = tempDir("attach-container");
  made.push(top);
  const b = {
    top,
    root: join(top, "data", "work"),
    home: join(top, "data", "work", "agent"),
    media: join(top, "data", "work", "media"),
    gp: join(top, "data", ".gp"),
    claude: join(top, "data", ".claude"),
    host: join(top, "host"),
    shared: join(top, "host", "Users", "ann", "Documents"),
    unshared: join(top, "host", "Users", "ann", "Private"),
    mountinfo: join(top, "mountinfo"),
    state: join(top, "state"),
  };
  for (const d of [b.home, b.media, b.gp, b.claude, b.shared, b.unshared, b.state]) mkdirSync(d, { recursive: true });
  b.key = join(b.gp, "agent.key");
  writeFileSync(b.key, randomBytes(32).toString("hex"), { mode: 0o600 });
  writeFileSync(join(b.claude, "settings.json"), "{}");
  writeFileSync(join(b.unshared, "secret.txt"), "not shared");
  const point = b.shared.replaceAll(" ", "\\040");
  writeFileSync(b.mountinfo, `22 1 0:21 / / rw - overlay overlay rw\n30 22 0:44 /x ${point} rw - fakeowner grpcfuse rw\n`);
  return b;
}

function env(b, extra = {}) {
  return {
    PATH: process.env.PATH,
    HOME: join(b.top, "data"),
    LANG: "C",
    CLAUDE_PLUGIN_DATA: b.state,
    CLAUDE_PLUGIN_OPTION_BUZZ_MCP_ROOT: b.root,
    GP_ATTACH_MOUNTINFO: b.mountinfo,
    GP_ATTACH_HOST_BASE: b.host,
    GP_OUTBOX_ATTACH_RUN_BASE: join(b.top, "no-run"),
    GP_OUTBOX_ATTACH_SRV_BASE: join(b.top, "no-srv"),
    ...extra,
  };
}

function hook(b, toolInput, { cwd = b.home, extra } = {}) {
  const input = JSON.stringify({ session_id: "s", cwd, hook_event_name: "PreToolUse", tool_name: SEND, tool_input: toolInput });
  const r = spawnSync(HOOK, [], { input, env: env(b, extra), encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  return r.stdout.trim() ? JSON.parse(r.stdout).hookSpecificOutput : null;
}

const denied = (out) => out?.permissionDecision === "deny";

test("a file in the workspace goes with its real path; a relative one is read from the session's folder", () => {
  const b = box();
  writeFileSync(join(b.home, "report.md"), "r");
  writeFileSync(join(b.media, "chart.png"), "p");
  const out = hook(b, { text: "x", files: ["report.md", join(b.media, "chart.png")] });
  assert.deepEqual(out.updatedInput.files, [join(b.home, "report.md"), join(b.media, "chart.png")]);
  assert.equal(out.updatedInput.text, "x");
});

test("a link in the workspace to the agent's key is refused, and so is one to Claude's files", () => {
  const b = box();
  symlinkSync(b.key, join(b.media, "x"));
  symlinkSync(join(b.claude, "settings.json"), join(b.media, "y"));
  symlinkSync("../../.gp/agent.key", join(b.media, "z"));
  for (const name of ["x", "y", "z"]) {
    const out = hook(b, { text: "x", path: join(b.media, name) });
    assert.ok(denied(out), name);
    assert.match(out.permissionDecisionReason, /outside the folders a file can be sent from/);
  }
});

test("the key itself, and anything outside the workspace and the shared folders, is refused", () => {
  const b = box();
  for (const p of [b.key, join(b.claude, "settings.json"), "/etc/passwd", join(b.unshared, "secret.txt")]) assert.ok(denied(hook(b, { text: "x", path: p })), p);
});

test("a hard link to the key in the workspace is refused", () => {
  const b = box();
  linkSync(b.key, join(b.media, "k.txt"));
  const out = hook(b, { text: "x", files: [join(b.media, "k.txt")] });
  assert.ok(denied(out));
  assert.match(out.permissionDecisionReason, /hard link/);
});

test("a file in a shared folder is copied into the media outbox, and the call sends the copy", () => {
  const b = box();
  const bytes = randomBytes(5000);
  writeFileSync(join(b.shared, "plan.pdf"), bytes);
  const out = hook(b, { text: "x", files: [join(b.shared, "plan.pdf")] });
  const sent = out.updatedInput.files[0];
  assert.match(sent, new RegExp(`^${join(b.media, "outbox")}/[0-9a-f]{8}-plan\\.pdf$`));
  assert.deepEqual(readFileSync(sent), bytes);
  assert.equal(statSync(sent).mode & 0o777, 0o600);
});

test("a link in a shared folder that leads out of it, to an unshared folder or the key, is refused", () => {
  const b = box();
  symlinkSync("../Private/secret.txt", join(b.shared, "rel"));
  symlinkSync(join(b.unshared, "secret.txt"), join(b.shared, "abs"));
  symlinkSync(b.key, join(b.shared, "key"));
  for (const name of ["rel", "abs", "key"]) assert.ok(denied(hook(b, { text: "x", path: join(b.shared, name) })), name);
  assert.deepEqual(readdirSync(b.media), [], "nothing was copied");
});

test("one file that cannot go refuses the whole call, and nothing is copied", () => {
  const b = box();
  writeFileSync(join(b.shared, "ok.txt"), "ok");
  const out = hook(b, { text: "x", files: [join(b.shared, "ok.txt"), b.key] });
  assert.ok(denied(out));
  assert.deepEqual(readdirSync(b.media), []);
});

test("a folder, or a file that is not there, is refused by name", () => {
  const b = box();
  assert.match(hook(b, { text: "x", path: b.shared }).permissionDecisionReason, /is not a file/);
  assert.match(hook(b, { text: "x", path: join(b.shared, "gone.txt") }).permissionDecisionReason, /cannot be read/);
});

test("gp-attach in the container: prints the path to send, or refuses with exit 1", () => {
  const b = box();
  writeFileSync(join(b.shared, "photo.jpg"), "j");
  const e = { ...env(b), GP_ATTACH_ROOT: b.root };
  delete e.CLAUDE_PLUGIN_OPTION_BUZZ_MCP_ROOT;
  const ok = spawnSync(GP_ATTACH, [join(b.shared, "photo.jpg")], { env: e, encoding: "utf8", cwd: b.home });
  assert.equal(ok.status, 0, ok.stderr);
  assert.match(ok.stdout.trim(), /\/media\/outbox\/[0-9a-f]{8}-photo\.jpg$/);
  symlinkSync(b.key, join(b.media, "k"));
  const no = spawnSync(GP_ATTACH, [join(b.media, "k")], { env: e, encoding: "utf8", cwd: b.home });
  assert.equal(no.status, 1);
  assert.match(no.stderr, /outside the folders/);
  linkSync(b.key, join(b.media, "h"));
  assert.equal(spawnSync(GP_ATTACH, [join(b.media, "h")], { env: e, encoding: "utf8", cwd: b.home }).status, 1);
});

test("outside a container (no root set), the hook leaves the call as it was", () => {
  const b = box();
  const extra = { CLAUDE_PLUGIN_OPTION_BUZZ_MCP_ROOT: "" };
  assert.equal(hook(b, { text: "x", path: b.key }, { extra }), null);
});
