// Task roots: one top-level message stands for one task, and the agent's
// state reaction on it says where the task is. This file is the one
// definition of the states, their reactions and the moves between them. The
// channel's `task` and `task_list` tools (src/channel.mjs) and the one-shot
// `launch.mjs task` (src/task-cli.mjs, which the auto-mode guard and the
// memory backup run for their alerts) all go through it.
//
// THE STATES:
//   open       something is still left in the root's thread, whoever holds it
//   done       nothing is left; the thread's last message says why
//   emergency  an emergency, and still open (🚨, never just a decision)
//   none       no state: the agent tracks nothing on this root
// A root's state is the agent's newest state reaction on it. Only the agent's
// own reactions count, never anyone else's.
//
// THE REACTIONS: each comes from the settings, a plain emoji or a
// workspace's custom emoji (a name and its image's URL, which a reaction must
// carry, or Buzz shows the name as text):
//   BUZZ_TASK_OPEN_EMOJI, BUZZ_TASK_OPEN_EMOJI_URL             default ⭕, no URL
//   BUZZ_TASK_DONE_EMOJI, BUZZ_TASK_DONE_EMOJI_URL             default ✅, no URL
//   BUZZ_TASK_EMERGENCY_EMOJI, BUZZ_TASK_EMERGENCY_EMOJI_URL   default 🚨, no URL
// A custom emoji is a name of lower-case letters, digits, _ and - (with or
// without colons); its reaction's content is :name:, with an `emoji` tag
// (NIP-30) naming its image. The three must differ.
//
// THE MOVES: any state to any other, except out of done: a done root is never
// reopened, and new work in it gets a new root. Out of done means to open,
// emergency or none, since none then open would reopen it in two calls.
// `reopen` lets a move out of done through, only to correct a premature done,
// and only once the agent has said so in the root's thread: a message of its
// own there, newer than the done.
//
// THE ROOT: a state is set only on a message that is on the relay in that
// channel and is not a reply in a thread (a reply's id, or a typo, is refused).
//
// Setting a state REPLACES, never stacks: the new reaction goes on first,
// then every earlier state reaction of the agent's on that message is
// deleted (kind 5). A reaction is written the way Buzz's own app writes one:
// kind 7, content the emoji, tags h (the channel), e (the message) and, for a
// custom emoji, emoji (its name and image URL). A deletion: kind 5, tags h,
// e (each reaction) and k (7).
import { verifyEvent } from "nostr-tools/pure";
import { RelayError } from "./client.mjs";
import { ConfigError, parsePublicKey, setting } from "./config.mjs";
import { threadOf } from "./relay.mjs";
import {
  bounded,
  checkEntry,
  checkRootSize,
  detailField,
  isoSeconds,
  MENTIONS_MAX,
  NAME_MAX,
  parseOrigin,
  plainField,
  refField,
  replyText,
  rootText,
  STAFF,
  TaskError,
  TITLE_MAX,
  urlField,
} from "./task-index.mjs";

export { TaskError };

export const STATES = ["open", "done", "emergency", "none"];
/** The emergency state's reaction when BUZZ_TASK_EMERGENCY_EMOJI is not set. */
export const EMERGENCY = "🚨";
export const KIND_REACTION = 7;
export const KIND_DELETION = 5;
const KIND_MESSAGE = 9;
const HEX64 = /^[0-9a-f]{64}$/;
const CHANNEL = /^[A-Za-z0-9-]{1,64}$/;
const SHORTCODE = /^:?([a-z0-9_-]{1,64}):?$/;
// A plain emoji: no ASCII and no space, at most 64 bytes of UTF-8 (the same
// rule as the manifest's and the key service's checks).
const PLAIN = /^[^\s\x00-\x7f]+$/u;
const PLAIN_BYTES = 64;
const REACTION_QUERY_LIMIT = 100;
export const LIST_QUERY_LIMIT = 500;
const LINE_CHARS = 80;

