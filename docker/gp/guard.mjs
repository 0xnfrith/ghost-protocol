// gp guard: the owner's word on the Buzz tools that delete something, for a hosted agent (the lists and the check are adapters/buzz/src/owner-guard.mjs; the hook that refuses is adapters/buzz/hooks/hosted-guard).
//
//   gp guard watch   the entrypoint's: looks for the owner's `/allow ...` messages every few seconds, as the agent, until it is stopped
//   gp guard show    what the owner has allowed now, for a person who has the container (docker exec)
//
// The same watch takes the owner's `/apps on` and `/apps off`, their word on the apps they connected at claude.ai (apps.mjs), by the same rules.
//
// The owner sends `/allow <tool> ...`, `/allow all`, `/allow none` or `/allow` alone (the list), in their direct message with the agent: a message in a room is not read, because the same words there may be
// meant for another agent, and an allow that reaches one agent too many is the unsafe way to be wrong (a stop is the other way, and counts anywhere). The newest one that is signed by the owner is kept as it came,
// in /data/.gp/guard.json, and answered in its thread with the list as it now stands; the hook checks its signature and its author again on every call, so the file is only a place to keep it. Only tool names, `all`
// alone and `none` alone are taken: any other word changes nothing, and is named in the answer. Only signed events count (a relay's answer is not believed until it checks), an older message never replaces a
// newer one, and one dated ahead of the clock is not taken, so that it cannot hold back the owner's next word; the answer says so, and that the sender's clock is probably wrong.
import { GpError } from "./out.mjs";
import { L } from "./layout.mjs";
import { silentBefore, readJson, writeJson } from "./files.mjs";
import { adapter } from "./paths.mjs";
import { restartNow, signed, writtenAt } from "./stop.mjs";
import { parseApps, takeApps } from "./apps.mjs";

export const POLL_MS = 4000;
export const AHEAD_S = 300;
const KIND_MESSAGE = 9;
const HANDLED_KEPT = 200;
/** The most messages one question to the relay brings: a look that comes back full asks again for the older ones. */
export const PAGE = 50;
// A relay takes only so many reads of a key at once, and the agent's own are among them: the older pages are asked for one after the other with a pause, and a page it refused is asked for again after a wait,
// so that a long catch-up goes on from where it was and ends.
const PAGE_PAUSE_MS = 200;
const PAGE_AGAIN_MS = 5000;
const PAGE_TRIES = 5;
const sleepMs = (ms) => new Promise((r) => setTimeout(r, ms));
const lib = () => import(adapter("src/owner-guard.mjs"));
const tagged = (m, channel) => Array.isArray(m.tags) && m.tags.some((t) => Array.isArray(t) && t[0] === "h" && t[1] === channel);

/**
 * The watch. `tools` is { since(authors, seconds, read, act) -> messages, post(message, text) }, `owner` the owner's key, `channel` their direct message with the agent (the only place a word counts) and `file` where
 * the owner's `/allow` is kept. `apps(asked)` does what an `/apps` asks and gives the answer (takeApps). `store` keeps the start, what was handled and when the last `/apps` that was taken was written, so that a
 * restart answers nothing twice, and how far the messages were read (`read`), so that an agent restored from a backup reads all that came after it, however many messages that is, and any other start only a look.
 */
