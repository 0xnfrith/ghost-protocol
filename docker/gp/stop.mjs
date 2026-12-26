// gp stop: the owner stops what a hosted agent is doing, from Buzz. A message of the owner's (or of a sender they allowed) that is `!cancel` or `/stop`, and nothing else, ends the turn under way
// and the jobs it left running (a render, a transcription: the programs the image names as busy, pulse.mjs), and is answered with a reaction on that message, 🛑 when something was stopped and 👌 when
// nothing was running. The agent reads the message too, as it reads any other, and answers it in words.
//
//   gp stop watch   the entrypoint's: looks for the words every few seconds, as the agent, until it is stopped. On a hosted agent it also asks its order service whether the owner pressed Buzz's own
//                   Stop button (below), every few seconds and only while the agent has work
//   gp stop now     the same stop, at once, for a person who has the container (docker exec)
//   gp stop restart the owner's restart (below), at once, for a person who has the container
//
// The owner's restart: a message of the owner's alone (not an allowed sender's) that is `!restart` or `/restart`, and nothing else, restarts the agent's session in place, for what loads only at a
// session's start (a claude.ai connector the owner just added, a plugin). It is the watch's, a process of its own, so it works when the agent is stuck in a turn. The watch leaves the next session one
// first prompt (L.restartPrompt, which the entrypoint gives to that one start), ends the agent's tmux session (restartAgent, as a new sign-in does), and reacts 🔄 on the message; the agent, started
// again, answers in that message's thread with what loaded. An agent that is not running (waiting for its sign-in) is not restarted, and the reaction is 👌; one whose start is under way (its session is not up yet) is waited for, for up to START_WAIT_MS.
//
// The owner's sign-out: `!logout` or `/logout`, and nothing else, from the owner alone and only in their direct message with this agent (the same word in a room may be meant for another), signs the agent
// out of Claude (gp claude logout), so that they can sign in the other way. It works when Claude itself answers nothing (an account with no credit, say). The reaction is 👋, 👌 when the agent waits for a
// sign-in already, and ⚠️ when it did not work; the wait then sends the sign-in link in the same DM.
//
// The owner's change to their other Claude account: `/login console` or `/login plan` (or with `!`), and nothing else, from the owner alone and only in that direct message. The old sign-in stays: this leaves
// a note of what was asked (L.signinChange) and ends the session, and the entrypoint then asks for the new sign-in in that DM (gp claude signin-buzz) before it starts the agent again, with the new one when it
// has worked and with the old one when not. The reaction is 🔑, and 👌 when the agent waits for a sign-in already (the wait reads the same words itself).
//
// The turn is ended with one Escape typed into the agent's claude (its tmux pane, the one start recorded), which is Claude Code's own interrupt; a second one would open its rewind menu. A turn that
// is not under way gets none. Claude Code runs no hook for a turn that was interrupted, so the stop itself writes the turn marker idle, as hooks/turn-state does at a normal end; Buzz's dots end with it. A message
// that came after the /stop and before the Escape may have gone into the turn that was ended: the agent is typed one line with its id (after()). The jobs get SIGTERM, and SIGKILL three seconds later when they are still there. The words are read only from the owner and the allowlist, as the channel reads them, and only in events whose signature checks. The channel does not matter: a stop in any channel the agent reads counts, and the reaction goes into that channel (an extra stop costs a restart; a stop that is missed is what this exists to prevent).
import { execFileSync } from "node:child_process";
import { readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { verifyEvent } from "nostr-tools/pure";
import { GpError } from "./out.mjs";
import { L, NAME } from "./layout.mjs";
import { silentBefore, readJson, writeJson } from "./files.mjs";
import { adapter } from "./paths.mjs";
import { busyReasons, workPids } from "./pulse.mjs";
import { readAllowlist } from "./allow.mjs";
import { booted, nip98, request } from "./hosted.mjs";
import { agentSigner, hasAgent } from "./signer.mjs";
import { agentPhase, restartAgent } from "./agentctl.mjs";
import { CHANGE_WORDS, LOGOUT_WORDS } from "./signin.mjs";
import { typeIntoClaude } from "./watch.mjs";

export const POLL_MS = 4000;
export const STOP_WORDS = /^\s*(?:!cancel|\/stop)\s*$/i;
export const RESTART_WORDS = /^\s*(?:!restart|\/restart)\s*$/i;
const RESTARTED = "\u{1F504}";
const NOT_RUNNING = "\u{1F44C}";
const SIGNED_OUT = "\u{1F44B}";
const NOT_DONE = "\u{26A0}\u{FE0F}";
const CHANGING = "\u{1F511}";
const KIND_MESSAGE = 9;
const KIND_REACTION = 7;
const HANDLED_KEPT = 200;
const PAGE = 50;
const sleepMs = (ms) => new Promise((r) => setTimeout(r, ms));
// A restart asked for while a start is under way (the state says running, claude's session is not up yet) waits this long for the session, looking this often.
export const START_WAIT_MS = 30000;
const START_STEP_MS = 500;
/** How far before the newest message a look goes back, in seconds: a message carries its sender's own clock, and one that is behind must not hide a stop. */
export const LOOK_BACK_S = 15 * 60;
/** How long Claude Code has to end its turn after the Escape, before a line is typed to it. */
const SETTLE_MS = 1000;
/** The most messages the line after a stop names. */
const TOLD_MAX = 10;

/** Ends the turn under way with one Escape in the agent's pane; true when it was sent. */
export function interruptClaude({ exec = execFileSync } = {}) {
  let pane;
  try {
    pane = readFileSync(`${L.startState}/pane-id`, "utf8").trim();
  } catch {
    return false;
  }
  if (!/^%\d+$/.test(pane)) return false;
  try {
    exec("tmux", ["-L", NAME, "send-keys", "-t", pane, "Escape"], { stdio: "ignore", timeout: 10000 });
    return true;
  } catch {
    return false;
  }
}

/** SIGTERM to each job, and SIGKILL to the ones still there after `graceMs`. Returns how many there were. */
export async function endJobs(pids, { kill = process.kill.bind(process), sleep = sleepMs, graceMs = 3000 } = {}) {
  const alive = (pid) => {
    try {
      kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };
  const sent = pids.filter((pid) => {
    try {
      kill(pid, "SIGTERM");
      return true;
    } catch {
      return false;
    }
  });
  if (sent.length === 0) return 0;
  await sleep(graceMs);
  for (const pid of sent) if (alive(pid)) kill(pid, "SIGKILL");
  return sent.length;
}

/** Writes the turn marker as hooks/turn-state does, in one step. Whoever has the container may run the stop, so the agent must be able to read it. */
function writeMarker(line) {
  const file = `${L.startState}/turn`;
  const tmp = `${L.startState}/.turn.stop.${process.pid}`;
  try {
    writeFileSync(tmp, `${line}\n`, { mode: 0o644 });
    renameSync(tmp, file);
  } catch {
    rmSync(tmp, { force: true }); // the marker stays as it was, and the stop goes on
  }
}

const readMarker = () => {
  try {
    return readFileSync(`${L.startState}/turn`, "utf8").split("\n")[0];
  } catch {
    return "";
  }
};

/**
 * Ends the turn under way, and marks it over: Claude Code runs no Stop hook for a turn a person interrupted, and a marker left on busy would make the next start (install/service/start, cut_prompt)
 * tell the agent to go on with the work its owner stopped. The marker is written before the Escape, so that it can never overwrite that of the next turn, which may begin at once (the message that
 * holds the words); it is put back when no Escape could be sent, beside a note that the turn is not to be given again.
 */
function stopTurn(interrupt) {
  const busy = readMarker();
  const idle = busy.replace(/^busy\b/, "idle");
  writeMarker(idle);
  if (interrupt()) {
    rmSync(`${L.startState}/cut-turn`, { force: true }); // the turn that was given again is over too
    return true;
  }
  // The turn may still run, or claude is not up. Either way its owner stopped it, so the next start does not give it again: start's own note says so.
  try {
    writeFileSync(`${L.startState}/cut-turn`, "stopped\n", { mode: 0o644 });
    if (readMarker() === idle) writeMarker(busy);
  } catch {
    // With no note the marker stays idle, which says the same to the next start.
  }
  return false;
}

/** The stop itself. Returns what it ended: { turn, jobs }. */
export async function stopNow({ env = process.env, proc, interrupt = interruptClaude, end = endJobs } = {}) {
  const reasons = busyReasons({ env, proc });
  const turn = reasons.includes("turn") && stopTurn(interrupt);
  rmSync(`${L.startState}/limit-wait`, { force: true }); // nor does a restart go on with what waits for a usage limit
  const jobs = await end(workPids(env, proc));
  return { turn: Boolean(turn), jobs };
}

const channelOf = (m) => m.tags?.find((t) => t[0] === "h")?.[1] ?? "";
const nameable = (m) => /^[0-9a-f]{64}$/.test(m.id ?? "") && /^[A-Za-z0-9._:-]{1,128}$/.test(channelOf(m));
/** When a message was written, in milliseconds by its sender's clock: Buzz's `ms` tag has what `created_at` leaves out. */
export const writtenAt = (m) => m.created_at * 1000 + (Number(m.tags?.find((t) => t[0] === "ms")?.[1]) || 0);

/**
 * The messages that came right after a stop and may have been lost with the turn it ended: those of the same look that no earlier look had (`seen`), not older than the last stop word in it, in a channel a stop
 * was written in or naming the agent.
 */
export function after(messages, seen, agent) {
  const words = messages.filter((m) => m.kind === KIND_MESSAGE && !seen.has(m.id));
  const stops = words.filter((m) => STOP_WORDS.test(m.content ?? ""));
  if (!stops.length) return [];
  const last = Math.max(...stops.map(writtenAt));
  const rooms = new Set(stops.map(channelOf));
  return words
    .filter((m) => !STOP_WORDS.test(m.content ?? "") && !RESTART_WORDS.test(m.content ?? "") && nameable(m) && writtenAt(m) >= last)
    .filter((m) => rooms.has(channelOf(m)) || (agent && m.tags.some((t) => t[0] === "p" && t[1] === agent)))
    .sort((a, b) => writtenAt(a) - writtenAt(b))
    .slice(-TOLD_MAX);
}

/** The line typed to the agent for them: ids alone, and nothing anybody wrote. */
export const afterLine = (messages) =>
  `[GHOST Protocol] A /stop from Buzz ended your last turn. These messages came after that /stop, and you may have lost them with the turn: ${messages.map((m) => `message ${m.id} in channel ${channelOf(m)}`).join("; ")}. Read each one now, and if it is for you and you have not answered it, act on it as on any new message. Do not go on with the work that was stopped unless one of them asks for it.`;

/** The restarted session's first prompt: where the owner asked, and what to answer there. Ids are a relay's hex and a channel's id, and nothing the owner wrote is in it. */
export function restartPrompt(message) {
  const channel = message.tags?.find((t) => t[0] === "h")?.[1] ?? "";
  const where = /^[0-9a-f]{64}$/.test(message.id ?? "") && /^[A-Za-z0-9._:-]{1,128}$/.test(channel) ? ` (their message ${message.id} in channel ${channel})` : "";
  return `Your owner restarted your session from Buzz with /restart${where}, so that what loads only at a session's start loads now. Reply in that message's thread with one short line: that you are back, and what loaded, by name: your connectors and MCP servers, and your plugins. Then go on as before.`;
}

/**
 * The owner's restart: the next session's first prompt, then the session ended. A start under way (the agent's state says running, and claude's session is not up yet: the entrypoint writes the state
 * before start launches claude) is waited for, up to START_WAIT_MS, and restarted once it is up. False, and no prompt left, when the agent was not running or its session did not come up.
 */
export async function restartNow(message, { restart = restartAgent, phase = agentPhase, sleep = sleepMs, wait = START_WAIT_MS, write = writeFileSync, remove = rmSync } = {}) {
  if (message) write(L.restartPrompt, `${restartPrompt(message)}\n`, { mode: 0o600 });
  for (let waited = 0; ; waited += START_STEP_MS) {
    if (restart()) return true;
    if (waited >= wait || phase() !== "running") break;
    await sleep(START_STEP_MS);
  }
  if (message) remove(L.restartPrompt, { force: true });
  return false;
}

/** The owner's sign-out for a message: the reaction it is answered with, or null when the message is not in the owner's DM with the agent, and is not one. */
export async function signOut(message, { dm, logout, phase = agentPhase, log = () => {} }) {
  if (message.tags?.find((t) => t[0] === "h")?.[1] !== (await dm())) return null;
  if (phase() === "needs-claude") return NOT_RUNNING;
  try {
    await logout();
    return SIGNED_OUT;
  } catch (err) {
    log(`the sign-out did not work: ${err?.message ?? err}`);
    return NOT_DONE;
  }
}

/** The owner's change to the account they name: the reaction it is answered with, or null when the message is not in the owner's DM with the agent, and is none. */
export async function changeAccount(message, { dm, phase = agentPhase, restart = restartNow, now = Date.now }) {
  if (message.tags?.find((t) => t[0] === "h")?.[1] !== (await dm())) return null;
  if (phase() !== "running") return NOT_RUNNING;
  writeJson(L.signinChange, { way: CHANGE_WORDS.exec(message.content)[1].toLowerCase(), at: new Date(now()).toISOString() });
  if (await restart(null)) return CHANGING;
  rmSync(L.signinChange, { force: true });
  return NOT_DONE;
}

/**
 * Buzz's own Stop button./**
 * Buzz's own Stop button. Buzz shows it for a hosted agent only when the plugin's agent type can interrupt, and the plugin does it through the order service (the owner's session asks, POST
 * /v1/machines/{pubkey}/interrupt), because a plugin cannot post a message as its owner. The order service keeps the request, and the machine takes it here (POST /v1/machine/stop, signed with the
 * agent's own key, an empty object for a body): true to the one call that took a request that is not older than two minutes. A volume that was not booted from an order service has none to ask.
 */
export async function takeOrderStop({ fetchImpl = fetch } = {}) {
  const h = booted();
  if (!h || !hasAgent()) return false;
  const body = "{}";
  const res = await request(h.order_url, "POST", "/v1/machine/stop", { body, authorization: await nip98(await agentSigner(), h.order_url, "POST", "/v1/machine/stop", body), fetchImpl });
  return res.status === 200 && res.body?.ok === true && res.body?.stop === true;
}

/**
 * The watch. `tools` is { since(authors, seconds, until) -> messages, react(message, content) }, `who()` the keys whose words count (the owner and the allowlist), `stop()` the stop. Each message
 * of those keys that is only the words is stopped for and reacted to once; `store` keeps the start and what was handled, so that a restart answers nothing twice. `agent` is the agent's own key, and `type`
 * types a line to it (after() says when). `silent` (seconds) is when the agent's last pause ended: of the words from before it only the owner's sign-out is taken, once. That line names the messages of the keys of `told()` alone: it carries nobody's name to the hook that keeps who began the agent's work, so on a hosted agent it is the owner's.
 */
export async function watch({ tools, who, told = who, stop, owner, store, orderStop, restart = restartNow, signOut: leave = async () => null, change = async () => null, agent, type = typeIntoClaude, working = () => true, silent = 0, now = Date.now, sleep = sleepMs, pollMs = POLL_MS, log = () => {} }) {
  const saved = store.load();
  const handled = new Set(saved.handled ?? []);
  const since = Number.isInteger(saved.since) ? saved.since : Math.floor(now() / 1000);
  // How far the messages were read, kept so that the first look after a pause finds the owner's sign-out in it however much was written since.
  let read = Number.isInteger(saved.read) ? saved.read : null;
  const save = () => store.save({ since, handled: [...handled].slice(-HANDLED_KEPT), ...(read === null ? {} : { read }) });
  save();
  let paused = silent > (read ?? since); // the pause's own messages are still to be read
  let until = silent - 1; // read back from here, a page a look
  let lastPauseError = "";
  let from = Math.max(since, silent); // each look starts LOOK_BACK_S before the newest message it has read (its sender's clock may be right and the owner's behind), so that it asks for what is new and not for everything since the start, and never later than the clock: a message dated ahead (signed, and so believed) must not push the look past the owner's real words
  let seen = new Set(); // the ids of the look before
  let lastError = "";
  let lastOrderError = "";
  for (;;) {
    let newer = []; // what came right after a stop of this look
    let ended = false; // a stop of this look ended a turn
    let restarted = false; // the session was restarted in this look: there is no claude to type to yet
    try {
      const keys = who();
      const messages = await tools.since(keys, from);
      lastError = "";
      for (const m of messages) from = Math.max(from, Math.min(Number.isInteger(m.created_at) ? m.created_at : 0, Math.floor(now() / 1000)) - LOOK_BACK_S);
      // Only the senders whose words count, whatever the relay gave.
      const named = told();
      newer = after(messages.filter((m) => keys.includes(m.pubkey) && (named.includes(m.pubkey) || STOP_WORDS.test(m.content ?? ""))), seen, agent);
      seen = new Set(messages.map((m) => m.id));
      for (const m of messages) {
        // The owner's restart: the owner's alone, never an allowed sender's.
        if (!handled.has(m.id) && m.kind === KIND_MESSAGE && m.pubkey === owner && RESTART_WORDS.test(m.content ?? "")) {
          handled.add(m.id);
          save();
          const done = await restart(m);
          restarted ||= done;
          await tools.react(m, done ? RESTARTED : NOT_RUNNING);
          log(done ? "restarted the agent's session for its owner" : "a restart was asked for, and the agent was not running");
          continue;
        }
        // The owner's sign-out, and their change to the other account: the owner's alone too.
        const account = m.kind !== KIND_MESSAGE || m.pubkey !== owner ? null : LOGOUT_WORDS.test(m.content ?? "") ? leave : CHANGE_WORDS.test(m.content ?? "") ? change : null;
        if (!handled.has(m.id) && account) {
          const answer = await account(m);
          restarted ||= Boolean(answer);
          handled.add(m.id);
          save();
          if (answer) await tools.react(m, answer);
          log(answer ? "took the owner's word on the Claude account" : "a word on the Claude account outside the owner's direct message is none");
          continue;
        }
        if (handled.has(m.id) || m.kind !== KIND_MESSAGE || !keys.includes(m.pubkey) || !STOP_WORDS.test(m.content ?? "")) continue;
        handled.add(m.id);
        save();
        const done = await stop();
        ended ||= done.turn;
        await tools.react(m, done.turn || done.jobs > 0 ? "\u{1F6D1}" : "\u{1F44C}");
        log(`stopped for a message (turn ${done.turn}, jobs ${done.jobs})`);
      }
      if (!paused && from > (read ?? 0)) {
        read = from;
        save();
      }
    } catch (err) {
      const why = `${err?.message ?? err}`;
      if (why !== lastError) log(why);
      lastError = why;
    }
    // The sign-out from a pause: after the look, one page of it and in its own try, so that it never holds back a stop, and goes on where it was after an error.
    if (paused) {
      try {
        const start = read ?? since;
        const page = (await tools.since([owner], start, until)).filter((m) => m.pubkey === owner && Number.isInteger(m.created_at) && m.created_at <= until);
        for (const m of page) {
          if (handled.has(m.id) || m.kind !== KIND_MESSAGE || !LOGOUT_WORDS.test(m.content ?? "")) continue;
          const answer = await leave(m);
          restarted ||= Boolean(answer);
          handled.add(m.id);
          save();
          if (answer) await tools.react(m, answer).catch((err) => log(`the answer was not posted: ${err?.message ?? err}`));
          log(answer ? "took the owner's sign-out from the pause" : "a word on the Claude account outside the owner's direct message is none");
        }
        // `until` takes its own second in, for what of it did not fit; a page of that one second alone is stepped over. Without a kept `read` the newest page is all.
        const oldest = Math.min(...page.map((m) => m.created_at));
        until = oldest === until ? oldest - 1 : oldest;
        if (!page.length || read === null || until < start) {
          paused = false;
          read = Math.max(silent, from);
          save();
        }
        lastPauseError = "";
      } catch (err) {
        const why = `the pause's messages: ${err?.message ?? err}`;
        if (why !== lastPauseError) log(why);
        lastPauseError = why;
      }
    }
    // After the catch, so that a reaction the relay does not take loses no order.
    if (ended && !restarted && newer.length) {
      await sleep(SETTLE_MS);
      log(type(afterLine(newer)) ? `told the agent of ${newer.length} newer messages after the stop` : "could not tell the agent of the messages after the stop");
    }
    // Buzz's Stop button, asked of the order service while there is work to stop: its own try, so that a relay that does not answer never hides a stop, and the other way round.
    if (orderStop && working()) {
      try {
        const asked = await orderStop();
        lastOrderError = "";
        if (asked) {
          const done = await stop();
          log(`stopped for Buzz's Stop button (turn ${done.turn}, jobs ${done.jobs})`);
        }
      } catch (err) {
        const why = `${err?.message ?? err}`;
        if (why !== lastOrderError) log(why);
        lastOrderError = why;
      }
    }
    await sleep(pollMs);
  }
}

/**
 * An event whose id and signature check. What a relay answers is not trusted until they do (the client's own `query` says its events are unchecked): the stop ends the owner's work, so a
 * relay that put words under the owner's key, or a time far ahead to hide the real messages, would otherwise stop the agent or blind the watch.
 */
export function signed(event) {
  try {
    return event !== null && typeof event === "object" && verifyEvent(event) === true;
  } catch {
    return false;
  }
}

/** The tools `watch` uses, over the adapter's relay client. */
export function stopTools({ url, signer, authTag, Client }) {
  const use = async (fn) => {
    const client = await new Client({ url, signer, authTag, timeoutMs: 30_000 }).open();
    try {
      return await fn(client);
    } finally {
      client.close();
    }
  };
  return {
    // The newest ones from then on, or of those not after `until`.
    since: (authors, seconds, until) => use(async (c) => (await c.query([{ kinds: [KIND_MESSAGE], authors, since: seconds, ...(until === undefined ? {} : { until }), limit: PAGE }])).filter(signed)),
    react: (message, content) => {
      const channel = message.tags?.find((t) => t[0] === "h")?.[1];
      if (!channel) return Promise.resolve();
      return use((c) => c.publish({ kind: KIND_REACTION, created_at: Math.floor(Date.now() / 1000), content, tags: [["h", channel], ["e", message.id], ["p", message.pubkey]] }));
    },
  };
}

export async function stop(argv, out, deps = {}) {
  const [sub, ...rest] = argv;
  if (!["watch", "now", "restart"].includes(sub) || rest.length) throw new GpError("usage", "usage: gp stop watch | gp stop now | gp stop restart", 2);
  out.header();
  if (sub === "restart") {
    out.kv("RESTART", (await (deps.restartNow ?? restartNow)(null)) ? "restarted" : "not-running");
    return 0;
  }
  if (sub === "now") {
    const done = await (deps.stopNow ?? stopNow)();
    out.kv("STOP", done.turn || done.jobs > 0 ? "stopped" : "nothing-running");
    out.kv("STOP_TURN", done.turn ? "interrupted" : "none");
    out.kv("STOP_JOBS", done.jobs);
    return 0;
  }
  const { settings, openDm } = await import("./signin.mjs");
  const { logout } = await import("./claude.mjs");
  const s = await (deps.settings ?? settings)();
  const { RelayClient } = await import(adapter("src/client.mjs"));
  const log = (line) => process.stderr.write(`${new Date().toISOString()} gp-stop: ${line}\n`);
  const dm = () => (deps.openDm ?? openDm)({ owner: s.owner, relay: s.relay, authTag: s.authTag });
  await watch({
    tools: deps.tools ?? stopTools({ url: s.relay, signer: s.signer, authTag: s.authTag, Client: RelayClient }),
    agent: s.agent,
    who: () => [s.owner, ...readAllowlist().map((e) => e.pubkey)],
    ...(booted() ? { told: () => [s.owner] } : {}),
    stop: deps.stopNow ?? stopNow,
    // Only a hosted agent has an order service to ask, and only while it has work: an idle agent has nothing to stop.
    ...((deps.orderStop ?? (booted() ? takeOrderStop : undefined)) ? { orderStop: deps.orderStop ?? takeOrderStop, working: deps.working ?? (() => busyReasons({ env: process.env }).length > 0) } : {}),
    owner: s.owner,
    signOut: (m) => signOut(m, { dm, logout: () => (deps.logout ?? logout)({ kv() {}, log }), log }),
    change: (m) => changeAccount(m, { dm }),
    store: { load: () => readJson(L.stop), save: (v) => writeJson(L.stop, v) },
    silent: silentBefore(L.hosted),
    log,
    ...(deps.timing ?? {}),
  });
  return 0;
}
