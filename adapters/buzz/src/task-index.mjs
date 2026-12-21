// The task index: what the agent knows of each task root it opened with the
// channel's `task_open` tool, beyond the root's reactions. One JSON file per
// instance (its relay and its key), in the channel's state folder
// (BUZZ_STATE_DIR) beside its cursor, written by the channel's own process:
// with a key service that is the key's user, so nothing in the session (no
// hook, no file the session writes) is trusted to check it. Every field is
// checked here, its form and its length, before it is written and again when
// it is read, and text that looks like a key, a token or a path is refused
// with the status line's own rule (src/status.mjs, refusedText).
//
// THE FILE (schema v1):
//   { "version": 1, "tasks": [ <entry>, ... ] }
// An entry:
//   root       the root's event id, 64 hex                      required
//   channel    its channel id                                   required
//   reply      the first reply's event id, 64 hex, or null      required
//   title      one line, 1 to 120 characters                    required
//   ref        a short id of the work elsewhere (an issue's), 1 to 64 of letters, digits and # . _ : -
//   ref_url    its https:// address, at most 200 characters
//   assignee, reviewer, runs_on   one line each, 1 to 64 characters; reviewer and runs_on only with an assignee
//   origin     a Buzz message link: the chat's own scheme, then ://message?channel=<id>&id=<64 hex>[&thread=<64 hex>]
//   opened_at, updated_at, closed_at   UTC times, YYYY-MM-DDTHH:MM:SSZ (opened_at required)
// No other key. An entry that fails a check when the file is read is left
// out (and counted); a file that is not JSON, or of another version, is never
// written over: the tools that write it refuse until it is fixed or moved.
//
// The relay's reaction is the truth for a root's state; the index remembers
// the roots (so an old open root is never lost past the newest reactions a
// list reads), and what the reactions cannot hold (the ref, the staffing, the
// origin, closed_at). task_list says where the two disagree.
//
// Written atomically (a temp file, then a rename) with owner-only
// permissions, as the cursor is (src/state.mjs).
import { createHash } from "node:crypto";
import { chmodSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { refusedText, secretText } from "./status.mjs";

export const INDEX_VERSION = 1;
/** The most entries the file keeps: past it the oldest closed ones go first, and with none closed a new root is refused. */
export const MAX_TASKS = 1000;
export const TITLE_MAX = 120;
export const NAME_MAX = 64;
export const REF_MAX = 64;
export const URL_MAX = 200;
export const LABEL_MAX = 32;
export const DETAIL_MAX_BYTES = 32 * 1024;
export const MENTIONS_MAX = 20;
/** The root limit's defaults (hooks/root-limit.py): a task root is held to them in code, whatever the hook's settings. */
export const ROOT_LINES = 5;
export const ROOT_CHARS = 400;
export const DEFAULT_LABEL = "Assignee";

const HEX64 = /^[0-9a-f]{64}$/;
const CHANNEL = /^[A-Za-z0-9-]{1,64}$/;
const TIME = /^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}Z$/;
const REF = /^[A-Za-z0-9#][A-Za-z0-9#._:-]*$/;
// An https address of URL characters only (RFC 3986 and %), without ( ) [ ],
// so it can stand in a markdown link.
const HTTPS = /^https:\/\/[A-Za-z0-9\-._~:/?#@!$&'*+,;=%]+$/;
// The chat's own link scheme. Its links are written out only here, from the scheme's name: the tree
// keeps none of them as text (install/test/clean-tree.test.sh).
const SCHEME = "buzz";
/** A message link's start: the scheme, then ://message. */
export const MESSAGE_LINK = `${SCHEME}://message`;
/** The link to a message, in its normal form. */
export const messageLink = (channel, id, thread) => `${MESSAGE_LINK}?channel=${channel}&id=${id}${thread ? `&thread=${thread}` : ""}`;
const ORIGIN_MESSAGE = /^buzz:\/\/message\?channel=([A-Za-z0-9-]{1,64})&id=([0-9a-fA-F]{64})(?:&thread=([0-9a-fA-F]{64}))?$/;
const ORIGIN_PATH = /^buzz:\/\/channel\/([A-Za-z0-9-]{1,64})\/([0-9a-fA-F]{64})$/;
const LABEL = /^[\p{L}\p{N}][\p{L}\p{N} _-]*$/u;
// Control characters and line or paragraph separators: none may reach a field.
const BREAKS = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/;
const FIELDS = ["root", "channel", "reply", "title", "ref", "ref_url", "assignee", "reviewer", "runs_on", "origin", "opened_at", "updated_at", "closed_at"];
export const STAFF = ["assignee", "reviewer", "runs_on"];

/** A task tool's refusal: fixed words, safe to show the agent; never the value it refuses. */
export class TaskError extends Error {}

const codePoints = (s) => [...s].length;

/** A time as the index writes it. */
export const isoSeconds = (seconds) => new Date(seconds * 1000).toISOString().replace(/\.\d{3}Z$/, "Z");

/**
 * One line of the agent's own words: trimmed, no line break or control
 * character, at most `max` characters, and nothing that looks like a key, a
 * token or a path. undefined when absent or blank.
 */
export function plainField(value, field, max) {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "string") throw new TaskError(`${field} must be text`);
  const v = value.trim();
  if (!v) return undefined;
  if (BREAKS.test(v)) throw new TaskError(`${field} must be one line, with no control characters`);
  if (codePoints(v) > max) throw new TaskError(`${field} is longer than ${max} characters`);
  const why = refusedText(v);
  if (why) throw new TaskError(`${field} refused: ${why}. Nothing was changed`);
  return v;
}

export function refField(value) {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "string") throw new TaskError("ref must be text");
  const v = value.trim();
  if (!v) return undefined;
  if (codePoints(v) > REF_MAX || !REF.test(v)) throw new TaskError(`ref must be 1 to ${REF_MAX} letters, digits and # . _ : - (an issue's id, say)`);
  const why = refusedText(v);
  if (why) throw new TaskError(`ref refused: ${why}. Nothing was changed`);
  return v;
}

