// Guard 1: a secret or a card number in an outgoing message.
//
// This guard refuses when it can't read its input. Code blocks are checked too: a fence hides nothing from the reader.
// It knows secrets by their shape, so a password with no shape passes. So does a private key written as plain hex: on Nostr it looks
// exactly like a public key or an event id.

import { PASS, refuse } from "./types.mjs";

// Options: extra [{ what, pattern }] (more shapes to refuse; `what` completes "This message holds ..."), references (also refuse
// password-manager references, where a secret lives; default true), cards (check for card numbers; default true).

const KEY = "an API key or token";
const SHAPES = [
  { what: KEY, pattern: /\bsk-ant-[\w-]{8,}/ },
  { what: KEY, pattern: /\bsk-(?:proj|svcacct|admin)-[\w-]{20,}/ },
  { what: KEY, pattern: /\bsk-[A-Za-z0-9]{20,}/ },
  { what: KEY, pattern: /\b(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{16,}/ },
  { what: KEY, pattern: /\bwhsec_[A-Za-z0-9+/=]{20,}/ },
  { what: KEY, pattern: /\bgh[opsur]_[A-Za-z0-9]{20,}/ },
  { what: KEY, pattern: /\bgithub_pat_\w{20,}/ },
  { what: KEY, pattern: /\bglpat-[\w-]{20,}/ },
  { what: KEY, pattern: /\bnpm_[A-Za-z0-9]{36}\b/ },
  { what: KEY, pattern: /\bxox[abeoprs]-[A-Za-z0-9-]{10,}/ },
  { what: KEY, pattern: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/ },
  { what: KEY, pattern: /\bAIza[\w-]{35}/ },
  { what: "a Nostr private key", pattern: /\bnsec1[02-9ac-hj-np-z]{20,}/ },
  { what: "a private key block", pattern: /-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY(?: BLOCK)?-----/ },
];
// A reference with a placeholder, such as <vault>, is documentation, so a part may not hold < > { } or $.
const REFERENCE = { what: "a password-manager reference", pattern: /\bop:\/\/[^\s/<>{}$`]+\/[^\s/<>{}$`]+\/[^\s<>{}$`]+/ };

/** A key made of x's in documentation: the longest run of letters and digits is one character repeated. */
const isPlaceholder = (hit) => {
  const body = (hit.match(/[A-Za-z0-9]+/g) ?? []).sort((a, b) => b.length - a.length)[0] ?? "";
  return body.length >= 8 && /^(.)\1*$/.test(body);
};

const holds = (text, pattern) => {
  const flags = [...new Set(pattern.flags.replace("y", "") + "g")].join("");
  return [...text.matchAll(new RegExp(pattern.source, flags))].some((m) => !isPlaceholder(m[0]));
};

function luhn(digits) {
  let sum = 0;
  for (let i = 0; i < digits.length; i++) {
    let d = Number(digits[digits.length - 1 - i]);
    if (i % 2 === 1) {
      d *= 2;
      if (d > 9) d -= 9;
    }
    sum += d;
  }
  return sum % 10 === 0;
}

const isCard = (s) => {
  const d = s.replace(/[ -]/g, "");
  const prefix = /^[3-6]/.test(d) || (d.length === 16 && Number(d.slice(0, 4)) >= 2221 && Number(d.slice(0, 4)) <= 2720);
  return d.length >= 13 && d.length <= 19 && prefix && luhn(d);
};

// The first reads a whole run of digits, however it is spaced. The other two find a card's own grouping inside a longer run, so an
// expiry date or a security code after the number does not hide it.
const CARD_RUNS = [
  /(?<![\w-])(?<!\d[.,])(?:\d[ -]?){12,18}\d(?![\w-])/g,
  /(?<![\w-])(?<!\d[.,])\d{4}([ -])\d{4}\1\d{4}\1\d{4}(?!\w)/g,
  /(?<![\w-])(?<!\d[.,])\d{4}([ -])\d{6}\1\d{4,5}(?!\w)/g,
];

/** True when the text holds a card number: the right length and first digits, and a valid check digit. Ids in web links are left out. */
export function hasCardNumber(text) {
  const t = text.replace(/\bhttps?:\/\/\S+/g, " ");
  return CARD_RUNS.some((re) => [...t.matchAll(re)].some((m) => isCard(m[0])));
}

export function secretGuard(text, options = {}) {
  if (text === undefined || text === null || text === "") return PASS;
  if (typeof text !== "string") return refuse("This message's text can't be read, so it can't be checked for secrets.", "Send it as plain text.");
  const shapes = [...SHAPES, ...(options.references === false ? [] : [REFERENCE]), ...(options.extra ?? [])];
  const found = [...new Set(shapes.filter((s) => holds(text, s.pattern)).map((s) => s.what))];
  if (options.cards !== false && hasCardNumber(text)) found.push("what looks like a card number");
  if (!found.length) return PASS;
  return refuse(`This message holds ${found.join(" and ")}.`, "Take it out and say in words what it is for and who can find it.");
}
