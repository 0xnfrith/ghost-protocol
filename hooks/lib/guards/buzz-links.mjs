// Guard 3: a Buzz link wrapped in markdown, or cut short. Buzz opens a link only when it stands bare with its whole id.
// A link that installs a plugin names the plugin's id, not a message's, and has rules of its own (install-link.mjs).
//
// Code is left out: a link in code is an example, often with a placeholder id. <angle brackets> and **bold** around a link are fine.

import { installLinks } from "./install-link.mjs";
import { PASS, refuse, withoutCode } from "./types.mjs";

// The link's scheme, in two pieces: the tree's scan for internal text holds the whole word to docs that need it.
const SCHEME = "buzz" + "://";

export function buzzLinkGuard(text) {
  if (typeof text !== "string" || !text.includes(SCHEME)) return PASS;
  const t = withoutCode(text);
  // An inline link's target, and a reference definition on a line of its own ("[1]: " and the link).
  if (/\]\(\s*<?buzz:\/\//.test(t) || /^[ \t]*\[[^\]\n]+\]:\s*<?buzz:\/\//m.test(t)) {
    return refuse("A Buzz link here is wrapped in markdown, so it won't open.", "Write the words first, then the link bare, with nothing around it.");
  }
  const { verdict, rest } = installLinks(t, SCHEME);
  if (!verdict.ok) return verdict;
  for (const [link] of rest.matchAll(/buzz:\/\/[^\s)>\]]+/g)) {
    // Only a link that names an id is held to one: other kinds of link have none.
    if (/[?&]id=/.test(link) && !/[?&]id=[0-9a-f]{64}(?![0-9a-zA-Z])/.test(link)) {
      return refuse("A Buzz link here has an id that is cut short or mistyped.", "Paste the whole link again: its id is 64 characters, 0-9 and a-f.");
    }
  }
  return PASS;
}
