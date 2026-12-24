// When a turn of the session is really over, which messages it took, and how it ended: read from the session's
// transcript, on the session's side. src/marks.mjs marks the answers from it.
//
// The turn marker (src/instance.mjs) cannot say this. It turns idle at every Stop, and a Stop that a hook blocks (the
// reply guard's, say) is followed by more of the same turn; a turn that a person stops fires no hook at all; and it
// does not say which messages a turn took. The transcript does (Claude Code 2.1.x, structure only):
//
//   {"type":"system","subtype":"turn_duration"}     the turn is over, after every Stop hook let it go;
//                                                   its pendingBackgroundAgentCount and pendingWorkflowCount say
//                                                   what still works for it, and its result starts a turn of its own
//   {"type":"queue-operation","operation":"enqueue"}  with a <task-notification>: such a result waits for its turn
//   a user entry or a queued_command whose origin is a task-notification, or a peer with handback: a turn took a result
//                                                   (an agent's report comes as the second, and its notification after it)
//   an assistant entry with isApiErrorMessage       an API error ended it, when nothing follows (SETTLE_MS)
//   a user entry "[Request interrupted by user…"    a person stopped it
//   a user entry, or an attachment of the type queued_command, whose origin is a channel: a message the turn took,
//                                                   from its start or while it ran, with its event id in the first tag;
//                                                   messages that waited together start one turn, each as an entry
//                                                   with a promptId of its own, and nothing between them
//
// hooks/turn-state writes the transcript's path to <state>/transcript at each prompt. Only ids, times and fixed words
// leave this file, never a text. Node's built-ins alone: the key service's pipe uses it too (src/session.mjs).
import { closeSync, fstatSync, openSync, readFileSync, readSync, statSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { realClock } from "./instance.mjs";

/** How a turn ended: the agent finished it, or it was cut off (an API error, a person's stop). */
export const OUTCOMES = ["finished", "failed"];
/** The most messages one report names. */
export const REPORT_MAX = 64;
/** How long nothing may follow an API error before the turn counts as ended by it. */
export const SETTLE_MS = 3000;
/** How many ends of turns a background result is waited for; one that no turn took by then was dropped. */
const NOTICE_ENDS = 3;
/** How much of a transcript that was there before is read at the start. */
const TAIL_BYTES = 16 * 1024 * 1024;
const CHUNK_BYTES = 1024 * 1024;
const HEAD = /^<channel source="[^"]*buzz-channel"((?: [a-z_]+="[^"<>]*")*)>/;
const EVENT_ID = / event_id="([0-9a-f]{64})"/;
/** What an entry this reads has in its line; the others (some are very long) are not parsed. */
const WANTED = /"type":"(?:user|assistant)"|"turn_duration"|"queued_command"|"queue-operation"/;
const NOTICE = /^<task-notification>\s*<task-id>([^<]{1,100})<\/task-id>/;

const textOf = (content) =>
  typeof content === "string" ? content : Array.isArray(content) && content.length && content.every((b) => b?.type === "text") ? String(content[0].text ?? "") : null;

/** The event id of the Buzz message that `text` delivers, or null. Only the channel's own first tag is read: one written inside a message never is. */
function deliveredId(origin, text) {
  if (origin?.kind !== "channel" || typeof text !== "string") return null;
  const head = HEAD.exec(text);
  return head ? (EVENT_ID.exec(head[1])?.[1] ?? null) : null;
}

/** Whether `origin` is that of a background result: a task's notification, or the report an agent hands back. */
const isResult = (origin) => origin?.kind === "task-notification" || (origin?.kind === "peer" && origin.handback === true);
const above0 = (v) => typeof v === "number" && v > 0;

/**
 * Reads a transcript's entries one by one, and calls onEnd({ outcome, at, messages }) when the work on messages is over: at the
 * end of the turn that took them, or, when it left background agents or workflows going, at the first end that leaves none.
 * `since`: when this claude started.
 */
export class TurnReader {
  constructor({ onEnd, since = 0, settleMs = SETTLE_MS }) {
    Object.assign(this, { onEnd, since, settleMs });
    this.taken = new Set(); // by the turn that runs
    this.waiting = new Set(); // by a turn that is over, while something still works in the background
    this.notices = new Map(); // the background results that no turn has taken yet: task id -> the ends of turns they saw
    this.worked = false; // the model has written since the turn began
    this.result = false; // the turn took a background result
    this.prompt = null;
    this.lastAt = 0;
    this.failedAt = null; // the time of an API error that nothing has followed yet
  }

  /** One line of the transcript. */
  line(text) {
    if (!WANTED.test(text)) return;
    let d;
    try {
      d = JSON.parse(text);
    } catch {
      return;
    }
    if (!d || typeof d !== "object" || d.isSidechain === true) return;
    const at = Math.max(this.lastAt, Date.parse(d.timestamp) || 0);
    // The turn an earlier claude was in when it stopped never ends in the transcript.
    if (this.lastAt < this.since && at >= this.since) this.forget();
    this.lastAt = at;
    if (d.type === "system") {
      if (d.subtype === "turn_duration") this.over(at, this.goesOn(d));
    } else if (d.type === "queue-operation") {
      const task = this.noticeOf(d.content);
      if (task && d.operation === "enqueue") this.notices.set(task, 0);
      else if (task && d.operation === "remove") this.notices.delete(task);
    } else if (d.type === "attachment") {
      const a = d.attachment;
      if (a?.type === "queued_command") this.take(a.origin, a.prompt);
    } else if (d.type === "assistant") {
      this.worked = true;
      this.failedAt = d.isApiErrorMessage === true ? at : null;
    } else if (d.type === "user") {
      this.user(d, at);
    }
  }

