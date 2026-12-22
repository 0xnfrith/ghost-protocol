// Guard 5: a message to someone other than the owner that isn't marked as from the agent.
//
// The text can't tell who will read it, so the caller says so. When the caller doesn't know, the message passes.

import { PASS, escapeRe, refuse } from "./types.mjs";

// Input: { text, toSomeoneElse (true: someone other than the owner reads it; undefined: not known, so it passes), ownersDecision (true: it
// passes on something the owner decided) }. Options: agentMarker (opens a message in the agent's own voice, default "[agent]"), ownerMarker
// (opens a message that passes on the owner's decision; say "from", never "for"; default "[agent, from the owner]").

export function onBehalfGuard(input, options = {}) {
  const { text, toSomeoneElse, ownersDecision } = input;
  if (toSomeoneElse !== true || typeof text !== "string" || !text.trim()) return PASS;
  const agent = options.agentMarker || "[agent]";
  const owner = options.ownerMarker || "[agent, from the owner]";
  // At the very start, in any case; bold or italics around it are fine.
  const opens = (marker) => new RegExp(`^[\\s*_]*${escapeRe(marker)}(?![\\p{L}\\p{N}])`, "iu").test(text);
  if (ownersDecision === true) {
    return opens(owner) ? PASS : refuse("This passes on the owner's decision to someone else and doesn't say so.", `Start the message with "${owner}".`);
  }
  if (opens(agent) || opens(owner)) return PASS;
  return refuse("This goes to someone else and doesn't say an agent wrote it.", `Start the message with "${agent}", or with "${owner}" when it passes on the owner's decision.`);
}
