// Holds every Buzz tool name that a hook or a matcher uses to the pinned buzz-mcp
// build. buzz-mcp.tools is that build's tool list (scripts/list-buzz-mcp-tools.mjs
// makes it from the build of the commit in buzz-mcp.pin). A hook that names a tool
// the build does not have never fires, and nothing reports it: Block renamed
// `canvas` to `canvas_set` and `channels` to `channel_list` between the first pin
// and the current one, and the file-attach hook went on matching the old name.
//
// With GP_TEST_BUZZ_MCP set to a built buzz-mcp.mjs (scripts/build-buzz-mcp.sh),
// the list is also compared with what that build says through tools/list.
import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { ADAPTER } from "./helpers.mjs";
import { listTools } from "../scripts/list-buzz-mcp-tools.mjs";

const REPO = join(ADAPTER, "..", "..");
const read = (...parts) => readFileSync(join(...parts), "utf8");

const pin = read(ADAPTER, "buzz-mcp.pin").match(/^commit=([0-9a-f]{40})$/m)?.[1];
const listFile = read(ADAPTER, "buzz-mcp.tools");
const listed = listFile.split("\n").filter((l) => l && !l.startsWith("#") && !l.startsWith("commit="));

/** The tool names that text spells as `buzz__<name>` or `buzz__(<a>|<b>)`, or after `(buzz|buzz-megatech)__`, with the file's matchers' groups opened. */
function namedIn(text) {
  const names = new Set();
  for (const m of text.matchAll(/(?:buzz|\|buzz-megatech\))__\(?([a-z][a-z0-9_]*(?:\|[a-z][a-z0-9_]*)*)\)?/g)) {
    for (const name of m[1].split("|")) names.add(name);
  }
  return names;
}

const hookFiles = readdirSync(join(ADAPTER, "hooks"))
  .map((f) => join(ADAPTER, "hooks", f))
  .filter((f) => statSync(f).isFile());

test("the tool list is of the pinned commit, sorted, with no name twice", () => {
  assert.match(pin ?? "", /^[0-9a-f]{40}$/, "buzz-mcp.pin has a commit");
  assert.equal(listFile.match(/^commit=(.*)$/m)?.[1], pin, "buzz-mcp.tools is of the commit in buzz-mcp.pin: run scripts/list-buzz-mcp-tools.mjs --write after a bump");
  assert.ok(listed.length > 40, "the list has the tools of the build");
  assert.deepEqual(listed, [...new Set(listed)].sort(), "sorted, no name twice");
  for (const name of listed) assert.match(name, /^[a-z][a-z0-9_]*$/, name);
});

test("the tools the pinned build renamed or added that the hooks rely on are in the list", () => {
  for (const name of ["send", "reply_in_subthread", "react", "mem_set", "notes_set", "canvas_set", "delete", "channel_delete", "channel_archive", "member_remove", "channel_move"]) {
    assert.ok(listed.includes(name), `${name} is a tool of the pinned build`);
  }
  for (const name of ["canvas", "channels", "members", "channel"]) {
    assert.ok(!listed.includes(name), `${name} is the name before the rename, not a tool of the pinned build`);
  }
});

test("every Buzz tool that hooks.json names is a tool of the pinned build", () => {
  const hooks = JSON.parse(read(REPO, "hooks", "hooks.json"));
  const names = new Set();
  for (const entries of Object.values(hooks.hooks)) {
    for (const entry of entries) if (entry.matcher) for (const n of namedIn(entry.matcher)) names.add(n);
  }
  assert.ok(names.size >= 8, `hooks.json names ${[...names]}`);
  for (const name of names) assert.ok(listed.includes(name), `hooks.json names buzz__${name}, which the pinned build does not have`);
});

test("every Buzz tool that a hook's own code names is a tool of the pinned build", () => {
  for (const file of hookFiles) {
    for (const name of namedIn(readFileSync(file, "utf8"))) {
      assert.ok(listed.includes(name), `${file.slice(REPO.length + 1)} names buzz__${name}, which the pinned build does not have`);
    }
  }
});

test("the names a hook keeps in a list of its own are tools of the pinned build, and match its matcher", () => {
  const hooks = JSON.parse(read(REPO, "hooks", "hooks.json"));
  const matcherOf = (script) => {
    const entry = hooks.hooks.PreToolUse.find((e) => e.hooks.some((h) => h.command.endsWith(`/adapters/buzz/hooks/${script}"`)));
    assert.ok(entry, `${script} is wired in hooks.json`);
    return namedIn(entry.matcher);
  };
  // destructive-deny.py: DESTRUCTIVE = ("delete", ...)
  const denied = read(ADAPTER, "hooks", "destructive-deny.py").match(/^DESTRUCTIVE = \(([^)]*)\)/m)?.[1].match(/"([a-z_]+)"/g)?.map((q) => q.slice(1, -1));
  assert.ok(denied?.length >= 5, "destructive-deny.py lists its tools");
  assert.deepEqual([...matcherOf("destructive-deny")].sort(), [...denied].sort(), "its matcher and its list name the same tools");
  for (const name of denied) assert.ok(listed.includes(name), `DESTRUCTIVE names ${name}, which the pinned build does not have`);
  // outbox-attach.py: FILES_TOOLS = ("send", ...), among the tools its TOOL_RE names
  const files = read(ADAPTER, "hooks", "outbox-attach.py").match(/^FILES_TOOLS = \(([^)]*)\)/m)?.[1].match(/"([a-z_]+)"/g)?.map((q) => q.slice(1, -1));
  assert.ok(files?.length >= 2, "outbox-attach.py lists the tools that take files");
  const attach = matcherOf("outbox-attach");
  for (const name of files) assert.ok(attach.has(name), `${name} takes files and is in the matcher`);
  // The tools that read a file by path in the pinned build's source (a `path` property): all of them are the matcher's.
  assert.deepEqual([...attach].sort(), ["canvas_set", "mem_set", "notes_set", "reply_in_subthread", "send"]);
});

