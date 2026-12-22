// guards.mjs: the logic of hooks/guards (see that file). Reads the PreToolUse input on stdin and prints nothing (allow) or one deny,
// whose reason names each guard that refused, what is wrong and what to write instead, and never the text it read.
//
// What each guard reads (hooks/lib/guards/, one pure function each):
//   environment   Bash's command, and the code a Write, an Edit or a NotebookEdit puts in a JavaScript, TypeScript or Python file
//   key-place     every Buzz text below; what a Write or an Edit puts in a file of prose (PROSE); a Bash command that writes to a file
//   secrets, buzz-links, bare-ids, on-behalf, approval-ask, put-off
//                 the text of a Buzz send or reply_in_subthread (and the file its path names), of an edit, and the title and detail of
//                 the channel's task_open
// The owner's settings (GP_OWNER_FILE, else ~/.gp/owner.json; docker/gp/owner.mjs) give the id prefixes, the markers, the approval
// ask's marker and kinds, and secret shapes of their own. on-behalf holds only a message the agent starts (a send with no reply, to any
// audience but agents) that mentions a key that is not the owner's (the plugin's operator, trusted and first allowed keys): a reply in a
// thread answers someone who wrote to the agent, and a message the hook cannot place passes.
//
// Failing: a guard that cannot decide lets the call through, but for secrets and environment, which refuse; so does input that cannot
// be read when it names a tool those two check. A file a send names that cannot be read is refused by secrets.
import { readFileSync, statSync } from "node:fs";
import { appendFileSync, mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { secretGuard } from "./lib/guards/secrets.mjs";
import { environmentGuard, writtenCodeGuard } from "./lib/guards/environment.mjs";
import { buzzLinkGuard } from "./lib/guards/buzz-links.mjs";
import { bareIdGuard } from "./lib/guards/bare-ids.mjs";
import { onBehalfGuard } from "./lib/guards/on-behalf.mjs";
import { approvalAskGuard } from "./lib/guards/approval-ask.mjs";
import { putOffGuard } from "./lib/guards/put-off.mjs";
import { keyPlaceGuard } from "./lib/guards/key-place.mjs";

export const NAMES = ["secrets", "environment", "buzz-links", "bare-ids", "on-behalf", "approval-ask", "put-off", "key-place"];
const STRICT = new Set(["secrets", "environment"]);
const MAX_INPUT = 4 * 1024 * 1024;
const MAX_FILE = 1024 * 1024;
const BUZZ_TEXT = /^mcp__.*buzz__(send|reply_in_subthread|edit)$/;
const TASK_OPEN = /^mcp__.*buzz-channel__task_open$/;
const WRITES = /^(Write|Edit|MultiEdit|NotebookEdit)$/;
const PROSE = /(?:\.(?:md|mdx|markdown|txt|rst|org|adoc)|(?:^|\/)[^./]+)$/i;
const TO_A_FILE = /(?<![0-9&])>{1,2}(?![&(])|\btee\b/;
const HEX64 = /^[0-9a-f]{64}$/;

const isObject = (v) => v !== null && typeof v === "object" && !Array.isArray(v);

/** The owner's settings the guards use, from the file; {} when it cannot be read. Checked loosely: each guard takes only what it can use. */
export function ownerSettings(env = process.env) {
  const path = (env.GP_OWNER_FILE ?? "").trim() || join(env.HOME || homedir(), ".gp", "owner.json");
  try {
    const v = JSON.parse(readFileSync(path, "utf8"));
    return isObject(v) ? v : {};
  } catch {
    return {};
  }
}

/** The guards' options from the owner's settings. */
export function optionsOf(o) {
  const g = isObject(o.guards) ? o.guards : {};
  const str = (x) => (typeof x === "string" && x.trim() ? x : undefined);
  const extra = [];
  for (const e of Array.isArray(g.secret_shapes) ? g.secret_shapes : []) {
    if (!isObject(e) || typeof e.what !== "string" || typeof e.pattern !== "string" || e.pattern.length > 200) continue;
    try {
      extra.push({ what: e.what, pattern: new RegExp(e.pattern, "u") });
    } catch {
      // a shape that is no pattern is left out
    }
  }
  return {
    secrets: { extra },
    environment: { strictNames: true },
    bareIds: { prefixes: Array.isArray(o.ids) ? o.ids.filter((x) => typeof x === "string" && /^[A-Za-z][A-Za-z0-9]{0,9}$/.test(x)) : [] },
    onBehalf: { agentMarker: str(g.agent_marker), ownerMarker: str(g.owner_marker) },
    approval: { marker: str(g.approval_marker), kinds: Array.isArray(g.approval_kinds) ? g.approval_kinds.filter((x) => typeof x === "string" && x.trim()) : [] },
  };
}

/** The owner's keys, from the plugin's options as Claude Code passes them. */
export function ownerKeys(env = process.env) {
  const keys = new Set();
  for (const n of ["BUZZ_OPERATOR_PUBKEYS", "BUZZ_TRUSTED_PUBKEYS"]) for (const k of String(env[`CLAUDE_PLUGIN_OPTION_${n}`] ?? "").split(",")) if (HEX64.test(k.trim())) keys.add(k.trim());
  const allowed = String(env.CLAUDE_PLUGIN_OPTION_BUZZ_ALLOWED_PUBKEYS ?? "").split(",")[0]?.trim();
  if (allowed && HEX64.test(allowed)) keys.add(allowed);
  return keys;
}

/**
 * Whether a message is one the agent starts, to someone other than the owner: the case on-behalf exists for. A person who wrote to the agent
 * and gets an answer is talking to the agent, not to the owner through it, so these are never it (undefined: on-behalf lets them pass):
 *   - a reply in a thread (a send with a reply, any reply_in_subthread) and an edit: the hook cannot tell whether the person wrote there first;
 *   - a message with the audience `agents`;
 *   - one that mentions nobody, or whose owner's keys are not known.
 * True when a send that starts a thread mentions a key that is not the owner's; false when it mentions the owner's alone.
 */
export function toSomeoneElse(tool, input, owners) {
  if (!/buzz__send$/.test(tool)) return undefined;
  if (typeof input.reply === "string" && input.reply.trim()) return undefined;
  if (input.audience === "agents") return undefined;
  const m = Array.isArray(input.mentions) ? input.mentions.filter((x) => typeof x === "string" && x.trim()) : [];
  if (!m.length || !owners.size) return undefined;
  return m.some((k) => !owners.has(k.trim().toLowerCase())) ? true : false;
}

/** The texts a call carries, as [{text}] (text may be a non-string for a file that cannot be read, which secrets refuses). */
function textsOf(tool, input) {
  if (TASK_OPEN.test(tool)) return [input.title, input.detail].filter((t) => t !== undefined);
  const out = [];
  if (typeof input.path === "string" && input.path.trim()) {
    let text = null;
    try {
      const st = statSync(input.path.trim());
      if (st.isFile() && st.size <= MAX_FILE) text = readFileSync(input.path.trim(), "utf8");
    } catch {
      // cannot be read: null, which secrets refuses
    }
    out.push(text);
  } else if (input.text !== undefined) out.push(input.text);
  return out;
}

/** What a Write, an Edit, a MultiEdit or a NotebookEdit puts in its file: { path, texts }. What an edit takes out is not read. */
function writtenOf(input) {
  const edits = Array.isArray(input.edits) ? input.edits.filter(isObject).map((e) => e.new_string) : [];
  return { path: String(input.file_path ?? input.notebook_path ?? ""), texts: [input.content, input.new_string, input.new_source, ...edits].filter((t) => typeof t === "string") };
}

/** Runs one guard; a guard that throws refuses for secrets and environment, and passes for the rest. */
function run(name, fn) {
  try {
    return fn();
  } catch {
    return STRICT.has(name) ? { ok: false, reason: `This could not be checked. Write it plainly and try again.` } : { ok: true };
  }
}

/** The decision for one hook input: { reason, hit } when a guard refuses, else null. `off` names the guards switched off. */
export function decide(data, { env = process.env, off = new Set() } = {}) {
  const tool = data?.tool_name;
  const input = data?.tool_input;
  if (typeof tool !== "string" || !isObject(input)) return null;
  const opts = optionsOf(ownerSettings(env));
  const verdicts = [];
  const check = (name, fn) => {
    if (off.has(name)) return;
    const v = run(name, fn);
    if (!v.ok) verdicts.push([name, v.reason]);
  };
  if (tool === "Bash") {
    check("environment", () => environmentGuard(input.command, opts.environment));
    if (typeof input.command === "string" && TO_A_FILE.test(input.command)) check("key-place", () => keyPlaceGuard(input.command));
  } else if (WRITES.test(tool)) {
    const { path, texts } = writtenOf(input);
    for (const t of texts) check("environment", () => writtenCodeGuard(t, path));
    if (PROSE.test(path)) for (const t of texts) check("key-place", () => keyPlaceGuard(t));
  } else if (BUZZ_TEXT.test(tool) || TASK_OPEN.test(tool)) {
    const texts = textsOf(tool, input);
    for (const t of texts) check("secrets", () => (t === null ? { ok: false, reason: "The file this message sends can't be read, so it can't be checked for secrets. Send a file this agent can read, or put the text in the message." } : secretGuard(t, opts.secrets)));
    const plain = texts.filter((t) => typeof t === "string");
    for (const t of plain) check("buzz-links", () => buzzLinkGuard(t));
    for (const t of plain) check("bare-ids", () => bareIdGuard(t, opts.bareIds));
    if (!TASK_OPEN.test(tool)) {
      const someoneElse = toSomeoneElse(tool, input, ownerKeys(env));
      for (const t of plain) check("on-behalf", () => onBehalfGuard({ text: t, toSomeoneElse: someoneElse }, opts.onBehalf));
    }
    for (const t of plain) check("approval-ask", () => approvalAskGuard(t, opts.approval));
    for (const t of plain) check("put-off", () => putOffGuard(t));
    for (const t of plain) check("key-place", () => keyPlaceGuard(t, { yours: true }));
  } else return null;
  if (!verdicts.length) return null;
  const seen = new Set();
  const parts = verdicts.filter(([n]) => !seen.has(n) && seen.add(n)).map(([n, r]) => `${n}: ${r}`);
  return { reason: `GHOST Protocol's guards refused this call. ${parts.join(" ")} The owner can switch a guard off by its name (the plugin setting guards_off).`, hit: [...seen] };
}

function log(hit, tool, env) {
  const dir = env.GUARDS_STATE;
  if (!dir) return;
  try {
    mkdirSync(dir, { recursive: true });
    appendFileSync(join(dir, "guards.log"), `${new Date().toISOString()} deny ${hit.join(",")} ${String(tool).replace(/[^A-Za-z0-9_.-]/g, "?").slice(0, 80)}\n`);
  } catch {
    // no log
  }
}

const deny = (reason) => process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: reason } }) + "\n");

async function main(env = process.env) {
  const off = new Set(String(env.GUARDS_OFF ?? "").split(",").map((x) => x.trim().toLowerCase()).filter(Boolean));
  let raw = "";
  for await (const chunk of process.stdin) {
    raw += chunk;
    if (raw.length > MAX_INPUT) break;
  }
  let data;
  try {
    if (raw.length > MAX_INPUT) throw new Error("too long");
    data = JSON.parse(raw);
  } catch {
    // Input that cannot be read: refused when it names a tool that secrets or environment checks, and that guard is on.
    const strictOn = (/"Bash"/.test(raw) && !off.has("environment")) || (/buzz__(send|reply_in_subthread|edit)|buzz-channel__task_open/.test(raw) && !off.has("secrets"));
    if (strictOn) deny("GHOST Protocol's guards could not read this call, so it could not be checked for a secret or an environment dump. Make the call again, plainly.");
    return;
  }
  const d = decide(data, { env, off });
  if (!d) return;
  log(d.hit, data.tool_name, env);
  deny(d.reason);
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch(() => {});
}