/**
 * Addresses that are a secret in themselves: whoever holds one can post with
 * it. [host, path] pairs, matched without regard to case. Every path of
 * hooks.slack.com but the root is one: its services, workflows, triggers and
 * actions addresses all carry the key in the path, so none is listed by name.
 */
const WEBHOOKS = [
  [/^hooks\.slack\.com$/, /^\/.+/],
  [/^(?:[a-z0-9-]+\.)*discord(?:app)?\.com$/, /^\/api\/(?:v\d+\/)?webhooks\//],
];

/**
 * An https:// address: URL characters only, at most URL_MAX, no key or token
 * in it (a path is what an address has), no user name or password in it, and
 * not a webhook's secret address.
 */
export function urlField(value, field = "ref_url") {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "string") throw new TaskError(`${field} must be text`);
  const v = value.trim();
  if (!v) return undefined;
  if (v.length > URL_MAX || !HTTPS.test(v)) throw new TaskError(`${field} must be an https:// address of at most ${URL_MAX} URL characters`);
  let url = null;
  try {
    url = new URL(v);
  } catch {
    // below
  }
  if (!url?.hostname) throw new TaskError(`${field} must be an https:// address with a host`);
  if (url.username || url.password) throw new TaskError(`${field} refused: it has a user name or password in it. Nothing was changed`);
  const host = url.hostname.toLowerCase().replace(/\.$/, "");
  const path = url.pathname.toLowerCase();
  if (WEBHOOKS.some(([h, p]) => h.test(host) && p.test(path))) throw new TaskError(`${field} refused: it is a webhook's address, which is a secret. Nothing was changed`);
  const why = refusedText(v.replace(/[/\\]/g, " "));
  if (why) throw new TaskError(`${field} refused: ${why}. Nothing was changed`);
  return v;
}

/** A Buzz message link, as { link, channel, id, thread }: its normal form is messageLink's, ://message?channel=…&id=…[&thread=…] after the scheme. */
export function parseOrigin(value, field = "origin") {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "string") throw new TaskError(`${field} must be text`);
  const v = value.trim();
  if (!v) return undefined;
  const m = ORIGIN_MESSAGE.exec(v);
  const p = m ? null : ORIGIN_PATH.exec(v);
  if (!m && !p) throw new TaskError(`${field} must be a Buzz message link: ${MESSAGE_LINK}?channel=<channel id>&id=<event id> (optionally &thread=<root id>)`);
  const channel = (m ?? p)[1];
  const id = (m ?? p)[2].toLowerCase();
  const thread = m?.[3]?.toLowerCase();
  return { link: messageLink(channel, id, thread), channel, id, thread };
}

/** The assignee label setting: 1 to 32 letters, digits, spaces, _ and -. */
export function labelSetting(raw) {
  if (raw === undefined) return DEFAULT_LABEL;
  const v = raw.trim();
  if (!v || codePoints(v) > LABEL_MAX || !LABEL.test(v) || refusedText(v)) {
    throw new TaskError(`BUZZ_TASK_ASSIGNEE_LABEL must be 1 to ${LABEL_MAX} letters, digits, spaces, _ and -`);
  }
  return v;
}