// Every tool of the pinned build is denied by destructive-deny or named here as one that deletes nothing, with the
// reason. A tool a new pin adds is in neither, so the pin fails this test until someone has read what it does.
const NOT_DESTRUCTIVE = {
  "reads: nothing changes": [
    "agent_read", "agent_types", "buzz_help", "canvas_get", "canvas_history", "channel_get", "channel_list", "media_get", "mem_get",
    "member_list", "notes_get", "read", "search", "solo_worker_connections", "solo_worker_list", "solo_worker_read", "solo_worker_readiness",
    "tabs", "team_read", "users", "workspace_list",
  ],
  "the agent's own words, posted or edited, and a reaction or a pin that can be taken back": [
    "dm", "edit", "pin", "react", "reply_in_subthread", "self_handoff", "send", "solo_worker_send",
  ],
  "adds something, or replaces it with the old version kept (a canvas's history) or the agent's own": [
    "canvas_restore", "canvas_set", "channel_create", "channel_join", "channel_unarchive", "channel_update", "mem_set", "member_add", "notes_set", "repo",
    "solo_worker_create",
  ],
  "a draft the owner reviews: nothing changes until they save it": ["agent_create", "agent_update", "team_update"],
};

test("every tool of the pinned build is denied by destructive-deny or named as one that deletes nothing, and no tool is both", () => {
  const denied = read(ADAPTER, "hooks", "destructive-deny.py").match(/^DESTRUCTIVE = \(([^)]*)\)/m)?.[1].match(/"([a-z_]+)"/g)?.map((q) => q.slice(1, -1));
  const safe = Object.values(NOT_DESTRUCTIVE).flat();
  assert.deepEqual(safe, [...new Set(safe)], "no tool named twice");
  assert.deepEqual(safe.filter((n) => denied.includes(n)), [], "no tool both denied and named as harmless");
  assert.deepEqual(listed.filter((n) => !denied.includes(n) && !safe.includes(n)), [], "a tool of the pinned build that is neither: say whether it deletes, in destructive-deny.py or in NOT_DESTRUCTIVE");
  assert.deepEqual([...denied, ...safe].filter((n) => !listed.includes(n)), [], "a tool named here that the pinned build does not have");
});

// The hosted guard's three lists (src/owner-guard.mjs) hold every tool of the pinned build once. A tool a new pin adds is on none, so the pin fails this test until someone has read what it does and put it on one.
test("every tool of the pinned build is on one of the hosted guard's lists, and no tool is on two", async () => {
  const { DESTRUCTIVE, SAFE, OFF } = await import("../src/owner-guard.mjs");
  const all = [...DESTRUCTIVE, ...SAFE, ...OFF];
  assert.deepEqual(all, [...new Set(all)], "no tool on two lists");
  assert.deepEqual(listed.filter((n) => !all.includes(n)), [], "a tool of the pinned build that is on none: say what it does in src/owner-guard.mjs");
  assert.deepEqual(all.filter((n) => !listed.includes(n)), [], "a tool named there that the pinned build does not have");
  const denied = read(ADAPTER, "hooks", "destructive-deny.py").match(/^DESTRUCTIVE = \(([^)]*)\)/m)?.[1].match(/"([a-z_]+)"/g)?.map((q) => q.slice(1, -1));
  assert.deepEqual([...DESTRUCTIVE].sort(), [...denied, "repo"].sort(), "the hosted guard refuses what destructive-deny refuses, and `repo`");
  const harmless = Object.values(NOT_DESTRUCTIVE).flat().filter((n) => n !== "repo");
  assert.deepEqual([...SAFE, ...OFF].sort(), harmless.sort(), "the tools that delete nothing are the same set, split into the ones a hosted agent uses and the ones it does not");
});

const BUILD = process.env.GP_TEST_BUZZ_MCP;
test(
  "the tool list is what the pinned build lists",
  { skip: !BUILD && "set GP_TEST_BUZZ_MCP to a built buzz-mcp.mjs to run it" },
  async () => {
    const stamp = read(dirname(BUILD), "buzz-mcp.commit").trim();
    assert.equal(stamp, pin, "GP_TEST_BUZZ_MCP is a build of the pinned commit: run scripts/build-buzz-mcp.sh");
    assert.deepEqual(await listTools(BUILD), listed);
  },
);
