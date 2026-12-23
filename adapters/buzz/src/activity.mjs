// The agent's activity, as Buzz shows it for its own agents:
//
//   the working dots   a typing pulse (kind 20002, no content, tags h and, for
//                      a message in a thread, its e root and reply) signed by the agent every
//                      3 seconds while a turn works for a message, which Buzz's
//                      clients show for 8 seconds after the last one;
//   the bubble and     the turn's telemetry (kind 24200), JSON encrypted to the
//   the Activity tab   agent's owner with NIP-44 and tagged p (the owner), agent
//                      and frame=telemetry: turn_started with the messages that
//                      started it, turn_liveness every 10 seconds (Buzz's app
//                      counts a turn as working for 30 seconds after its last
//                      frame), turn_steered for a message that joins a turn,
//                      and turn_completed. Only the owner can read them.
//
// The shapes are Block's: src/features/relay/typing-protocol.ts and
// src/features/agents/activity.ts in block/buzz-app, and crates/buzz-acp in
// block/buzz, which sends the same for the agents Buzz runs itself. The relay
// accepts a 24200 frame from an agent whose login carries its owner's NIP-OA
// attestation, for that owner only, so the owner is the attestation's.
//
// Inputs, all local, as the status line's: a message delivered to the session
// (delivered(): its channel, its id and, when it is in a thread, the thread's
// root, ids and nothing of its text; without a root the dots and the turn name no
// thread, and Buzz shows them, and its Stop button, in the conversation itself), and the turn marker (turn(): "busy" or "idle"). A message starts the
// dots at once; the turn marker, a second or so later, starts the turn. If no
// turn follows within graceMs the dots stop. Nothing here takes a message's text.
import { randomUUID } from "node:crypto";
import { realClock } from "./instance.mjs";

export const KIND_TYPING = 20002;
export const KIND_OBSERVER = 24200;
export const TYPING_MS = 3000;
export const LIVENESS_MS = 10_000;
export const GRACE_MS = 30_000;
/** A turn that has run this long is sent as ended, whatever the marker says: dots and a working bubble never outlast a stuck marker. */
export const TURN_MAX_MS = 6 * 3600_000;
const TRIGGERS_MAX = 16;
const HEX64 = /^[0-9a-f]{64}$/;
const CHANNEL = /^[a-zA-Z0-9_-]{1,128}$/;

/** The typing pulse for a channel and a thread: the root only when it is not the message itself, and no thread at all without a parent, as Buzz's own harness builds it. */
export function typingTemplate({ channel, root, parent, at }) {
  const tags = [["h", channel]];
  if (parent) {
    if (root && root !== parent) tags.push(["e", root, "", "root"]);
    tags.push(["e", parent, "", "reply"]);
  }
  return { kind: KIND_TYPING, created_at: at, tags, content: "" };
}

/** A promise of the 24200 event for one frame: its JSON encrypted by the agent's signer to the owner (NIP-44 v2). */
export async function observerTemplate({ signer, agent, owner, frame, at }) {
  const content = await signer.encrypt(owner, JSON.stringify(frame));
  return { kind: KIND_OBSERVER, created_at: at, tags: [["p", owner], ["agent", agent], ["frame", "telemetry"]], content };
}

/**
 * Activity: the dots and the telemetry. `send` takes an event template, or the
 * promise of one (a frame that is being encrypted), signs it and publishes it
 * after the ones it was given before (true when the relay took it); `owner` is the agent's
 * owner's hex key, or null for no telemetry; typing and telemetry are switched
 * on one by one. `own` says whether this is the instance's own session.
 */
export class Activity {
  constructor({
    send,
    signer,
    agent,
    owner = null,
    typing = true,
    telemetry = true,
    own = () => true,
    log = () => {},
    clock = realClock,
    typingMs = TYPING_MS,
    livenessMs = LIVENESS_MS,
    graceMs = GRACE_MS,
    turnMaxMs = TURN_MAX_MS,
    ids = randomUUID,
  }) {
    Object.assign(this, { sendTemplate: send, signer, agent, owner, typing, telemetry, own, log, clock, typingMs, livenessMs, graceMs, turnMaxMs, ids });
    this.live = false;
    this.stopped = false;
    this.pending = []; // deliveries no turn has taken yet: { channel, event, root (null outside a thread) }
    this.turn = null; // { id, channel, root, triggers, startedAt }
    this.dots = null; // { channel, root, parent }
    this.typingTimer = null;
    this.livenessTimer = null;
    this.graceTimer = null;
    this.maxTimer = null;
    this.seq = 0;
    this.notOwnSaid = false;
    this.ownUntil = 0;
  }

