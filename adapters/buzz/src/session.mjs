// What the session tells a channel that runs in a key service. There the channel runs as the key's user, who
// can neither tell the session's own claude from another nor read its turn marker, and the pipe, the
// session's side, can (README.md, "Presence and activity"): it runs under the claude that started it, in the
// session's own user. So the pipe writes one notification line into the stream to the channel, from time to
// time:
//
//   {"jsonrpc":"2.0","method":"notifications/ghost-protocol/session","params":{"own":true,"turn":"busy"}}
//
// and one more for each turn that ended, with the ids of the messages it took, and one when it first knows when
// this claude started (src/turns.mjs), from which the channel posts its answer marks (src/marks.mjs):
//
//   {"jsonrpc":"2.0","method":"notifications/ghost-protocol/turn-end","params":{"outcome":"finished","at":<ms>,"messages":[<event id>]}}
//   {"jsonrpc":"2.0","method":"notifications/ghost-protocol/turn-end","params":{"since":<ms>}}
//
// own: whether this session is the instance's own claude (the one start wrote to pane-pid), and not, say, a
// `claude -p` the agent ran, which loads its own pipe and its own channel; turn: busy or idle by the turn
// marker, or null. Fixed words, booleans, times and the ids of messages the channel itself delivered: never a path, a
// prompt or a text.
//
// It is advice, and nothing else. The channel uses it to say whether this connection may show the agent
// online and working and which of the messages it delivered are done with, never to open a tool or relax a check,
// and it drops a notification that is not exactly one of these. The session already controls every byte it sends the channel, so the line gives it nothing new.
// Node's built-ins alone: the pipe works before, and without, the adapter's dependencies.
import { instanceStateDir, ownClaude, realClock, watchInstance } from "./instance.mjs";
import { OUTCOMES, REPORT_MAX, watchTurns } from "./turns.mjs";

export const ADVICE_METHOD = "notifications/ghost-protocol/session";
export const TURN_END_METHOD = "notifications/ghost-protocol/turn-end";
const TURNS = new Set(["busy", "idle"]);
const HEX64 = /^[0-9a-f]{64}$/;

/** The line the pipe writes: a JSON-RPC notification on one line, with fixed words only. */
export function adviceLine({ own, turn }) {
  return `${JSON.stringify({ jsonrpc: "2.0", method: ADVICE_METHOD, params: { own: own === true, turn: TURNS.has(turn) ? turn : null } })}\n`;
}

/** The advice in a notification the server received, or null for anything that is not exactly it. */
export function parseAdvice(notification) {
  if (!notification || typeof notification !== "object" || notification.method !== ADVICE_METHOD) return null;
  const p = notification.params;
  if (!p || typeof p !== "object" || Array.isArray(p)) return null;
  if (Object.keys(p).length !== 2 || !("own" in p) || !("turn" in p)) return null;
  if (typeof p.own !== "boolean" || (p.turn !== null && !TURNS.has(p.turn))) return null;
  return { own: p.own, turn: p.turn };
}

/** The line the pipe writes for a report of src/turns.mjs. */
export function turnEndLine(report) {
  const params = report.since !== undefined ? { since: report.since } : { outcome: report.outcome, at: report.at, messages: report.messages };
  return `${JSON.stringify({ jsonrpc: "2.0", method: TURN_END_METHOD, params })}\n`;
}

/** The report in a notification the server received, or null for anything that is not exactly one. */
export function parseTurnEnd(notification) {
  if (!notification || typeof notification !== "object" || notification.method !== TURN_END_METHOD) return null;
  const p = notification.params;
  if (!p || typeof p !== "object" || Array.isArray(p)) return null;
  const isTime = (t) => Number.isSafeInteger(t) && t >= 0;
  const keys = Object.keys(p).sort().join();
  if (keys === "since") return isTime(p.since) ? { since: p.since } : null;
  if (keys !== "at,messages,outcome" || !OUTCOMES.includes(p.outcome) || !isTime(p.at)) return null;
  if (!Array.isArray(p.messages) || !p.messages.length || p.messages.length > REPORT_MAX || !p.messages.every((id) => typeof id === "string" && HEX64.test(id))) return null;
  return { outcome: p.outcome, at: p.at, messages: [...p.messages] };
}

/** Follows this session's turns to their end (src/turns.mjs), when it is an instance's; returns a function that stops it. */
export function watchTurnEnds({ env = process.env, onReport, own = ownClaude, watch = watchTurns }) {
  const stateDir = instanceStateDir(env);
  return stateDir ? watch({ stateDir, onReport, own: () => own(stateDir) === true }) : () => {};
}

/**
 * Watches this session and calls onChange({ own, turn }) at once and at each change; returns a function that
 * stops it. A session with no instance (no GP_INSTANCE_NAME) says own false, once. The turn is only given for
 * the instance's own claude. Until it is known to be own, own is checked every `everyMs` (start writes
 * pane-pid before it starts claude, but a race is cheap to cover); once it is, every `ownMs`.
 */
export function watchSession({ env = process.env, onChange, everyMs = 1000, ownMs = 30_000, clock = realClock, own = ownClaude, watch = watchInstance }) {
  const stateDir = instanceStateDir(env);
  let state = { own: false, turn: null };
  if (!stateDir) {
    onChange(state);
    return () => {};
  }
  let isOwn = false;
  let checkedAt = -Infinity;
  let turn = null;
  let announced = false;
  const push = () => {
    const now = clock.now();
    if (!isOwn || now - checkedAt >= ownMs) {
      checkedAt = now;
      isOwn = own(stateDir) === true;
    }
    const next = { own: isOwn, turn: isOwn ? turn : null };
    if (announced && next.own === state.own && next.turn === state.turn) return;
    announced = true;
    state = next;
    onChange(state);
  };
  const stopWatch = watch({
    stateDir,
    onTurn: (kind) => {
      turn = kind;
      push();
    },
    onDenied: () => {},
    everyMs,
    clock,
  });
  const timer = clock.setInterval(push, everyMs);
  timer?.unref?.();
  push();
  return () => {
    stopWatch();
    clock.clearInterval(timer);
  };
}
