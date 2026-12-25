// Tests of the guards hook (hooks/guards and guards.mjs), run from outside Claude Code: each feeds the hook a call's PreToolUse input, with the
// plugin's options in its environment as Claude Code passes them and the owner's settings in a file, and checks the decision and its reason.
// The guards' own cases are in guards-unit.test.mjs; this file holds what the hook adds: which tools and fields it reads, the owner's
// settings, who a message goes to, the switches, and how it fails. Every value is made up, and key-shaped strings are put together at run time.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, test } from "node:test";
import { ADAPTER, tempDir } from "./helpers.mjs";

const HOOK = join(ADAPTER, "..", "..", "hooks", "guards");
const WORK = tempDir("guards");
after(() => rmSync(WORK, { recursive: true, force: true }));
const HOME = join(WORK, "home");
mkdirSync(join(HOME, ".gp"), { recursive: true });
const OWNER_FILE = join(HOME, ".gp", "owner.json");
const OWNER = "ab".repeat(32);
const STRANGER = "cd".repeat(32);
const owner = (v) => writeFileSync(OWNER_FILE, JSON.stringify({ schema: 1, ...v }));
owner({});

const SEND = "mcp__plugin_ghost-protocol_buzz__send";
const KEY = "gh" + "p_" + "Ab1Cd2Ef3Gh4Ij5Kl6Mn7Op8Qr9St0Uv1";
let n = 0;
function run(tool, input, env = {}, raw) {
  const data = join(WORK, `data-${++n}`);
  const r = spawnSync(HOOK, [], {
    input: raw ?? JSON.stringify({ session_id: "s", hook_event_name: "PreToolUse", tool_name: tool, tool_input: input }),
    env: { PATH: process.env.PATH, HOME, LANG: "C", CLAUDE_PLUGIN_DATA: data, CLAUDE_PLUGIN_OPTION_BUZZ_OPERATOR_PUBKEYS: OWNER, ...env },
    encoding: "utf8",
  });
  assert.equal(r.status, 0, r.stderr);
  const log = join(data, "hooks", "guards.log");
  return { out: r.stdout, log: existsSync(log) ? readFileSync(log, "utf8") : "" };
}
const decision = (r) => (r.out ? JSON.parse(r.out).hookSpecificOutput : null);
function denied(tool, input, guard, env, raw) {
  const r = run(tool, input, env, raw);
  const o = decision(r);
  assert.ok(o, `${guard} let it through: ${JSON.stringify(input)}`);
  assert.equal(o.hookEventName, "PreToolUse");
  assert.equal(o.permissionDecision, "deny");
  assert.ok(raw ? /could not read this call/.test(o.permissionDecisionReason) : o.permissionDecisionReason.includes(`${guard}: `), o.permissionDecisionReason);
  if (!raw) assert.match(r.log, new RegExp(`deny [a-z,-]*${guard}`));
  return o.permissionDecisionReason;
}
const allowed = (tool, input, env) => assert.equal(run(tool, input, env).out, "", `refused: ${JSON.stringify(input)}`);
const say = (text, more = {}) => ({ channel: "c1", text, ...more });

test("Bash: environment refuses a dump, with names-only filters refused too (strict), and lets one plain setting through", () => {
  const why = denied("Bash", { command: "env | sort" }, "environment");
  assert.match(why, /printenv HOME/);
  denied("Bash", { command: "env | cut -d= -f1" }, "environment");
  allowed("Bash", { command: "printenv HOME" });
  allowed("Bash", { command: "git commit -m 'env | sort'" });
  // A message's guards never look at a command.
  allowed("Bash", { command: `echo ${"Approval needed:"} x` });
});

