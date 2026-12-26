// One relay subscription that survives drops.
//
// On every connection it answers the relay's NIP-42 challenge, works out the
// rooms to listen in, subscribes from the saved cursor (minus some slack),
// holds the stored events until EOSE, sorts them oldest first and delivers
// them as catch-up. After EOSE, live events are delivered as they arrive.
// Every event is checked again here, whatever the relay's filter did, and
// delivered at most once.
//
// Login: the AUTH event (kind 22242) carries the relay and challenge tags
// and, when the owner's NIP-OA attestation is configured (BUZZ_AUTH_TAG), that
// one `auth` tag too. A relay such as Buzz admits a key that is not a member
// itself through its owner's attestation, and on a WebSocket login it reads
// the attestation from the AUTH event. Without the setting the AUTH event is
// exactly as before.
//
// Reconnect: a connection is replaced, with exponential backoff, when it
// closes, reports an error, does not open in time, has not finished login
// and catch-up in time, stops answering the heartbeat probe, or is left
// closing. Recovery never waits on a `close` event alone: Node's WebSocket
// reports a failed opening handshake (a relay or proxy answering 502 or 503,
// a refused connection, a DNS failure) with an `error` event only, and stays
// in CONNECTING. A watchdog that lives as long as the listener schedules a
// reconnect whenever there is no connection and none pending.
//
// Upgrade auth: the socket is src/socket.mjs's. A relay that answers the
// upgrade with 401 and `www-authenticate: Nostr` gets it once more with a
// NIP-98 `Authorization` signed by the same key. A relay that refuses the
// upgrade (with the header or without) is logged by name, "the relay refused
// the connection at the handshake (HTTP <status>, www-authenticate: <value>)",
// which gp status reads; it is retried with the same backoff, which never
// waits longer than BACKOFF_CEILING_MS, so a relay that admits the agent later
// is joined within about a minute.
//
// Rooms: with an explicit list, those channels. With `*`, every channel the
// agent's key belongs to, read from relay-signed rosters at start, on every
// reconnect, at once when the relay notifies the agent that it was added to or
// removed from a channel (kinds 44100/44101, which reach a subscription on
// the agent's key), and on a timer for everything else, such as archives.
// (Roster and metadata events themselves are channel-scoped: the relay sends
// them live only to subscriptions scoped to that channel, so a new room's
// roster never reaches the agent until it reads the list again.)
import { verifyEvent } from "nostr-tools/pure";
import { describeRefusal, isRefusal, needsNostrHttpAuth, RelaySocket } from "./socket.mjs";
import { channelInfo, directPartners, KIND_GROUP_MEMBERS, KIND_GROUP_METADATA, memberships, roomsFor } from "./rooms.mjs";
import { npubEncode } from "nostr-tools/nip19";
import { NEW_MS, STILL_MS } from "./list-refresh.mjs";
import { attachmentsOf, contentMentions, KIND_PROFILE, mentionsOf, OVERLAY_KINDS, overlaysFor, profileNames } from "./extras.mjs";
import { fetchMedia, MEDIA_TIMEOUT_MS, MediaError } from "./media.mjs";
import { OWNER_AGENTS_MAX, OWNER_AGENTS_WINDOW_S, OwnerAgents } from "./owner-agents.mjs";
import { OWN_SCHEDULE_DAY, OWN_SCHEDULE_HOUR } from "./reminders.mjs";

export const KIND_MESSAGE = 9;
/** A channel's shared canvas: each revision is a whole new event in the channel. */
export const KIND_CANVAS = 40100;
/** A shared note (NIP-23 long-form): community-wide, named by its `d` tag, the newest of each author and name wins. */
export const KIND_NOTE = 30023;
/** The most characters of a canvas or note a delivery carries. */
export const CHANGE_MAX_CHARS = 8000;
const KIND_AUTH = 22242;
export const CATCHUP_LIMIT = 500;
const ROOM_QUERY_LIMIT = 1000;
const KIND_MEMBER_ADDED = 44100;
const KIND_MEMBER_REMOVED = 44101;
const AUTH_WAIT_MS = 2000;
const QUERY_TIMEOUT_MS = 15_000;
const THREAD_QUERY_LIMIT = 200;
const THREAD_QUERY_TIMEOUT_MS = 5000;
const OVERLAY_QUERY_LIMIT = 1000;
const NAMES_MAX = 200;
const NAMES_TTL_MS = 10 * 60_000;
const NAMES_CACHE_MAX = 2000;
const CONTEXT_MAX_ENTRIES = 20;
const CONTEXT_MAX_CHARS = 8000;
const CONTEXT_MAX_ANCESTORS = 10;
const PARENT_MAX_CHARS = 300;
const REFRESH_DEBOUNCE_MS = 300;
const PREFIX = "buzz-channel";
const PROBE = `${PREFIX}-probe`;
const NO_SUCH_EVENT = "0".repeat(64);
const CONNECTING = 0;
const OPEN = 1;
// Login (AUTH), the room lists (one NIP-11 fetch and two queries, each up to
// QUERY_TIMEOUT_MS) and the catch-up must finish within this after opening.
const LIVE_TIMEOUT_MS = 4 * QUERY_TIMEOUT_MS + AUTH_WAIT_MS;
const HEX64 = /^[0-9a-f]{64}$/;
const MAX_FUTURE_SECONDS = 600;
// The longest wait between two tries, whatever BUZZ_BACKOFF_MAX_MS says: a
// relay that starts to admit the agent (or comes back) is joined within this,
// plus 20% jitter, never minutes later.
export const BACKOFF_CEILING_MS = 60_000;

/** A relay-supplied value as text, or "" when it is not a string. */
const text = (value) => (typeof value === "string" ? value : "");

function tagValues(event, name) {
  if (!Array.isArray(event.tags)) return [];
  return event.tags.filter((t) => Array.isArray(t) && t[0] === name && typeof t[1] === "string").map((t) => t[1]);
}

/**
 * The channel an event belongs to: its one distinct `h` tag, when that is on
 * the allowlist. An event with no `h` tag, or with more than one, has none,
 * so a parser difference with the relay cannot slip a second channel past.
 */
export function channelOf(event, channels) {
  const hs = [...new Set(tagValues(event, "h"))];
  return hs.length === 1 && channels.includes(hs[0]) ? hs[0] : undefined;
}

/**
 * The thread root an event replies to, if it is a reply, read from its NIP-10
 * `e` tags the way Buzz files it:
 * - a `reply` marker makes the event a reply. Its thread root is the `root`
 *   marker when there is one, else the `reply` target itself (a direct reply
 *   to the root carries only `reply`);
 * - without a `reply` marker the event is top-level, even with a `root` one;
 * - a tag counts only with a marker and a well-formed event id, and the last
 *   such tag of each marker wins. Unmarked (positional) `e` tags are ignored.
 * Only a well-formed event id is returned: tag values reach the session as
 * attributes, so anything else is dropped.
 */
export function threadOf(event) {
  return threadRef(event)?.root;
}

/**
 * The message a reply sits under when that is not its thread root: the
 * `reply` target of a reply that also carries a `root` marker naming another
 * message, as Buzz files a reply in a subthread (its reply_in_subthread tool,
 * and the app's "reply in thread" under a message). Undefined for a top-level
 * message and for a reply to the root itself. Read with the same rules as
 * threadOf, so only a well-formed event id is returned.
 */
export function parentOf(event) {
  const ref = threadRef(event);
  return ref && ref.parent !== ref.root ? ref.parent : undefined;
}

/** threadOf and parentOf's one reading of the `e` tags: { root, parent } for a reply, else undefined. */
function threadRef(event) {
  if (!Array.isArray(event?.tags)) return undefined;
  let root;
  let reply;
  for (const t of event.tags) {
    if (!Array.isArray(t) || t[0] !== "e" || typeof t[1] !== "string" || !HEX64.test(t[1])) continue;
    if (t[3] === "root") root = t[1];
    else if (t[3] === "reply") reply = t[1];
  }
  return reply ? { root: root ?? reply, parent: reply } : undefined;
}

/** Why an event is not a well-formed channel message (or, with `kinds`, an event of one of those kinds), or null when it is one. */
function shapeReason(event, now, kinds = [KIND_MESSAGE]) {
  if (!event || typeof event !== "object") return "malformed";
  if (typeof event.id !== "string" || !HEX64.test(event.id)) return "malformed id";
  if (typeof event.pubkey !== "string" || !HEX64.test(event.pubkey)) return "malformed author";
  if (typeof event.content !== "string" || !Array.isArray(event.tags)) return "malformed";
  const at = event.created_at;
  if (!Number.isSafeInteger(at) || at <= 0 || at > now + MAX_FUTURE_SECONDS) return "bad timestamp";
  if (!kinds.includes(event.kind)) return "kind";
  return null;
}

function signed(event) {
  try {
    return verifyEvent(event);
  } catch {
    return false;
  }
}

const byTime = (x, y) => x.created_at - y.created_at || (x.id < y.id ? -1 : x.id > y.id ? 1 : 0);

/**
 * The tags of `event` called `name`, whole, whatever their shape. Unlike
 * tagValues it keeps a tag that is malformed, so a caller can refuse an
 * event for one.
 */
const tagsNamed = (event, name) => event.tags.filter((t) => Array.isArray(t) && t[0] === name);