function emojiForm(env, name, fallback) {
  const raw = setting(env, name);
  const url = setting(env, `${name}_URL`);
  const value = raw ?? fallback;
  const custom = SHORTCODE.exec(value.toLowerCase());
  if (custom && /^[A-Za-z0-9_:-]+$/.test(value)) {
    if (!url) throw new ConfigError(`${name} names a custom emoji: set ${name}_URL to its image's https:// address`);
    let parsed;
    try {
      parsed = new URL(url);
    } catch {
      throw new ConfigError(`${name}_URL is not a valid URL`);
    }
    if (parsed.protocol !== "https:" || /\s/.test(url) || url.length > 2048) {
      throw new ConfigError(`${name}_URL must be an https:// address of at most 2048 characters`);
    }
    return { content: `:${custom[1]}:`, name: custom[1], url };
  }
  if (!PLAIN.test(value) || Buffer.byteLength(value, "utf8") > PLAIN_BYTES) {
    throw new ConfigError(`${name} must be a plain emoji, or the name of a custom emoji (lower-case letters, digits, _ and -)`);
  }
  if (url) throw new ConfigError(`${name}_URL is only for a custom emoji: ${name} is a plain emoji`);
  return { content: value };
}

/** The reaction of each state but none, from the settings (task.mjs's header). */
export function taskForms(env) {
  const open = emojiForm(env, "BUZZ_TASK_OPEN_EMOJI", "⭕");
  const done = emojiForm(env, "BUZZ_TASK_DONE_EMOJI", "✅");
  const emergency = emojiForm(env, "BUZZ_TASK_EMERGENCY_EMOJI", EMERGENCY);
  if (open.content === done.content) throw new ConfigError("BUZZ_TASK_OPEN_EMOJI and BUZZ_TASK_DONE_EMOJI must differ");
  if (open.content === emergency.content || done.content === emergency.content) {
    throw new ConfigError(`${emergency.content} is the emergency state's reaction (BUZZ_TASK_EMERGENCY_EMOJI); open, done and emergency must all differ`);
  }
  return { open, done, emergency };
}

/** taskForms' result, or the error that says why the settings are not usable. */
export function taskFormsOrError(env) {
  try {
    return { forms: taskForms(env) };
  } catch (err) {
    if (!(err instanceof ConfigError)) throw err;
    return { error: err.message };
  }
}

/** The reactions, for a log line: each state's content, and whether it carries an image. */
export const formsLine = (forms) =>
  ["open", "done", "emergency"].map((s) => `${s} ${forms[s].content}${forms[s].url ? " (custom, with its image)" : ""}`).join(", ");

/** Whether task roots are on: BUZZ_TASK_ROOTS, on or off (the default). */
export function taskRootsOn(env) {
  const v = (setting(env, "BUZZ_TASK_ROOTS") ?? "off").toLowerCase();
  if (v !== "on" && v !== "off") throw new ConfigError("BUZZ_TASK_ROOTS must be on or off");
  return v === "on";
}

/** The state a reaction stands for, or undefined when it is none of them. */
export function stateOf(content, forms) {
  if (typeof content !== "string") return undefined;
  for (const s of ["open", "done", "emergency"]) {
    const c = forms[s].content;
    if (content === c || (forms[s].name && content.toLowerCase() === c)) return s;
  }
  return undefined;
}

/**
 * Whether a move is allowed: undefined when it is, else why not. A move out
 * of done (to open, emergency or none) is refused unless `reopen`: a done
 * root is never reopened, and none then open would reopen it in two calls.
 */
export function moveProblem(from, to, reopen = false) {
  if (!STATES.includes(from) || !STATES.includes(to)) return "not a state: use open, done, emergency or none";
  if (from === "done" && to !== "done" && !reopen) {
    return "this root is done, and a done root is never reopened: post a new root for the new work (reopen=true only corrects a premature done, after you say so in its thread)";
  }
  return undefined;
}

/**
 * The root a state goes on, read from the relay: a chat message with that id
 * in that channel, which is not a reply in a thread. Throws a TaskError when
 * it is not one (a reply's id, a typo, another channel's message).
 */
