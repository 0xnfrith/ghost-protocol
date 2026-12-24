// The answer mark: one small signed event for each message the agent was given, posted when the turn that took it is
// over. It says which message is the answer, or why there is none, so that an app that wrote to the agent knows when the
// work is finished (docs/answer-mark.md). This code posts it, never the agent.
//
//   { kind: 45010, content: "", tags: [
//       ["ar", "1"], ["d", <random UUID>], ["h", <channel>], ["type", "ghost-protocol.answer"], ["title", "Answer"], ["op", "create"],
//       ["e", <the message>, "", "request"], ["e", <the answer>, "", "answer"],    (the second only with "answered")
//       ["outcome", "answered" | "none" | "failed"] ] }
//
// The kind is Buzz's artifact (NIP-AR): the relay keeps it and gives it to the room's members alone, and Buzz's apps show
// nothing of it. It carries no "p" tag, so it notifies nobody.
//
// The answer is the last message the agent itself wrote to the asker, in the thread they asked in, from the delivery to the
// turn's end, as the relay has it. The agent's own `buzz:request` tag alone never makes a message the answer.
//
// What is open (delivered, its turn not over) and what is still to post is in a file, so a stop loses nothing: the next
// start posts "failed" for a message whose turn went down with the machine (report({ since }), src/turns.mjs). The file
// holds ids, times and fixed words, never a message's text. The "d" is chosen and saved before the first try, and the relay
// takes each "d" once, so a mark that is sent again after a lost answer is never there twice.
import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { realClock } from "./instance.mjs";
import { KIND_ANSWER_MARK, MARK_TYPE } from "./mark-kind.mjs";
import { KIND_MESSAGE, threadOf } from "./relay.mjs";

/** The most messages kept open, and the most marks waiting to be posted; the oldest go first. */
export const MAX_KEPT = 256;
/** A mark that could not be posted for this long is given up. */
const GIVE_UP_MS = 7 * 86_400_000;
const RETRY_MS = 5000;
const RETRY_MAX_MS = 300_000;
const HEX64 = /^[0-9a-f]{64}$/;
/** A refusal that a later try may not meet. Every other one is the relay's last word. */
const TRY_AGAIN = /^(?:error|rate-limited|auth-required)\b/;

export function marksFileFor(dir, relayUrl, watchPubkey) {
  const tag = createHash("sha256").update(`${relayUrl}|${watchPubkey}`).digest("hex").slice(0, 16);
  return join(dir, `marks-${tag}.json`);
}

const values = (event, name) => event.tags.filter((t) => Array.isArray(t) && t[0] === name).map((t) => t[1]);

/** The answer to `asked` among the agent's own `events`, or null: the last one written to the asker where they asked. */
export function answerTo(asked, events) {
  const root = asked.root ?? asked.id;
  let last = null;
  for (const e of events) {
    if (e.kind !== KIND_MESSAGE || !values(e, "h").includes(asked.channel)) continue;
    const thread = threadOf(e);
    // A direct message or a Solo chat is itself the conversation: a message outside a thread is answered there too.
    if (thread ? thread !== root : asked.root || !asked.chat) continue;
    const named = values(e, "p");
    if (!named.includes(asked.author)) {
      if (values(e, "audience").includes("agents")) continue; // progress, or for another agent
      if (named.length && !values(e, "buzz:request").includes(asked.id)) continue; // to somebody else
    }
    if (!last || e.created_at > last.created_at || (e.created_at === last.created_at && e.id < last.id)) last = e;
  }
  return last;
}

export function markTemplate({ d, channel, id, outcome, answer }, at) {
  const tags = [
    ["ar", "1"],
    ["d", d],
    ["h", channel],
    ["type", MARK_TYPE],
    ["title", "Answer"],
    ["op", "create"],
    ["e", id, "", "request"],
    ...(outcome === "answered" ? [["e", answer, "", "answer"]] : []),
    ["outcome", outcome],
  ];
  return { kind: KIND_ANSWER_MARK, created_at: at, tags, content: "" };
}

const validOpen = (o) =>
  o && typeof o === "object" && HEX64.test(o.id) && typeof o.channel === "string" && HEX64.test(o.author) && (o.root === null || HEX64.test(o.root)) && Number.isFinite(o.at);
const validPending = (p) =>
  validOpen(p) && Number.isFinite(p.endedAt) && typeof p.d === "string" && ["finished", "answered", "none", "failed"].includes(p.outcome) && (p.outcome !== "answered" || HEX64.test(p.answer));

export class AnswerMarks {
  /**
   * @param {object} o
   * @param {string} o.file where the state lives
   * @param {string} o.agent the agent's public key
   * @param {() => boolean} o.own whether this is the instance's own session; until it is, nothing is read, written or posted
   * @param {(filters: object[]) => Promise<{events: object[], complete: boolean}>} o.query
   * @param {(template: object) => Promise<{ok: boolean, answered: boolean, reason: string}>} o.publish signs and sends
   */
  constructor({ file, agent, own, query, publish, log = () => {}, clock = realClock, retryMs = RETRY_MS }) {
    Object.assign(this, { file, agent, own, query, publish, log, clock, retryMs });
    this.open = new Map(); // message id -> { id, channel, root, author, chat, at }
    this.pending = []; // the same, with endedAt, d, outcome ("finished" until the answer was looked for) and answer
    this.loaded = false;
    this.working = null;
    this.timer = null;
    this.wait = retryMs;
    this.stopped = false;
  }