/**
 * The owner of a workflow whose message wakes this agent, or undefined.
 *
 * A workflow's message is signed by the relay's own key, so its author is the
 * relay and says nothing about who set the workflow up. The relay stamps the
 * owner on it (`buzz:workflow-owner`), and the stamp `buzz:workflow-mention`
 * for each agent the owner's own step text names. Only the owner's own text
 * makes that stamp, never a value the trigger fills in. The owner is returned
 * only when all of this holds, the way Block's buzz-acp reads it:
 * - `relayKey`, the key in the relay's NIP-11 document, is known, and it is
 *   the event's author. Anyone can write these tags, so an event signed by
 *   another key gets no special treatment, whatever it claims;
 * - the event is a correctly signed kind 9, checked here again so that no
 *   caller can forget it;
 * - it has exactly one `buzz:workflow` tag, `["buzz:workflow", "true"]`, and
 *   exactly one `buzz:workflow-owner` tag with one public key;
 * - every `buzz:workflow-mention` tag has one public key, none twice, and one
 *   of them is `watchPubkey`. A plain `p` tag names the owner as well, for
 *   the mentions feed, so it is never taken for this.
 * Keys are 64 lower-case hex characters. A tag that breaks any of this voids
 * the stamps as a whole: the event is then judged by its author, the relay.
 */
export function workflowOwner(event, { relayKey, watchPubkey }) {
  if (!relayKey || !event || event.pubkey !== relayKey || event.kind !== KIND_MESSAGE || !Array.isArray(event.tags)) {
    return undefined;
  }
  const oneKey = (tag) => tag.length === 2 && typeof tag[1] === "string" && HEX64.test(tag[1]);
  const markers = tagsNamed(event, "buzz:workflow");
  if (markers.length !== 1 || markers[0].length !== 2 || markers[0][1] !== "true") return undefined;
  const owners = tagsNamed(event, "buzz:workflow-owner");
  if (owners.length !== 1 || !oneKey(owners[0])) return undefined;
  const mentions = tagsNamed(event, "buzz:workflow-mention");
  if (!mentions.every(oneKey)) return undefined;
  const named = new Set(mentions.map((t) => t[1]));
  if (named.size !== mentions.length || !named.has(watchPubkey)) return undefined;
  return signed(event) ? owners[0][1] : undefined;
}

/**
 * Whose standing the sender allowlist judges `event` by, the one rule for
 * every place that asks it: `key` is the workflow's owner when `event` is a
 * workflow message that names this agent (see workflowOwner; `owner` is then
 * set too), and the author otherwise.
 */
export function senderOf(event, { relayKey, watchPubkey }) {
  const owner = workflowOwner(event, { relayKey, watchPubkey });
  return { key: owner ?? event.pubkey, owner };
}

/**
 * Why an event must not be delivered, or null when it may be.
 * `partners` maps each one-to-one DM with a trusted person to that person:
 * in those, every message from them is delivered, mentioned or not.
 * `allows` is the sender allowlist; it is asked only about a correctly
 * signed event, so the key it is asked about is the real one: the author, or
 * the owner of a workflow message from the relay (`relayKey`; see senderOf),
 * which also counts as naming this agent when its stamp does. A workflow
 * message whose owner is `ownPubkey`, the key the agent signs with, is a
 * schedule the agent set itself (its reminders, src/reminders.mjs): it is
 * delivered, whatever the allowlist says of the agent's own key. Only the
 * agent can own one: the relay stamps the owner, on what the owner signed.
 * One of a watched identity that is not that key is the agent's own message.
 */
export function rejectReason(
  event,
  {
    channels,
    watchPubkey,
    ownPubkey,
    relayKey = null,
    partners = new Map(),
    allows = () => true,
    now = Math.floor(Date.now() / 1000),
  },
) {
  const shape = shapeReason(event, now);
  if (shape) return shape;
  // Never deliver what the agent wrote itself, under its own key or as the
  // watched identity: a reply that names the watched identity is tagged with
  // it, and would otherwise come straight back as a new mention.
  if (event.pubkey === watchPubkey || event.pubkey === ownPubkey) return "own message";
  const hs = new Set(tagValues(event, "h"));
  if (hs.size !== 1) return "not exactly one channel";
  const channel = channelOf(event, channels);
  if (!channel) return "channel not allowlisted";
  const sender = senderOf(event, { relayKey, watchPubkey });
  const ownSchedule = sender.owner !== undefined && sender.owner === ownPubkey;
  if (sender.owner !== undefined && sender.owner === watchPubkey && !ownSchedule) return "own message";
  const mentioned = tagValues(event, "p").includes(watchPubkey) || sender.owner !== undefined;
  if (!mentioned && partners.get(channel) !== event.pubkey) return "no mention";
  if (!signed(event)) return "bad signature";
  if (!ownSchedule && !allows(sender.key)) return notAllowedReason(event, sender);
  return null;
}

/**
 * Why a canvas or note change must not be delivered, or null when it may be.
 * A change is delivered when it concerns the agent: `mode` ("mentions" or
 * "all", for its kind) is "all", or it mentions the watched identity, in a
 * `p` tag or as a `nostr:npub1…` link in its text (`watchNpub`). A canvas
 * (KIND_CANVAS) belongs to exactly one of `channels`; a note (KIND_NOTE) is
 * community-wide, names itself with a `d` tag, and has no channel. Neither
 * is delivered when the agent wrote it, when its signature is bad, or when
 * the sender allowlist refuses its author.
 */
export function changeRejectReason(event, { channels, watchPubkey, watchNpub, ownPubkey, mode, allows = () => true, now = Math.floor(Date.now() / 1000) }) {
  const shape = shapeReason(event, now, [KIND_CANVAS, KIND_NOTE]);
  if (shape) return shape;
  if (event.pubkey === watchPubkey || event.pubkey === ownPubkey) return "own message";
  if (mode !== "all" && mode !== "mentions") return "changes of this kind are off";
  if (event.kind === KIND_CANVAS) {
    if (new Set(tagValues(event, "h")).size !== 1) return "not exactly one channel";
    if (!channelOf(event, channels)) return "channel not allowlisted";
  } else if (!tagValues(event, "d")[0]) return "a note without a name";
  const mentioned = tagValues(event, "p").includes(watchPubkey) || contentMentions(event.content, watchNpub);
  if (mode !== "all" && !mentioned) return "no mention";
  if (!signed(event)) return "bad signature";
  if (!allows(event.pubkey)) return `not on the sender allowlist (author ${event.pubkey})`;
  return null;
}

/**
 * The newest revision of each canvas (one per channel) and each note (one per
 * author and name) among `events`, and every other event as it is, in their
 * order: a catch-up that missed five revisions of a canvas delivers the one
 * that stands.
 */
export function latestRevisions(events) {
  const keyOf = (e) =>
    e?.kind === KIND_CANVAS ? `c:${tagValues(e, "h")[0]}` : e?.kind === KIND_NOTE ? `n:${e.pubkey}:${tagValues(e, "d")[0]}` : undefined;
  const newest = new Map();
  for (const e of events) {
    const key = keyOf(e);
    if (key === undefined || !Array.isArray(e.tags)) continue;
    const seen = newest.get(key);
    if (!seen || byTime(seen, e) < 0) newest.set(key, e);
  }
  return events.filter((e) => {
    const key = Array.isArray(e?.tags) ? keyOf(e) : undefined;
    return key === undefined || newest.get(key) === e;
  });
}

/**
 * Why a correctly signed event is not delivered: the sender allowlist. It
 * names the author, and the workflow owner too when the owner is whom the
 * allowlist judged (see senderOf).
 */
const notAllowedReason = (event, { owner }) =>
  `not on the sender allowlist (author ${event.pubkey}${owner === undefined ? "" : `, workflow owner ${owner}`})`;

/**
 * The thread context of `delivered`, a message in `thread` in `channel`, read
 * from `events`: the thread's messages (kind 9) and the events that changed
 * them (reactions, edits, deletions: OVERLAY_KINDS, src/extras.mjs), in any
 * order. It holds the thread's messages since the agent's own last one there
 * (`agents` are its keys; a workflow message owned by one of them is its own
 * too), or since the thread root when it never posted, oldest first,
 * without `delivered` itself and nothing newer than it. Every message is
 * checked like a delivered one: a well-formed, correctly signed kind 9 in
 * exactly this channel, and the root or a reply in this thread.
 *
 * - Edits and deletions: a message shows its author's latest edit (`edited`);
 *   one its author deleted is left out and counted (`deleted`).
 * - Each entry carries the message it replies to (`replyTo`: the root for a
 *   direct reply) and its `depth` below the root (1 for a direct reply),
 *   when its chain up to the root is among the events; its reactions, files
 *   and the other people it mentions; and its author's display name from
 *   `names` (pubkey -> name), when known.
 * - Only the newest CONTEXT_MAX_ENTRIES entries and CONTEXT_MAX_CHARS
 *   characters are kept, the text and what an entry carries besides it
 *   (entryCost) together, after the levels above `delivered` take theirs;
 *   `omitted` counts the older ones left out. `full` says the relay's page
 *   was full, so when neither the agent's message nor the root is in it,
 *   older ones may be missing too (`partial`).
 * - Senders the sender allowlist rejects are kept, with `allowlisted:
 *   false`, except the owner's other agents (`isOwnersAgent`), which are
 *   heard without a list and say so (`ownersAgent`). The sender of a workflow message from the relay is judged as for
 *   a delivered one (see senderOf): by its owner, if it names `watchPubkey`,
 *   and `workflowOwner` then says so.
 * - When `delivered` sits in a subthread (parentOf), `parent` is the message
 *   it sits under, cut to PARENT_MAX_CHARS, if that message is among the
 *   events, whether or not it is in the window. `ancestors` are the levels
 *   above that one up to the root, root first, each cut the same way, less
 *   those already among the entries: at most CONTEXT_MAX_ANCESTORS, the
 *   nearest kept. `levelsOmitted` counts the levels left out, and
 *   `levelsMissing` says a level was not among the events at all, so there
 *   may be more.
 * - `unseen` counts the thread's messages before `delivered` that the agent
 *   has not seen: those after the later of `seen` (the last message it was
 *   shown in this thread, {at, id}, from an earlier delivery) and its own
 *   last post there; every one before `delivered` when it has neither.
 *   `unseenPartial` says the count is a lower bound, as for `partial`.
 * - `overlay` is what happened to `delivered` itself: its reactions, its
 *   latest edit, and whether its author deleted it.
 */