/** The task channel setting: a channel id, or undefined. */
export function channelSetting(raw) {
  if (raw === undefined) return undefined;
  if (!CHANNEL.test(raw.trim())) throw new TaskError("BUZZ_TASK_CHANNEL must be a channel id");
  return raw.trim();
}

/** The root's text: the title, and with an assignee the staffing line `<label>: <assignee> (reviewer: <reviewer>), <runs_on>`. */
export function rootText(entry, label = DEFAULT_LABEL) {
  const lines = [entry.title];
  if (entry.assignee) {
    lines.push(`${label}: ${entry.assignee}${entry.reviewer ? ` (reviewer: ${entry.reviewer})` : ""}${entry.runs_on ? `, ${entry.runs_on}` : ""}`);
  }
  return lines.join("\n");
}

/** The first reply's text: the ref and the origin on a line each, when given, then the detail. */
export function replyText(entry, detail) {
  const head = [];
  if (entry.ref && entry.ref_url) head.push(`Ref: [${entry.ref}](${entry.ref_url})`);
  else if (entry.ref) head.push(`Ref: ${entry.ref}`);
  else if (entry.ref_url) head.push(`Ref: ${entry.ref_url}`);
  if (entry.origin) head.push(`From: ${entry.origin}`);
  return head.length ? `${head.join("\n")}\n\n${detail}` : detail;
}

/** A root's size as the root limit measures it: non-empty lines, and code points of the trimmed text (a root here holds no link). */
export function measureRoot(text) {
  const t = text.trim();
  return { lines: t.split(/\r\n|[\n\r\v\f\x1c-\x1e\x85\u2028\u2029]/).filter((l) => l.trim()).length, chars: codePoints(t) };
}

/** Throws unless the root is within the root limit's defaults. */
export function checkRootSize(text) {
  const { lines, chars } = measureRoot(text);
  if (lines > ROOT_LINES || chars > ROOT_CHARS) {
    throw new TaskError(`the root would have ${lines} lines and ${chars} characters, over the root limit (${ROOT_LINES} lines, ${ROOT_CHARS} characters): shorten the title or the staffing`);
  }
}

/** The detail (the first reply): text, not blank, at most DETAIL_MAX_BYTES. It is posted, never kept in the index. */
export function detailField(value) {
  if (typeof value !== "string" || !value.trim()) throw new TaskError("detail is required: the first reply's text");
  if (Buffer.byteLength(value, "utf8") > DETAIL_MAX_BYTES) throw new TaskError(`detail is longer than ${DETAIL_MAX_BYTES} bytes`);
  const why = secretText(value);
  if (why) throw new TaskError(`detail refused: ${why}. Nothing was posted`);
  return value.trim();
}

const hex = (value, field) => {
  if (typeof value !== "string" || !HEX64.test(value)) throw new TaskError(`${field} must be an event id (64 lower-case hex characters)`);
  return value;
};
const time = (value, field, required = false) => {
  if (value === undefined || value === null) {
    if (required) throw new TaskError(`${field} is required`);
    return undefined;
  }
  if (typeof value !== "string" || !TIME.test(value) || Number.isNaN(Date.parse(value))) throw new TaskError(`${field} must be a UTC time, YYYY-MM-DDTHH:MM:SSZ`);
  return value;
};

/**
 * An entry as the index keeps it, every field checked; throws a TaskError
 * naming the first field that fails. Fields absent or null are left out
 * (reply is kept as null).
 */
export function checkEntry(raw) {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) throw new TaskError("an entry must be an object");
  for (const k of Object.keys(raw)) if (!FIELDS.includes(k)) throw new TaskError("an entry has a field the index does not know");
  const out = { root: hex(raw.root, "root") };
  if (typeof raw.channel !== "string" || !CHANNEL.test(raw.channel)) throw new TaskError("channel must be a channel id");
  out.channel = raw.channel;
  out.reply = raw.reply === null || raw.reply === undefined ? null : hex(raw.reply, "reply");
  const title = plainField(raw.title, "title", TITLE_MAX);
  if (!title) throw new TaskError("title is required");
  out.title = title;
  const fields = {
    ref: refField(raw.ref),
    ref_url: urlField(raw.ref_url),
    assignee: plainField(raw.assignee, "assignee", NAME_MAX),
    reviewer: plainField(raw.reviewer, "reviewer", NAME_MAX),
    runs_on: plainField(raw.runs_on, "runs_on", NAME_MAX),
    origin: parseOrigin(raw.origin)?.link,
    opened_at: time(raw.opened_at, "opened_at", true),
    updated_at: time(raw.updated_at, "updated_at"),
    closed_at: time(raw.closed_at, "closed_at"),
  };
  if (!fields.assignee && (fields.reviewer || fields.runs_on)) throw new TaskError("reviewer and runs_on need an assignee");
  for (const [k, v] of Object.entries(fields)) if (v !== undefined) out[k] = v;
  return out;
}