test("every text field is read: send, reply_in_subthread, edit and the file a path names", () => {
  denied(SEND, say(`here: ${KEY}`), "secrets");
  denied("mcp__plugin_ghost-protocol_buzz__reply_in_subthread", { parent: "e1", text: `here: ${KEY}` }, "secrets");
  denied("mcp__plugin_ghost-protocol_buzz__edit", { id: "e1", text: `here: ${KEY}` }, "secrets");
  const f = join(WORK, "notes.txt");
  writeFileSync(f, `token: ${KEY}\n`);
  denied(SEND, { channel: "c1", path: f }, "secrets");
  writeFileSync(f, "Nothing secret here.\n");
  allowed(SEND, { channel: "c1", path: f });
  const why = denied(SEND, { channel: "c1", path: join(WORK, "missing.txt") }, "secrets");
  assert.match(why, /can't be read/);
  assert.ok(!why.includes(KEY.slice(4)), "the reason never quotes the secret");
  allowed("mcp__plugin_ghost-protocol_buzz__react", { text: KEY });
  allowed("Read", { file_path: "/etc/hostname" });
});

test("a complete plugin install link passes every guard, and a broken one is refused with the part that is wrong", () => {
  const link = "buzz" + "://plugin-install?id=com.example.hello&url=https%3A%2F%2Fplugins.example.com%2Fhello.js&sha256=" + "ab".repeat(32);
  allowed(SEND, say(`Here is the plugin: ${link}`));
  allowed("mcp__plugin_ghost-protocol_buzz__edit", { id: "e", text: link });
  assert.match(denied(SEND, say(link.slice(0, -1)), "buzz-links"), /has a sha256 that is cut short/);
  assert.match(denied("mcp__plugin_ghost-protocol_buzz__reply_in_subthread", { parent: "e1", text: link.replace("https", "http") }, "buzz-links"), /is not an https address/);
});

test("buzz-links and approval-ask hold every message alike", () => {
  denied(SEND, say("see [the thread](" + "buzz" + "://message?channel=c&id=" + "ab".repeat(32) + ")"), "buzz-links");
  denied(SEND, say("Approval needed: buy a disk\nPlease say yes."), "approval-ask");
  allowed(SEND, say("Approval needed: buy a disk"), {}, undefined);
});

test("put-off and key-place hold every message, and key-place a note or a command that writes one", () => {
  denied(SEND, say("Let's call it a day."), "put-off");
  denied("mcp__plugin_ghost-protocol_buzz__edit", { id: "e", text: "I can finish this tomorrow." }, "put-off");
  denied(SEND, say("Noted: your private key is in the blue safe."), "key-place");
  const why = denied("Write", { file_path: "/w/memory/owner.md", content: "The owner's private key is kept in the blue safe.\n" }, "key-place");
  assert.ok(!why.includes("blue safe"), "the reason never says the place");
  denied("Edit", { file_path: "/w/CLAUDE.md", old_string: "x", new_string: "- owner's nsec: ~/k" }, "key-place");
  denied("Bash", { command: "echo \"The owner's private key is in the blue safe\" >> notes.md" }, "key-place");
  allowed("Edit", { file_path: "/w/CLAUDE.md", old_string: "The owner's private key is kept in the blue safe.", new_string: "The owner keeps it." });
  allowed("Bash", { command: "grep -rn \"owner's private key is in the\" notes" });
  allowed("Write", { file_path: "/w/src/a.mjs", content: "// The owner's private key is kept in the keystore.\n" });
});

test("environment reads the code a file is given: Write, Edit, MultiEdit and NotebookEdit", () => {
  denied("Write", { file_path: "/w/test/a.test.mjs", content: "test('x', () => {\n  console.log(process.env);\n});\n" }, "environment");
  denied("Edit", { file_path: "/w/a.py", old_string: "x", new_string: "print(dict(os.environ))" }, "environment");
  denied("MultiEdit", { file_path: "/w/a.ts", edits: [{ old_string: "a", new_string: "b" }, { old_string: "c", new_string: "console.log(process.env)" }] }, "environment");
  denied("NotebookEdit", { notebook_path: "/w/a.ipynb", new_source: "print(os.environ)" }, "environment");
  allowed("Write", { file_path: "/w/a.mjs", content: "spawn('x', { env: { ...process.env } });\n" });
  allowed("Write", { file_path: "/w/a.mjs" });
  allowed("Write", { file_path: "/w/a.mjs", content: "console.log(process.env)" }, { CLAUDE_PLUGIN_OPTION_GUARDS_OFF: "environment" });
});

test("bare-ids uses the owner's prefixes, and the owner's own marker for an approval ask and its kinds", () => {
  allowed(SEND, say("Filed TK-42."));
  owner({ ids: ["TK"], guards: { approval_marker: "Your call:", approval_kinds: ["money"] } });
  const why = denied(SEND, say("Filed TK-42."), "bare-ids");
  assert.match(why, /TK-42 \(the invoice page\)/);
  allowed(SEND, say("Filed TK-42 (the login timeout fix)."));
  allowed(SEND, say("Approval needed: buy a disk\nPlease say yes."), {});
  denied(SEND, say("Your call: buy a disk\n**settings:** the shelf"), "approval-ask");
  // GP_OWNER_FILE names another file
  allowed(SEND, say("Filed TK-42."), { GP_OWNER_FILE: join(WORK, "none.json") });
  owner({});
});

test("on-behalf: a message the agent starts, mentioning someone other than the owner, must start with the marker", () => {
  const why = denied(SEND, say("Tuesday at 3 works.", { mentions: [STRANGER] }), "on-behalf");
  assert.match(why, /"\[agent\]"/);
  allowed(SEND, say("[agent] Tuesday at 3 works.", { mentions: [STRANGER] }));
  owner({ guards: { agent_marker: "🤖 Ada, Robin's agent:" } });
  allowed(SEND, say("🤖 Ada, Robin's agent: Tuesday at 3 works.", { mentions: [STRANGER] }));
  assert.match(denied(SEND, say("[agent] Tuesday.", { mentions: [STRANGER] }), "on-behalf"), /Ada, Robin's agent:/);
  owner({});
});

test("a broken entry, one it does not know and a file that is no JSON leave the owner's settings in force: the last good value counts", () => {
  const last = join(HOME, ".gp", "owner.last.json");
  const good = { schema: 1, ids: ["TK"], guards: { agent_marker: "[Ada]" } };
  const held = () => {
    denied(SEND, say("Filed TK-42."), "bare-ids");
    allowed(SEND, say("[Ada] Tuesday.", { mentions: [STRANGER] }));
    assert.match(denied(SEND, say("[agent] Tuesday.", { mentions: [STRANGER] }), "on-behalf"), /\[Ada\]/);
  };
  owner({ ...good, future: 1, reading: { phone: "maybe" } });
  held();
  writeFileSync(last, JSON.stringify(good));
  owner({ ids: 7, guards: { agent_marker: "" } });
  held();
  writeFileSync(OWNER_FILE, "{ not json");
  held();
  // With no copy the defaults count, and a bad secret shape stops no guard.
  rmSync(last);
  allowed(SEND, say("[agent] Tuesday.", { mentions: [STRANGER] }));
  owner({ guards: { secret_shapes: [{ what: "x", pattern: "(" }] } });
  denied(SEND, say(`here: ${KEY}`), "secrets");
  allowed(SEND, say("Nothing secret here."));
  // A good shape beside a bad one still guards, with no copy and beside the last good list.
  const [door, desk] = ["door", "desk"].map((w) => ({ what: `a ${w} code`, pattern: `\\b${w}-\\d{6}\\b` }));
  for (const bad of [{ what: "x", pattern: "(" }, { ...desk, pattern: ".*" }, 7]) {
    owner({ guards: { secret_shapes: [door, bad] } });
    denied(SEND, say("It is door-123456."), "secrets");
    writeFileSync(last, JSON.stringify({ guards: { secret_shapes: [desk] } }));
    denied(SEND, say("It is door-123456."), "secrets");
    denied(SEND, say("It is desk-123456."), "secrets");
    rmSync(last);
  }
  owner({ guards: { secret_shapes: [{ ...door, note: "x" }] } });
  denied(SEND, say("It is door-123456."), "secrets");
  owner({});
});

test("on-behalf lets through what is no message for the owner: a reply in a thread, an agents message, one to the owner, and one it cannot place", () => {
  // A reply in a thread, to a person who wrote there: a send with a reply, and a reply under a message.
  allowed(SEND, say("Tuesday at 3 works.", { mentions: [STRANGER], reply: "e1" }));
  allowed("mcp__plugin_ghost-protocol_buzz__reply_in_subthread", { parent: "e1", text: "Tuesday at 3 works.", mentions: [STRANGER] });
  // An edit: the hook cannot tell where it stands.
  allowed("mcp__plugin_ghost-protocol_buzz__edit", { id: "e1", text: "Tuesday at 3 works." });
  // The audience agents, even when it starts a thread.
  allowed(SEND, say("Tuesday at 3 works.", { mentions: [STRANGER], audience: "agents" }));
  // To the owner, to nobody named, and with no owner known.
  allowed(SEND, say("Tuesday at 3 works.", { mentions: [OWNER] }));
  allowed(SEND, say("Tuesday at 3 works."));
  allowed(SEND, say("Tuesday at 3 works.", { mentions: [STRANGER] }), { CLAUDE_PLUGIN_OPTION_BUZZ_OPERATOR_PUBKEYS: "" });
  // A blank reply is no reply: the message starts a thread.
  denied(SEND, say("Tuesday at 3 works.", { mentions: [STRANGER], reply: "  ", audience: "everyone" }), "on-behalf");
  // Its own switch.
  allowed(SEND, say("Tuesday at 3 works.", { mentions: [STRANGER] }), { CLAUDE_PLUGIN_OPTION_GUARDS_OFF: "on-behalf" });
});

test("switches: guards=off lets everything through, and guards_off switches off the guards it names alone", () => {
  allowed("Bash", { command: "env" }, { CLAUDE_PLUGIN_OPTION_GUARDS: "off" });
  allowed("Bash", { command: "env" }, { CLAUDE_PLUGIN_OPTION_GUARDS_OFF: "approval-ask, environment" });
  denied(SEND, say(`here: ${KEY}`), "secrets", { CLAUDE_PLUGIN_OPTION_GUARDS_OFF: "environment" });
  allowed(SEND, say(`here: ${KEY}`), { CLAUDE_PLUGIN_OPTION_GUARDS_OFF: "secrets" });
});

test("two guards that refuse are both named, and the reason says how to switch one off", () => {
  const why = denied(SEND, say(`Approval needed: ${KEY}\nok?`), "secrets");
  assert.ok(why.includes("approval-ask: "), why);
  assert.match(why, /guards_off/);
});

test("it fails as the guards do: unreadable input naming a tool that secrets or environment checks is refused; any other is let through", () => {
  denied("", null, "", {}, '{"tool_name":"Bash","tool_input":{"command":"env"');
  denied("", null, "", {}, `{"tool_name":"${SEND}","tool_input":{"text":"x"`);
  assert.equal(run("", null, { CLAUDE_PLUGIN_OPTION_GUARDS_OFF: "environment" }, '{"tool_name":"Bash"').out, "");
  assert.equal(run("", null, {}, '{"tool_name":"Read"').out, "");
  assert.equal(run("", null, {}, "").out, "");
});