export function threadContext(
  events,
  {
    thread,
    channel,
    delivered,
    agents,
    watchPubkey,
    relayKey = null,
    allows = () => true,
    isOwnersAgent = () => false,
    full = false,
    names = new Map(),
    seen = undefined,
    now = Math.floor(Date.now() / 1000),
  },
) {
  const ids = new Set([delivered.id]);
  const inThread = [];
  for (const event of events) {
    if (shapeReason(event, now) || ids.has(event.id)) continue;
    const hs = new Set(tagValues(event, "h"));
    if (hs.size !== 1 || !hs.has(channel)) continue;
    if (event.id !== thread && threadOf(event) !== thread) continue;
    if (event.created_at > delivered.created_at || !signed(event)) continue;
    ids.add(event.id);
    inThread.push(event);
  }
  inThread.sort(byTime);
  const overlays = overlaysFor([...inThread, delivered], events, { channel });
  const deleted = inThread.filter((e) => overlays.get(e.id).deleted).length;
  // The thread as it stands: deleted messages out, each other one at its latest edit.
  const standing = inThread
    .filter((e) => !overlays.get(e.id).deleted)
    .map((e) => {
      const edit = overlays.get(e.id).edit;
      return edit ? { ...e, content: edit.content, edited: true } : e;
    });
  const byId = new Map(standing.map((e) => [e.id, e]));
  const replyTo = (e) => threadRef(e)?.parent;
  const depths = new Map([[thread, 0]]);
  const depthOf = (e) => {
    const chain = [];
    let id = e.id;
    let event = e;
    while (!depths.has(id) && event && chain.length <= standing.length) {
      chain.push(id);
      id = replyTo(event);
      event = id === undefined ? undefined : byId.get(id);
    }
    const base = depths.get(id);
    chain.reverse().forEach((c, i) => depths.set(c, base === undefined ? undefined : base + i + 1));
    return depths.get(e.id);
  };
  const entryOf = (e, text) => {
    const sender = senderOf(e, { relayKey, watchPubkey });
    const overlay = overlays.get(e.id);
    const files = attachmentsOf(e);
    const mentioned = mentionsOf(e, [e.pubkey]);
    const to = e.id === thread ? undefined : replyTo(e);
    const depth = depthOf(e);
    const listed = allows(sender.key) === true;
    const ownersAgent = !listed && isOwnersAgent(sender.key) === true;
    return {
      id: e.id,
      author: e.pubkey,
      ...(names.has(e.pubkey) ? { authorName: names.get(e.pubkey) } : {}),
      createdAt: e.created_at,
      text,
      truncated: text.length < e.content.length,
      allowlisted: listed || ownersAgent,
      ...(ownersAgent ? { ownersAgent: true } : {}),
      ...(sender.owner === undefined ? {} : { workflowOwner: sender.owner }),
      ...(to === undefined ? {} : { replyTo: to }),
      ...(depth === undefined ? {} : { depth }),
      ...(e.edited ? { edited: true } : {}),
      mentions: mentioned.map((key) => ({ key, ...(names.has(key) ? { name: names.get(key) } : {}) })),
      reactions: overlay.reactions.map((r) => ({ ...r, ...(names.has(r.by) ? { byName: names.get(r.by) } : {}) })),
      moreReactions: overlay.moreReactions,
      attachments: files.files,
      moreAttachments: files.more,
    };
  };
  const isOwn = (e) => {
    const { owner } = senderOf(e, { relayKey, watchPubkey });
    return agents.includes(e.pubkey) || (owner !== undefined && agents.includes(owner));
  };
  const lastOwn = standing.findLastIndex(isOwn);
  const window = standing.slice(lastOwn + 1);
  const rootHere = standing.some((e) => e.id === thread) || inThread.some((e) => e.id === thread);

  // The levels above `delivered`: its parent, then each one above, up to the root.
  let budget = CONTEXT_MAX_CHARS;
  const parentId = parentOf(delivered);
  const parentEvent = parentId === undefined ? undefined : byId.get(parentId);
  let parent;
  if (parentEvent) {
    parent = entryOf(parentEvent, parentEvent.content.slice(0, PARENT_MAX_CHARS));
    budget -= entryCost(parent);
  }
  const above = [];
  let levelsMissing = false;
  if (parentId !== undefined) {
    let id = parentEvent ? replyTo(parentEvent) : undefined;
    if (!parentEvent) levelsMissing = true;
    while (id !== undefined && above.length <= standing.length) {
      const event = byId.get(id);
      if (!event) {
        levelsMissing = true;
        break;
      }
      above.push(event);
      if (id === thread) break;
      id = replyTo(event);
    }
    if (id === undefined && above.length > 0 && above[above.length - 1].id !== thread) levelsMissing = true;
  }

  // The levels above the parent, nearest first, take their room before the entries.
  const reserved = [];
  let levelsOmitted = 0;
  for (let i = 0; i < above.length; i++) {
    const entry = entryOf(above[i], above[i].content.slice(0, PARENT_MAX_CHARS));
    if (reserved.length >= CONTEXT_MAX_ANCESTORS || entryCost(entry) > budget) {
      levelsOmitted = above.length - i;
      break;
    }
    budget -= entryCost(entry);
    reserved.push(entry);
  }

  const entries = [];
  let chars = 0;
  for (let i = window.length - 1; i >= 0 && entries.length < CONTEXT_MAX_ENTRIES; i--) {
    const e = window[i];
    const room = budget - chars;
    const whole = entryOf(e, e.content);
    // Only the newest entry is ever cut short; an older one that does not fit ends the list.
    if (room <= 0 || (entries.length > 0 && entryCost(whole) > room)) break;
    const entry = entries.length > 0 ? whole : entryOf(e, e.content.slice(0, Math.max(0, room - (entryCost(whole) - whole.text.length))));
    chars += entryCost(entry);
    entries.unshift(entry);
  }
  // The levels the entries already show are not repeated; the rest go root first.
  const listed = new Set(entries.map((e) => e.id));
  const ancestors = reserved.filter((e) => !listed.has(e.id)).reverse();

  // What the agent has not seen: the messages after its last seen point (an earlier delivery's, or its own post).
  const seenAt = (e) => seen !== undefined && byTime(e, { created_at: seen.at, id: seen.id }) <= 0;
  const lastSeen = Math.max(lastOwn, standing.findLastIndex(seenAt));
  const unseen = standing.length - (lastSeen + 1);
  return {
    since: lastOwn >= 0 ? "agent_reply" : "thread_root",
    entries,
    omitted: window.length - entries.length,
    partial: full && lastOwn < 0 && !rootHere,
    unseen,
    unseenPartial: full && lastSeen < 0 && !rootHere,
    deleted,
    ...(parent ? { parent } : {}),
    ancestors,
    levelsOmitted,
    levelsMissing,
    overlay: overlays.get(delivered.id),
  };
}

/**
 * What an entry of the thread context costs against CONTEXT_MAX_CHARS: its
 * text, and the names, reactions, files and mentions it carries besides it,
 * at their printed length less the fixed markup.
 */
export function entryCost(entry) {
  let cost = entry.text.length + (entry.authorName?.length ?? 0);
  for (const r of entry.reactions ?? []) cost += r.emoji.length + 64 + (r.byName?.length ?? 0);
  for (const f of entry.attachments ?? []) cost += f.name.length + f.type.length + f.url.length;
  for (const m of entry.mentions ?? []) cost += 64 + (m.name?.length ?? 0);
  return cost;
}

const sameList = (a, b) => a.length === b.length && a.every((x, i) => x === b[i]);

/** How many messages wait for a newer list at once, and how often each is asked again, about a minute apart. */
const WAITING_MAX = 50;
const WAITING_TRIES = 5;