  /** The channel logged in: the work in hand shows again. */
  connected() {
    if (this.stopped) return;
    this.live = true;
    if (this.dots) this.pulse();
    if (this.turn) this.frame("turn_liveness", {});
  }

  disconnected() {
    this.live = false;
  }

  /** A message was delivered to the session; `root` only when it is in a thread. */
  delivered({ channel, event, root }) {
    if (this.stopped) return;
    if (!CHANNEL.test(String(channel)) || !HEX64.test(String(event))) return;
    const d = { channel, event, root: HEX64.test(String(root)) ? root : null };
    if (this.turn) {
      // It joins the turn that is running (Claude Code takes it into the turn, or answers it next).
      if (!this.turn.triggers.includes(event) && this.turn.triggers.length < TRIGGERS_MAX) {
        this.turn.triggers.push(event);
        // Buzz moves the whole turn to a root it is given: only one of the turn's own channel, never another room's thread.
        this.frame("turn_steered", { triggeringEventIds: [event], ...(d.root && d.channel === this.turn.channel ? { threadRootEventId: d.root } : {}) });
      }
      this.startDots(d);
      return;
    }
    this.pending = [...this.pending.filter((p) => p.event !== event), d].slice(-TRIGGERS_MAX);
    this.startDots(d);
    this.clock.clearTimeout(this.graceTimer);
    this.graceTimer = this.clock.setTimeout(() => this.noTurn(), this.graceMs);
    this.graceTimer?.unref?.();
  }

  /** The turn marker changed: "busy" (a turn began) or "idle" (it ended). */
  turnMarker(kind) {
    if (this.stopped) return;
    if (kind === "busy") this.begin();
    // An idle with no turn behind it is the end of an earlier turn, seen late: the dots of a message just delivered go on.
    else if (kind === "idle" && this.turn) this.end("completed");
  }

  begin() {
    if (this.turn) return;
    this.clock.clearTimeout(this.graceTimer);
    this.graceTimer = null;
    const last = this.pending.at(-1) ?? null;
    this.turn = { id: this.ids(), channel: last?.channel ?? null, root: last?.root ?? null, triggers: this.pending.map((p) => p.event), startedAt: this.clock.now() };
    this.pending = [];
    this.frame("turn_started", { triggeringEventIds: this.turn.triggers, ...(last?.root ? { threadRootEventId: last.root } : {}) });
    this.clock.clearInterval(this.livenessTimer);
    this.livenessTimer = this.clock.setInterval(() => this.frame("turn_liveness", {}), this.livenessMs);
    this.livenessTimer?.unref?.();
    this.clock.clearTimeout(this.maxTimer);
    this.maxTimer = this.clock.setTimeout(() => this.end("terminated"), this.turnMaxMs);
    this.maxTimer?.unref?.();
    // A turn the marker started with no message of ours behind it has no place to show dots in.
    if (last && !this.dots) this.startDots(last);
  }

  end(outcome) {
    this.clock.clearTimeout(this.graceTimer);
    this.graceTimer = null;
    if (this.turn) {
      this.frame("turn_completed", { outcome });
      this.turn = null;
    }
    this.clock.clearInterval(this.livenessTimer);
    this.clock.clearTimeout(this.maxTimer);
    this.livenessTimer = this.maxTimer = null;
    this.stopDots();
    this.pending = [];
  }

  /** A message came and no turn followed in time: it did not start work. */
  noTurn() {
    this.graceTimer = null;
    if (this.turn) return;
    this.pending = [];
    this.stopDots();
  }

