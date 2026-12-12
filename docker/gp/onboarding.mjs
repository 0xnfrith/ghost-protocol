// gp onboarding: what a hosted agent asks its owner once, right after its first Claude sign-in, before any work. The questions are the order service's (its config's `onboarding`, which the
// service's maker changes without a new machine); this keeps them, keeps the owner's answers where the agent can use them later, and says what is next, so that a restart in the middle goes on
// where it stopped. The agent does the asking, in its own words: a note (watch.mjs's nextNote, given with a prompt by notes.mjs) tells it to, once at each start until the onboarding is done.
//
//   gp onboarding status           GP_ONBOARDING=none|pending|done, and how many questions are answered
//   gp onboarding next [--json]    the next question (the intro too, before the first); when every one is answered, the closing text, and the onboarding is done
//   gp onboarding answer <id>      the owner's answer, on stdin, to that question
//
// The questions the config carries are `{ version, intro, questions: [{ id, text }], done }`: 1 to 20 questions, every text 1 to 2000 characters, an id of letters, digits, `_` and `-`. A config
// whose questions are not of that shape is taken as one with none, and never stops the agent from starting. An onboarding that was started goes on with the questions it began with, and a new
// version of them is taken for an onboarding that has not been started. The answers are also written as plain text in the agent's home (owner-answers.md), where its claude can read them.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { GpError } from "./out.mjs";
import { L } from "./layout.mjs";
import { readJson, writeFileAtomic, writeJson } from "./files.mjs";

export const ANSWERS_FILE = () => join(L.home, "owner-answers.md");
const ID = /^[A-Za-z0-9_-]{1,64}$/;
const BAD = /[\u0000-\u0009\u000b-\u001f\u007f]/;
const MAX_ANSWER = 4000;
const text = (v, max) => (typeof v === "string" && v.trim() !== "" && v.length <= max && v.isWellFormed() && !BAD.test(v) ? v.trim() : null);

/** The questions as the agent takes them, or null when `value` is not of the shape. Only the four fields are kept. */
export function onboardingFrom(value) {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  const version = text(value.version, 64);
  const intro = text(value.intro, 2000);
  const done = text(value.done, 2000);
  if (version === null || intro === null || done === null || !Array.isArray(value.questions) || value.questions.length < 1 || value.questions.length > 20) return null;
  const questions = [];
  for (const q of value.questions) {
    if (typeof q !== "object" || q === null || typeof q.id !== "string" || !ID.test(q.id)) return null;
    const t = text(q.text, 2000);
    if (t === null) return null;
    questions.push({ id: q.id, text: t });
  }
  if (new Set(questions.map((q) => q.id)).size !== questions.length) return null;
  return { version, intro, questions, done };
}

/** Keeps the config's questions for the next onboarding, when they are not the ones kept. */
export function keepQuestions(onboarding) {
  if (onboarding === null || onboarding === undefined) return;
  const have = readJson(L.onboarding, null);
  if (have && JSON.stringify(have) === JSON.stringify(onboarding)) return;
  writeJson(L.onboarding, onboarding, 0o600);
}

/** The state of the onboarding: begun from the kept questions at the first look, or null when there are none and none was begun. */
function state({ begin = true } = {}) {
  const st = readJson(L.onboardingState, null);
  if (st) return st;
  const kept = onboardingFrom(readJson(L.onboarding, null));
  if (!kept || !begin) return null;
  const fresh = { ...kept, answers: {}, begun_at: new Date().toISOString(), done_at: null, noted: null };
  writeJson(L.onboardingState, fresh, 0o600);
  return fresh;
}

const answered = (st) => st.questions.filter((q) => st.answers[q.id]).length;
const next = (st) => st.questions.find((q) => !st.answers[q.id]);

/** The answers as plain text, in the order the questions were asked. */
function writeAnswers(st) {
  const blocks = st.questions.filter((q) => st.answers[q.id]).map((q) => `## ${q.text.replace(/\n+/g, " ")}\n\n${st.answers[q.id].text}\n`);
  writeFileAtomic(ANSWERS_FILE(), `# What your owner said when they were onboarded\n\nYour owner's answers to the questions you asked them first, in the order asked. Use them; they are theirs.\n\n${blocks.join("\n")}`, 0o600);
}

/** The state's own summary, for `status`. */
export function summary() {
  const st = state({ begin: false });
  if (st) return { state: st.done_at ? "done" : "pending", answered: answered(st), total: st.questions.length, version: st.version };
  const kept = onboardingFrom(readJson(L.onboarding, null));
  return kept ? { state: "pending", answered: 0, total: kept.questions.length, version: kept.version } : { state: "none", answered: 0, total: 0, version: "" };
}