export class RelayListener {
  /**
   * @param {object} o
   * @param {string} o.relayUrl websocket URL
   * @param {object} o.signer the agent's signer (src/signer.mjs), which signs the logins and the fetches of files
   * @param {string[]} [o.authTag] the owner's NIP-OA `auth` tag, added to the AUTH event
   * @param {boolean} o.allRooms listen in every channel the key belongs to (BUZZ_CHANNELS=*)
   * @param {string[]} o.channels the listed channel ids (when not allRooms)
   * @param {boolean} o.dmAll deliver every message from the other person in a one-to-one DM, if trusted
   * @param {string[]} o.trusted the people whose one-to-one DMs deliver every message
   * @param {string} o.watchPubkey the identity whose mentions are delivered
   * @param {string} o.ownPubkey the public key of `signer`; its messages are never delivered
   * @param {(pubkey: string) => boolean} [o.allows] the sender allowlist; everyone when absent
   * @param {() => boolean} [o.allowsSettled] whether the allowlist's last "no" was definite
   *   (its file read cleanly); only a definite refusal is recorded. Always, when absent
   * @param {(maxAgeMs: number) => Promise<{fresh: boolean, againMs: number}>} [o.refreshList] a hosted agent's: a fresh word of its order service on the list (src/list-refresh.mjs)
   * @param {(meta: object) => boolean} [o.admit] asked last, with a notification's attributes: false keeps the message out, to be asked again by a catch-up. Always true when absent
   * @param {string} [o.hostedOwner] a hosted agent's owner: their other agents are heard too, with no list (src/owner-agents.mjs)
   * @param {import('./state.mjs').State} o.state
   * @param {(event: object, info: {catchUp: boolean, channel: string, dm: boolean, context?: object}) => object} o.format builds the notification
   * @param {(notification: object, room: {public: boolean}) => Promise<void>} o.deliver writes it to the session (room.public: a public channel, not a DM)
   * @param {(err: Error) => void} o.onDeliveryError called when the session can no longer be written to
   * @param {(msg: string) => void} o.log
   * @param {number} o.backoffMs first reconnect delay; it doubles on each failed attempt
   * @param {number} o.backoffMaxMs the longest reconnect delay (plus up to 20% jitter), at most BACKOFF_CEILING_MS
   * @param {number} o.heartbeatMs how often an open connection is probed, and the watchdog runs
   * @param {number} [o.connectTimeoutMs] how long a connection may take to open
   * @param {number} [o.liveTimeoutMs] how long an open connection may take to log in and catch up
   * @param {() => void} [o.onLive] called when a connection has logged in and subscribed
   * @param {() => void} [o.onLost] called when a connection is given up (lost or stopped)
   * @param {{dir: string, maxBytes: number}|null} [o.media] where a delivered message's files are fetched to; none when absent
   * @param {(place: {channel: string, event: string, root?: string}) => (() => void)} [o.onFetching] called before a message's files are fetched, with where the message is; what it returns is called when they are fetched or given up
   * @param {"mentions"|"all"|"off"} [o.canvasChanges] which canvas changes are delivered ("mentions" when absent)
   * @param {"mentions"|"all"|"off"} [o.noteChanges] which note changes are delivered ("mentions" when absent)
   */
  constructor(o) {
    this.url = o.relayUrl;
    this.httpUrl = o.relayUrl.replace(/^ws/, "http");
    this.signer = o.signer;
    this.authTag = Array.isArray(o.authTag) ? [...o.authTag] : null;
    this.allRooms = o.allRooms === true;
    this.listed = [...(o.channels ?? [])].sort();
    this.channels = this.allRooms ? [] : this.listed;
    this.trusted = new Set(o.trusted ?? []);
    // Every message in a one-to-one DM needs both: BUZZ_DM_MESSAGES=all and
    // the other person in BUZZ_TRUSTED_PUBKEYS.
    this.dmAll = o.dmAll === true && this.trusted.size > 0;
    if (o.dmAll === true && this.trusted.size === 0) {
      o.log("BUZZ_DM_MESSAGES=all has no effect without BUZZ_TRUSTED_PUBKEYS; DMs deliver mentions only");
    }
    this.watchPubkey = o.watchPubkey;
    this.watchNpub = npubEncode(o.watchPubkey);
    this.ownPubkey = o.ownPubkey;
    this.media = o.media ?? null;
    this.onFetching = o.onFetching ?? (() => () => {});
    this.canvasChanges = o.canvasChanges ?? "mentions";
    this.noteChanges = o.noteChanges ?? "mentions";
    this.names = new Map(); // pubkey -> { name, at }: display names read lately
    this.channelNames = new Map(); // channel id -> { name, at }, for channels whose metadata is not read with the rooms
    this.allows = o.allows ?? (() => true);
    this.allowsSettled = o.allowsSettled ?? (() => true);
    this.hostedOwner = o.hostedOwner;
    this.refreshList = o.refreshList ?? null;
    this.admit = o.admit ?? (() => true);
    this.waiting = new Map(); // id -> { event, catchUp, tries }: refused by a list that may be too old to know them, and asked again
    this.askAgain = null;
    this.ownerAgents = new OwnerAgents({ owner: o.hostedOwner, read: (filters) => this.query(filters, THREAD_QUERY_TIMEOUT_MS) });
    this.state = o.state;
    this.format = o.format;
    this.deliver = o.deliver;
    this.onDeliveryError = o.onDeliveryError;
    this.log = o.log;
    this.catchupMaxAge = o.catchupMaxAge;
    this.silentBefore = o.silentBefore ?? (() => 0);
    this.backoffMs = o.backoffMs;
    this.backoffMaxMs = Math.min(o.backoffMaxMs, BACKOFF_CEILING_MS);
    this.heartbeatMs = o.heartbeatMs;
    this.connectTimeoutMs = o.connectTimeoutMs ?? 15_000;
    this.liveTimeoutMs = o.liveTimeoutMs ?? LIVE_TIMEOUT_MS;
    this.roomsRefreshMs = o.roomsRefreshMs ?? 60_000;
    // A test's own socket class, or the relay socket that can sign the upgrade.
    this.WebSocket = o.WebSocketImpl ?? null;
    this.fetch = o.fetchImpl ?? globalThis.fetch;
    this.random = o.random ?? Math.random;
    this.attempt = 0;
    this.seq = 0;
    this.ws = null;
    this.reconnectTimer = null;
    this.stopped = true;
    this.queue = Promise.resolve();
    this.relayKey = null;
    this.learning = null; // a background read of the relay's key, in progress
    this.heldBack = false; // a workflow's message was judged without the relay's key, and not kept as refused
    this.info = new Map();
    this.partners = new Map();
    this.queries = new Map();
    this.published = new Map(); // event id -> { resolve, timer }, for publishEvent
    this.onLive = o.onLive ?? (() => {});
    this.onLost = o.onLost ?? (() => {});
  }

  start() {
    this.stopped = false;
    clearInterval(this.watchdog);
    this.watchdog = setInterval(() => this.watch(), this.heartbeatMs);
    this.connect();
  }

  stop() {
    this.stopped = true;
    clearInterval(this.watchdog);
    clearTimeout(this.reconnectTimer);
    this.reconnectTimer = null;
    clearTimeout(this.askAgain);
    this.askAgain = null;
    this.waiting.clear();
    this.abandonSocket();
  }

  connect() {
    if (this.stopped) return;
    let ws;
    try {
      ws = this.WebSocket ? new this.WebSocket(this.url) : new RelaySocket(this.url, { signer: this.signer });
    } catch {
      this.log("could not open a connection to the relay");
      this.scheduleReconnect();
      return;
    }
    this.ws = ws;
    this.authEventId = null;
    this.login = null; // the login being signed
    this.authed = false;
    this.started = false;
    this.live = false; // set once this connection has subscribed
    this.synced = false; // set once its first catch-up is done (or there is nothing to catch up on)
    this.subId = null;
    this.roomsSubId = null;
    this.inCatchup = false;
    this.buffer = [];
    this.awaitingProbe = false;
    this.connectTimer = setTimeout(() => {
      if (ws === this.ws && ws.readyState === CONNECTING) {
        this.lost(`the connection did not open within ${this.connectTimeoutMs} ms`);
      }
    }, this.connectTimeoutMs);
    ws.onopen = () => {
      if (ws !== this.ws) return;
      clearTimeout(this.connectTimer);
      this.log(`connected to ${this.url}`);
      // A relay that wants AUTH sends its challenge at once. If none comes,
      // carry on without it.
      this.authTimer = setTimeout(() => {
        if (ws === this.ws && !this.started) this.begin(ws);
      }, AUTH_WAIT_MS);
      this.heartbeat = setInterval(() => this.beat(ws), this.heartbeatMs);
      // An open connection that never finishes login and catch-up (say, the
      // relay never answers AUTH but does answer the probe) is no use.
      this.liveTimer = setTimeout(() => {
        if (ws === this.ws && !this.synced) {
          this.lost(`login and catch-up did not finish within ${this.liveTimeoutMs} ms`);
        }
      }, this.liveTimeoutMs);
    };
    ws.onmessage = (msg) => {
      if (ws === this.ws) this.onMessage(msg.data);
    };
    // An error always ends the connection. Before it opened, it is the only
    // event there will be: no `close` follows a failed handshake.
    ws.onerror = (e) => {
      if (ws !== this.ws) return;
      if (isRefusal(e?.refused)) {
        const how = needsNostrHttpAuth(e.refused) ? (ws.httpAuth ? "; it refused the agent's Nostr HTTP auth" : "; it needs Nostr HTTP auth") : "";
        this.lost(`the relay refused the connection at the handshake (${describeRefusal(e.refused)})${how}`);
      } else if (e?.refused) this.lost(`could not connect to the relay (${describeRefusal(e.refused)})`);
      else this.lost(ws.readyState === CONNECTING ? "could not connect to the relay" : "connection error");
    };
    ws.onclose = (event) => {
      if (ws !== this.ws) return;
      this.lost(`connection closed (code ${event?.code ?? "unknown"})`);
    };
  }

  /** Gives up on the current connection, says why, and schedules the next one. */
  lost(reason) {
    this.log(reason);
    this.abandonSocket();
    this.scheduleReconnect();
  }

