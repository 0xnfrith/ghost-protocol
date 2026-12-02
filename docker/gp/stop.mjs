// gp stop: the owner stops what a hosted agent is doing, from Buzz. A message of the owner's (or of a sender they allowed) that is `!cancel` or `/stop`, and nothing else, ends the turn under way
// and the jobs it left running (a render, a transcription: the programs the image names as busy, pulse.mjs), and is answered with a reaction on that message, 🛑 when something was stopped and 👌 when
// nothing was running. The agent reads the message too, as it reads any other, and answers it in words.
//
//   gp stop watch   the entrypoint's: looks for the words every few seconds, as the agent, until it is stopped
//   gp stop now     the same stop, at once, for a person who has the container (docker exec)
//
// The turn is ended with one Escape typed into the agent's claude (its tmux pane, the one start recorded), which is Claude Code's own interrupt; a second one would open its rewind menu. A turn that
// is not under way gets none. The jobs get SIGTERM, and SIGKILL three seconds later when they are still there. The words are read only from the owner and the allowlist, as the channel reads them, and only in events whose signature checks. The channel does not matter: a stop in any channel the agent reads counts, and the reaction goes into that channel (an extra stop costs a restart; a stop that is missed is what this exists to prevent).
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { verifyEvent } from "nostr-tools/pure";
import { GpError } from "./out.mjs";
import { L, NAME } from "./layout.mjs";
import { readJson, writeJson } from "./files.mjs";
import { adapter } from "./paths.mjs";
import { busyReasons, workPids } from "./pulse.mjs";
import { readAllowlist } from "./allow.mjs";

export const POLL_MS = 4000;
export const STOP_WORDS = /^\s*(?:!cancel|\/stop)\s*$/i;
const KIND_MESSAGE = 9;
const KIND_REACTION = 7;
const HANDLED_KEPT = 200;
const sleepMs = (ms) => new Promise((r) => setTimeout(r, ms));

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

/** The stop itself. Returns what it ended: { turn, jobs }. */
export async function stopNow({ env = process.env, proc, interrupt = interruptClaude, end = endJobs } = {}) {
  const reasons = busyReasons({ env, proc });
  const turn = reasons.includes("turn") && interrupt();
  const jobs = await end(workPids(env, proc));
  return { turn: Boolean(turn), jobs };
}

/**
 * The watch. `tools` is { since(authors, seconds) -> messages, react(message, content) }, `who()` the keys whose words count (the owner and the allowlist), `stop()` the stop. Each message
 * of those keys that is only the words is stopped for and reacted to once; `store` keeps the start and what was handled, so that a restart answers nothing twice.
 */
export async function watch({ tools, who, stop, owner, store, now = Date.now, sleep = sleepMs, pollMs = POLL_MS, log = () => {} }) {
  const saved = store.load();
  const handled = new Set(saved.handled ?? []);
  const since = Number.isInteger(saved.since) ? saved.since : Math.floor(now() / 1000);
  store.save({ since, handled: [...handled] });
  let from = since; // each look starts a minute before the newest message it has read, so that it asks for what is new and not for everything since the start, and never later than the clock: a message dated ahead (signed, and so believed) must not push the look past the owner's real words
  let lastError = "";
  for (;;) {
    try {
      const keys = who();
      const messages = await tools.since(keys, from);
      lastError = "";
      for (const m of messages) from = Math.max(from, Math.min(Number.isInteger(m.created_at) ? m.created_at : 0, Math.floor(now() / 1000)) - 60);
      for (const m of messages) {
        if (handled.has(m.id) || m.kind !== KIND_MESSAGE || !keys.includes(m.pubkey) || !STOP_WORDS.test(m.content ?? "")) continue;
        handled.add(m.id);
        store.save({ since, handled: [...handled].slice(-HANDLED_KEPT) });
        const done = await stop();
        await tools.react(m, done.turn || done.jobs > 0 ? "\u{1F6D1}" : "\u{1F44C}");
        log(`stopped for a message (turn ${done.turn}, jobs ${done.jobs})`);
      }
    } catch (err) {
      const why = `${err?.message ?? err}`;
      if (why !== lastError) log(why);
      lastError = why;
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
export function stopTools({ url, secret, authTag, Client }) {
  const use = async (fn) => {
    const client = await new Client({ url, secret, authTag, timeoutMs: 30_000 }).open();
    try {
      return await fn(client);
    } finally {
      client.close();
    }
  };
  return {
    since: (authors, seconds) => use(async (c) => (await c.query([{ kinds: [KIND_MESSAGE], authors, since: seconds, limit: 50 }])).filter(signed)),
    react: (message, content) => {
      const channel = message.tags?.find((t) => t[0] === "h")?.[1];
      if (!channel) return Promise.resolve();
      return use((c) => c.publish({ kind: KIND_REACTION, created_at: Math.floor(Date.now() / 1000), content, tags: [["h", channel], ["e", message.id], ["p", message.pubkey]] }));
    },
  };
}

export async function stop(argv, out, deps = {}) {
  const [sub, ...rest] = argv;
  if (!["watch", "now"].includes(sub) || rest.length) throw new GpError("usage", "usage: gp stop watch | gp stop now", 2);
  out.header();
  if (sub === "now") {
    const done = await (deps.stopNow ?? stopNow)();
    out.kv("STOP", done.turn || done.jobs > 0 ? "stopped" : "nothing-running");
    out.kv("STOP_TURN", done.turn ? "interrupted" : "none");
    out.kv("STOP_JOBS", done.jobs);
    return 0;
  }
  const { settings } = await import("./signin.mjs");
  const s = await (deps.settings ?? settings)();
  const { RelayClient } = await import(adapter("src/client.mjs"));
  const log = (line) => process.stderr.write(`${new Date().toISOString()} gp-stop: ${line}\n`);
  await watch({
    tools: deps.tools ?? stopTools({ url: s.relay, secret: s.secret, authTag: s.authTag, Client: RelayClient }),
    who: () => [s.owner, ...readAllowlist().map((e) => e.pubkey)],
    stop: deps.stopNow ?? stopNow,
    owner: s.owner,
    store: { load: () => readJson(L.stop), save: (v) => writeJson(L.stop, v) },
    log,
    ...(deps.timing ?? {}),
  });
  return 0;
}