export async function watch({ tools, owner, channel, file = L.guard, apps = async () => null, store, silent = 0, now = Date.now, sleep = sleepMs, pollMs = POLL_MS, log = () => {} }) {
  const { parseAllow, keptEvent, allowedTools, answer } = await lib();
  const saved = store.load();
  const handled = new Set(saved.handled ?? []);
  const since = Number.isInteger(saved.since) ? saved.since : Math.floor(now() / 1000);
  let appsAt = Number.isInteger(saved.apps_at) ? saved.apps_at : 0;
  let read = Number.isInteger(saved.read) ? saved.read : since;
  const save = () => store.save({ since, read, handled: [...handled].slice(-HANDLED_KEPT), ...(appsAt ? { apps_at: appsAt } : {}) });
  save();
  let from = since; // as gp stop's: a minute before the newest message read, and never later than the clock
  let lastError = "";
  const mark = (m) => {
    handled.add(m.id);
    save();
  };
  // The answer to a word dated ahead of the clock, which is not taken; null for any other.
  const ahead = (m, word) => {
    if (m.created_at <= Math.floor(now() / 1000) + AHEAD_S) return null;
    log(`an ${word} dated ahead of the clock was not taken`);
    const minutes = Math.round((m.created_at - now() / 1000) / 60);
    return `I did not take that \`${word}\`: it is dated ${minutes} minutes ahead of my clock, so the clock of the computer or phone you sent it from is probably wrong. Set that clock right, then send it again.`;
  };
  // `silent` (seconds) is when the agent's last pause ended (docs/hosted.md, "A pause"). Of the words from before it only one that takes something away is taken, for the owner took it back; nothing old gives the agent anything. Null: no answer.
  const old = (m) => m.created_at < silent;
  const takeOld = (m, asked) => {
    const current = allowedTools(file, owner);
    if (!asked.tools || asked.unknown.length > 0 || m.created_at < (keptEvent(file, owner)?.created_at ?? 0) || [...current].every((t) => asked.tools.includes(t))) return null;
    // One that names something new too can not be kept as it is: then nothing is allowed, and the answer says so.
    writeJson(file, { event: asked.tools.every((t) => current.has(t)) ? m : null });
    log("an allow from the pause took something away");
    return answer(allowedTools(file, owner));
  };
  // What the message does, and the words to answer it with.
  const take = (m, asked) => {
    const current = allowedTools(file, owner);
    const early = ahead(m, "/allow");
    if (early) return early;
    if ("show" in asked) return answer(current);
    const kept = keptEvent(file, owner)?.created_at ?? 0;
    if (asked.unknown.length > 0 || m.created_at < kept) return answer(current, asked.unknown);
    writeJson(file, { event: m });
    log(`allow set (${asked.tools.length} tools)`);
    return answer(allowedTools(file, owner), asked.unknown);
  };
  // An `/apps`: marked before it is done, because a change restarts the session and must not do so twice. Of several in one look only the newest on or off counts.
  const takeAppsWord = async (m, asked, newest) => {
    if (old(m) && asked.on !== false) return mark(m) ?? null;
    const choice = "on" in asked;
    let say = ahead(m, "/apps");
    if (!say && choice && m.created_at < appsAt) say = "I left that one: I already have a newer `/apps` from you. If you meant this one, send it again.";
    const skip = !say && choice && m !== newest;
    if (!say && choice && !skip) appsAt = m.created_at;
    mark(m);
    return say ?? (skip ? null : await apps(asked));
  };
  // Does what the words among these messages say, each once.
  const act = async (messages) => {
    // signed() again: the tools check the events they give, and a word that changes what the agent may do is checked at the place it is acted on too.
    const fresh = messages.filter((m) => !handled.has(m.id) && m.kind === KIND_MESSAGE && m.pubkey === owner && tagged(m, channel) && Number.isInteger(m.created_at) && signed(m)).sort((a, b) => writtenAt(a) - writtenAt(b));
    const newest = fresh.findLast((m) => "on" in (parseApps(m.content) ?? {}) && m.created_at <= Math.floor(now() / 1000) + AHEAD_S);
    for (const m of fresh) {
      const choice = parseApps(m.content);
      if (choice) {
        const said = await takeAppsWord(m, choice, newest);
        if (said) await tools.post(m, said).catch((err) => log(`the answer was not posted: ${err?.message ?? err}`));
        continue;
      }
      const asked = parseAllow(m.content);
      if (!asked) continue;
      const say = old(m) ? takeOld(m, asked) : take(m, asked);
      mark(m);
      if (say) await tools.post(m, say).catch((err) => log(`the answer was not posted: ${err?.message ?? err}`));
    }
  };
  for (;;) {
    try {
      // A look of several pages acts on each as it comes, the newest first, so that an older page the relay does not give holds back no `/allow none` or `/apps off` that is there; an older word never
      // replaces a newer one.
      const messages = await tools.since([owner], from, read, act);
      lastError = "";
      await act(messages);
      // Only now, when each word of this look was acted on: a look that was cut off is read again.
      for (const m of messages) from = Math.max(from, Math.min(Number.isInteger(m.created_at) ? m.created_at : 0, Math.floor(now() / 1000)) - 60);
      if (from > read) {
        read = from;
        save();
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
export function guardTools({ url, signer, authTag, channel, Client, sleep = sleepMs }) {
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
    // The messages since `seconds`. A relay gives the newest ones of a question that has more, so while an answer is full the older ones are asked for too, back to `read`, where an earlier look ended. `act` gets each page before the next is asked for.
    since: async (authors, seconds, read = seconds, act = async () => {}) => {
      const back = Math.max(seconds, read);
      const ask = (seconds, until) => use((c) => c.query([{ kinds: [KIND_MESSAGE], "#h": [channel], authors, since: seconds, ...(until === undefined ? {} : { until }), limit: PAGE }]));
      const older = async (until) => {
        for (let tries = 1; ; tries++) {
          await sleep(tries === 1 ? PAGE_PAUSE_MS : PAGE_AGAIN_MS);
          try {
            return await ask(back, until);
          } catch (err) {
            if (tries >= PAGE_TRIES) throw err;
          }
        }
      };
      const found = new Map();
      let until;
      for (let got = await ask(seconds); ; got = await older(until)) {
        const page = got.filter((m) => signed(m) && tagged(m, channel) && authors.includes(m.pubkey) && (until === undefined || m.created_at <= until));
        for (const m of page) found.set(m.id, m);
        if (got.length < PAGE || page.length === 0) break;
        // `until` takes its own second in, for the messages of that second that did not fit; a page of that one second alone is stepped over, so that each question asks for less than the one before.
        const oldest = Math.min(...page.map((m) => m.created_at));
        until = oldest === until ? oldest - 1 : oldest;
        if (until < back) break;
        await act(page);
      }
      return [...found.values()];
    },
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
    apps: deps.apps ?? ((asked) => takeApps(asked, { restart: () => restartNow(null), log })),
    store: { load: () => readJson(L.guardState), save: (v) => writeJson(L.guardState, v) },
    silent: silentBefore(L.hosted),
    log,
    ...(deps.timing ?? {}),
  });
  return 0;
}
