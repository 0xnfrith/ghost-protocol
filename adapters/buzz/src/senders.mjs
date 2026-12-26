// Whether a hosted agent takes messages from other people, by its owner's own word: the checks behind the `senders` tool (src/senders-tool.mjs), and the check the sender allowlist (src/allowlist.mjs) makes of
// the people an owner let in before the order service kept the list.
//
// The owner asks in plain words, in their direct message with the agent or in a room where they mention it. The agent then calls the tool with the id of that message (`said`). The agent's own word is never
// enough: the message is read from the agent's own relay, and checked here: it is signed, a chat message by the owner's key, addressed to this agent (it mentions the agent, or it is in the owner's one-to-one DM
// with it), at most SAID_LIFE_S old and not dated ahead of the clock, it names each person it changes (a `p` tag, or the key in its text) or the connector, and it asks for that action in its words (askedFor):
// so "don't listen to @Alice" is never the word for letting Alice in. The order service checks the signature, the age and the names again before it gives anybody anything.
//
// BEFORE THERE WAS A SWITCH an owner's add was an entry of the allowlist file (`source` "owner"), with the owner's whole signed message (`event`) beside the key, the ids of the messages used (`used`) and the
// removes (`removed`). Such an entry counts only while ownerEntry() says it holds, and only until the order service has taken those people over (docker/gp/others.mjs). Nothing writes them any more.
//
// What this is not: the agent holds its own key, so a model set on it could do much without this tool. It stops other people's requests and instructions planted in what the agent reads; it is not a wall against
// the agent itself (as src/owner-guard.mjs).
import { verifyEvent } from "nostr-tools/pure";
import { parsePublicKey } from "./config.mjs";

export const KIND_MESSAGE = 9;
export const SAID_LIFE_S = 15 * 60;
export const AHEAD_S = 300;
/** The most people an owner lets in, and the most connectors they open. */
export const MAX_PEOPLE = 7;
export const MAX_OPEN = 20;
export const ACTIONS = ["list", "on", "off", "add", "remove", "open", "close"];
const HEX64 = /^[0-9a-f]{64}$/;

const tagValues = (event, name) =>
  Array.isArray(event?.tags) ? event.tags.filter((t) => Array.isArray(t) && t[0] === name && typeof t[1] === "string").map((t) => t[1]) : [];

/**
 * Whether an event's signature and id check: never throws. A fresh copy of its fields is checked, never the object itself: nostr-tools
 * marks an object it has signed or verified as verified, and that mark goes with a copy made by spreading it, edits included.
 */
export function signed(event) {
  try {
    if (event === null || typeof event !== "object") return false;
    const { id, pubkey, created_at, kind, tags, content, sig } = event;
    return verifyEvent({ id, pubkey, created_at, kind, tags, content, sig }) === true;
  } catch {
    return false;
  }
}

/** The public keys a message names: its `p` tags, and each hex key or npub1 in its text. */
export function keysNamed(event) {
  const keys = new Set(tagValues(event, "p").filter((k) => HEX64.test(k)));
  const text = typeof event?.content === "string" ? event.content : "";
  for (const word of text.match(/npub1[02-9ac-hj-np-z]{58}|\b[0-9a-fA-F]{64}\b/g) ?? []) {
    try {
      keys.add(parsePublicKey(word, "key"));
    } catch {
      // not a key after all
    }
  }
  return keys;
}

/** Whether `event` is the owner's signed chat message that names `pubkey`: what keeps an owner's entry counted. */
export function proofHolds(event, owner, pubkey) {
  return Boolean(
    owner && HEX64.test(owner) && signed(event) && event.kind === KIND_MESSAGE && event.pubkey === owner && keysNamed(event).has(pubkey),
  );
}

/**
 * Whether an `owner` entry of the file counts on read (a hosted agent's allowlist): "yes", "no", or "pending" when it would count once the
 * owner's DM is known (the relay's room metadata not read yet). `self` is the agent's key, `ownerDms` the channels that are the owner's
 * one-to-one DM with the agent (undefined while unknown), `used` and `removed` the file's lists.
 */
export function ownerEntry({ key, event, owner, self, ownerDms, used = [], removed = [] }) {
  if (!proofHolds(event, owner, key)) return "no";
  if (!used.includes(useOf(event.id, "add", key))) return "no";
  const later = removed.some((r) => {
    const e = r?.event;
    if (!e || (r.pubkey !== key && r.pubkey !== "*")) return false;
    const clear = r.pubkey === "*";
    const ownerSigned = clear ? signed(e) && e.kind === KIND_MESSAGE && e.pubkey === owner : proofHolds(e, owner, key);
    return ownerSigned && used.includes(useOf(e.id, clear ? "clear" : "remove", clear ? undefined : key)) && Number.isInteger(e.created_at) && e.created_at >= event.created_at && e.id !== event.id;
  });
  if (later) return "no";
  if (tagValues(event, "p").includes(self)) return "yes";
  if (ownerDms === undefined) return "pending";
  return tagValues(event, "h").some((c) => ownerDms.has(c)) ? "yes" : "no";
}

/**
 * Why the owner's message `event` does not allow this change, or null when it does. `addressed` says whether it is meant for this agent
 * (src/channel.mjs reads that from the relay); `now` is in seconds. The key it names is checked by the caller, by action.
 */
