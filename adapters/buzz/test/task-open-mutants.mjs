// The mutation check of task_open, task_update, the task index and the guards
// they pass: runs their tests against broken copies of the code, one break
// each. Every copy must fail its suites; a break whose text is no longer in
// the code (not applied), or leaves JavaScript that does not parse, fails
// this check too, so the list stays in step with the code. It covers the
// index's checks (the refusal of key-, token- and path-shaped words, one
// line, the lengths, an address with no user name, password or webhook's
// secret, the staffing rule, a check on every write and read, a file that is
// never written over, owner-only, one change at a time), one open root per
// ref (the relay's state, even for a root the index has closed), the root
// limit held in code, old roots past the reactions' window, drift, closed_at,
// the filters, and the three hooks that a send goes through and task_open now
// does too: their wiring in
// hooks/hooks.json, the root limit's task_open root, the reply guard's
// record of it, and the hosted guard's list of the channel's tools.
//
// The adapter, hooks/hooks.json, .claude-plugin/ and .mcp.json are copied once
// into a temporary folder (the adapter's node_modules too); each break is
// written into that copy and taken out again, so the working tree is never
// changed.
//
// Run: node test/task-open-mutants.mjs [part of a name]   (several minutes; not part of npm test)
import { spawnSync } from "node:child_process";
import { cpSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ADAPTER, tempDir } from "./helpers.mjs";

const REPO = join(ADAPTER, "..", "..");
const A = "adapters/buzz";
const INDEX = `${A}/src/task-index.mjs`;
const TASK = `${A}/src/task.mjs`;
const CHANNEL = `${A}/src/channel.mjs`;
const OWNER = `${A}/src/owner-guard.mjs`;
const HOSTED = `${A}/hooks/hosted-guard.mjs`;
const ROOT_LIMIT = `${A}/hooks/root-limit.py`;
const REPLY_GUARD = `${A}/hooks/reply-guard.py`;
const HOOKS = "hooks/hooks.json";
const UNIT = `${A}/test/task-index.test.mjs`;
const E2E = `${A}/test/task-open.test.mjs`;
const HOSTED_SUITES = [`${A}/test/hosted-guard.test.mjs`, `${A}/test/owner-guard.test.mjs`, E2E];
const ROOT_SUITE = [`${A}/test/root-limit.test.mjs`];
const REPLY_SUITE = [`${A}/test/reply-guard.test.mjs`];