  stop() {
    if (this.stopped) return;
    if (this.turn) this.end("cancelled");
    this.stopped = true;
    this.stopDots();
    this.clock.clearTimeout(this.graceTimer);
    this.clock.clearTimeout(this.maxTimer);
    this.clock.clearInterval(this.livenessTimer);
  }

  // --- the dots ---------------------------------------------------------------

  startDots(d) {
    if (!this.typing) return;
    this.dots = { channel: d.channel, root: d.root, parent: d.root ? d.event : null };
    this.clock.clearInterval(this.typingTimer);
    this.typingTimer = this.clock.setInterval(() => this.pulse(), this.typingMs);
    this.typingTimer?.unref?.();
    this.pulse();
  }

  stopDots() {
    this.dots = null;
    this.clock.clearInterval(this.typingTimer);
    this.typingTimer = null;
  }

  pulse() {
    if (!this.dots || !this.ready()) return;
    this.publish(typingTemplate({ ...this.dots, at: Math.floor(this.clock.now() / 1000) }));
  }

  // --- the telemetry ----------------------------------------------------------

  /** One telemetry frame for the running turn, encrypted to the owner. */
  frame(kind, payload) {
    if (!this.telemetry || !this.owner || !this.turn || !this.ready()) return;
    const now = this.clock.now();
    this.seq += 1;
    const frame = {
      seq: this.seq,
      timestamp: new Date(now).toISOString(),
      kind,
      channelId: this.turn.channel,
      turnId: this.turn.id,
      startedAt: new Date(this.turn.startedAt).toISOString(),
      payload,
    };
    // The frame's place among the events is taken now; what it says is encrypted while it waits there.
    const template = observerTemplate({ signer: this.signer, agent: this.agent, owner: this.owner, frame, at: Math.floor(now / 1000) });
    template.catch(() => this.log("activity: could not encrypt a telemetry frame"));
    this.publish(template);
  }

  // --- the common ---------------------------------------------------------------

  /** Connected, and the instance's own session; checked once a minute at most when it holds. */
  ready() {
    if (!this.live || this.stopped) return false;
    const now = this.clock.now();
    if (now < this.ownUntil) return true;
    if (!this.own()) {
      if (!this.notOwnSaid) {
        this.notOwnSaid = true;
        this.log("activity: this session is not the instance's own claude (start's pane-pid); no dots and no telemetry");
      }
      return false;
    }
    this.ownUntil = now + 60_000;
    return true;
  }

  /** Sent at once, by the clock's time; a relay that is not there, or does not take it, is not the turn's trouble. */
  publish(template) {
    try {
      Promise.resolve(this.sendTemplate(template)).catch(() => {});
    } catch {
      // not sent
    }
  }
}

const TIMINGS = [
  ["typingMs", "BUZZ_ACTIVITY_TYPING_MS", TYPING_MS],
  ["livenessMs", "BUZZ_ACTIVITY_LIVENESS_MS", LIVENESS_MS],
  ["graceMs", "BUZZ_ACTIVITY_GRACE_MS", GRACE_MS],
];

/**
 * BUZZ_PRESENCE and BUZZ_ACTIVITY: on (the default) or off. An unfilled plugin
 * value is the default; a bad one is off, with the problem said. The timings
 * are for tests (README.md, "Presence and activity"); a bad one is its default.
 */
export function activitySettings(env) {
  const problems = [];
  const flag = (name) => {
    const raw = (env[name] ?? "").trim().toLowerCase();
    if (raw === "" || raw === "on" || raw.startsWith("${")) return true;
    if (raw !== "off") problems.push(`${name} must be on or off; it is off`);
    return false;
  };
  const timings = {};
  for (const [field, name, fallback] of TIMINGS) {
    const value = (env[name] ?? "").trim();
    const n = Number(value);
    if (value === "" || value.startsWith("${")) timings[field] = fallback;
    else if (Number.isSafeInteger(n) && n >= 10 && n <= 3_600_000) timings[field] = n;
    else {
      timings[field] = fallback;
      problems.push(`${name} must be a whole number of milliseconds from 10 to 3600000; using ${fallback}`);
    }
  }
  return { presence: flag("BUZZ_PRESENCE"), activity: flag("BUZZ_ACTIVITY"), timings, problems };
}