/**
 * The note that tells the agent to ask: once at each start of the agent until the onboarding is done, and only for a hosted agent with questions to ask. `since` is when this start began
 * (the agent-state file's own time), which is what makes the note come again after a restart; `mark` writes that the agent was told.
 */
export function onboardingNote({ since = "", hosted = existsSync(L.hosted) } = {}) {
  if (!hosted) return null;
  const st = state({ begin: false }) ?? (onboardingFrom(readJson(L.onboarding, null)) ? state() : null);
  if (!st || st.done_at) return null;
  const key = `onboarding ${st.version} ${since}`;
  if (st.noted === key) return null;
  const owner = readJson(L.config, {})?.owner;
  const who = /^[0-9a-f]{64}$/i.test(owner ?? "") ? `your owner (their Buzz key is ${owner.toLowerCase()}; open the DM with that key if there is none yet)` : "your owner";
  const done = answered(st);
  const where = done === 0 ? "You have not started: begin with" : `You have asked ${done} of ${st.questions.length} and they answered them: go on with`;
  return {
    key,
    text: `[GHOST Protocol] You are to onboard ${who}, once, before any other work. ${where} \`gp onboarding next\`, which gives the intro and the question. Ask one question at a time in that DM, in your own words and with its meaning, and wait for their answer. After each answer run \`gp onboarding answer <id>\` with their words on stdin, then \`gp onboarding next\` again. When it says done, say its closing text to them. \`gp onboarding status\` says where you are, and a restart does not lose the answers.`,
    mark: () => {
      const cur = readJson(L.onboardingState, null);
      if (cur) writeJson(L.onboardingState, { ...cur, noted: key }, 0o600);
    },
  };
}

export async function onboarding(argv, out, { stdin = () => readFileSync(0, "utf8") } = {}) {
  const [sub, ...rest] = argv;
  const usage = () => new GpError("usage", "usage: gp onboarding status | next [--json] | answer <id> (the answer on stdin)", 2);
  if (!["status", "next", "answer"].includes(sub)) throw usage();
  if (sub === "status") {
    if (rest.length) throw usage();
    out.header();
    const s = summary();
    out.kv("ONBOARDING", s.state);
    out.kv("ONBOARDING_ANSWERED", s.answered);
    out.kv("ONBOARDING_TOTAL", s.total);
    out.kv("ONBOARDING_VERSION", s.version);
    return 0;
  }
  if (sub === "next") {
    const json = rest.length === 1 && rest[0] === "--json";
    if (rest.length > (json ? 1 : 0) || (rest.length === 1 && !json)) throw usage();
    const st = state();
    if (!st) {
      if (json) out.raw(`${JSON.stringify({ state: "none" })}\n`);
      else (out.header(), out.kv("ONBOARDING", "none"));
      return 0;
    }
    const q = next(st);
    let body;
    if (q) {
      const n = answered(st);
      body = { state: "pending", index: n + 1, total: st.questions.length, id: q.id, text: q.text, ...(n === 0 ? { intro: st.intro } : {}) };
    } else {
      if (!st.done_at) writeJson(L.onboardingState, { ...st, done_at: new Date().toISOString() }, 0o600);
      writeAnswers({ ...st, done_at: true });
      body = { state: "done", closing: st.done, answers: ANSWERS_FILE() };
    }
    if (json) out.raw(`${JSON.stringify(body)}\n`);
    else {
      out.header();
      out.kv("ONBOARDING", body.state);
      for (const [k, v] of Object.entries(body)) if (k !== "state") out.kv(`ONBOARDING_${k.toUpperCase()}`, v);
    }
    return 0;
  }
  // answer
  if (rest.length !== 1 || !ID.test(rest[0])) throw usage();
  const st = state();
  if (!st) throw new GpError("no-onboarding", "there is no onboarding: this agent has no questions to ask");
  if (!st.questions.some((q) => q.id === rest[0])) throw new GpError("unknown-question", "that is not the id of one of the questions");
  const answer = String(stdin()).replace(/\r\n/g, "\n").trim();
  if (!answer) throw new GpError("empty-answer", "the answer is empty: give the owner's own words on stdin");
  if (answer.length > MAX_ANSWER) throw new GpError("answer-too-long", `the answer is longer than ${MAX_ANSWER} characters: give a shorter one`);
  const updated = { ...st, answers: { ...st.answers, [rest[0]]: { text: answer, at: new Date().toISOString() } } };
  writeJson(L.onboardingState, updated, 0o600);
  writeAnswers(updated);
  out.header();
  out.kv("ONBOARDING_ANSWERED", answered(updated));
  out.kv("ONBOARDING_REMAINING", updated.questions.length - answered(updated));
  return 0;
}