/** One index file per relay and agent key, so two setups never share one. */
export function indexFileFor(dir, relayUrl, pubkey) {
  const tag = createHash("sha256").update(`${relayUrl}|${pubkey}`).digest("hex").slice(0, 16);
  return join(dir, `tasks-${tag}.json`);
}

export class TaskIndex {
  /** @param {string} file where the index lives */
  constructor(file) {
    this.file = file;
    this.queue = Promise.resolve();
  }

  /**
   * The entries on disk now, each checked: { tasks, dropped }. No file is an
   * empty index. A file that cannot be read, is not JSON, or is of another
   * version throws a TaskError: it is never written over.
   */
  read() {
    let raw;
    try {
      raw = readFileSync(this.file, "utf8");
    } catch (err) {
      if (err?.code === "ENOENT") return { tasks: [], dropped: 0 };
      throw new TaskError("the task index cannot be read; it was left as it is");
    }
    let data;
    try {
      data = JSON.parse(raw);
    } catch {
      throw new TaskError("the task index is not JSON; it was left as it is (move it aside to start a new one)");
    }
    if (data === null || typeof data !== "object" || data.version !== INDEX_VERSION || !Array.isArray(data.tasks)) {
      throw new TaskError(`the task index is not of version ${INDEX_VERSION}; it was left as it is (move it aside to start a new one)`);
    }
    const tasks = [];
    const seen = new Set();
    let dropped = 0;
    for (const e of data.tasks) {
      try {
        const entry = checkEntry(e);
        if (seen.has(entry.root)) throw new TaskError("twice");
        seen.add(entry.root);
        tasks.push(entry);
      } catch {
        dropped += 1;
      }
    }
    return { tasks, dropped };
  }

  /** Writes `tasks`, each checked again first: a temp file, then a rename, owner-only. */
  write(tasks) {
    const checked = tasks.map((t) => checkEntry(t));
    if (new Set(checked.map((t) => t.root)).size !== checked.length) throw new TaskError("the index would hold a root twice");
    if (checked.length > MAX_TASKS) throw new TaskError(`the index would hold more than ${MAX_TASKS} tasks`);
    mkdirSync(join(this.file, ".."), { recursive: true, mode: 0o700 });
    const tmp = `${this.file}.${process.pid}.tmp`;
    writeFileSync(tmp, `${JSON.stringify({ version: INDEX_VERSION, tasks: checked }, null, 1)}\n`, { mode: 0o600 });
    chmodSync(tmp, 0o600);
    renameSync(tmp, this.file);
  }

  /**
   * Runs `fn(tasks)` on the entries read fresh from disk, one call at a time
   * in this process, and writes what it returns as `{ tasks }` (nothing when
   * it returns no `tasks`). Resolves to fn's result.
   */
  change(fn) {
    const run = this.queue.then(async () => {
      const { tasks } = this.read();
      const result = await fn(tasks.map((t) => ({ ...t })));
      if (result && Array.isArray(result.tasks)) this.write(result.tasks);
      return result;
    });
    this.queue = run.catch(() => {});
    return run;
  }
}

/** The entries with at most MAX_TASKS kept: the oldest closed ones go first. Throws when only open ones are left past it. */
export function bounded(tasks) {
  if (tasks.length <= MAX_TASKS) return tasks;
  const closed = tasks.filter((t) => t.closed_at).sort((a, b) => (a.closed_at < b.closed_at ? -1 : a.closed_at > b.closed_at ? 1 : 0));
  const drop = new Set(closed.slice(0, tasks.length - MAX_TASKS).map((t) => t.root));
  const kept = tasks.filter((t) => !drop.has(t.root));
  if (kept.length > MAX_TASKS) throw new TaskError(`the task index holds ${MAX_TASKS} open tasks: close some (task state done) before opening more`);
  return kept;
}