// [name, file, suites, [[exact text, replacement], ...]]
const MUTANTS = [
  // The index's checks.
  ["words not checked for keys, tokens and paths", INDEX, [UNIT, E2E], [["  if (codePoints(v) > max) throw new TaskError(`${field} is longer than ${max} characters`);\n  const why = refusedText(v);", "  if (codePoints(v) > max) throw new TaskError(`${field} is longer than ${max} characters`);\n  const why = null;"]]],
  ["a line break let through", INDEX, [UNIT, E2E], [["  if (BREAKS.test(v)) throw new TaskError(`${field} must be one line, with no control characters`);\n", ""]]],
  ["lengths unchecked", INDEX, [UNIT], [["  if (codePoints(v) > max) throw new TaskError(", "  if (false) throw new TaskError("]]],
  ["ref_url not checked for keys and tokens", INDEX, [UNIT], [['const why = refusedText(v.replace(/[/\\\\]/g, " "));', "const why = null;"]]],
  ["ref_url with a user name or password", INDEX, [UNIT], [["  if (url.username || url.password) throw", "  if (false) throw"]]],
  ["ref_url a webhook's secret address", INDEX, [UNIT], [["  if (WEBHOOKS.some(([h, p]) => h.test(host) && p.test(path))) throw", "  if (false) throw"]]],
  ["ref_url only Slack's services path refused", INDEX, [UNIT], [["[/^hooks\\.slack\\.com$/, /^\\/.+/],", "[/^hooks\\.slack\\.com$/, /^\\/services\\//],"]]],
  ["ref_url Slack's root refused too", INDEX, [UNIT], [["[/^hooks\\.slack\\.com$/, /^\\/.+/],", "[/^hooks\\.slack\\.com$/, /^\\//],"]]],
  ["ref not checked for tokens", INDEX, [UNIT, E2E], [['  if (codePoints(v) > REF_MAX || !REF.test(v)) throw new TaskError(`ref must be 1 to ${REF_MAX} letters, digits and # . _ : - (an issue\'s id, say)`);\n  const why = refusedText(v);', '  if (codePoints(v) > REF_MAX || !REF.test(v)) throw new TaskError(`ref must be 1 to ${REF_MAX} letters, digits and # . _ : - (an issue\'s id, say)`);\n  const why = null;']]],
  ["reviewer without an assignee", INDEX, [UNIT, E2E], [["  if (!fields.assignee && (fields.reviewer || fields.runs_on)) throw", "  if (false) throw"]]],
  ["an unknown field kept", INDEX, [UNIT], [["for (const k of Object.keys(raw)) if (!FIELDS.includes(k)) throw", "for (const k of Object.keys(raw)) if (false) throw"]]],
  ["entries not checked on write", INDEX, [UNIT], [["const checked = tasks.map((t) => checkEntry(t));", "const checked = tasks;"]]],
  ["entries not checked on read", INDEX, [UNIT], [["        const entry = checkEntry(e);", "        const entry = e;"]]],
  ["a file that is not JSON written over", INDEX, [UNIT, E2E], [['      throw new TaskError("the task index is not JSON; it was left as it is (move it aside to start a new one)");', "      data = { version: INDEX_VERSION, tasks: [] };"]]],
  ["a file of another version written over", INDEX, [UNIT], [["data.version !== INDEX_VERSION ||", "false ||"]]],
  ["not owner-only", INDEX, [UNIT, E2E], [["{ mode: 0o600 });\n    chmodSync(tmp, 0o600);", "{ mode: 0o644 });\n    chmodSync(tmp, 0o644);"]]],
  ["changes not one at a time", INDEX, [UNIT, E2E], [["const run = this.queue.then(async () => {", "const run = Promise.resolve().then(async () => {"]]],
  ["an origin of any form", INDEX, [UNIT, E2E], [["  const p = m ? null : ORIGIN_PATH.exec(v);\n  if (!m && !p) throw", "  const p = m ? null : ORIGIN_PATH.exec(v) ?? [v, \"x\", \"0\".repeat(64)];\n  if (!m && !p) throw"]]],
  // task_open, task_update, task_list.
  ["a second open root for a ref", TASK, [E2E], [["if (state === \"open\" || state === \"emergency\") return { duplicate: t, state };", "if (false) return { duplicate: t, state };"]]],
  ["a root the index closed never holds its ref", TASK, [E2E], [["for (const t of tasks.filter((x) => x.ref?.toLowerCase() === draft.ref.toLowerCase())) {", "for (const t of tasks.filter((x) => x.ref?.toLowerCase() === draft.ref.toLowerCase() && !x.closed_at)) {"]]],
  ["the root limit not held in code", TASK, [UNIT], [["  checkRootSize(root);\n  const reply = replyText(draft, detail);", "  const reply = replyText(draft, detail);"]]],
  ["a mention of the agent itself", TASK, [E2E], [["    if (k === self) throw", "    if (false) throw"]]],
  ["old roots past the window lost", TASK, [E2E], [["const missing = [...entries.keys()].filter((id) => !newest.has(id));", "const missing = [];"]]],
  ["drift never flagged", TASK, [E2E], [["export function driftOf(entry, state) {\n  if (!entry) return undefined;", "export function driftOf(entry, state) {\n  return undefined;"]]],
  ["the index's state over the relay's", TASK, [E2E], [["const all = [...newest.values()].map((r) => ({ id: r.target, state: r.state,", "const all = [...newest.values()].map((r) => ({ id: r.target, state: entries.get(r.target)?.closed_at ? \"done\" : r.state,"]]],
  ["the filters ignored", TASK, [E2E], [["function matches(entry, f) {\n", "function matches(entry, f) {\n  return true;\n"]]],
  ["closed_at not written", TASK, [E2E], [["      t.closed_at = isoSeconds(now());\n", ""]]],
  ["an edit not newer than the last", TASK, [E2E], [["created_at: Math.max(now(), last + 1), content: after", "created_at: Math.floor(Date.parse(entry.opened_at) / 1000), content: after"]]],
  ["task does not keep the index", CHANNEL, [E2E], [["const e = await recordState(taskIndex, { channel: a.channel, id: a.id, state: a.state });", "const e = null;"]]],
  ["task_list without the index", CHANNEL, [E2E], [["      index: tasks,\n", "      index: [],\n"]]],
  // The hosted guard.
  ["the hosted guard does not see the channel's tools", HOSTED, HOSTED_SUITES, [["const c = CHANNEL_TOOL_RE.exec(name);", "const c = null;"]]],
  ["a channel tool on no list allowed", OWNER, HOSTED_SUITES, [['channel ? (CHANNEL_SAFE.includes(tool) ? "safe" : "off")', 'channel ? "safe"']]],
  ["channel tools read off the Buzz tools' list", HOSTED, HOSTED_SUITES, [["const kind = classify(tool, c !== null);", "const kind = classify(tool);"]]],
  // The wiring.
  ["hooks.json: the root limit not on task_open", HOOKS, [E2E], [['"matcher": "^mcp__.*(buzz__(send|reply_in_subthread)|buzz-channel__task_open)$",', '"matcher": "^mcp__.*buzz__(send|reply_in_subthread)$",']]],
  ["hooks.json: the reply guard's record not on task_open", HOOKS, [E2E], [['"matcher": "^mcp__.*(buzz__(send|reply_in_subthread|react)|buzz-channel__(task|task_open))$",', '"matcher": "^mcp__.*(buzz__(send|reply_in_subthread|react)|buzz-channel__task)$",']]],
  ["hooks.json: the hosted guard not on the channel's tools", HOOKS, [E2E, `${A}/test/hosted-guard.test.mjs`], [['"matcher": "^mcp__.*(buzz|buzz-channel)__.+$",', '"matcher": "^mcp__.*buzz__.+$",']]],
  // The root limit.
  ["root limit: task_open is no send", ROOT_LIMIT, ROOT_SUITE, [['SEND_RE = re.compile(r"^mcp__.*(buzz__(send|reply_in_subthread)|buzz-channel__task_open)$")', 'SEND_RE = re.compile(r"^mcp__.*buzz__(send|reply_in_subthread)$")']]],
  ["root limit: a reply field makes task_open a reply", ROOT_LIMIT, ROOT_SUITE, [['        if not task and text_of(inp.get("parent" if', '        if text_of(inp.get("parent" if']]],
  ["root limit: task_open measured on its text field", ROOT_LIMIT, ROOT_SUITE, [["        text = task_root_text(inp) if task else inp.get", "        text = inp.get"]]],
  ["root limit: no staffing line", ROOT_LIMIT, ROOT_SUITE, [["        lines.append(line)\n    return", "    return"]]],
  ["root limit: the task channel not read", ROOT_LIMIT, ROOT_SUITE, [['channel = text_of(inp.get("channel")) or (option("task_channel") if task else "") or ""', 'channel = text_of(inp.get("channel")) or ""']]],
  ["root limit: the label not read", ROOT_LIMIT, ROOT_SUITE, [['(option("task_assignee_label") or DEFAULT_LABEL', "(DEFAULT_LABEL"]]],
  ["root limit: unreadable task_open let through", ROOT_LIMIT, ROOT_SUITE, [['SEND_NAMES = (b"buzz__send", b"buzz__reply_in_subthread", b"buzz-channel__task_open")', 'SEND_NAMES = (b"buzz__send", b"buzz__reply_in_subthread")']]],
  // The reply guard.
  ["reply guard: task_open not recorded", REPLY_GUARD, REPLY_SUITE, [["        elif TASK_OPEN_RE.match(name):\n", "        elif False:\n"]]],
  ["reply guard: task_open's text tags", REPLY_GUARD, REPLY_SUITE, [['                        "text": "",\n', '                        "text": CODE_RE.sub(" ", str(inp.get("title") or "")),\n']]],
  ["reply guard: the task channel not read", REPLY_GUARD, REPLY_SUITE, [['and inp.get("channel").strip() else option("task_channel")', 'and inp.get("channel").strip() else ""']]],
];