  /** Whether this session may act; the file is read when that is first so. */
  ready() {
    if (this.stopped || !this.own()) return false;
    if (this.loaded) return true;
    this.loaded = true;
    let data = null;
    try {
      data = JSON.parse(readFileSync(this.file, "utf8"));
    } catch {
      // none yet
    }
    if (data?.version !== 1) return true;
    const held = [...this.open.values()];
    this.open = new Map((Array.isArray(data.open) ? data.open : []).filter(validOpen).map((o) => [o.id, o]));
    for (const o of held) this.open.set(o.id, o);
    this.pending = [...(Array.isArray(data.pending) ? data.pending : []).filter(validPending), ...this.pending];
    return true;
  }

  save() {
    while (this.open.size > MAX_KEPT) this.open.delete(this.open.keys().next().value);
    if (this.pending.length > MAX_KEPT) this.pending.splice(0, this.pending.length - MAX_KEPT);
    if (!this.loaded) return;
    try {
      mkdirSync(dirname(this.file), { recursive: true, mode: 0o700 });
      const tmp = `${this.file}.${process.pid}.tmp`;
      writeFileSync(tmp, JSON.stringify({ version: 1, open: [...this.open.values()], pending: this.pending }), { mode: 0o600 });
      renameSync(tmp, this.file);
    } catch {
      this.log("answer mark: could not save what is open (BUZZ_STATE_DIR)");
    }
  }

  /** A message goes to the session. `chat`: a direct message or a Solo chat. */
  delivered({ id, channel, root = null, author, chat = false }) {
    this.ready();
    this.open.delete(id);
    this.open.set(id, { id, channel, root, author, chat, at: this.clock.now() });
    this.save();
  }

  /** What src/turns.mjs reports: a turn that ended, or when this claude started. Only messages this channel delivered count. */
  report(r) {
    if (!this.ready()) return;
    const ended =
      r.since !== undefined
        ? [...this.open.values()].filter((o) => o.at < r.since).map((o) => ({ ...o, endedAt: this.clock.now(), outcome: "failed" }))
        : [...new Set(r.messages)].flatMap((id) => (this.open.has(id) ? [{ ...this.open.get(id), endedAt: r.at, outcome: r.outcome }] : []));
    if (ended.length) {
      for (const p of ended) {
        this.open.delete(p.id);
        this.pending.push({ ...p, d: randomUUID() });
      }
      this.save();
    }
    this.pump();
  }

  /** The relay is there (again). */
  connected() {
    this.wait = this.retryMs;
    this.pump();
  }

  /** Posts what waits, one after the other; one run at a time. */
  pump() {
    if (this.working || !this.pending.length || !this.ready()) return this.working ?? Promise.resolve();
    this.clock.clearTimeout(this.timer);
    this.working = this.run()
      .catch(() => false)
      .then((done) => {
        this.working = null;
        if (this.stopped) return;
        if (done) this.wait = this.retryMs;
        if (!this.pending.length) return;
        this.timer = this.clock.setTimeout(() => this.pump(), done ? 0 : this.wait);
        this.timer?.unref?.();
        if (!done) this.wait = Math.min(this.wait * 2, RETRY_MAX_MS);
      });
    return this.working;
  }

  /** True when each mark that waited at the start is dealt with. */
  async run() {
    let all = true;
    for (const p of [...this.pending]) {
      if (this.stopped) return false;
      if (!(await this.post(p).catch(() => false))) { // one that cannot be signed never holds the others
        all = false;
        if (this.clock.now() - p.endedAt < GIVE_UP_MS) continue;
        this.log(`answer mark: given up for ${p.id.slice(0, 8)}: it could not be posted for a week`);
      }
      this.pending = this.pending.filter((x) => x !== p);
      this.save();
    }
    return all;
  }

  /** Posts one mark; false when it must be tried again. */
  async post(p) {
    if (p.outcome === "finished") {
      const { events, complete } = await this.query([
        { kinds: [KIND_MESSAGE], authors: [this.agent], "#h": [p.channel], since: Math.floor(p.at / 1000), until: Math.floor(p.endedAt / 1000), limit: 500 },
      ]);
      if (!complete) return false; // "wrote nothing" is said only when the relay said so
      const answer = answerTo(p, events.filter((e) => e.pubkey === this.agent));
      p.outcome = answer ? "answered" : "none";
      if (answer) p.answer = answer.id;
      this.save();
    }
    const sent = await this.publish(markTemplate(p, Math.floor(this.clock.now() / 1000)));
    if (sent.ok) {
      this.log(`answer mark: ${p.outcome} for ${p.id.slice(0, 8)}`);
      return true;
    }
    if (!sent.answered || TRY_AGAIN.test(sent.reason)) return false;
    // "conflict: artifact identity is taken": an earlier try did arrive.
    if (!sent.reason.startsWith("conflict")) this.log(`answer mark: the relay refuses it for ${p.id.slice(0, 8)}; it is not tried again`);
    return true;
  }

  stop() {
    this.stopped = true;
    this.clock.clearTimeout(this.timer);
  }
}