async function checkRoot(client, { channel, target }) {
  const found = (await client.query([{ kinds: [KIND_MESSAGE], ids: [target], "#h": [channel], limit: 1 }])).find(
    (e) => e && typeof e.id === "string" && e.id.toLowerCase() === target && signed(e),
  );
  if (!found) throw new TaskError(`no message with id ${target.slice(0, 8)} is in channel ${channel}: give a root's event id and its own channel`);
  const root = threadOf(found);
  if (root) throw new TaskError(`${target.slice(0, 8)} is a reply in a thread, not a root: set the state on its thread's root, ${root}`);
  return found;
}

/** A refused move out of done: a TaskError marked `move`, which the one-shot answers with exit 4. */
function refusedMove(message) {
  const err = new TaskError(message);
  err.move = true;
  return err;
}

/** Whether `self` has said something in the root's thread since `since` (seconds): what a reopen needs. */
async function saidInThread(client, { channel, target, self, since }) {
  const said = await client.query([{ kinds: [KIND_MESSAGE], authors: [self], "#h": [channel], "#e": [target], since, limit: 20 }]);
  return said.some((e) => e && e.pubkey === self && Number.isSafeInteger(e.created_at) && e.created_at >= since && threadOf(e) === target && signed(e));
}

/** The message a reaction is on: its last well-formed `e` tag (NIP-25). */
function targetOf(event) {
  if (!Array.isArray(event?.tags)) return undefined;
  let target;
  for (const t of event.tags) {
    if (Array.isArray(t) && t[0] === "e" && typeof t[1] === "string" && HEX64.test(t[1].toLowerCase())) target = t[1].toLowerCase();
  }
  return target;
}

function signed(event) {
  try {
    return verifyEvent(event);
  } catch {
    return false;
  }
}

const newestFirst = (x, y) => y.created_at - x.created_at || (x.id < y.id ? 1 : x.id > y.id ? -1 : 0);

/**
 * The agent's state reactions among `events`: kind 7, by `self`, correctly
 * signed, a state's reaction, on a message; newest first, each with its state
 * and target.
 */
export function stateReactions(events, { self, forms }) {
  const out = [];
  const seen = new Set();
  for (const e of events) {
    if (!e || typeof e !== "object" || e.kind !== KIND_REACTION || e.pubkey !== self || seen.has(e.id)) continue;
    if (!Number.isSafeInteger(e.created_at)) continue;
    const state = stateOf(e.content, forms);
    const target = targetOf(e);
    if (!state || !target || !signed(e)) continue;
    seen.add(e.id);
    out.push({ event: e, state, target });
  }
  return out.sort((x, y) => newestFirst(x.event, y.event));
}

function checkTarget(channel, id) {
  if (typeof channel !== "string" || !CHANNEL.test(channel)) throw new TaskError("channel must be a channel id");
  if (typeof id !== "string" || !HEX64.test(id.toLowerCase())) throw new TaskError("id must be a message's event id (64 hex characters)");
  return id.toLowerCase();
}

/** The agent's state reactions on one message, newest first. Scoped to the channel, as every read of channel content is. */
async function reactionsOn(client, { channel, target, self, forms }) {
  return stateReactions(
    await client.query([{ kinds: [KIND_REACTION], authors: [self], "#h": [channel], "#e": [target], limit: REACTION_QUERY_LIMIT }]),
    { self, forms },
  ).filter((r) => r.target === target);
}

/** The relay's state of one root: the agent's newest state reaction on it, or none. */
export async function rootState(client, { channel, id, self, forms }) {
  const target = checkTarget(channel, id);
  return (await reactionsOn(client, { channel, target, self, forms }))[0]?.state ?? "none";
}

/**
 * Sets the state of message `id` in `channel` to `state`, replacing the
 * agent's earlier state reaction there. The message must be a root on the
 * relay in that channel (checkRoot), unless `posted` says this call just
 * posted it. A move out of done needs `reopen` and a message of the agent's
 * own in the root's thread, newer than the done. Returns { from, to, swept, line, note },
 * where line is "<first 8 hex of id>: <from> -> <to>", always bare (the
 * success line the reply guard reads), and note, when set, says an earlier
 * reaction could not be removed. Throws a TaskError for a bad request or a
 * refused move, and a RelayError when the relay fails.
 */