  /**
   * Runs every heartbeat for as long as the listener does, whatever happens to
   * the connections: with no connection and no reconnect pending, nothing else
   * would ever connect again.
   */
  watch() {
    if (this.stopped || this.ws || this.reconnectTimer) return;
    this.log("no connection and no reconnect pending");
    this.scheduleReconnect();
  }

  send(message) {
    if (this.ws && this.ws.readyState === OPEN) this.ws.send(JSON.stringify(message));
  }

  /** A frame the relay sends. A malformed one is logged and dropped; the connection stays. */
  onMessage(raw) {
    try {
      this.handleFrame(raw);
    } catch {
      this.log("skipped a malformed frame from the relay");
    }
  }

  handleFrame(raw) {
    let data;
    try {
      data = JSON.parse(typeof raw === "string" ? raw : String(raw));
    } catch {
      return;
    }
    if (!Array.isArray(data)) return;
    this.awaitingProbe = false; // any frame proves the relay is still there
    const [type, a, b, c] = data;
    if (type === "AUTH" && typeof a === "string") {
      this.authenticate(a);
    } else if (type === "OK" && a === this.authEventId) {
      if (b === true) {
        this.log("relay accepted AUTH");
        this.authed = true;
        this.begin(this.ws);
      } else {
        this.lost(`relay refused AUTH: ${text(c).slice(0, 200)}`);
      }
    } else if (type === "OK" && typeof a === "string" && this.published.has(a)) {
      this.finishPublish(a, b === true, text(c));
    } else if (typeof a === "string" && this.queries.has(a)) {
      this.onQueryFrame(type, a, b);
    } else if (a === this.subId && a !== null) {
      if (type === "EVENT") this.onEvent(b);
      else if (type === "EOSE") this.onEose();
      else if (type === "CLOSED") this.onSubscriptionClosed(text(b));
    } else if (a === this.roomsSubId && a !== null) {
      // The relay says the agent was added or removed: re-read the rooms.
      if (type === "EVENT" && b?.pubkey === this.relayKey) this.requestRefresh();
    } else if ((type === "EOSE" || type === "CLOSED") && a === PROBE) {
      if (type === "EOSE") this.send(["CLOSE", PROBE]);
    } else if (type === "NOTICE") {
      this.log(`relay notice: ${text(a).slice(0, 200)}`);
    }
    // Frames for an older subscription id are ignored.
  }

  onSubscriptionClosed(reason) {
    this.log(`relay closed the subscription: ${reason.slice(0, 200)}`);
    this.subId = null;
    // Before AUTH, auth-required means: answer the challenge first; the
    // subscription is renewed once AUTH is accepted. After AUTH, or for any
    // other reason, the subscription is dead on a live socket: start over.
    if (reason.startsWith("auth-required") && !this.authed) return;
    this.lost("the subscription is gone");
  }

  /** Answers a challenge. An answer whose connection is gone, or whose challenge a newer one replaced, once it is signed is dropped. */
  async authenticate(challenge) {
    const login = {};
    this.login = login;
    const current = () => this.login === login;
    let event;
    try {
      event = await this.signer.sign({
        kind: KIND_AUTH,
        created_at: Math.floor(Date.now() / 1000),
        content: "",
        tags: [
          ["relay", this.url],
          ["challenge", challenge],
          // At most one `auth` tag: NIP-OA reads two or more as none.
          ...(this.authTag ? [[...this.authTag]] : []),
        ],
      });
    } catch {
      if (current()) this.lost("could not sign the login");
      return;
    }
    if (!current()) return;
    this.authEventId = event.id;
    this.send(["AUTH", event]);
  }

  /** After login (or when the relay asks for none): read the rooms, then subscribe. */
  async begin(ws) {
    clearTimeout(this.authTimer);
    this.started = true;
    // The relay's key also tells a workflow's message from a forged one
    // (workflowOwner). readRooms reads it, and waits for it, when there are
    // rooms to list; with a list of channels nobody waits: the login goes on,
    // and learnRelayKey reads it meanwhile and again at each heartbeat.
    if (!this.allRooms && !this.dmAll) this.learnRelayKey();
    await this.refreshRooms(ws);
    if (ws !== this.ws) return;
    this.subscribe();
    if (this.allRooms || this.dmAll) this.subscribeRooms();
    this.live = true;
    this.onLive();
    clearInterval(this.roomsTimer);
    if (this.allRooms || this.dmAll) this.roomsTimer = setInterval(() => this.requestRefresh(), this.roomsRefreshMs);
  }

  /**
   * Reads the relay's signing key in the background, for a listener that
   * subscribes to a list of channels and so has no reason to wait for it. Until
   * it is known a workflow's message is judged by its author, the relay, and
   * that refusal is not kept (see rememberRefused). When the key arrives and
   * such a message was held back, the live connection's subscription starts
   * over from the cursor, so that it is asked for again: whichever connection
   * that is, since a read that was under way when the connection dropped is
   * not started again by the next one. Nothing held back, nothing asked for
   * again; what is older than the cursor less its slack is not asked for. A
   * read that fails is tried again at the next heartbeat (`retry`, which does
   * not log again).
   */
  learnRelayKey(retry = false) {
    if (this.relayKey || this.learning) return;
    this.learning = this.ensureRelayKey(retry)
      .then((key) => {
        if (!key || !this.heldBack || !this.live || this.ws?.readyState !== OPEN) return;
        this.heldBack = false;
        this.log("the relay's key is known now; asking for the messages since the cursor again");
        this.subscribe();
      })
      .catch(() => this.log("could not ask for the messages again after reading the relay's key; continuing"))
      .finally(() => {
        this.learning = null;
      });
  }

  /** Reads the relay's signing key from its NIP-11 document, once. `quiet` logs no failure. */
  async ensureRelayKey(quiet = false) {
    if (this.relayKey) return this.relayKey;
    try {
      const response = await this.fetch(this.httpUrl, {
        headers: { Accept: "application/nostr+json" },
        signal: AbortSignal.timeout(QUERY_TIMEOUT_MS),
      });
      const doc = await response.json();
      if (typeof doc?.self === "string" && HEX64.test(doc.self)) {
        this.relayKey = doc.self;
        this.log("the relay's key is known (NIP-11 self)");
      }
    } catch {
      // handled below
    }
    if (!this.relayKey && !quiet) {
      this.log("the relay does not publish its key (NIP-11 self); room lists, DM detection and workflow owners are off");
    }
    return this.relayKey;
  }

  /**
   * A one-shot REQ: resolves with the events and whether the relay finished
   * (EOSE). Without an open connection it is incomplete at once.
   */
  query(filters, timeoutMs = QUERY_TIMEOUT_MS) {
    if (!this.ws || this.ws.readyState !== OPEN) return Promise.resolve({ events: [], complete: false });
    const id = `${PREFIX}-q-${++this.seq}`;
    return new Promise((resolve) => {
      const timer = setTimeout(() => this.finishQuery(id, false), timeoutMs);
      this.queries.set(id, { events: [], resolve, timer });
      this.send(["REQ", id, ...filters]);
    });
  }

  onQueryFrame(type, id, payload) {
    if (type === "EVENT") this.queries.get(id).events.push(payload);
    else if (type === "EOSE") this.finishQuery(id, true);
    else if (type === "CLOSED") this.finishQuery(id, false);
  }

  finishQuery(id, complete) {
    const q = this.queries.get(id);
    if (!q) return;
    this.queries.delete(id);
    clearTimeout(q.timer);
    this.send(["CLOSE", id]);
    q.resolve({ events: q.events, complete });
  }

  /**
   * Publishes an already signed event on the live connection (the status line
   * and presence, which must ride the connection that keeps the agent
   * online). Resolves true when the relay took it, false when it refused it,
   * did not answer in time, or there is no live connection.
   */
  async publishEvent(event, timeoutMs = QUERY_TIMEOUT_MS) {
    return (await this.publishWithReason(event, timeoutMs)).ok;
  }

  /** The same, as { ok, answered, reason }: `answered` is whether the relay itself said so. */
  publishWithReason(event, timeoutMs = QUERY_TIMEOUT_MS) {
    if (!this.live || !this.ws || this.ws.readyState !== OPEN) return Promise.resolve({ ok: false, answered: false, reason: "not connected" });
    return new Promise((resolve) => {
      const timer = setTimeout(() => this.finishPublish(event.id, false, "no answer in time", false), timeoutMs);
      this.published.set(event.id, { resolve, timer, kind: event.kind });
      this.send(["EVENT", event]);
    });
  }

  finishPublish(id, ok, reason, answered = true) {
    const p = this.published.get(id);
    if (!p) return;
    this.published.delete(id);
    clearTimeout(p.timer);
    if (!ok) this.log(`the relay did not take a kind ${p.kind} event: ${reason.slice(0, 200)}`);
    p.resolve({ ok, answered, reason });
  }

  requestRefresh() {
    clearTimeout(this.refreshTimer);
    const ws = this.ws;
    this.refreshTimer = setTimeout(() => this.refreshRooms(ws), REFRESH_DEBOUNCE_MS);
  }

  /** Re-reads the rooms; one refresh runs at a time, and a request during one runs after it. */
  refreshRooms(ws) {
    if (this.refreshing) {
      this.refreshAgain = true;
      return this.refreshing;
    }
    this.refreshing = this.readRooms(ws)
      .catch(() => this.log("could not read the rooms; keeping the current ones"))
      .finally(() => {
        this.refreshing = null;
        if (this.refreshAgain && ws === this.ws) {
          this.refreshAgain = false;
          this.refreshRooms(ws);
        }
      });
    return this.refreshing;
  }

