// gp guard: the owner's word on the Buzz tools that delete something, for a hosted agent (the lists and the check are adapters/buzz/src/owner-guard.mjs; the hook that refuses is adapters/buzz/hooks/hosted-guard).
//
//   gp guard watch   the entrypoint's: looks for the owner's `/allow ...` messages every few seconds, as the agent, until it is stopped
//   gp guard show    what the owner has allowed now, for a person who has the container (docker exec)
//
// The owner sends `/allow <tool> ...`, `/allow all`, `/allow none` or `/allow` alone (the list), in their direct message with the agent: a message in a room is not read, because the same words there may be
// meant for another agent, and an allow that reaches one agent too many is the unsafe way to be wrong (a stop is the other way, and counts anywhere). The newest one that is signed by the owner is kept as it came,
// in /data/.gp/guard.json, and answered in its thread with the list as it now stands; the hook checks its signature and its author again on every call, so the file is only a place to keep it. Only tool names, `all`
// alone and `none` alone are taken: any other word changes nothing, and is named in the answer. Only signed events count (a relay's answer is not believed until it checks), an older message never replaces a
// newer one, and one dated ahead of the clock is not taken, so that it cannot hold back the owner's next word; the answer says so, and that the sender's clock is probably wrong.
import { GpError } from "./out.mjs";
import { L } from "./layout.mjs";
import { readJson, writeJson } from "./files.mjs";
import { adapter } from "./paths.mjs";
import { signed } from "./stop.mjs";

export const POLL_MS = 4000;
export const AHEAD_S = 300;
const KIND_MESSAGE = 9;
const HANDLED_KEPT = 200;
const sleepMs = (ms) => new Promise((r) => setTimeout(r, ms));
const lib = () => import(adapter("src/owner-guard.mjs"));
const tagged = (m, channel) => Array.isArray(m.tags) && m.tags.some((t) => Array.isArray(t) && t[0] === "h" && t[1] === channel);

/**
 * The watch. `tools` is { since(authors, seconds) -> messages, post(message, text) }, `owner` the owner's key, `channel` their direct message with the agent (the only place a word counts) and `file` where
 * the owner's `/allow` is kept. `store` keeps the start and what was handled, so that a restart answers nothing twice.
 */
export async function watch({ tools, owner, channel, file = L.guard, store, now = Date.now, sleep = sleepMs, pollMs = POLL_MS, log = () => {} }) {
  const { parseAllow, keptEvent, allowedTools, answer } = await lib();
  const saved = store.load();
  const handled = new Set(saved.handled ?? []);
  const since = Number.isInteger(saved.since) ? saved.since : Math.floor(now() / 1000);
  store.save({ since, handled: [...handled] });
  let from = since; // as gp stop's: a minute before the newest message read, and never later than the clock
  let lastError = "";
  const mark = (m) => {
    handled.add(m.id);
    store.save({ since, handled: [...handled].slice(-HANDLED_KEPT) });
  };
  // What the message does, and the words to answer it with.
  const take = (m, asked) => {
    const current = allowedTools(file, owner);
    if (m.created_at > Math.floor(now() / 1000) + AHEAD_S) {
      log("an /allow dated ahead of the clock was not taken");
      const minutes = Math.round((m.created_at - now() / 1000) / 60);
      return `I did not take that \`/allow\`: it is dated ${minutes} minutes ahead of my clock, so the clock of the computer or phone you sent it from is probably wrong. Set that clock right, then send it again.`;
    }
    if ("show" in asked) return answer(current);
    const kept = keptEvent(file, owner)?.created_at ?? 0;
    if (asked.unknown.length > 0 || m.created_at < kept) return answer(current, asked.unknown);
    writeJson(file, { event: m });
    log(`allow set (${asked.tools.length} tools)`);
    return answer(allowedTools(file, owner), asked.unknown);
  };
  for (;;) {
    try {
      const messages = await tools.since([owner], from);
      lastError = "";
      for (const m of messages) from = Math.max(from, Math.min(Number.isInteger(m.created_at) ? m.created_at : 0, Math.floor(now() / 1000)) - 60);
      // signed() again: the tools check the events they give, and a word that changes what the agent may do is checked at the place it is acted on too.
      const fresh = messages.filter((m) => !handled.has(m.id) && m.kind === KIND_MESSAGE && m.pubkey === owner && tagged(m, channel) && Number.isInteger(m.created_at) && signed(m)).sort((a, b) => a.created_at - b.created_at);
      for (const m of fresh) {
        const asked = parseAllow(m.content);
        if (!asked) continue;
        const say = take(m, asked);
        mark(m);
        await tools.post(m, say).catch((err) => log(`the answer was not posted: ${err?.message ?? err}`));
      }
    } catch (err) {
      const why = `${err?.message ?? err}`;
      if (why !== lastError) log(why);
      lastError = why;
    }
    await sleep(pollMs);
  }
}

/** The tools `watch` uses, over the adapter's relay client. */
export function guardTools({ url, signer, authTag, channel, Client }) {
  const use = async (fn) => {
    const client = await new Client({ url, signer, authTag, timeoutMs: 30_000 }).open();
    try {
      return await fn(client);
    } finally {
      client.close();
    }
  };
  const tagOf = (m, name, marker) => m.tags?.find((t) => t[0] === name && (marker === undefined || t[3] === marker))?.[1];
  return {
    since: (authors, seconds) => use(async (c) => (await c.query([{ kinds: [KIND_MESSAGE], "#h": [channel], authors, since: seconds, limit: 50 }])).filter((m) => signed(m) && tagged(m, channel))),
    // The answer goes into the thread of the message it answers, as the agent's own replies do.
    post: (message, text) => {
      const channel = tagOf(message, "h");
      if (!channel) return Promise.resolve();
      const root = tagOf(message, "e", "root") ?? tagOf(message, "e", "reply") ?? message.id;
      const at = Date.now();
      return use((c) => c.publish({ kind: KIND_MESSAGE, created_at: Math.floor(at / 1000), content: text, tags: [["h", channel], ["e", root, "", "reply"], ["p", message.pubkey], ["ms", String(at % 1000)]] }));
    },
  };
}

export async function guard(argv, out, deps = {}) {
  const [sub, ...rest] = argv;
  if (!["watch", "show"].includes(sub) || rest.length) throw new GpError("usage", "usage: gp guard watch | gp guard show", 2);
  out.header();
  if (sub === "show") {
    const owner = readJson(L.config).owner ?? "";
    const { allowedTools } = await lib();
    const allowed = [...allowedTools(L.guard, owner)].sort();
    out.kv("GUARD_OWNER", owner || "none");
    out.kv("GUARD_ALLOWED", allowed.join(",") || "none");
    return 0;
  }
  const { settings, openDm } = await import("./signin.mjs");
  const s = await (deps.settings ?? settings)();
  const { RelayClient } = await import(adapter("src/client.mjs"));
  const log = (line) => process.stderr.write(`${new Date().toISOString()} gp-guard: ${line}\n`);
  // The owner's direct message, opened by buzz-mcp's own `dm` tool, as the sign-in does. A failure ends the command, and the entrypoint starts it again.
  const channel = await (deps.openDm ?? openDm)({ owner: s.owner, relay: s.relay, authTag: s.authTag });
  await watch({
    tools: deps.tools ?? guardTools({ url: s.relay, signer: s.signer, authTag: s.authTag, channel, Client: RelayClient }),
    owner: s.owner,
    channel,
    store: { load: () => readJson(L.guardState), save: (v) => writeJson(L.guardState, v) },
    log,
    ...(deps.timing ?? {}),
  });
  return 0;
}
