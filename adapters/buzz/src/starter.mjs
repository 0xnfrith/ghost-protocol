// Who began the work a hosted agent is doing: its owner, or somebody else the owner lets talk to it. The hook others-guard (adapters/buzz/hooks) keeps it and asks it, so that what is the owner's alone (the
// connectors they signed in to, the agent's settings) stays shut in work that another person began.
//
// HOW IT IS KNOWN. Claude Code runs the UserPromptSubmit hook for each message that reaches the conversation, at the start of a turn and in the middle of one, with the id of the turn. A Buzz message begins
// with the channel's own tag, whose attributes the channel wrote (src/notify.mjs) and no text of a message can change. So:
//   - a turn is the owner's when every message that reached it is the owner's: theirs, one of their workflows', or one of their own other agents'
//   - a reminder the agent set itself (`own_schedule`) is the owner's when it comes: only their own work can set one (src/others-tools.mjs)
//   - it is not from the first message of anybody else on, and no later message of the owner's makes it so again: the next turn is
//   - another agent of the owner's counts as the owner, unless its profile says that it takes work from other people itself (`shared_agent`, src/owner-agents.mjs)
//   - what a turn leaves running (a helper, a command) is of whoever began that turn, and so is the turn that its result starts. Once somebody else has begun work in this session, a result that no turn of
//     the owner's is known to have left is not the owner's
//   - a helper of the owner's that has given its result is over: one that goes on after that is of whoever's turn it goes on in
//   - a prompt with no message in it (a result, a reminder, a line the machine types) is the owner's, unless work of somebody else's is still running or was cut off
// Whatever cannot be told is not the owner's.
//
// The record is one file beside the owner's guard, GP_GUARD_FILE's folder:
//   others-turn.json   {session, prompts, by, over, restarted?, own, theirs, left, unknown, cut, had, taken}: `own` and `theirs` are the tasks each side's turns left, `left` whether one of theirs still runs,
//                      `unknown` that a turn of theirs ended without saying what still runs, `cut` that a person stopped one (it has no end at all): what the next end lists as new may be theirs; `had` whether
//                      somebody else began anything since the session started
//   others-heard.json  {ids}: the messages of other people that the channel gave the session, so that one that reaches it in a form this code does not know still counts
//   others.json        {on, people, open, ...}: what the owner decided, as the order service has it (docker/gp/others.mjs)
//   others-told.json   {at, id, for}: when the owner was told what the switch means (src/senders-tool.mjs)
//   others-seen.json   {names}: the connectors the agent has called, which the owner is offered to open
//
// What this is not: the hook runs as the agent's own user, and a program the agent runs can reach what that user can. It stops what people ask for and what is planted in a message; it is no wall against the
// agent itself.
import { chmodSync, closeSync, fstatSync, openSync, readFileSync, readSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

const TAG = /<channel source="[^"]*buzz-channel"((?: [a-z_]+="[^"<>]*")*)>/g;
const ATTR = / ([a-z_]+)="([^"<>]*)"/g;
const HEX64 = /^[0-9a-f]{64}$/;
const NOTICE = /<task-id>([^<]{1,100})<\/task-id>/g;
/** What a result says of a task that has ended. What a watched command says meanwhile has none. */
const ENDED = /<status>[a-z_]+<\/status>/;
const KEPT = 200;
/** How long a message of somebody else's that the session was given, and that no prompt has shown yet, is waited for. */
const HEARD_MS = 10 * 60_000;
const TAIL_BYTES = 2 * 1024 * 1024;

export const filesOf = (guardFile) => {
  const dir = dirname(guardFile);
  return { turn: join(dir, "others-turn.json"), heard: join(dir, "others-heard.json"), state: join(dir, "others.json"), seen: join(dir, "others-seen.json"), told: join(dir, "others-told.json") };
};

/** The JSON object in `file`, or null for none that can be read. */
export function readObject(file) {
  try {
    const v = JSON.parse(readFileSync(file, "utf8"));
    return v && typeof v === "object" && !Array.isArray(v) ? v : null;
  } catch {
    return null;
  }
}

export function writeObject(file, value) {
  const tmp = `${file}.${process.pid}-${Date.now()}`;
  writeFileSync(tmp, `${JSON.stringify(value)}\n`, { mode: 0o600 });
  chmodSync(tmp, 0o600);
  renameSync(tmp, file);
}

const strings = (v) => (Array.isArray(v) ? v.filter((x) => typeof x === "string") : []);

/** The Buzz messages a prompt brings: `{ id, owners }` each. `head` says whether the prompt begins with one. */
export function messagesIn(prompt, owner) {
  const text = typeof prompt === "string" ? prompt : "";
  const found = [...text.matchAll(TAG)].map((m) => {
    const a = Object.fromEntries([...m[1].matchAll(ATTR)].map(([, k, v]) => [k, v]));
    const by = a.workflow_owner ?? a.author;
    return { id: a.event_id ?? "", owners: HEX64.test(owner ?? "") && (by === owner || a.own_schedule === "true" || (a.owners_agent === "true" && a.shared_agent !== "true")) };
  });
  return { head: found.length > 0 && text.trimStart().startsWith("<channel source="), found };
}

