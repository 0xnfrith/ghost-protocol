// gp notes: the notes for the agent, given as Claude Code's own additional context instead of keys typed into its terminal.
//   gp notes take [--hook]        the notes that are due: text, each marked given; with --hook the UserPromptSubmit JSON that adds them to the prompt being read, and nothing marked until `confirm` (the plugin's
//                                 notes hook, hooks/notes, runs it at each prompt, and only in the instance's own claude). Nothing due, nothing printed.
//   gp notes confirm              marks given the notes the last `take --hook` offered (the hook runs it once its output is printed, so a hook that fails or is cut short loses no note: it is offered again)
//   gp notes pending              exit 0 when a note is due, 1 when not
//   gp notes start-prompt <file>  when a note is due and the agent would start with no first prompt of any kind, writes the one that carries it to <file> and exits 0; else 1
// What is due is dueNotes' (watch.mjs): the update's confirm, the owner's onboarding, a brand to join, an entry of the owner's settings that is not in force, a newer release to ask about, in that order. A note arrives with a prompt: a start with a note due has its own first prompt (the entrypoint asks
// for it), and an idle agent is typed one fixed line, with no note in it, by `gp update watch` (watch.mjs nudge), which is that prompt.
import { readFileSync, rmSync } from "node:fs";
import { GpError } from "./out.mjs";
import { join } from "node:path";
import { GPDIR, L } from "./layout.mjs";
import { readJson, writeFileAtomic, writeJson } from "./files.mjs";
import { updaterSeen } from "./update.mjs";
import { HELPER_GRACE_MS, dueNotes } from "./watch.mjs";

/** At most this many notes in one prompt. */
export const MAX_NOTES = 4;

/** The first prompt of a start that has a note due and no other first prompt: it only says there is one, and the note itself comes with it as context. */
export const START_PROMPT = "[GHOST Protocol] You have just started, and a note for you is with this message.";

/** When the agent's start began (ms), from the state file the entrypoint writes ("running <ISO time>"), or null. */
function startedAt() {
  try {
    const [phase, at] = readFileSync(L.agentState, "utf8").trim().split(/\s+/);
    const ms = phase === "running" ? Date.parse(at) : NaN;
    return Number.isFinite(ms) ? ms : null;
  } catch {
    return null;
  }
}

/** The notes due: the update's ask waits out the start's first stretch while the update helper has not been seen, so that it says whether there is one. None is marked. */
function due(now) {
  const helper = updaterSeen(now);
  const began = startedAt();
  return dueNotes({ helper, holdAsk: !helper && began !== null && now - began < HELPER_GRACE_MS });
}

/** What `take --hook` offered and `confirm` marks: the keys of the notes in the prompt. */
const offeredPath = () => join(GPDIR, "notes-offered.json");

/** The notes due, up to `max`, each marked as given: their texts. */
export function take({ now = Date.now(), max = MAX_NOTES } = {}) {
  const notes = due(now).slice(0, max);
  for (const n of notes) n.mark();
  // The typed notes' own record, which nothing reads any more.
  if (notes.length) rmSync(join(GPDIR, "note-pending.json"), { force: true });
  return notes.map((n) => n.text);
}

/** The notes due, up to `max`, written down as offered and not marked: their texts. A note offered and never confirmed is offered again at the next prompt. */
export function offer({ now = Date.now(), max = MAX_NOTES } = {}) {
  const notes = due(now).slice(0, max);
  if (notes.length) writeJson(offeredPath(), { keys: notes.map((n) => n.key), at: new Date(now).toISOString() }, 0o600);
  else rmSync(offeredPath(), { force: true });
  return notes.map((n) => n.text);
}

/** Marks given the notes that were offered and are still due; returns how many. Nothing offered, nothing marked. */
export function confirm({ now = Date.now() } = {}) {
  const keys = new Set(Array.isArray(readJson(offeredPath()).keys) ? readJson(offeredPath()).keys : []);
  let n = 0;
  for (const note of due(now)) {
    if (!keys.has(note.key)) continue;
    note.mark();
    n++;
  }
  rmSync(offeredPath(), { force: true });
  if (n) rmSync(join(GPDIR, "note-pending.json"), { force: true });
  return n;
}

/** Whether a note is due. */
export const pending = ({ now = Date.now() } = {}) => due(now).length > 0;

/** The UserPromptSubmit output that adds the notes to the prompt, or "" when there are none. */
export function hookOutput(texts) {
  if (!texts.length) return "";
  return `${JSON.stringify({ hookSpecificOutput: { hookEventName: "UserPromptSubmit", additionalContext: texts.join("\n\n") } })}\n`;
}

export async function notes(argv, out) {
  const [sub, ...rest] = argv;
  const usage = () => new GpError("usage", "usage: gp notes take [--hook] | confirm | pending | start-prompt <file>", 2);
  if (sub === "take") {
    if (rest.length > 1 || (rest.length === 1 && rest[0] !== "--hook")) throw usage();
    if (rest.length) out.raw(hookOutput(offer()));
    else {
      const texts = take();
      if (texts.length) out.raw(`${texts.join("\n\n")}\n`);
    }
    return 0;
  }
  if (sub === "confirm") {
    if (rest.length) throw usage();
    confirm();
    return 0;
  }
  if (sub === "pending") {
    if (rest.length) throw usage();
    return pending() ? 0 : 1;
  }
  if (sub === "start-prompt") {
    if (rest.length !== 1 || !rest[0].startsWith("/")) throw usage();
    if (!pending()) return 1;
    writeFileAtomic(rest[0], `${START_PROMPT}\n`, 0o644);
    return 0;
  }
  throw usage();
}
