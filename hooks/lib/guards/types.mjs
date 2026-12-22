// What every guard returns, and the text helpers they share. A guard is a pure function: input in, verdict out, no I/O.

/** A verdict: { ok: true }, or { ok: false, reason }. */
export const PASS = Object.freeze({ ok: true });

/** `wrong` says what is wrong; `instead` says, in one sentence, what to do. Never put the matched text of a secret in either. */
export const refuse = (wrong, instead) => ({ ok: false, reason: `${wrong} ${instead}` });

export const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\/-]/g, "\\$&");

/** Blanks fenced code. A fence that never closes runs to the end, as chat clients show it. */
export const withoutFences = (t) => t.replace(/`{3}[\s\S]*?(?:`{3}|$)/g, " ");

/** Blanks fenced and inline code. */
export const withoutCode = (t) => withoutFences(t).replace(/`[^`\n]*`/g, " ");

/** Blanks quote lines ("> ..."): someone else's words, which the agent can't rewrite. */
export const withoutQuotes = (t) => t.replace(/^[ \t]*>.*$/gm, " ");