  async readRooms(ws) {
    if (!this.allRooms && !this.dmAll) return;
    if (!(await this.ensureRelayKey()) || ws !== this.ws) return;
    // The memberships: every room with *; with a list and trusted DMs, they
    // name the one-to-one DMs with a trusted person, heard beside the list.
    const roster = await this.query([{ kinds: [KIND_GROUP_MEMBERS], "#p": [this.ownPubkey], limit: ROOM_QUERY_LIMIT }]);
    if (ws !== this.ws) return;
    if (!roster.complete) {
      this.log("could not read room memberships; keeping the current rooms");
      return;
    }
    const member = [...memberships(roster.events, this.relayKey, this.ownPubkey)];
    const ids = this.allRooms ? member : [...new Set([...this.listed, ...member])];
    let info = new Map();
    if (ids.length) {
      const meta = await this.query([{ kinds: [KIND_GROUP_METADATA], "#d": ids, limit: ROOM_QUERY_LIMIT }]);
      if (ws !== this.ws) return;
      if (!meta.complete) {
        this.log("could not read channel details; keeping the current rooms");
        return;
      }
      info = channelInfo(meta.events, this.relayKey);
    }
    // With a list: the listed rooms, and the one-to-one DMs with a trusted
    // person (BUZZ_DM_MESSAGES=all), so the operator is heard whatever the list.
    const candidates = this.allRooms ? roomsFor(ids, info) : [...new Set([...this.listed, ...roomsFor(member, info)])];
    const partners = new Map(
      this.dmAll ? [...directPartners(candidates, info, this.ownPubkey)].filter(([, who]) => this.trusted.has(who)) : [],
    );
    const rooms = this.allRooms ? candidates : [...new Set([...this.listed, ...partners.keys()])].sort();
    const before = this.channels;
    const changed = !sameList(rooms, before) || !sameList([...partners.keys()].sort(), [...this.partners.keys()].sort());
    this.info = info;
    this.roomsRead = true; // the rooms' metadata is the relay's own, read at least once (the sender allowlist's owner DM, src/allowlist.mjs)
    this.partners = partners;
    this.channels = rooms;
    if (!changed) return;
    const added = rooms.filter((id) => !before.includes(id));
    const removed = before.filter((id) => !rooms.includes(id));
    this.log(
      `rooms: ${rooms.length}, of which ${partners.size} one-to-one DM(s) with a trusted person` +
        (added.length ? `; joined ${added.join(", ")}` : "") +
        (removed.length ? `; left ${removed.join(", ")}` : ""),
    );
    // During begin() the subscription follows the refresh; after it, a
    // change of rooms renews the subscription under a fresh id.
    if (this.live && ws === this.ws) {
      this.subscribe();
      if (this.allRooms) this.subscribeRooms();
    }
  }

  subscribe() {
    if (this.subId) this.send(["CLOSE", this.subId]);
    this.subId = null;
    this.inCatchup = false;
    this.buffer = [];
    if (this.channels.length === 0) {
      this.log("not in any channel yet; waiting for one");
      this.synced = true; // nothing to catch up on
      return;
    }
    // Nothing from before the end of a hosted agent's pause, whatever the cursor says.
    const since = Math.max(this.state.since(this.catchupMaxAge), this.silentBefore());
    const base = { kinds: [KIND_MESSAGE], since, limit: CATCHUP_LIMIT };
    const filters = [{ ...base, "#h": this.channels, "#p": [this.watchPubkey] }];
    const dms = [...this.partners.keys()];
    if (dms.length) filters.push({ ...base, "#h": dms });
    // Canvas changes: a canvas names nobody in its tags, so every revision in the rooms is read and judged here.
    if (this.canvasChanges !== "off") filters.push({ ...base, kinds: [KIND_CANVAS], "#h": this.channels });
    // Notes are community-wide: with "mentions", only those that tag the watched identity.
    if (this.noteChanges === "all") filters.push({ ...base, kinds: [KIND_NOTE] });
    else if (this.noteChanges === "mentions") filters.push({ ...base, kinds: [KIND_NOTE], "#p": [this.watchPubkey] });
    this.subId = `${PREFIX}-sub-${++this.seq}`;
    this.inCatchup = true;
    this.send(["REQ", this.subId, ...filters]);
    this.log(
      `subscribed to ${this.channels.length} channel(s)` +
        (dms.length ? ` (all messages in ${dms.length} DM(s) with trusted people)` : "") +
        ` from ${new Date(since * 1000).toISOString()}`,
    );
  }

  /** Live notice from the relay when the agent is added to or removed from a channel. */
  subscribeRooms() {
    if (this.roomsSubId) this.send(["CLOSE", this.roomsSubId]);
    const since = Math.floor(Date.now() / 1000);
    this.roomsSubId = `${PREFIX}-rooms-${++this.seq}`;
    this.send(["REQ", this.roomsSubId, { kinds: [KIND_MEMBER_ADDED, KIND_MEMBER_REMOVED], "#p": [this.ownPubkey], since }]);
  }

  onEvent(event) {
    if (!event || typeof event !== "object" || typeof event.id !== "string" || typeof event.created_at !== "number") {
      this.log("skipped a malformed event from the relay");
      return;
    }
    if (this.inCatchup) this.buffer.push(event);
    else this.enqueue([event], false);
  }

  onEose() {
    if (!this.inCatchup) return;
    this.inCatchup = false;
    const batch = this.buffer;
    this.buffer = [];
    // The limit applies to each filter separately.
    const mentions = batch.filter((e) => tagValues(e, "p").includes(this.watchPubkey)).length;
    const direct = batch.filter((e) => tagValues(e, "h").some((h) => this.partners.has(h))).length;
    if (mentions >= CATCHUP_LIMIT || direct >= CATCHUP_LIMIT) {
      this.log(`catch-up returned the maximum of ${CATCHUP_LIMIT} messages; older missed messages are skipped`);
    }
    batch.sort(byTime);
    const changes = batch.filter((e) => e?.kind === KIND_CANVAS || e?.kind === KIND_NOTE).length;
    if (changes >= CATCHUP_LIMIT) this.log(`catch-up returned the maximum of ${CATCHUP_LIMIT} canvas or note changes; older ones are skipped`);
    const kept = latestRevisions(batch);
    if (kept.length < batch.length) this.log(`catch-up: ${batch.length - kept.length} older revision(s) of a canvas or note left out; the newest is delivered`);
    this.log(`caught up: ${batch.length} stored message(s) in the window`);
    this.synced = true;
    this.attempt = 0; // a full sync means the connection is healthy
    this.enqueue(kept, true);
  }

  /**
   * A one-shot read for a delivery's details: its events, or [] when the
   * relay did not finish in time (the details then go without them).
   */
  async readSome(filters, what) {
    const result = await this.query(filters, THREAD_QUERY_TIMEOUT_MS);
    if (!result.complete) this.log(`${what} unavailable; delivering without them`);
    return result.complete ? result.events : [];
  }

  /**
   * Display names for `keys` (src/extras.mjs, profileNames), from their kind 0
   * profiles: read from the relay once per NAMES_TTL_MS, at most NAMES_MAX at
   * a time. Map(key -> name) of those that have one.
   */
  async namesFor(keys) {
    const wanted = [...new Set(keys)].filter((k) => typeof k === "string" && HEX64.test(k)).slice(0, NAMES_MAX);
    const fresh = (k) => {
      const n = this.names.get(k);
      return n !== undefined && Date.now() - n.at < NAMES_TTL_MS;
    };
    const missing = wanted.filter((k) => !fresh(k));
    if (missing.length) {
      const found = profileNames(await this.readSome([{ kinds: [KIND_PROFILE], authors: missing, limit: missing.length * 2 }], "display names"));
      for (const k of missing) {
        this.names.delete(k);
        this.names.set(k, { name: found.get(k) ?? "", at: Date.now() });
      }
      while (this.names.size > NAMES_CACHE_MAX) this.names.delete(this.names.keys().next().value);
    }
    return new Map(wanted.map((k) => [k, this.names.get(k)?.name]).filter(([, n]) => n));
  }

  /**
   * A channel's name: from the room details read with the rooms, else from
   * its relay-signed metadata (kind 39000), read once per NAMES_TTL_MS. ""
   * when unknown, or when the relay's key is not known (an unsigned name is
   * not taken).
   */
  async channelName(channel) {
    return (await this.channelDetails(channel)).name;
  }

  /** A channel's `name`, as channelName says, and whether it is a Solo chat (`solo`; false when unknown), from the same metadata. */
  async channelDetails(channel) {
    const known = this.info.get(channel);
    if (known?.name) return { name: known.name, solo: known.solo };
    const cached = this.channelNames.get(channel);
    if (cached && Date.now() - cached.at < NAMES_TTL_MS) return { name: cached.name, solo: known?.solo ?? cached.solo };
    if (!this.relayKey) return { name: "", solo: known?.solo ?? false };
    const meta = await this.readSome([{ kinds: [KIND_GROUP_METADATA], "#d": [channel], limit: 5 }], "the channel's name");
    const read = channelInfo(meta, this.relayKey).get(channel);
    const name = read?.name ?? "";
    const solo = read?.solo ?? known?.solo ?? false;
    this.channelNames.set(channel, { name, solo, at: Date.now() });
    while (this.channelNames.size > NAMES_CACHE_MAX) this.channelNames.delete(this.channelNames.keys().next().value);
    return { name, solo };
  }