export async function setTask(client, { channel, id, state, reopen = false, self, forms, posted = false, now = () => Math.floor(Date.now() / 1000) }) {
  const target = checkTarget(channel, id);
  if (!STATES.includes(state)) throw new TaskError("state must be open, done, emergency or none");
  if (!posted) await checkRoot(client, { channel, target });
  const mine = await reactionsOn(client, { channel, target, self, forms });
  const from = mine[0]?.state ?? "none";
  const problem = moveProblem(from, state, reopen === true);
  if (problem) throw refusedMove(problem);
  if (from === "done" && state !== "done" && !(await saidInThread(client, { channel, target, self, since: mine[0].event.created_at }))) {
    throw refusedMove(
      "this root is done, and reopen corrects a premature done only after you say so in its thread: reply there first (why it is not done), then set the state again with reopen=true",
    );
  }
  let keep = null;
  if (state !== "none") {
    const form = forms[state];
    if (mine[0] && mine[0].state === state && mine[0].event.content === form.content) {
      keep = mine[0].event; // already this state, in this form
    } else {
      // Newer than every reaction it replaces, so it reads as the state even
      // if a deletion below does not go through.
      const at = Math.max(now(), ...mine.map((r) => r.event.created_at + 1));
      keep = await client.publish({
        kind: KIND_REACTION,
        created_at: at,
        content: form.content,
        tags: [["h", channel], ["e", target], ...(form.name ? [["emoji", form.name, form.url]] : [])],
      });
    }
  }
  const old = mine.filter((r) => r.event.id !== keep?.id).map((r) => r.event.id);
  let swept = true;
  if (old.length) {
    try {
      await client.publish({
        kind: KIND_DELETION,
        created_at: Math.max(now(), ...mine.map((r) => r.event.created_at)),
        content: "",
        tags: [["h", channel], ...old.map((e) => ["e", e]), ["k", String(KIND_REACTION)]],
      });
    } catch (err) {
      if (state === "none") throw err; // nothing else would change the state
      swept = false;
    }
  }
  return {
    from,
    to: state,
    swept,
    line: `${target.slice(0, 8)}: ${from} -> ${state}`,
    note: swept ? undefined : "an earlier state reaction could not be removed; the new one reads as the state",
  };
}

// Control characters and every line or paragraph separator: none may reach a
// list line, so a root's text can never start a line of its own there.
const BREAKS = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g;

/** Text on one line: every control character or line break becomes a space. */
const oneLine = (value) => String(value ?? "").replace(BREAKS, " ");

