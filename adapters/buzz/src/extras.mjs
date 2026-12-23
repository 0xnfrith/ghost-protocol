// What a Buzz message carries besides its text, read from the events around it: who reacted with what
// (kind 7), its author's latest edit (kind 40003), whether it was deleted (kind 5, or 9005 by its author),
// the files attached to it (`imeta` tags), whom it mentions (`p` tags), and people's display names (kind
// 0). Shared by the channel's listener (src/relay.mjs) and its Desktop bridge (src/bridge-channel.mjs).
//
// Every value here comes from other people. A function returns plain values, bounded in count and length;
// whoever prints them escapes them (src/notify.mjs). Signatures are checked here, so no caller can forget.
import { verifyEvent } from "nostr-tools/pure";

export const KIND_PROFILE = 0;
export const KIND_DELETION = 5;
export const KIND_REACTION = 7;
export const KIND_ADMIN_DELETION = 9005;
export const KIND_EDIT = 40003;
/** The kinds that change a message after it was posted: what the thread read asks for beside the messages. */
export const OVERLAY_KINDS = [KIND_REACTION, KIND_DELETION, KIND_ADMIN_DELETION, KIND_EDIT];

/** The most reactions kept for one message; the rest are counted. */
export const MAX_REACTIONS = 20;
/** The most attachments read from one message. */
export const MAX_ATTACHMENTS = 10;
/** The most other people one message's mentions name. */
export const MAX_MENTIONS = 50;
/** The longest reaction, file name, type or display name kept, in characters. */
export const MAX_LABEL = 64;

const HEX64 = /^[0-9a-f]{64}$/;
// Control characters and the line and paragraph separators: a label is one line.
const CONTROL = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g;

function signed(event) {
  try {
    return verifyEvent(event);
  } catch {
    return false;
  }
}

const wellFormed = (event) =>
  event !== null &&
  typeof event === "object" &&
  typeof event.id === "string" &&
  HEX64.test(event.id) &&
  typeof event.pubkey === "string" &&
  HEX64.test(event.pubkey) &&
  typeof event.content === "string" &&
  Array.isArray(event.tags) &&
  Number.isSafeInteger(event.created_at);

const newer = (a, b) => b.created_at > a.created_at || (b.created_at === a.created_at && b.id > a.id);

/** A label from someone else, as one line of at most MAX_LABEL characters; "" when nothing is left. */
export function label(value, max = MAX_LABEL) {
  if (typeof value !== "string") return "";
  return [...value.replace(CONTROL, " ").replace(/\s+/g, " ").trim()].slice(0, max).join("");
}

/**
 * A label safe in a `<channel>` attribute, which Claude Code prints as it is and the reply guard reads as
 * `[^"<>]*`: label() without `"`, `<`, `>` and `&`.
 */