  /**
   * The thread of a message about to be delivered, read from the relay: its
   * messages, the reactions, edits and deletions on them, and the levels
   * above the message that the first read did not hold (a deep subthread
   * whose middle is older than the page), read by id, a level at a time, up
   * to CONTEXT_MAX_ANCESTORS. Returns { events, full }; throws when the
   * messages themselves cannot be read.
   */
  async readThread(event, thread, channel) {
    const base = { kinds: [KIND_MESSAGE], "#h": [channel] };
    const result = await this.query(
      [
        { ...base, "#e": [thread], limit: THREAD_QUERY_LIMIT },
        { ...base, ids: [thread] },
      ],
      THREAD_QUERY_TIMEOUT_MS,
    );
    if (!result.complete) throw new Error("incomplete");
    const events = result.events.filter((e) => e && typeof e === "object");
    const full = events.filter((e) => e.id !== thread).length >= THREAD_QUERY_LIMIT;
    const byId = new Map(events.map((e) => [e.id, e]));
    byId.set(event.id, event);
    let id = parentOf(event);
    for (let level = 0; id !== undefined && id !== thread && level < CONTEXT_MAX_ANCESTORS; level++) {
      if (!byId.has(id)) {
        const more = await this.readSome([{ ...base, ids: [id] }], "a level of the subthread");
        const found = more.find((e) => e?.id === id);
        if (!found) break;
        events.push(found);
        byId.set(id, found);
      }
      id = threadRef(byId.get(id))?.parent;
    }
    return { events, full };
  }

  /**
   * Everything a delivery carries besides the message: its thread context
   * (see threadContext; undefined when the message is not in a thread), the
   * message's own reactions, latest edit and deletion (`overlay`), the
   * display names of its author and of those it mentions, the channel's
   * name, and its files, fetched when a media folder is set. Never throws:
   * when the thread cannot be read, the context is `{ thread, unavailable:
   * true }`; anything else that cannot be read is left out.
   */
  async readDetails(event, channel) {
    const thread = threadOf(event);
    let context;
    let events = [];
    let full = false;
    if (thread) {
      try {
        ({ events, full } = await this.readThread(event, thread, channel));
      } catch {
        this.log(`thread context for ${event.id} unavailable; delivering without it`);
        context = { thread, unavailable: true };
      }
    }
    const messages = [event, ...events.filter((e) => e?.kind === KIND_MESSAGE && typeof e.id === "string" && HEX64.test(e.id))];
    const ids = [...new Set(messages.map((e) => e.id))];
    // Scoped to the channel, as Buzz serves channel content only to a read that names it.
    const overlays = await this.readSome([{ kinds: OVERLAY_KINDS, "#h": [channel], "#e": ids, limit: OVERLAY_QUERY_LIMIT }], "reactions, edits and deletions");
    const all = [...events, ...overlays];
    const reacters = overlays.filter((e) => e?.kind === OVERLAY_KINDS[0] && HEX64.test(e?.pubkey ?? "")).map((e) => e.pubkey);
    const names = await this.namesFor([
      event.pubkey,
      ...mentionsOf(event),
      ...messages.flatMap((e) => (HEX64.test(e.pubkey ?? "") ? [e.pubkey, ...mentionsOf(e)] : [])),
      ...reacters,
    ]);
    let overlay;
    if (thread && !context) {
      await this.ownerAgents.learn(messages.map((e) => this.senderOf(e).key).filter((key) => !this.allows(key)));
      context = {
        thread,
        ...threadContext(all, {
          thread,
          channel,
          delivered: event,
          agents: [this.watchPubkey, this.ownPubkey],
          watchPubkey: this.watchPubkey,
          relayKey: this.relayKey,
          allows: this.allows,
          isOwnersAgent: (key) => this.ownerAgents.known(key) === "yes",
          full,
          names,
          seen: this.state.seenIn?.(thread),
        }),
      };
      overlay = context.overlay;
    } else {
      overlay = overlaysFor([event], overlays, { channel }).get(event.id);
    }
    const { name: channelName, solo } = await this.channelDetails(channel);
    // A message its author deleted is not delivered: nobody waits for its files, and no dots show for it.
    const files = overlay?.deleted ? { files: [], more: 0 } : await this.filesOf(event, channel);
    return { context, overlay, names, channelName, solo, files };
  }

  /**
   * The files of a delivered message (src/extras.mjs, attachmentsOf), each
   * with the local `path` it was fetched to, or a `note` that says why it
   * was not (no media folder, too large, not the community's own...).
   *
   * They are fetched one after another, so that on a slow line the first ones
   * come whole, and have MEDIA_TIMEOUT_MS together: the queue holds every
   * other message, of every room, until they are done. The cursor has not
   * moved yet, so a stop meanwhile loses nothing: the next start delivers the
   * message. onFetching is told before the first and after the last, whatever
   * becomes of the message then.
   */
  async filesOf(event, channel) {
    const { files, more } = attachmentsOf(event);
    if (!this.media || files.length === 0) {
      return { files: files.map((file) => ({ ...file, note: "not fetched: the channel has no media folder; fetch it with media_get" })), more };
    }
    const out = [];
    const signal = AbortSignal.timeout(MEDIA_TIMEOUT_MS);
    const fetched = this.onFetching({ channel, event: event.id, root: threadOf(event) });
    for (const file of files) {
      try {
        const got = await fetchMedia(file, { relayHttpUrl: this.httpUrl, signer: this.signer, authTag: this.authTag, dir: this.media.dir, maxBytes: this.media.maxBytes, signal, fetchImpl: this.fetch });
        out.push({ ...file, path: got.path, size: got.size, type: got.type || file.type });
      } catch (err) {
        out.push({ ...file, note: err instanceof MediaError ? err.message : "could not be fetched" });
      }
    }
    fetched();
    return { files: out, more };
  }

  /**
   * Delivers events one at a time, in order. The cursor moves only after a
   * delivery, or past an event that cannot be formatted, so one bad event can
   * never stop the channel or come back on every restart. Only a failure to
   * write to the session stops it.
   *
   * A mention the sender allowlist refuses is recorded apart (State.refuse:
   * bounded, per author too, and never moving the cursor), and never
   * delivered later: when the allowlist changes (a key service restarts its
   * channel for each change), the next catch-up would otherwise deliver every
   * mention it refused before, from whoever is allowed now. The allowlist is
   * asked last, after the signature, so the id recorded is the real event's:
   * a copy with a bad signature is refused before that and never recorded,
   * and so can never keep the real one out.
   */
  enqueue(events, catchUp) {
    this.queue = this.queue
      .then(async () => {
        for (const event of events) {
          const id = typeof event?.id === "string" && HEX64.test(event.id) ? event.id : "(malformed id)";
          if (this.state.has(id)) {
            this.log(`skipped ${id}: already delivered`);
            continue;
          }
          if (this.state.hasRefused(id)) {
            this.log(`skipped ${id}: refused before by the sender allowlist`);
            continue;
          }
          if (event?.kind === KIND_CANVAS || event?.kind === KIND_NOTE) {
            if (!(await this.deliverChange(event, id, catchUp))) return;
            continue;
          }
          const reason = rejectReason(event, {
            channels: this.channels,
            watchPubkey: this.watchPubkey,
            ownPubkey: this.ownPubkey,
            relayKey: this.relayKey,
            partners: this.partners,
            allows: () => true, // asked below, so that a refusal is recorded
          });
          if (reason) {
            this.log(`skipped ${id}: ${reason}`);
            continue;
          }
          const sender = this.senderOf(event);
          const ownSchedule = sender.owner !== undefined && sender.owner === this.ownPubkey;
          const standing = ownSchedule ? this.ownScheduleStanding() : await this.standingOf(sender.key);
          if (!standing.heard && standing.againMs > 0 && this.askLater(event, catchUp, standing.againMs)) {
            this.log(`holding ${id}: its sender is not on the list, which may be too old to know them`);
            continue;
          }
          this.waiting.delete(id);
          if (!standing.heard) {
            this.log(`skipped ${id}: ${standing.why ?? notAllowedReason(event, sender)}`);
            // Kept only when definite: a "no" while the allowlist file or the
            // sender's profile cannot be read is asked again by the next catch-up.
            if (standing.definite) this.rememberRefused(event);
            else this.log(`not keeping ${id} as refused: the allowlist file was not read cleanly, the sender's profile could not be read or the order service gave no newer list, so a catch-up asks again`);
            continue;
          }
          const channel = channelOf(event, this.channels);
          const details = await this.readDetails(event, channel);
          if (details.overlay?.deleted) {
            this.log(`skipped ${id}: its author deleted it`);
            this.remember(event);
            continue;
          }
          let notification;
          try {
            notification = this.format(event, {
              catchUp,
              channel,
              dm: this.info.get(channel)?.type === "dm",
              solo: details.solo,
              context: details.context,
              workflowOwner: sender.owner,
              ownersAgent: standing.ownersAgent,
              sharedAgent: standing.sharedAgent,
              ownSchedule,
              details,
            });
          } catch {
            this.log(`skipped ${id}: could not be formatted`);
            this.remember(event);
            continue;
          }
          if (!this.admit(notification.params.meta)) {
            this.log(`skipped ${id}: the note of who sent it could not be kept, so it is not given to the agent; a catch-up asks again`);
            continue;
          }
          try {
            // Beside the notification (never in it): whether the room is a
            // public channel, for the status line's root-id fallback.
            const room = this.info.get(channel);
            await this.deliver(notification, { public: room?.public === true && room.type !== "dm" });
          } catch (err) {
            this.onDeliveryError(err);
            return;
          }
          // What the agent has now seen in this thread (a top-level message is its own thread's root).
          this.state.saw?.(threadOf(event) ?? event.id, event);
          this.count(event, standing);
          this.remember(event);
          this.log(`delivered ${id}${catchUp ? " (catch-up)" : ""}`);
        }
      })
      .catch(() => this.log("unexpected error while delivering; continuing"));
  }

