// Guard 4: a tracker id sent without its plain name, so the reader has to look it up.
//
// With no prefixes set it passes everything. There is no "any capitals and a number" default on purpose: that also matches UTF-8,
// SHA-256 and ISO-8601.

import { PASS, escapeRe, refuse, withoutFences, withoutQuotes } from "./types.mjs";

// Options: prefixes (the owner's id prefixes, without the dash: ["ABC", "OPS"]; none switches the guard off), everyMention (true, the
// default: every mention needs its name; false: one named mention covers the rest of the message).

/**
 * The ids in `text` that have no name. These count as named:
 *   ABC-12 (the invoice page)   ABC-12: the invoice page   ABC-12 — the invoice page   the invoice page (ABC-12)
 * Left out: fenced code, inline code holding more than the id, quote lines, and ids inside a path, a link or a branch name.
 */
export function bareIds(text, options = {}) {
  const prefixes = (options.prefixes ?? []).map((p) => p.trim().replace(/-$/, "")).filter(Boolean);
  if (!prefixes.length) return [];
  const id = `(?:${prefixes.map(escapeRe).join("|")})-\\d+`;
  const t = withoutQuotes(withoutFences(text))
    .replace(/`([^`\n]*)`/g, (_, code) => (new RegExp(`^${id}$`).test(code) ? code : " "))
    .replace(/\]\([^)\n]{0,2000}\)/g, "]") // a markdown link's target; its words stay
    .replace(/\b[a-z][a-z0-9+.-]{0,20}:\/\/\S+/gi, " ");

  // The bracketed spans that follow words: "the invoice page (ABC-12, ABC-13)". Not a commit scope, "fix(ABC-12)".
  const asides = [...t.matchAll(/(?<=[\p{L}\p{N}][^\p{L}\p{N}\n(]*[ \t])\([^()\n]*\)/gu)].map((m) => [m.index, m.index + m[0].length]);

  const bare = [];
  const named = new Set();
  for (const m of t.matchAll(new RegExp(`(?<![\\w/-])${id}(?![\\w/-]|\\.\\w)`, "g"))) {
    const at = m.index;
    const after = t.slice(at + m[0].length).split("\n")[0].replace(/^[\]*_]+/, "");
    const hasName = /^\s?\([^)]*\p{L}/u.test(after) || /^(?::|\s*[—–]|\s+-)\s*\S*\p{L}/u.test(after) || asides.some(([a, b]) => a < at && at < b);
    if (hasName) named.add(m[0]);
    else bare.push(m[0]);
  }
  const out = options.everyMention === false ? bare.filter((x) => !named.has(x)) : bare;
  return [...new Set(out)];
}

export function bareIdGuard(text, options = {}) {
  if (typeof text !== "string") return PASS;
  const ids = bareIds(text, options);
  if (!ids.length) return PASS;
  const shown = ids.slice(0, 5).join(", ") + (ids.length > 5 ? ` and ${ids.length - 5} more` : "");
  return refuse(`${shown} ${ids.length > 1 ? "have no plain names" : "has no plain name"} beside ${ids.length > 1 ? "them" : "it"}.`, `Put a few words after each id, like "${ids[0]} (the invoice page)".`);
}