export const attributeLabel = (value, max = MAX_LABEL) => label(typeof value === "string" ? value.replace(/["<>&]/g, "") : value, max);

/** The well-formed ids an event's `e` tags name, in order. */
function eTargets(event) {
  return event.tags.filter((t) => Array.isArray(t) && t[0] === "e" && typeof t[1] === "string" && HEX64.test(t[1])).map((t) => t[1]);
}

/**
 * What happened to each of `messages` after it was posted, read from `events` (any kinds; only the overlay
 * kinds are looked at, each correctly signed):
 * - `deleted`: its author deleted it (kind 5 or 9005 naming it in an `e` tag). Someone else's deletion is
 *   the relay's to honour, never this function's: a relay that keeps the message shows it.
 * - `edit`: its author's newest edit (kind 40003 whose first `e` tag names it, in the same channel when the
 *   edit names one), `{ content, at }`. Someone else's edit is ignored.
 * - `reactions`: one per person and reaction (kind 7 whose last `e` tag names it, NIP-25), oldest first,
 *   less the ones their author deleted; at most MAX_REACTIONS, and `moreReactions` counts the rest.
 * Returns Map(message id -> { deleted, edit?, reactions, moreReactions }) for every message.
 */
export function overlaysFor(messages, events, { channel } = {}) {
  const byId = new Map(messages.map((m) => [m.id, m]));
  const valid = events.filter((e) => wellFormed(e) && [KIND_REACTION, KIND_DELETION, KIND_ADMIN_DELETION, KIND_EDIT].includes(e.kind) && signed(e));
  // Deletions name the deleted events; a deletion counts only for events of its own author.
  const deletedBy = new Map(); // event id -> set of keys that deleted it
  for (const d of valid) {
    if (d.kind !== KIND_DELETION && d.kind !== KIND_ADMIN_DELETION) continue;
    for (const id of eTargets(d)) {
      if (!deletedBy.has(id)) deletedBy.set(id, new Set());
      deletedBy.get(id).add(d.pubkey);
    }
  }
  const deletedByAuthor = (event) => deletedBy.get(event.id)?.has(event.pubkey) === true;
  const result = new Map(messages.map((m) => [m.id, { deleted: deletedByAuthor(m), reactions: [], moreReactions: 0 }]));
  const edits = new Map();
  const reactions = new Map(); // message id -> Map("key\nemoji" -> reaction event)
  for (const e of valid) {
    if (e.kind === KIND_EDIT) {
      const target = eTargets(e)[0];
      const message = target && byId.get(target);
      if (!message || message.pubkey !== e.pubkey || deletedByAuthor(e)) continue;
      const hs = e.tags.filter((t) => Array.isArray(t) && t[0] === "h").map((t) => t[1]);
      if (channel !== undefined && hs.length > 0 && !(hs.length === 1 && hs[0] === channel)) continue;
      const last = edits.get(target);
      if (!last || newer(last, e)) edits.set(target, e);
    } else if (e.kind === KIND_REACTION) {
      const targets = eTargets(e);
      const target = targets[targets.length - 1];
      if (!target || !byId.has(target) || deletedByAuthor(e)) continue;
      const emoji = label(e.content) || "+";
      const key = `${e.pubkey}\n${emoji}`;
      if (!reactions.has(target)) reactions.set(target, new Map());
      const mine = reactions.get(target);
      if (!mine.has(key) || newer(e, mine.get(key))) mine.set(key, e);
    }
  }
  for (const [id, edit] of edits) result.get(id).edit = { content: edit.content, at: edit.created_at };
  for (const [id, mine] of reactions) {
    const all = [...mine.values()].sort((a, b) => a.created_at - b.created_at || (a.id < b.id ? -1 : 1));
    const entry = result.get(id);
    entry.reactions = all.slice(0, MAX_REACTIONS).map((e) => ({ emoji: label(e.content) || "+", by: e.pubkey }));
    entry.moreReactions = all.length - entry.reactions.length;
  }
  return result;
}

/** The ids of `events` their own author deleted, read from the deletions among `events`. */
export function deletedIds(events) {
  const ids = new Set();
  for (const [id, o] of overlaysFor(events.filter(wellFormed), events)) if (o.deleted) ids.add(id);
  return ids;
}

/**
 * The files attached to a message: one per `imeta` tag (NIP-92, as Buzz writes them: `url`, `m`, `x`,
 * `size`, `filename`), with a URL that is http or https; at most MAX_ATTACHMENTS, and `more` counts the
 * rest. `name` falls back to the last part of the URL. `size` is a byte count or undefined, `sha256` the
 * `x` value when it is 64 hex.
 */
export function attachmentsOf(event) {
  const files = [];
  let more = 0;
  for (const t of Array.isArray(event?.tags) ? event.tags : []) {
    if (!Array.isArray(t) || t[0] !== "imeta") continue;
    const fields = new Map();
    for (const part of t.slice(1)) {
      if (typeof part !== "string") continue;
      const at = part.indexOf(" ");
      if (at > 0 && !fields.has(part.slice(0, at))) fields.set(part.slice(0, at), part.slice(at + 1));
    }
    const url = fields.get("url");
    let parsed;
    try {
      parsed = new URL(url);
    } catch {
      continue;
    }
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") continue;
    if (files.length >= MAX_ATTACHMENTS) {
      more++;
      continue;
    }
    const size = Number(fields.get("size"));
    const sha256 = (fields.get("x") ?? "").toLowerCase();
    files.push({
      url: parsed.href,
      name: label(fields.get("filename")) || label(decodeURIComponentSafe(parsed.pathname.split("/").pop() ?? "")) || "file",
      type: label(fields.get("m")).toLowerCase() || "application/octet-stream",
      ...(Number.isSafeInteger(size) && size >= 0 ? { size } : {}),
      ...(HEX64.test(sha256) ? { sha256 } : {}),
    });
  }
  return { files, more };
}

function decodeURIComponentSafe(s) {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
}

/** The other people a message mentions: its `p` tags' keys, once each, in order, without `except`; at most MAX_MENTIONS. */
export function mentionsOf(event, except = []) {
  const keys = [];
  for (const t of Array.isArray(event?.tags) ? event.tags : []) {
    if (!Array.isArray(t) || t[0] !== "p" || typeof t[1] !== "string" || !HEX64.test(t[1])) continue;
    // A workflow's owner tag names the owner, not someone mentioned (src/relay.mjs, workflowOwner).
    if (t[3] === "owner") continue;
    if (except.includes(t[1]) || keys.includes(t[1])) continue;
    keys.push(t[1]);
    if (keys.length === MAX_MENTIONS) break;
  }
  return keys;
}

/** The newest correctly signed kind 0 profile of each key among `events`: Map(key -> event). */
export function latestProfiles(events) {
  const latest = new Map();
  for (const e of events) {
    if (!wellFormed(e) || e.kind !== KIND_PROFILE) continue;
    const seen = latest.get(e.pubkey);
    if (seen && !newer(seen, e)) continue;
    if (signed(e)) latest.set(e.pubkey, e);
  }
  return latest;
}

/**
 * Display names from kind 0 profiles: Map(key -> name), the newest correctly signed profile of each key
 * deciding, its `display_name`, else its `name`. A name is what that person calls themselves: it proves
 * nothing about who they are.
 */
export function profileNames(events) {
  const names = new Map();
  for (const [key, e] of latestProfiles(events)) {
    let profile;
    try {
      profile = JSON.parse(e.content);
    } catch {
      continue;
    }
    if (!profile || typeof profile !== "object") continue;
    const name = [profile.display_name, profile.name].map((n) => label(n)).find(Boolean);
    if (name) names.set(key, name);
  }
  return names;
}

/** Whether `content` names `pubkey` as a `nostr:npub1…` (or `nostr:nprofile1…`) link: the way a canvas mentions someone. */
export function contentMentions(content, npub) {
  if (typeof content !== "string" || !npub) return false;
  return content.includes(`nostr:${npub}`);
}