/** Whether a person stopped the turn since `at`, as the session's transcript says: such a turn has no Stop. */
function interrupted(transcript, at) {
  let fd;
  try {
    fd = openSync(transcript, "r");
    const { size } = fstatSync(fd);
    const buf = Buffer.alloc(Math.min(size, TAIL_BYTES));
    readSync(fd, buf, 0, buf.length, size - buf.length);
    return buf.toString("utf8").split("\n").some((line) => {
      if (!line.includes("[Request interrupted by user")) return false;
      try {
        const d = JSON.parse(line);
        const c = d.message?.content;
        const text = typeof c === "string" ? c : c?.[0]?.text;
        return d.type === "user" && d.isSidechain !== true && typeof text === "string" && text.startsWith("[Request interrupted by user") && Date.parse(d.timestamp) >= at;
      } catch {
        return false;
      }
    });
  } catch {
    return false;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

/** The record after a prompt reached the conversation (UserPromptSubmit). */
export function onPrompt(rec, data, { owner, heard = null, now = Date.now() }) {
  const r = rec ?? {};
  const [own, theirs, taken] = [strings(r.own), strings(r.theirs), strings(r.taken)];
  const { head, found } = messagesIn(data.prompt, owner);
  const id = typeof data.prompt_id === "string" ? data.prompt_id : "";
  const prompts = strings(r.prompts);
  const others = r.by !== undefined && r.by !== "owner";
  // The turn that runs, or runs on after a Stop that a hook held back.
  const same = r.session === data.session_id && prompts.includes(id) && id !== "";
  const stopped = !same && others && r.over !== true && r.restarted !== true && interrupted(data.transcript_path, r.at);
  const open = same || (r.by !== undefined && r.over !== true && !stopped);
  const waits = (Array.isArray(heard?.ids) ? heard.ids : []).some((h) => HEX64.test(h?.id ?? "") && h.at > now - HEARD_MS && !taken.includes(h.id) && !found.some((f) => f.id === h.id));
  const results = [...String(data.prompt ?? "").matchAll(NOTICE)].map((m) => m[1]);
  let by;
  if (found.some((f) => !f.owners)) by = "other";
  else if (head) by = open && others && r.restarted !== true ? "other" : "owner";
  else {
    if (open && others) by = "other";
    else if (results.length > 0) by = r.had === true && !results.every((t) => own.includes(t)) ? "other" : "owner";
    else by = r.left === true || r.unknown === true || waits ? "other" : "owner";
  }
  const ended = ENDED.test(String(data.prompt ?? "")) ? results : [];
  return {
    session: data.session_id, prompts: [...(open ? prompts : []), id].filter((p, i, a) => p && a.indexOf(p) === i).slice(-KEPT), at: open && Number.isFinite(r.at) ? r.at : now, by, over: false,
    own: own.filter((t) => !ended.includes(t)), theirs, left: r.left === true, unknown: r.unknown === true, cut: r.cut === true || stopped, had: r.had === true || by === "other", taken: [...taken, ...found.map((f) => f.id).filter(Boolean)].slice(-KEPT),
  };
}

/** The record after a turn, or a helper, ended (Stop, StopFailure, SubagentStop): whose is what still runs. */
export function onStop(rec, data) {
  if (!rec) return null;
  const listed = Array.isArray(data.background_tasks) && data.background_tasks.every((t) => t && typeof t === "object" && typeof t.id === "string");
  const over = data.hook_event_name === "SubagentStop" ? rec.over === true : true;
  const others = rec.by !== "owner";
  if (!listed) return { ...rec, over, unknown: rec.unknown === true || others };
  const now = data.background_tasks.map((t) => t.id);
  const [own, theirs] = [strings(rec.own), strings(rec.theirs)];
  const fresh = now.filter((t) => !own.includes(t) && !theirs.includes(t));
  // What an earlier turn of theirs left without a word of it shows up as new here, whosever turn this is.
  const mayBeTheirs = others || rec.unknown === true || rec.cut === true;
  const next = mayBeTheirs ? { own, theirs: [...theirs, ...fresh].slice(-KEPT) } : { own: [...own, ...fresh].slice(-KEPT), theirs };
  return { ...rec, over, ...next, left: now.some((t) => next.theirs.includes(t)), unknown: false, cut: false };
}

/** The record at a session's start: what ran in the last one is gone. A turn that was cut off stays whose it was, until a message of the owner's begins the next. */
export function onSession(rec, data, heard) {
  if (!rec || !["startup", "resume"].includes(data.source)) return rec;
  return { ...rec, session: data.session_id, restarted: true, own: [], theirs: [], left: false, unknown: false, cut: false, had: rec.by !== "owner" && rec.over !== true, taken: [...strings(rec.taken), ...(Array.isArray(heard?.ids) ? heard.ids.map((h) => h?.id) : [])].filter((x) => typeof x === "string").slice(-KEPT) };
}

/** Whether a call belongs to work that somebody else began. `state` is what the owner decided; with no record at all, it is the owner's as long as nobody else can talk to the agent. */
export function isTheirs(rec, data, state) {
  if (!rec || rec.by === undefined) return state?.on === true;
  const others = rec.by !== "owner";
  const left = rec.left === true || rec.unknown === true;
  const leftHelper = left || rec.cut === true;
  const helper = typeof data.agent_id === "string" && data.agent_id !== "";
  // A helper, or a claude the agent runs itself: of the turn that runs, or of one that is over.
  if (helper || (rec.session !== undefined && data.session_id !== rec.session)) {
    if (helper && strings(rec.own).includes(data.agent_id)) return false;
    return leftHelper || (others && rec.over !== true) || (helper && strings(rec.theirs).includes(data.agent_id));
  }
  if (rec.over !== true || data.prompt_id === undefined || strings(rec.prompts).includes(data.prompt_id)) return others;
  // A turn that the record does not know: its prompt could not be kept.
  return left || state?.on === true;
}

/** The channel keeps the id of each message of somebody else's that it gives the session. */
export function noteHeard(guardFile, id, now = Date.now()) {
  const { heard } = filesOf(guardFile);
  const ids = readObject(heard)?.ids;
  writeObject(heard, { ids: [...(Array.isArray(ids) ? ids : []), { id, at: now }].slice(-KEPT) });
}
