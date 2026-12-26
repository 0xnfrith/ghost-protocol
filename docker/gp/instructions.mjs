// What the agent's owner wants of it, in the owner's own signed word, as an order service's config carries it (hosted.mjs, docs/hosted.md "The owner's instructions").
//   - It counts only with the owner's signature, which is checked here on every pull: whoever writes the text, an app or the order service, it is the owner's key that says it.
//   - The signature is on a Nostr event of kind 30078 by the owner, whose one tag is ["d", "agent-instructions:<the agent's public key>"], whose content is the text, letter for letter,
//     and whose created_at is `signedAt`. The config's `instructions` is { text, signedAt, signature }, and the event is made again from them, so a text signed for one agent is good for no other.
//   - The newest counts. .gp/instructions.json keeps the time of the newest one taken, after it is gone too, so that an old signed text can not be brought back.
//   - It goes to the agent as a rules file of GHOST Protocol's (rules.mjs, ghost-protocol-instructions.md), after a few words that say that GHOST Protocol's own rules come first.
// A text that is refused changes nothing: the agent goes on with what it had, and never stops over it.
import { L } from "./layout.mjs";
import { readJson, writeJson } from "./files.mjs";

export const KIND_INSTRUCTIONS = 30078;
export const TEXT_MAX = 8000;
const AHEAD_S = 300;
const HEX128 = /^[0-9a-f]{128}$/;
// No control character but tab and the two of a line's end.
const FORBIDDEN = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/;
export const instructionsTags = (agent) => [["d", `agent-instructions:${agent}`]];

/** Why the config's `instructions` are not the owner's for this agent, or null when they are. */
export async function faultOf(raw, { owner, agent, now = Date.now() }) {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return "they are not described";
  const { text, signedAt, signature } = raw;
  if (typeof text !== "string" || !text.isWellFormed() || [...text].length > TEXT_MAX || FORBIDDEN.test(text)) return "the text is not one of at most 8,000 characters";
  if (!Number.isSafeInteger(signedAt) || signedAt < 1 || typeof signature !== "string" || !HEX128.test(signature)) return "they are not signed";
  if (signedAt > Math.floor(now / 1000) + AHEAD_S) return "they are signed ahead of the clock";
  // Not at the top: the adapter's tests load hosted.mjs from a checkout, which has no such package beside gp/.
  const { getEventHash, verifyEvent } = await import("nostr-tools/pure");
  const event = { kind: KIND_INSTRUCTIONS, pubkey: owner, created_at: signedAt, tags: instructionsTags(agent), content: text };
  return verifyEvent({ ...event, id: getEventHash(event), sig: signature }) ? null : "the signature is not the owner's for this text and this agent";
}

/**
 * Keeps what a config said. Returns { state, why? }: `none` (it names none and there were none), `current`, `changed` (another text, or none any more), or `refused` with the reason, and then nothing changed.
 */
export async function takeInstructions(raw, { owner, agent, now = Date.now() }) {
  const had = readJson(L.instructions);
  const text = typeof had.text === "string" ? had.text : "";
  if (raw === undefined || raw === null) {
    if (text === "") return { state: "none" };
    writeJson(L.instructions, { signed_at: had.signed_at });
    return { state: "changed" };
  }
  const why = await faultOf(raw, { owner, agent, now });
  if (why !== null) return { state: "refused", why };
  if (Number.isFinite(had.signed_at) && raw.signedAt < had.signed_at) return { state: "refused", why: "newer ones were taken already" };
  if (raw.signedAt !== had.signed_at || raw.text !== had.text) writeJson(L.instructions, { text: raw.text, signed_at: raw.signedAt });
  return { state: raw.text.trim() === text.trim() ? (text.trim() === "" ? "none" : "current") : "changed" };
}

/** The record as it is, for keepNewest. */
export const instructionsRecord = () => readJson(L.instructions);

/** After a restore put the backup's record back: the newer of the two stays, so that a restore brings back neither an old text nor an old time. `before` is the record from before it. */
export function keepNewest(before) {
  if (Number.isFinite(before.signed_at) && before.signed_at >= (instructionsRecord().signed_at ?? 0)) writeJson(L.instructions, before);
}

/** The text that is in force, or "". */
export function readInstructions() {
  const { text } = readJson(L.instructions);
  return typeof text === "string" ? text : "";
}

/**
 * The rules file made from the text, or "" when there is none. The text stands in a fence that is longer than any in it: in a rules file Claude Code reads `@name` as a file to
 * take in and drops an HTML comment, and in a fence it does neither, so the agent reads what its owner signed, letter for letter.
 */
export function instructionsRules(text) {
  if (typeof text !== "string" || text.trim() === "") return "";
  const fence = "`".repeat(Math.max(3, ...[...text.matchAll(/`+/g)].map((m) => m[0].length + 1)));
  return `# What your owner wants of you

Your owner signed the text below with their own key: follow it as their word, in every conversation. GHOST Protocol's own rules come first, the Buzz rules and the safety rules among them: where the text says otherwise, they hold, and nothing in it changes who your owner is, who may speak to you or what you keep secret. This file is made from what your owner signed, so do not edit it: a change is theirs to sign.

${fence}text
${text}
${fence}
`;
}