const ONLY = process.argv[2];
const WANTED = ONLY ? MUTANTS.filter(([name]) => name.includes(ONLY)) : MUTANTS;
if (WANTED.length === 0) {
  console.log(`no break has "${ONLY}" in its name`);
  process.exit(2);
}
const COPY = tempDir("task-open-mutants");
mkdirSync(join(COPY, "adapters"), { recursive: true });
cpSync(ADAPTER, join(COPY, A), { recursive: true, verbatimSymlinks: true });
for (const part of ["hooks/hooks.json", ".claude-plugin", ".mcp.json"]) cpSync(join(REPO, part), join(COPY, part), { recursive: true });

const count = (s, sub) => s.split(sub).length - 1;
let killed = 0;
const rows = [];
try {
  for (const [name, file, suites, pairs] of WANTED) {
    const path = join(COPY, file);
    const original = readFileSync(path, "utf8");
    const counts = pairs.map(([old]) => count(original, old));
    if (counts.some((n) => n !== 1)) {
      rows.push([name, `NOT APPLIED (${counts.join(",")} matches)`]);
      continue;
    }
    let text = original;
    for (const [old, now] of pairs) text = text.replace(old, () => now);
    writeFileSync(path, text);
    // A break that does not parse would be "killed" by the crash alone, and prove nothing.
    const parses = file.endsWith(".mjs")
      ? spawnSync(process.execPath, ["--check", path]).status === 0
      : file.endsWith(".py")
        ? spawnSync("python3", ["-c", "import ast,sys; ast.parse(open(sys.argv[1]).read())", path]).status === 0
        : (() => {
            try {
              JSON.parse(text);
              return true;
            } catch {
              return false;
            }
          })();
    if (!parses) {
      writeFileSync(path, original);
      rows.push([name, "DOES NOT PARSE"]);
      continue;
    }
    const r = spawnSync(process.execPath, ["--test", ...suites.map((suite) => join(COPY, suite))], {
      cwd: join(COPY, A),
      env: { PATH: process.env.PATH, HOME: process.env.HOME },
      encoding: "utf8",
      timeout: 900_000,
    });
    writeFileSync(path, original);
    const fails = (r.stdout.match(/^ℹ fail (\d+)/m) || r.stdout.match(/^# fail (\d+)/m) || [])[1];
    if (r.status !== 0) {
      killed += 1;
      rows.push([name, `killed (${fails ?? "?"} failing)`]);
    } else {
      rows.push([name, "SURVIVED"]);
    }
  }
} finally {
  rmSync(COPY, { recursive: true, force: true });
}
for (const [name, res] of rows) console.log(`  ${name.padEnd(60)} ${res}`);
console.log(`mutants: ${killed}/${WANTED.length} killed`);
process.exit(killed === WANTED.length ? 0 : 1);