  /**
   * Delivers one canvas or note change (see changeRejectReason), with its
   * author's and channel's names. False when the session can no longer be
   * written to, which stops the queue.
   */
  async deliverChange(event, id, catchUp) {
    const canvas = event.kind === KIND_CANVAS;
    const reason = changeRejectReason(event, {
      channels: this.channels,
      watchPubkey: this.watchPubkey,
      watchNpub: this.watchNpub,
      ownPubkey: this.ownPubkey,
      mode: canvas ? this.canvasChanges : this.noteChanges,
      allows: () => true, // asked below: the owner's agents take a read
    });
    if (reason) {
      this.log(`skipped ${id}: ${reason}`);
      return true;
    }
    const standing = await this.standingOf(event.pubkey);
    if (!standing.heard) {
      this.log(`skipped ${id}: ${standing.why ?? `not on the sender allowlist (author ${event.pubkey})`}`);
      return true;
    }
    const channel = canvas ? channelOf(event, this.channels) : undefined;
    const names = await this.namesFor([event.pubkey]);
    let notification;
    try {
      notification = this.format(event, {
        catchUp,
        channel,
        change: canvas ? "canvas" : "note",
        ownersAgent: standing.ownersAgent,
              sharedAgent: standing.sharedAgent,
        details: { names, channelName: channel ? await this.channelName(channel) : "" },
      });
    } catch {
      this.log(`skipped ${id}: could not be formatted`);
      this.remember(event);
      return true;
    }
    if (!this.admit(notification.params.meta)) {
      this.log(`skipped ${id}: the note of who sent it could not be kept`);
      return true;
    }
    try {
      await this.deliver(notification, { public: false });
    } catch (err) {
      this.onDeliveryError(err);
      return false;
    }
    if (standing.ownersAgent) this.state.tookFromOwnerAgent();
    this.remember(event);
    this.log(`delivered ${id} (a ${canvas ? "canvas" : "note"} change${catchUp ? ", catch-up" : ""})`);
    return true;
  }

  /**
   * Whether a sender is heard: on the sender allowlist, or, on a hosted
   * agent, another agent of its owner's (src/owner-agents.mjs) within the
   * limit on them. `ownersAgent` says it was let in as one. A refusal says
   * whether it is `definite`, and `why` when it is not the allowlist's.
   */
  async standingOf(key) {
    if (this.allows(key)) {
      // The owner may have shut them out a moment ago: a list of ten seconds is asked for, and the last known one holds while there is none.
      const always = !this.refreshList || key === this.hostedOwner || this.trusted.has(key);
      if (!always) await this.refreshList(STILL_MS);
      if (always || this.allows(key)) return { heard: true, ownersAgent: false };
    }
    let settled = this.allowsSettled(); // of the "no" just given, before anything else asks
    const is = await this.ownerAgents.ask(key);
    if (is !== "yes") {
      // The owner may have let them in a moment ago. Only a word of the order service that is newer than the message is the last one.
      let againMs = 0;
      if (this.refreshList) {
        const got = await this.refreshList(NEW_MS);
        if (this.allows(key)) return { heard: true, ownersAgent: false };
        settled = this.allowsSettled() && got.fresh;
        againMs = got.againMs;
      }
      return { heard: false, definite: settled && is === "no", againMs };
    }
    if (this.state.fromOwnerAgents(OWNER_AGENTS_WINDOW_S) >= OWNER_AGENTS_MAX) {
      return { heard: false, definite: true, why: `the owner's other agents sent ${OWNER_AGENTS_MAX} messages with no word from the owner; not heard until the owner writes, or a day passes` };
    }
    return { heard: true, ownersAgent: true, sharedAgent: this.ownerAgents.shared(key) };
  }

  /** Holds a message whose sender the list may be too old to know, and asks once more in `ms`: false when it has been asked enough, or too many wait. */
  askLater(event, catchUp, ms) {
    const tries = this.waiting.get(event.id)?.tries ?? 0;
    if (tries >= WAITING_TRIES || (tries === 0 && this.waiting.size >= WAITING_MAX)) return false;
    this.waiting.set(event.id, { event, catchUp, tries: tries + 1 });
    if (this.askAgain === null) {
      this.askAgain = setTimeout(() => {
        this.askAgain = null;
        if (this.stopped) return;
        for (const w of [...this.waiting.values()].sort((a, b) => a.event.created_at - b.event.created_at)) this.enqueue([w.event], w.catchUp);
      }, ms);
      this.askAgain.unref?.();
    }
    return true;
  }

  /** Whether one more message of the agent's own schedules is taken: within OWN_SCHEDULE_HOUR and OWN_SCHEDULE_DAY, so that one that answers itself comes to an end. */
  ownScheduleStanding() {
    if (this.state.fromOwnSchedules(60 * 60) >= OWN_SCHEDULE_HOUR || this.state.fromOwnSchedules(24 * 60 * 60) >= OWN_SCHEDULE_DAY) {
      return { heard: false, definite: true, why: `the agent's own schedules sent more than ${OWN_SCHEDULE_HOUR} messages in an hour or ${OWN_SCHEDULE_DAY} in a day; not heard until that has passed` };
    }
    return { heard: true, ownersAgent: false, ownSchedule: true };
  }

  /** Counts a delivered message towards the limit on the owner's other agents, or on the agent's own schedules; one the owner wrote themself (never a workflow's) starts the first again. */
  count(event, { ownersAgent, ownSchedule = false }) {
    if (ownSchedule) this.state.tookFromOwnSchedule();
    else if (ownersAgent) this.state.tookFromOwnerAgent();
    else if (this.hostedOwner !== undefined && event.pubkey === this.hostedOwner) this.state.ownerWrote();
  }

  remember(event) {
    try {
      this.state.record(event);
    } catch {
      this.log("could not save the cursor (BUZZ_STATE_DIR); continuing");
    }
  }

  /** Whose standing the allowlist judges `event` by (see senderOf), as this listener knows the relay's key. */
  senderOf(event) {
    return senderOf(event, { relayKey: this.relayKey, watchPubkey: this.watchPubkey });
  }

  rememberRefused(event) {
    // Without the relay's key, a workflow's message was judged by its author,
    // the relay, which says nothing about its owner: that "no" is not definite.
    if (!this.relayKey && tagsNamed(event, "buzz:workflow-owner").length > 0) {
      this.log(`not keeping ${event.id} as refused: the relay's key is not known yet, so a catch-up asks again`);
      this.heldBack = true;
      return;
    }
    try {
      this.state.refuse(event, this.senderOf(event).key);
    } catch {
      this.log("could not save the refused ids (BUZZ_STATE_DIR); continuing");
    }
  }

  beat(ws) {
    if (ws !== this.ws) return;
    // Once open, a connection that is no longer open is on its way out; Node's
    // WebSocket can stay CLOSING with no `close` event when the peer never
    // closes the TCP connection after a close frame.
    if (ws.readyState !== OPEN) {
      this.lost("the connection is no longer open");
      return;
    }
    if (this.awaitingProbe) {
      this.lost("relay stopped answering");
      return;
    }
    if (this.live && !this.allRooms && !this.dmAll) this.learnRelayKey(true);
    this.awaitingProbe = true;
    this.send(["REQ", PROBE, { ids: [NO_SUCH_EVENT], kinds: [KIND_MESSAGE], limit: 1 }]);
  }

  clearConnectionTimers() {
    clearTimeout(this.connectTimer);
    clearTimeout(this.liveTimer);
    clearTimeout(this.authTimer);
    clearInterval(this.heartbeat);
    clearInterval(this.roomsTimer);
    clearTimeout(this.refreshTimer);
    for (const id of [...this.queries.keys()]) this.finishQuery(id, false);
    for (const [id, p] of [...this.published]) {
      this.published.delete(id);
      clearTimeout(p.timer);
      p.resolve({ ok: false, answered: false, reason: "the connection was lost" });
    }
  }

  /** Stops listening to the current socket, without waiting for a close handshake. */
  abandonSocket() {
    const ws = this.ws;
    this.clearConnectionTimers();
    this.ws = null;
    this.login = null;
    if (!ws) return;
    this.onLost();
    ws.onopen = ws.onmessage = ws.onerror = ws.onclose = null;
    try {
      ws.close();
    } catch {
      // already gone
    }
  }

  /**
   * One pending reconnect at most: a later call replaces an earlier one. The
   * delay doubles from backoffMs up to backoffMaxMs (never more than
   * BACKOFF_CEILING_MS), with ±20% jitter, and
   * starts over after a connection completes its catch-up.
   */
  scheduleReconnect() {
    if (this.stopped) return;
    clearTimeout(this.reconnectTimer);
    const base = Math.min(this.backoffMaxMs, this.backoffMs * 2 ** this.attempt);
    const delay = Math.round(base * (0.8 + 0.4 * this.random()));
    this.attempt = Math.min(this.attempt + 1, 30);
    this.log(`reconnecting in ${delay} ms (attempt ${this.attempt})`);
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.connect();
    }, delay);
  }
}
