// Guard 8: where the owner's own private key is kept, written down in a message, a note or a file.
//
// It reads a sentence that names such a key as the owner's and says a place for it. The agent's own key, a server's or an app's is not the
// owner's and passes, and so does a sentence that says the key is NOT kept somewhere. It knows English, and catches forgetting, not evasion.

import { PASS, refuse } from "./types.mjs";

const PERSONAL = "(?:nsec|(?:seed|recovery) phrase|master password)";
const KEY = `(?:(?:own|main|personal|nostr|buzz|ssh|gpg|pgp|signing|wallet|crypto|bitcoin) ){0,3}(?:(?:private|secret) key|${PERSONAL})`;
// A capitalised name counts for the kinds of key only a person has ("Robin's seed phrase", "Robin's own private key"), never for a bare
// "private key", which an app has too.
const NAMED = `(?!(?:App|Agent|Bot|Server|Service|Relay|Test)['’]s)\\p{Lu}[\\p{L}-]+['’]s (?:(?:own|main|personal|nostr|buzz|wallet) ){0,3}(?:${PERSONAL}|(?<=(?:own|main|personal|nostr|buzz|wallet) )(?:private|secret) key)`;
const PLACE = "(?:in|at|on|under|inside|behind)\\s+\\S";
const KEPT = "(?:kept|stored|saved|held|hidden|lives?|sits?|located|backed up|written down|to be found)";

const patterns = (whose) => {
  const key = `(?:\\b${whose}\\s+${KEY}|(?<![\\p{L}])${NAMED})(?![\\p{L}\\p{N}])`;
  return [
    // "the owner's private key is kept in the blue safe", "... is in the safe", "...: ~/keys/me"
    new RegExp(`${key}(?<said>[^.!?\\n]{0,60}?)(?:\\b${KEPT}\\s+(?:[\\p{L}]+ly\\s+)?|\\b(?:is|are)\\s+)${PLACE}`, "giu"),
    new RegExp(`${key}(?<said>\\s*(?:\\([^)\\n]{0,40}\\))?)\\s*(?::|=|→|->)\\s*[\`"']?(?:~?/|\\.{0,2}/|op:|(?:in|at|on|under|inside|behind)\\s)`, "giu"),
    // "...: the paper in the blue tin", and a note that names the key and has a line for its place
    new RegExp(`${key}(?<said>[^.!?:\\n]{0,30}):\\s*[^.!?\\n]{1,40}?\\s${PLACE}`, "giu"),
    new RegExp(`${key}(?<said>)[^\\n]*\\n(?:[^\\n]*\\n){0,4}?[\\s*_>-]*(?:location|place|where(?: it is)?|kept|stored)\\b[^:\\n]{0,20}:[*_\\s]*\\S`, "giu"),
    // "keep the owner's private key in the safe"
    new RegExp(`(?<said>(?:[\\p{L}'’]+\\s+){0,3})\\b(?:keep|keeps|kept|store|stores|stored|put|puts|save|saved|hid|hide|moved?|found)\\s+${key}\\s+(?:\\p{L}+ly\\s+)?${PLACE}`, "giu"),
  ];
};
const OWNERS = patterns("(?:the |my |our )?owner['’]s");
const YOURS = [...OWNERS, ...patterns("your")];
const NOT = /\b(?:not|never|no longer|nowhere)\b|n['’]t\b/i;

/** `yours` (true: the text is a message, so "your private key" is the owner's; false: a file, where it is any reader's). */
export function keyPlaceGuard(text, { yours = false } = {}) {
  if (typeof text !== "string") return PASS;
  const hit = (yours ? YOURS : OWNERS).some((re) => [...text.matchAll(re)].some((m) => !NOT.test(m.groups.said)));
  if (!hit) return PASS;
  return refuse("This writes down where the owner's own private key is kept.", "Leave the place out: say only that the owner keeps it.");
}