/** A root's first line of text, plain and short. */
function firstLine(content) {
  const line =
    String(content ?? "")
      .split(/[\n\r\u0085\u2028\u2029]/)
      .map((l) => oneLine(l).replace(/^[\s#>*-]+|\s+$/g, "").replace(/\*\*/g, ""))
      .find((l) => l.length > 0) ?? "";
  // Code points, not UTF-16 units: an emoji is never cut in half.
  const chars = [...line];
  return chars.length > LINE_CHARS ? `${chars.slice(0, LINE_CHARS - 1).join("")}…` : chars.join("");
}

/** An `h` tag's channel, when it is a channel id and one of `rooms`; else undefined. */
function roomOf(event, rooms) {
  const hs = [...new Set((event?.tags ?? []).filter((t) => Array.isArray(t) && t[0] === "h").map((t) => t[1]))];
  return hs.length === 1 && typeof hs[0] === "string" && CHANNEL.test(hs[0]) && rooms.includes(hs[0]) ? hs[0] : undefined;
}

/** The states a list's `state` filter takes: open (the default: open and emergency), one state, or all. */
export const LIST_STATES = ["open", "emergency", "done", "none", "all"];
const ID_CHUNK = 100;

/** task_list's filters, each checked: state, ref, assignee and origin (a Buzz message link). */
export function listFilters(f = {}) {
  const a = f && typeof f === "object" ? f : {};
  const state = a.state === undefined || a.state === null || a.state === "" ? "open" : a.state;
  if (!LIST_STATES.includes(state)) throw new TaskError(`state must be one of ${LIST_STATES.join(", ")}`);
  return { state, ref: refField(a.ref), assignee: plainField(a.assignee, "assignee", NAME_MAX), origin: parseOrigin(a.origin) };
}

const wanted = (filter, state) => filter === "all" || (filter === "open" ? state === "open" || state === "emergency" : state === filter);

function matches(entry, f) {
  if (!f.ref && !f.assignee && !f.origin) return true;
  if (!entry) return false;
  if (f.ref && entry.ref?.toLowerCase() !== f.ref.toLowerCase()) return false;
  if (f.assignee && entry.assignee?.toLowerCase() !== f.assignee.toLowerCase()) return false;
  if (f.origin) {
    const o = entry.origin ? parseOrigin(entry.origin) : undefined;
    if (!o || o.channel !== f.origin.channel || o.id !== f.origin.id) return false;
  }
  return true;
}

/** How an index entry disagrees with the relay's state, or undefined. The relay's reaction is the state. */
export function driftOf(entry, state) {
  if (!entry) return undefined;
  if (state === "none") return "no state reaction on the relay";
  if (entry.closed_at && (state === "open" || state === "emergency")) return "the index has it closed, the relay open";
  if (!entry.closed_at && state === "done") return "the relay has it done, the index has no closed_at";
  return undefined;
}

/**
 * The task roots in `channels`, newest first. Reads the newest
 * LIST_QUERY_LIMIT reactions of the agent's in those channels (of any kind,
 * state reactions among them), and merges the task index's entries (`index`)
 * in those channels: an entry the window does not reach has its own
 * reactions read by id, so an old open root is never lost. A root's state is
 * always the relay's (its newest state reaction from the agent; none without
 * one); an entry that disagrees carries `drift`. `filters` (listFilters):
 * the state (open, the default, is open and emergency), and ref, assignee
 * and origin, which only the index's roots can match. An indexed root's text
 * is its title; any other root's first line is shown only when the agent or
 * one of `trusted` wrote it, and roots older than what the relay returns are
 * listed by id alone.
 * Returns { roots: [{ state, channel, id, text, author, entry, drift }], complete, drifted, indexed }.
 */
export async function listTasks(client, { channels, self, forms, trusted = [], index = null, filters = {} }) {
  const rooms = [...new Set(channels)].filter((c) => typeof c === "string" && CHANNEL.test(c));
  if (!rooms.length) throw new TaskError("no channel to read: name one, or listen in at least one");
  const want = listFilters(filters);
  const entries = new Map();
  for (const e of index ?? []) if (rooms.includes(e.channel) && !entries.has(e.root)) entries.set(e.root, e);
  const reactions = await client.query([{ kinds: [KIND_REACTION], authors: [self], "#h": rooms, limit: LIST_QUERY_LIMIT }]);
  const newest = new Map();
  for (const r of stateReactions(reactions, { self, forms })) if (!newest.has(r.target)) newest.set(r.target, r);
  // The index's roots past the window: their own reactions, read by id.
  const missing = [...entries.keys()].filter((id) => !newest.has(id));
  for (let i = 0; i < missing.length; i += ID_CHUNK) {
    const ids = missing.slice(i, i + ID_CHUNK);
    const more = await client.query([{ kinds: [KIND_REACTION], authors: [self], "#h": rooms, "#e": ids, limit: LIST_QUERY_LIMIT }]);
    for (const r of stateReactions(more, { self, forms })) if (ids.includes(r.target) && !newest.has(r.target)) newest.set(r.target, r);
  }
  const all = [...newest.values()].map((r) => ({ id: r.target, state: r.state, at: r.event.created_at, reaction: r }));
  for (const [id, e] of entries) if (!newest.has(id)) all.push({ id, state: "none", at: Math.floor(Date.parse(e.opened_at) / 1000), reaction: null });
  for (const item of all) {
    item.entry = entries.get(item.id);
    item.drift = driftOf(item.entry, item.state);
  }
  const drifted = all.filter((i) => i.drift).length;
  const picked = all
    .filter((i) => wanted(want.state, i.state) && matches(i.entry, want))
    .sort((x, y) => y.at - x.at || (x.id < y.id ? 1 : x.id > y.id ? -1 : 0));
  const unread = picked.filter((i) => !i.entry).map((i) => i.id);
  const messages = unread.length ? await client.query([{ kinds: [KIND_MESSAGE], "#h": rooms, ids: unread, limit: unread.length }]) : [];
  const byId = new Map();
  for (const m of messages) if (m && typeof m.id === "string" && signed(m)) byId.set(m.id.toLowerCase(), m);
  const readable = new Set([self, ...trusted]);
  const roots = picked.map((i) => {
    if (i.entry) return { state: i.state, channel: i.entry.channel, id: i.id, author: self, text: i.entry.title, entry: i.entry, drift: i.drift };
    const msg = byId.get(i.id);
    // The root's own channel only when it is one asked for; else the
    // reaction's, which the agent wrote; else none.
    const channel = (msg && roomOf(msg, rooms)) ?? roomOf(i.reaction.event, rooms) ?? "";
    return {
      state: i.state,
      channel,
      id: i.id,
      author: msg?.pubkey,
      text: msg ? (readable.has(msg.pubkey) ? firstLine(msg.content) : null) : undefined,
    };
  });
  return { roots, complete: reactions.length < LIST_QUERY_LIMIT, drifted, indexed: index !== null, state: want.state };
}

/** listTasks' roots as text, one line each, at most `max`. */
export function listText({ roots, complete, drifted = 0, indexed = false, state = "open" }, { max = 20, forms }) {
  const window = indexed
    ? `(read the agent's newest ${LIST_QUERY_LIMIT} reactions and the task index; older roots not in the index may be ${state === "open" ? "open" : "listed"} too)`
    : `(read the agent's newest ${LIST_QUERY_LIMIT} reactions; older roots may be open too)`;
  const driftLine = drifted
    ? `(${drifted} root(s) where the task index and the relay disagree: the relay's reaction is the state${state === "all" ? "" : "; state=all lists them all"})`
    : null;
  if (!roots.length) {
    const none = state === "open" ? "none open" : `none ${state === "all" ? "listed" : `in state ${state}`}`;
    const head = indexed ? `${none}${complete ? "" : ` ${window}`}` : `${none}${complete ? "" : ` (in the agent's newest ${LIST_QUERY_LIMIT} reactions)`}`;
    return driftLine ? `${head}\n${driftLine}` : head;
  }
  const lines = roots.slice(0, max).map((r) => {
    const what = r.text === undefined ? "(an older root, text not read)" : r.text === null ? "(text not shown: someone else's root)" : r.text || "(no text)";
    // Each value on one line, whatever reached it: a list line never splits.
    const channel = CHANNEL.test(r.channel) ? r.channel : "(unknown)";
    const id = HEX64.test(r.id) ? r.id : "(unknown)";
    const mark = forms[r.state]?.content ?? "·";
    const e = r.entry;
    const facts = e
      ? ["ref", "assignee", "reviewer", "runs_on", "origin", "closed_at"].filter((k) => e[k]).map((k) => `${k}=${oneLine(e[k])}`)
      : [];
    return `- ${mark} ${r.state} channel=${channel} id=${id}: ${oneLine(what)}${facts.length ? ` [${facts.join(" ")}]` : ""}${r.drift ? ` (drift: ${r.drift})` : ""}`;
  });
  if (roots.length > max) lines.push(`- and ${roots.length - max} more`);
  if (!complete) lines.push(window);
  if (driftLine) lines.push(driftLine);
  return lines.join("\n");
}

const millis = () => String(Date.now() % 1000);

/** `mentions`: public keys (hex or npub1), at most MENTIONS_MAX, never the agent's own. */
function mentionList(value, self) {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value) || value.length > MENTIONS_MAX) throw new TaskError(`mentions must be a list of at most ${MENTIONS_MAX} public keys`);
  const out = [];
  for (const m of value) {
    let k;
    try {
      k = parsePublicKey(String(m), "mentions");
    } catch {
      throw new TaskError("mentions must be public keys (64 hex characters or npub1)");
    }
    if (k === self) throw new TaskError("a mention of yourself wakes nothing: leave your own key out of mentions");
    if (!out.includes(k)) out.push(k);
  }
  return out;
}

const why = (err) => (err instanceof TaskError || err instanceof RelayError ? err.message : "it failed");

/**
 * Opens a task: posts its root (the title, and the staffing line with an
 * assignee) in `channel` (else `defaultChannel`, the task channel setting),
 * then the first reply in its thread (the ref and the origin, then
 * `detail`, with a `p` tag per mention), sets the root open, and records one
 * index entry. Every field is checked before anything is posted, and the
 * root is held to the root limit's defaults. A ref that already has an open
 * root (its state on the relay open or emergency) is refused: nothing is
 * posted, and { duplicate } is that root's entry. Once the root is posted it
 * is always recorded; a later step that fails is named in `problems`.
 * Returns { entry, line, problems } or { duplicate, state }.
 */
export async function openTask(client, { index, args, self, forms, label, defaultChannel, now = () => Math.floor(Date.now() / 1000) }) {
  const a = args && typeof args === "object" ? args : {};
  const given = a.channel === undefined || a.channel === null || a.channel === "" ? undefined : a.channel;
  const channel = given ?? defaultChannel;
  if (channel === undefined) throw new TaskError("no channel: name one, or set the task channel (the task_channel setting)");
  if (typeof channel !== "string" || !CHANNEL.test(channel)) throw new TaskError("channel must be a channel id");
  const draft = checkEntry({
    root: "0".repeat(64),
    channel,
    reply: null,
    title: a.title ?? null,
    ref: a.ref,
    ref_url: a.ref_url,
    assignee: a.assignee,
    reviewer: a.reviewer,
    runs_on: a.runs_on,
    origin: a.origin,
    opened_at: isoSeconds(now()),
  });
  const mentions = mentionList(a.mentions, self);
  const detail = detailField(a.detail);
  const root = rootText(draft, label);
  checkRootSize(root);
  const reply = replyText(draft, detail);
  let posted = null;
  try {
    return await index.change(async (tasks) => {
      if (draft.ref) {
        // Every entry for the ref, closed_at or not: the relay's state decides (a root closed in the index may be open again there).
        for (const t of tasks.filter((x) => x.ref?.toLowerCase() === draft.ref.toLowerCase())) {
          const state = await rootState(client, { channel: t.channel, id: t.root, self, forms });
          if (state === "open" || state === "emergency") return { duplicate: t, state };
        }
      }
      bounded([...tasks, draft]); // room for one more, before anything is posted
      const at = now();
      const rootEvent = await client.publish({ kind: KIND_MESSAGE, created_at: at, content: root, tags: [["h", channel], ["ms", millis()]] });
      posted = rootEvent.id;
      const entry = { ...draft, root: rootEvent.id, opened_at: isoSeconds(at) };
      const problems = [];
      try {
        const r = await client.publish({
          kind: KIND_MESSAGE,
          created_at: at,
          content: reply,
          tags: [["h", channel], ["e", rootEvent.id, "", "reply"], ...mentions.map((p) => ["p", p]), ["ms", millis()]],
        });
        entry.reply = r.id;
      } catch (err) {
        problems.push(`the first reply was not posted (${why(err)}): send it with reply=${rootEvent.id}`);
      }
      let line = null;
      try {
        line = (await setTask(client, { channel, id: rootEvent.id, state: "open", self, forms, posted: true, now })).line;
      } catch (err) {
        problems.push(`the open state was not set (${why(err)}): set it with the task tool`);
      }
      return { tasks: bounded([...tasks, entry]), entry, line, problems };
    });
  } catch (err) {
    if (posted) {
      const e = new TaskError(`the root ${posted} was posted, but the task index could not be written (${why(err)})`);
      e.posted = posted;
      e.channel = channel;
      throw e;
    }
    throw err;
  }
}

const KIND_EDIT = 40003;

/**
 * Changes an indexed root's title or staffing (assignee, reviewer, runs_on;
 * "" clears one): edits the root on the relay (kind 40003, the way Buzz's own
 * app edits a message: tags h and e, newer than the root and every earlier
 * edit of the agent's) when its text changes, and updates its index entry.
 * The root is named by `id`, or by `ref` (its one root not closed). Only a
 * root opened with task_open can be changed: its other fields are the
 * index's. Returns { entry, edited }.
 */
export async function updateTask(client, { index, args, self, label, now = () => Math.floor(Date.now() / 1000) }) {
  const a = args && typeof args === "object" ? args : {};
  const id = a.id === undefined || a.id === null || a.id === "" ? undefined : a.id;
  if (id !== undefined && (typeof id !== "string" || !HEX64.test(id.toLowerCase()))) throw new TaskError("id must be a message's event id (64 hex characters)");
  const ref = id === undefined ? refField(a.ref) : undefined;
  if (id === undefined && !ref) throw new TaskError("name the root: id (its event id) or ref");
  const changes = {};
  if (a.title !== undefined) {
    const t = plainField(a.title, "title", TITLE_MAX);
    if (!t) throw new TaskError("title cannot be cleared");
    changes.title = t;
  }
  for (const k of STAFF) if (a[k] !== undefined) changes[k] = plainField(a[k], k, NAME_MAX) ?? null;
  if (!Object.keys(changes).length) throw new TaskError("nothing to change: give title, assignee, reviewer or runs_on");
  return index.change(async (tasks) => {
    let entry;
    if (id !== undefined) entry = tasks.find((t) => t.root === id.toLowerCase());
    else {
      const found = tasks.filter((t) => t.ref?.toLowerCase() === ref.toLowerCase() && !t.closed_at);
      if (found.length > 1) throw new TaskError("more than one root not closed has that ref: name it by id");
      entry = found[0];
    }
    if (!entry) throw new TaskError("no such root in the task index: task_update changes only roots opened with task_open");
    const next = { ...entry };
    for (const [k, v] of Object.entries(changes)) {
      if (v === null) delete next[k];
      else next[k] = v;
    }
    next.updated_at = isoSeconds(now());
    const checked = checkEntry(next);
    const before = rootText(entry, label);
    const after = rootText(checked, label);
    checkRootSize(after);
    let edited = false;
    if (after !== before) {
      const prior = await client.query([{ kinds: [KIND_EDIT], authors: [self], "#h": [entry.channel], "#e": [entry.root], limit: REACTION_QUERY_LIMIT }]);
      const times = prior.filter((e) => e && e.kind === KIND_EDIT && e.pubkey === self && Number.isSafeInteger(e.created_at)).map((e) => e.created_at);
      const last = Math.max(Math.floor(Date.parse(entry.opened_at) / 1000), ...times);
      await client.publish({ kind: KIND_EDIT, created_at: Math.max(now(), last + 1), content: after, tags: [["h", entry.channel], ["e", entry.root]] });
      edited = true;
    }
    return { tasks: tasks.map((t) => (t.root === entry.root ? checked : t)), entry: checked, edited };
  });
}

/**
 * Keeps a root's index entry in step with a state the `task` tool set: done
 * writes closed_at, open or emergency (a reopen) takes it away. A root the
 * index does not hold is left alone. Resolves to the entry it changed, or null.
 */
export async function recordState(index, { channel, id, state, now = () => Math.floor(Date.now() / 1000) }) {
  const r = await index.change((tasks) => {
    const t = tasks.find((x) => x.root === String(id).toLowerCase() && x.channel === channel);
    if (!t) return null;
    if (state === "done") {
      if (t.closed_at) return null;
      t.closed_at = isoSeconds(now());
    } else if (state === "open" || state === "emergency") {
      if (!t.closed_at) return null;
      delete t.closed_at;
    } else return null;
    return { tasks, entry: t };
  });
  return r?.entry ?? null;
}