  user(d, at) {
    const text = textOf(d.message?.content);
    if (text === null) {
      this.failedAt = null; // a tool's result: the turn goes on
      return;
    }
    if (text.startsWith("[Request interrupted by user")) return this.end("failed", at);
    const id = deliveredId(d.origin, text);
    if ((d.isMeta === true && !id && !isResult(d.origin)) || d.isCompactSummary === true || !d.promptId) return;
    if (d.promptId !== this.prompt) {
      // A new prompt after the model's words starts a turn, so the one before it is over, though nothing said so. Before any
      // word it is one more message that the same turn starts with.
      if (this.worked) this.over(at, this.waiting.size > 0 || this.notices.size > 0);
      this.prompt = d.promptId;
    }
    this.take(d.origin, text);
  }

  noticeOf(text) {
    return typeof text === "string" ? (NOTICE.exec(text)?.[1] ?? null) : null;
  }

  take(origin, text) {
    const id = deliveredId(origin, text);
    if (id) this.taken.add(id);
    if (!isResult(origin)) return;
    this.result = true;
    this.notices.delete(this.noticeOf(text));
  }

  /** Whether work goes on after the turn that `d`, a turn_duration, ends: agents, workflows, or a result that waits. */
  goesOn(d) {
    for (const [task, ends] of this.notices) {
      if (ends >= NOTICE_ENDS) this.notices.delete(task);
      else this.notices.set(task, ends + 1);
    }
    return above0(d.pendingBackgroundAgentCount) || above0(d.pendingWorkflowCount) || this.notices.size > 0;
  }

  /** The time goes on: an API error that nothing followed has ended the turn. */
  tick(now) {
    if (this.failedAt !== null && now - this.failedAt >= this.settleMs) this.end("failed", this.failedAt);
  }

  /** The turn is over: as an API error left it, or finished. `goesOn`: something still works in the background. */
  over(at = this.lastAt, goesOn = false) {
    if (this.failedAt !== null) this.end("failed", at);
    if (goesOn) {
      for (const id of this.taken) this.waiting.add(id);
      this.begin();
    } else {
      this.taken = new Set([...this.waiting, ...this.taken]);
      this.waiting.clear();
      this.end("finished", at);
    }
  }

  /** The next turn. */
  begin() {
    this.taken.clear();
    this.failedAt = null;
    this.worked = false;
    this.result = false;
  }

  forget() {
    this.begin();
    this.waiting.clear();
    this.notices.clear();
  }

  /** Reports what the turn took. One that failed with a background result takes along the messages that waited for it. */
  end(outcome, at) {
    if (outcome === "failed" && this.result) {
      this.taken = new Set([...this.waiting, ...this.taken]);
      this.waiting.clear();
    }
    const ids = [...this.taken];
    this.begin();
    for (let i = 0; i < ids.length; i += REPORT_MAX) this.onEnd({ outcome, at, messages: ids.slice(i, i + REPORT_MAX) });
  }
}

/**
 * Follows the transcript of the instance's own session (<stateDir>/transcript names it), once `own()` says that this is
 * that session, and calls onReport: { outcome, at, messages } for each end of the work on messages, those in the end of the
 * transcript as it was found among them, and, after those, { since }, once: when this claude started. A message that was
 * delivered before that and is in no report went down with an earlier claude. Returns a stop function.
 */
export function watchTurns({ stateDir, onReport, own = () => true, everyMs = 1000, settleMs = SETTLE_MS, clock = realClock, tailBytes = TAIL_BYTES }) {
  let started = false;
  let since = 0;
  let path = null;
  let reader = null;
  let offset = 0;
  let rest = Buffer.alloc(0);
  let skip = false; // the first line read began before the part that is read

  const open = (next) => {
    path = next;
    reader = new TurnReader({ onEnd: onReport, since, settleMs });
    offset = 0;
    rest = Buffer.alloc(0);
    skip = false;
  };
  const readOn = () => {
    let fd;
    try {
      fd = openSync(path, "r");
    } catch {
      return; // not written yet
    }
    try {
      const { size } = fstatSync(fd);
      if (size < offset) open(path);
      if (offset === 0 && size > tailBytes) {
        offset = size - tailBytes;
        skip = true;
      }
      while (offset < size) {
        const chunk = Buffer.alloc(Math.min(CHUNK_BYTES, size - offset));
        const n = readSync(fd, chunk, 0, chunk.length, offset);
        if (n <= 0) break;
        offset += n;
        rest = Buffer.concat([rest, chunk.subarray(0, n)]);
        let from = 0;
        for (let i = rest.indexOf(10); i >= 0; i = rest.indexOf(10, from)) {
          if (skip) skip = false;
          else reader.line(rest.toString("utf8", from, i));
          from = i + 1;
        }
        rest = rest.subarray(from);
      }
    } catch {
      // read again at the next tick
    } finally {
      closeSync(fd);
    }
  };
  const tick = () => {
    if (!started) {
      if (!own()) return;
      try {
        since = Math.floor(statSync(join(stateDir, "pane-pid")).mtimeMs);
      } catch {
        return;
      }
    }
    let named = null;
    try {
      named = readFileSync(join(stateDir, "transcript"), "utf8").split("\n")[0];
    } catch {
      // no prompt yet
    }
    if (named && named !== path && isAbsolute(named) && named.endsWith(".jsonl")) {
      if (reader) {
        readOn(); // the end of the one before; a prompt in another conversation means that its turn is over
        reader.over();
      }
      open(named);
    }
    if (reader) {
      readOn();
      reader.tick(clock.now());
    }
    if (!started) {
      started = true;
      onReport({ since });
    }
  };
  tick();
  const timer = clock.setInterval(tick, everyMs);
  timer?.unref?.();
  return () => clock.clearInterval(timer);
}
