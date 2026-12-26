// The words that ask the agent to tell its owner something, from the file owner-words beside this one (its one copy; the memory-size tool reads it too).
import { readFileSync } from "node:fs";

const LINES = Object.fromEntries(
  readFileSync(new URL("owner-words", import.meta.url), "utf8")
    .split("\n")
    .filter((l) => /^[a-z]+=/.test(l))
    .map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1)]),
);

/**
 * What a note says for the owner whose public key is `key` (64 hex characters; anything else is no owner): `who` names them with their key and how to open the DM,
 * `tell(verb, rest)` is the sentence that asks the agent to tell (or ask) them `rest`, once and in that DM alone. With no owner `who` is null and `tell` says that
 * there is nobody to tell and asks for no message, whatever `rest` is.
 */
export function ownerWords(key) {
  if (typeof key !== "string" || !/^[0-9a-f]{64}$/i.test(key)) return { who: null, tell: () => LINES.nobody };
  const who = LINES.who.replaceAll("{key}", key.toLowerCase());
  return { who, tell: (verb, rest) => LINES.tell.replaceAll("{verb}", verb).replaceAll("{who}", () => who) + rest };
}
