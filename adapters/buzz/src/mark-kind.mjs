// The answer mark's kind, type and exact shape (src/marks.mjs makes it), apart from it: the key process signs by them, and loads nothing else for it.
export const KIND_ANSWER_MARK = 45010;
export const MARK_TYPE = "ghost-protocol.answer";
export const MARK_OUTCOMES = ["answered", "none", "failed"];
const HEX64 = /^[0-9a-f]{64}$/;
const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const FIXED = { ar: (v) => v === "1", d: (v) => UUID.test(v), h: (v) => UUID.test(v), type: (v) => v === MARK_TYPE, title: (v) => v === "Answer", op: (v) => v === "create", outcome: (v) => MARK_OUTCOMES.includes(v) };

/** Whether an event of this kind is exactly an answer mark: each tag once, no other tag, no content. So nothing else of Buzz's artifacts, a change or a deletion of one included. */
export function isAnswerMark({ tags, content }) {
  const left = new Set([...Object.keys(FIXED), "request", "answer"]);
  for (const t of tags) {
    const e = t[0] === "e";
    const name = e ? t[3] : t[0];
    if (!left.delete(name)) return false;
    if (e ? t.length !== 4 || !HEX64.test(t[1]) || t[2] !== "" || !["request", "answer"].includes(name) : t.length !== 2 || !Object.hasOwn(FIXED, name) || !FIXED[name](t[1])) return false;
  }
  const answered = tags.some((t) => t[0] === "outcome" && t[1] === "answered");
  return content === "" && left.size === (answered ? 0 : 1) && (answered || left.has("answer"));
}