export function saidRefusal(event, { owner, now, addressed }) {
  if (!event) return "not-found";
  if (!signed(event)) return "not-signed";
  if (event.kind !== KIND_MESSAGE || typeof event.content !== "string" || tagValues(event, "h").length === 0) return "not-a-message";
  if (event.pubkey !== owner) return "not-the-owner";
  if (!Number.isInteger(event.created_at) || event.created_at > now + AHEAD_S) return "dated-ahead";
  if (event.created_at < now - SAID_LIFE_S) return "too-old";
  if (!addressed) return "not-addressed";
  return null;
}

// The words that ask for each action: English, whole words, lower-cased. A word to stop never gives anything.
const STOP_WORDS = /\b(?:remove|stop|don'?t|do not|not|no longer|never|block|ignore|unlist|drop|revoke|mute|forget|isn'?t|aren'?t|can'?t|mustn'?t|shouldn'?t)\b/;
const LET_WORDS = /\b(?:add|(?:allow|let)(?!'|\s+(?:me|us)\b)|listen to|take messages|talk to you|trust|hear from)\b/;
const YES_WORDS = /\b(?:yes|yep|yeah|ok|okay|sure|agreed|go ahead|do it|(?:turn|switch|put)\b.{0,60}?\bon|enable|add|allow|let)\b/;
const OFF_WORDS = /\b(?:off|disable|clear|nobody|no one|only me|just me|me alone)\b/;
const ALL_WORDS = /\b(?:everyone|everybody|anyone|anybody|other people|others|them all|all of them)\b/;
const CLOSE_WORDS = /\b(?:close|shut|off|disable)\b/;
// Opening a connector is asked for them, and never by a question about what is in it ("can you look at my calendar?").
const OPEN_WORDS = /\b(?:open|share|(?:allow|let|give)(?!'|\s+(?:me|us)\b)|(?:may|can) (?:\w+ )?(?:use|read|see|access))\b/;
const FOR_THEM = /\b(?:them|they|their|him|her|he|she|others?|people|everyone|everybody|anyone|anybody)\b/;
const REFUSES = /\b(?:no|nope|nah|won'?t|wouldn'?t|rather|later|wait|hold on|maybe|perhaps|unsure)\b/;
const CONFIRMS = /\b(?:yes|yep|yeah|ok|okay|sure|agreed|go ahead|do it|turn(?: it| this)? on|switch(?: it| this)? on|enable)\b/;
// "Don't forget to greet her" asks for something; it takes nothing back. The words after it count as they stand: "don't forget: never add her" is still a no.
const REMINDER = /\b(?:don'?t(?: you)?|do not|never) forget\b/g;

/** Whether the owner's message asks for `action`, by its words (the header above). */
export function askedFor(event, action) {
  const text = String(event?.content ?? "").toLowerCase().replace(/[\u2018\u2019]/g, "'").replace(REMINDER, " ");
  const stops = STOP_WORDS.test(text);
  if (action === "add") return LET_WORDS.test(text) && !stops;
  if (action === "on") return YES_WORDS.test(text) && !stops;
  if (action === "open") return OPEN_WORDS.test(text) && !stops && (FOR_THEM.test(text) || keysNamed(event).size > 1);
  if (action === "remove") return stops;
  if (action === "close") return stops || CLOSE_WORDS.test(text);
  if (action === "off") return OFF_WORDS.test(text) || (stops && ALL_WORDS.test(text));
  return false;
}

/** Whether the message is a yes, and not one more wish: what the owner answers once they were told what the switch means. */
export const saysYes = (event) => {
  const text = String(event?.content ?? "").toLowerCase().replace(/[\u2018\u2019]/g, "'");
  return askedFor(event, "on") && CONFIRMS.test(text) && !REFUSES.test(text);
};

// Words of a connector's name that say nothing about which one it is.
const NO_NAME = new Set(["claude", "mcp", "google", "microsoft", "plugin", "server", "app", "the", "for", "com"]);

/** Whether the owner's message names a connector, by a word of its name ("claude_ai_Google_Calendar" is named by "calendar", "claude_ai_Gmail" by "mail"). */
export function namesConnector(event, connector) {
  const said = (String(event?.content ?? "").toLowerCase().match(/[a-z0-9]{3,}/g) ?? []).filter((w) => !NO_NAME.has(w));
  const words = connector.toLowerCase().split(/[^a-z0-9]+/).filter((w) => w.length >= 3 && !NO_NAME.has(w));
  return words.some((w) => said.some((x) => x === w || x === `${w}s` || (x.length >= 4 && w.includes(x)) || (w.length >= 4 && x.includes(w))));
}

/** The key the tool was given, as hex, or a refusal. */
export function keyArg(value, { owner, self }) {
  let key;
  try {
    key = parsePublicKey(String(value ?? ""), "people");
  } catch {
    return { refusal: "bad-key" };
  }
  if (key === owner) return { refusal: "owner-key" };
  if (key === self) return { refusal: "own-key" };
  return { key };
}

/** The key of one use of a message, as the entries from before the switch have it. */
export const useOf = (said, action, pubkey) => `${said}:${action}:${pubkey ?? "*"}`;
