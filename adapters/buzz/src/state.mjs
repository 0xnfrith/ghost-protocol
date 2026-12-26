// The channel's durable state: a cursor, the ids it has already delivered,
// apart from them the ids the sender allowlist refused, and for each thread
// the last message the agent was shown there (its id and time), from which
// the next delivery in that thread counts what the agent has not seen. And
// the times of the messages it took from its owner's other agents since the
// owner last wrote (src/owner-agents.mjs).
// And the time from which its delivered ids are whole (`wholeFrom`), so that
// a catch-up never asks for messages whose ids it no longer knows.
//
// The file holds event ids, timestamps and, for a refused event, the public
// key the allowlist refused (its author's, or its workflow's owner's): never
// message content and never key material. It is
// written atomically (temp file, then rename) with owner-only permissions.
import { createHash } from "node:crypto";
import { chmodSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const MAX_SEEN = 5000;
/**
 * How far behind the newest delivered message a catch-up still asks: a message carries its sender's own time, and the relay takes one dated
 * up to 15 minutes from its clock. Whoever opens the file uses the same, or it would forget ids that the channel still needs.
 */
export const SLACK_SECONDS = 15 * 60;
/** The overlap of the versions that wrote no `wholeFrom`, and of a first start: how far behind its cursor such a file's delivered ids are sure to be whole. */
const OLD_SLACK = 120;
/** The most threads whose last seen message is kept; the ones seen longest ago go first. */
export const MAX_THREADS = 1000;
/** The most times of the owner's agents' messages kept: more than any limit on them needs. */
const MAX_AGENT_TIMES = 100;
/** The most refused ids kept in all, and for any one author. */
export const MAX_REFUSED = 1000;
export const MAX_REFUSED_PER_AUTHOR = 20;
/**
 * How long a new refused id may wait before the file is written: refusals in
 * that time go in one write (a delivery or a stop writes them at once).
 */
export const REFUSED_SAVE_MS = 1000;
const HEX64 = /^[0-9a-f]{64}$/;

/** One state file per relay and watched identity, so two setups never share a cursor. */
export function stateFileFor(dir, relayUrl, watchPubkey) {
  const tag = createHash("sha256").update(`${relayUrl}|${watchPubkey}`).digest("hex").slice(0, 16);
  return join(dir, `cursor-${tag}.json`);
}

export class State {
  /**
   * @param {string} file where the state lives
   * @param {object} opts
   * @param {number} [opts.slack] SLACK_SECONDS, but for tests: seconds of overlap kept for late or same-second events
   * @param {() => number} opts.now current unix time in seconds
   * @param {number} [opts.refusedSaveMs] REFUSED_SAVE_MS, for tests
   */
  constructor(file, { slack = SLACK_SECONDS, now, refusedSaveMs = REFUSED_SAVE_MS }) {
    this.file = file;
    this.slack = slack;
    this.now = now;
    this.refusedSaveMs = refusedSaveMs;
    this.saveTimer = null; // a write of new refused ids, waiting
    this.unsaved = false; // refused ids not in the file yet
    this.cursor = null; // { id: string|null, created_at: number }
    this.seen = new Map(); // id -> created_at
    this.wholeFrom = 0; // every id delivered with a time from here on is in `seen`; 0 until one was forgotten
    this.askedFrom = Infinity; // the furthest back this process asked for messages
    this.refused = new Map(); // id -> [created_at, refused key], never a delivered id
    this.threads = new Map(); // thread root id -> [created_at, id] of the last message the agent was shown there
    this.agentTimes = []; // when each message of the owner's other agents was taken, since the owner last wrote
    this.ownTimes = []; // when each message of a schedule of the agent's own was taken
  }

  load() {
    let data;
    try {
      data = JSON.parse(readFileSync(this.file, "utf8"));
    } catch {
      data = null;
    }
    if (data && data.version === 1) {
      const c = data.cursor;
      if (c && Number.isInteger(c.created_at)) {
        this.cursor = { id: typeof c.id === "string" ? c.id : null, created_at: c.created_at };
        // A file from before the overlap grew has forgotten ids the longer overlap would ask for: it goes on with its own overlap, and
        // `since` reaches further back as the cursor moves on, never handing in again what was already delivered.
        this.wholeFrom = Number.isInteger(data.wholeFrom) ? data.wholeFrom : c.created_at - OLD_SLACK;
      }
      if (Array.isArray(data.seen)) {
        for (const entry of data.seen) {
          if (Array.isArray(entry) && typeof entry[0] === "string" && Number.isInteger(entry[1])) {
            this.seen.set(entry[0], entry[1]);
          }
        }
      }
      if (Array.isArray(data.refused)) {
        for (const e of data.refused) {
          if (Array.isArray(e) && HEX64.test(e[0]) && Number.isInteger(e[1]) && HEX64.test(e[2])) this.refused.set(e[0], [e[1], e[2]]);
        }
        this.pruneRefused();
      }
      if (Array.isArray(data.threads)) {
        for (const e of data.threads) {
          if (Array.isArray(e) && HEX64.test(e[0]) && Number.isInteger(e[1]) && HEX64.test(e[2])) this.threads.set(e[0], [e[1], e[2]]);
        }
        this.pruneThreads();
      }
      if (Array.isArray(data.agentTimes)) this.agentTimes = data.agentTimes.filter(Number.isInteger).slice(-MAX_AGENT_TIMES);
      if (Array.isArray(data.ownTimes)) this.ownTimes = data.ownTimes.filter(Number.isInteger).slice(-MAX_AGENT_TIMES);
    }
    if (!this.cursor) {
      // First start: begin at now and replay nothing older. Persist the
      // starting point at once, so a reconnect before the first event
      // still catches up from here. The ids are whole only from about here:
      // an agent whose folder was lost may have answered what is older.
      this.cursor = { id: null, created_at: this.now() };
      this.wholeFrom = this.cursor.created_at - OLD_SLACK;
      this.save();
    }
    return this;
  }

  has(id) {
    return this.seen.has(id);
  }

  /** Whether the sender allowlist refused this event before. */
  hasRefused(id) {
    return this.refused.has(id);
  }

  /**
   * Records an event the sender allowlist refused, so that a later catch-up
   * (after the allowlist changed, say) never delivers it. `sender` is the key
   * the allowlist refused: the event's author, or the owner of a workflow
   * whose message the relay signed (the caller says so). The caller has
   * checked the event's signature, so its id and that key are real: a sender
   * can put only its own events here, and the relay's key never carries
   * another owner's. Kept apart from the delivered ids: it never
   * moves the cursor (an author outside the allowlist must not move the
   * catch-up past messages nobody has read yet) and never pushes a delivered
   * id out (which would deliver that one twice). And bounded: a sender keeps
   * at most MAX_REFUSED_PER_AUTHOR (its oldest go first), and all together at
   * most MAX_REFUSED (the oldest go first). So a flood pushes out at most
   * other refused ids, which then, once their sender is allowed, may come
   * back on a catch-up within its window.
   *
   * The file is not written for each one: a flood of refused mentions would
   * be a write of the whole file per message. A new refused id is written
   * within REFUSED_SAVE_MS, with any others that came meanwhile, or at once by
   * the next delivery or by flush() (on stop). An id already known writes
   * nothing. So only a crash in that time loses one, which a catch-up then
   * asks the allowlist about again.
   */
  refuse(event, sender = event.pubkey) {
    if (this.refused.has(event.id) || this.seen.has(event.id)) return;
    this.refused.set(event.id, [event.created_at, sender]);
    this.pruneRefused(sender);
    this.unsaved = true;
    if (this.saveTimer) return;
    this.saveTimer = setTimeout(() => {
      this.saveTimer = null;
      try {
        this.save();
      } catch {
        // the next delivery, flush() or refusal writes them
      }
    }, this.refusedSaveMs);
    this.saveTimer.unref?.();
  }

  /** Writes refused ids still waiting for their write, if any. */
  flush() {
    if (this.unsaved) this.save();
  }

  /** The last message the agent was shown in `thread`, as { at, id }, or undefined. */
  seenIn(thread) {
    const point = this.threads.get(thread);
    return point ? { at: point[0], id: point[1] } : undefined;
  }

  /**
   * Notes that the agent was shown `event` in `thread` (a delivered message,
   * the newest of what its delivery showed). A point never moves back. The
   * next record() or save() writes it.
   */
  saw(thread, event) {
    if (!HEX64.test(thread ?? "") || !HEX64.test(event?.id ?? "") || !Number.isInteger(event.created_at)) return;
    const old = this.threads.get(thread);
    if (old && (old[0] > event.created_at || (old[0] === event.created_at && old[1] >= event.id))) return;
    this.threads.delete(thread); // a Map keeps insertion order: the newest seen goes last
    this.threads.set(thread, [event.created_at, event.id]);
    this.pruneThreads();
  }

  /** How many messages of the owner's other agents were taken in the last `windowS` seconds, since the owner last wrote. */
  fromOwnerAgents(windowS) {
    const floor = this.now() - windowS;
    return this.agentTimes.filter((at) => at > floor).length;
  }

  /** Notes one more of them, taken now. The next record() or save() writes it. */
  tookFromOwnerAgent() {
    this.agentTimes = [...this.agentTimes, this.now()].slice(-MAX_AGENT_TIMES);
  }

  /** The owner wrote: the count starts again. The next record() or save() writes it. */
  ownerWrote() {
    this.agentTimes = [];
  }

  /** How many messages of the agent's own schedules were taken in the last `windowS` seconds. */
  fromOwnSchedules(windowS) {
    const floor = this.now() - windowS;
    return this.ownTimes.filter((at) => at > floor).length;
  }

  /** Counts one; the write goes with the delivered message's, as for the owner's other agents. */
  tookFromOwnSchedule() {
    this.ownTimes = [...this.ownTimes, this.now()].slice(-MAX_AGENT_TIMES);
  }

  /** At most MAX_THREADS threads, the ones seen longest ago going first. */
  pruneThreads() {
    if (this.threads.size <= MAX_THREADS) return;
    const oldestFirst = [...this.threads].sort((a, b) => a[1][0] - b[1][0]);
    for (const [id] of oldestFirst.slice(0, this.threads.size - MAX_THREADS)) this.threads.delete(id);
  }

  /** Records a delivered event and moves the cursor forward, never past now. */
  record(event) {
    this.seen.set(event.id, event.created_at);
    const at = Math.min(event.created_at, this.now());
    if (at >= this.cursor.created_at) this.cursor = { id: event.id, created_at: at };
    this.prune();
    this.save();
  }

  /**
   * The `since` for the next subscription: the cursor minus the slack, but no
   * older than maxAge. Before the first delivery the cursor is the start time,
   * and nothing older than that is replayed. And no older than the delivered
   * ids are whole, unless the cursor itself is.
   *
   * It remembers the furthest back it was asked for: what a dropped connection
   * asked for may still wait for its turn when the next one asks again, so the
   * ids from there on are kept (`floor`), or the second copy would be new.
   */
  since(maxAge) {
    const { id, created_at: at } = this.cursor;
    const from = id === null ? at : Math.min(at, Math.max(at - this.slack, this.wholeFrom));
    const since = Math.max(from, this.now() - maxAge);
    this.askedFrom = Math.min(this.askedFrom, since);
    return since;
  }

  /** The time before which an id can be forgotten: no catch-up asks that far back, and none of this process did. */
  floor() {
    return Math.min(this.cursor.created_at - this.slack * 2, this.askedFrom);
  }

  /** Forgets a delivered id. From then on the ids are whole only after its time. */
  forget(id, at) {
    this.seen.delete(id);
    this.wholeFrom = Math.max(this.wholeFrom, at + 1);
  }

  prune() {
    const floor = this.floor();
    for (const [id, at] of this.seen) if (at < floor) this.forget(id, at);
    if (this.seen.size > MAX_SEEN) {
      const sorted = [...this.seen].sort((a, b) => a[1] - b[1]);
      for (const [id, at] of sorted.slice(0, this.seen.size - MAX_SEEN)) this.forget(id, at);
    }
    this.pruneRefused();
  }

  /**
   * The refused ids within their bounds: none older than a catch-up could
   * reach (as for the delivered ones), at most MAX_REFUSED_PER_AUTHOR of
   * `author`'s, and at most MAX_REFUSED in all, the oldest going first.
   */
  pruneRefused(author) {
    if (this.cursor) {
      const floor = this.floor();
      for (const [id, [at]] of this.refused) if (at < floor) this.refused.delete(id);
    }
    const oldestFirst = (entries) => entries.sort((a, b) => a[1][0] - b[1][0]);
    if (author !== undefined) {
      const mine = oldestFirst([...this.refused].filter(([, [, a]]) => a === author));
      for (const [id] of mine.slice(0, Math.max(0, mine.length - MAX_REFUSED_PER_AUTHOR))) this.refused.delete(id);
    }
    if (this.refused.size > MAX_REFUSED) {
      for (const [id] of oldestFirst([...this.refused]).slice(0, this.refused.size - MAX_REFUSED)) this.refused.delete(id);
    }
  }

  save() {
    if (this.saveTimer) {
      clearTimeout(this.saveTimer);
      this.saveTimer = null;
    }
    const dir = join(this.file, "..");
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const tmp = `${this.file}.${process.pid}.tmp`;
    const refused = [...this.refused].map(([id, [at, author]]) => [id, at, author]);
    const threads = [...this.threads].map(([id, [at, last]]) => [id, at, last]);
    const body = JSON.stringify({ version: 1, cursor: this.cursor, wholeFrom: this.wholeFrom, seen: [...this.seen], refused, threads, agentTimes: this.agentTimes, ownTimes: this.ownTimes });
    writeFileSync(tmp, body, { mode: 0o600 });
    chmodSync(tmp, 0o600);
    renameSync(tmp, this.file);
    this.unsaved = false;
  }
}
