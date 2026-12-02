// gp claude signin-buzz: the owner's Claude sign-in, over Buzz. A hosted agent that has no Claude sign-in has no Claude to answer with, and its owner is not at a terminal: this opens the owner's DM,
// posts the sign-in link there, reads the code the owner pastes back, and gives it to Claude Code's own sign-in (`gp claude login`'s, the code goes to the sign-in that made the link). It ends
// when the agent is signed in, by this or by any other way (a setup token, say), and the entrypoint then starts the agent as it does after any sign-in.
//
// Only the owner's messages count, and only in their DM with the agent: a code from anyone else is nothing, and so is a stranger's mention. Nothing here reads the owner's words for anything but a
// code and a request for a fresh link ("sign in to Claude", "/login"). The code is useless anywhere else: Claude's sign-in binds it to a verifier that stays in the process that made the link.
//
// What the owner says while the agent waits is kept on the relay, and the agent's channel reads it when it starts: this makes the channel's cursor (the adapter's state file) as the wait begins, so
// that its first catch-up goes back to there, and not to the moment the agent first runs, which would drop everything said meanwhile. The code messages are marked as delivered, so that the agent
// never reads a spent code as a message of the owner's.
//
// It talks to the relay as the agent: the DM is opened by buzz-mcp's own `dm` tool (which knows how Buzz makes one), and the messages are read and sent with the adapter's relay client.
// A relay that does not answer is tried again, for as long as the wait lasts. The helper keeps what it has handled in the volume (signin.json), so that a restart does not answer a code twice.
import { PassThrough } from "node:stream";
import { verifyEvent } from "nostr-tools/pure";
import { existsSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { GpError } from "./out.mjs";
import { L } from "./layout.mjs";
import { readJson, writeJson } from "./files.mjs";
import { adapter, GP_ROOT } from "./paths.mjs";

export const POLL_MS = 5000;
/** How long the sign-in program has to show its link. */
export const LINK_WAIT_MS = 30 * 1000;
/** The owner who says nothing new is nudged at most this often. */
export const NUDGE_MS = 5 * 60 * 1000;
/** A code that Claude has not taken, one way or the other, in this long was not taken. */
export const CODE_WAIT_MS = 2 * 60 * 1000;
const KIND_MESSAGE = 9;
const HANDLED_KEPT = 200;
const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/;
const CODE_RUN = /[A-Za-z0-9_\-#.~]{20,}/g;
const sleepMs = (ms) => new Promise((r) => setTimeout(r, ms));
const within = (promise, ms) =>
  new Promise((resolve, reject) => {
    const timer = setTimeout(() => resolve(null), ms);
    promise.then(
      (v) => (clearTimeout(timer), resolve(v)),
      (e) => (clearTimeout(timer), reject(e)),
    );
  });

/** Whether the agent has a Claude sign-in, as the entrypoint reads it: a setup token in the volume, or Claude Code's own credentials. */
export function signedInFast() {
  try {
    if (readFileSync(L.token, "utf8").trim()) return true;
  } catch {
    // none
  }
  try {
    return Boolean(JSON.parse(readFileSync(L.claudeCredentials, "utf8")).claudeAiOauth?.accessToken);
  } catch {
    return false;
  }
}

/** The code in a message: its longest unbroken run of code characters, if there is one of 20 or more. */
export function codeIn(text) {
  const runs = String(text ?? "").match(CODE_RUN) ?? [];
  return runs.sort((a, b) => b.length - a.length)[0] ?? null;
}

/** A request for a new link, in a short message: "sign in to Claude", "log in to claude", "/login". */
export const asksLogin = (text) => {
  const t = String(text ?? "");
  return t.length < 200 && (/(^|\s)\/login\b/i.test(t) || /\b(sign|log)\s?in\b[^.\n]{0,20}\bclaude\b/i.test(t));
};

/** The state a sign-in link carries; a code ends with `#` and the same state when it is the link's own. */
export const stateOfUrl = (url) => {
  try {
    return new URL(url).searchParams.get("state") ?? "";
  } catch {
    return "";
  }
};

const FIRST = (url) => `Your agent is ready. First it needs your own Claude account, because it runs on your plan. Open this link, sign in with your Claude account, then paste the code it shows you as a reply here:\n\n${url}`;
const FRESH = (url) => `Here is a fresh sign-in link. Open it, sign in with your Claude account, then paste the code it shows you as a reply here:\n\n${url}`;
const STALE = (url) => `That code is from an older sign-in link. Use this one, then paste its code here:\n\n${url}`;
const NUDGE = (url) => `I am waiting for your Claude sign-in before I can answer. Open this link, sign in, then paste the code it shows you here (or say "sign in to Claude" for a fresh link):\n\n${url}`;
const FAILED = 'The Claude sign-in did not work: the code may be wrong, incomplete or expired. Say "sign in to Claude" for a fresh link.';
const DONE = "You are signed in. I am starting now; what you wrote while you waited is waiting for me.";

/**
 * The wait. `tools` is { channel(owner) -> id, post(channel, text), since(channel, seconds) -> the channel's messages }, `startLogin()` a sign-in { url, submit(code), done, cancel() }, `signedIn()` whether
 * the agent is signed in. Returns "signed-in" when it is. `store` keeps what was handled: { load(), save(state) }; `onDone(messages)` is told the messages that were the sign-in's (codes and
 * requests for a link), once it is done, so that they are not delivered to the agent as its owner's words.
 */
export async function wait({ tools, startLogin, signedIn, owner, store, onDone = () => {}, now = Date.now, sleep = sleepMs, pollMs = POLL_MS, log = () => {} }) {
  const saved = store.load();
  const handled = new Set(saved.handled ?? []);
  const since = Number.isInteger(saved.since) ? saved.since : Math.floor(now() / 1000);
  store.save({ since, handled: [...handled] });
  const keep = () => store.save({ since, handled: [...handled].slice(-HANDLED_KEPT) });
  const consumed = [];
  let channel = null;
  let attempt = null; // { url, submit, done, cancel, settled, ok, state }
  let greeted = false; // the first link was posted: after that a new one is made when the owner asks, or sends a code that has no link
  let nudgedAt = 0;
  let lastError = ""; // a relay that is down is said once, not at every round

  // A sign-in link: a new one replaces the one there is.
  const link = async (say) => {
    attempt?.cancel();
    const a = startLogin();
    const url = await within(a.url, LINK_WAIT_MS);
    if (!url) {
      a.cancel();
      throw new Error("the sign-in gave no link");
    }
    attempt = { ...a, url, state: stateOfUrl(url), settled: false, ok: false };
    attempt.done.then(() => ((attempt.settled = true), (attempt.ok = true)), () => (attempt.settled = true));
    await tools.post(channel, say(url));
    nudgedAt = now();
  };

  for (;;) {
    if (signedIn()) break;
    try {
      channel ??= await tools.channel(owner);
      if (!greeted) {
        await link(FIRST);
        greeted = true;
      }
      const heard = await tools.since(channel, since);
      lastError = "";
      for (const m of heard) {
        if (handled.has(m.id) || m.pubkey !== owner || m.kind !== KIND_MESSAGE) continue;
        handled.add(m.id);
        keep();
        const code = codeIn(m.content);
        if (code) {
          consumed.push(m);
          if (attempt && !attempt.settled && (!code.includes("#") || code.slice(code.lastIndexOf("#") + 1) === attempt.state)) {
            attempt.submit(code);
            const end = now() + CODE_WAIT_MS;
            while (!attempt.settled && !signedIn() && now() < end) await sleep(pollMs);
            if (attempt.ok || signedIn()) break;
            log("the code was not taken");
            attempt = null;
            await tools.post(channel, FAILED);
          } else if (attempt && !attempt.settled) await tools.post(channel, STALE(attempt.url));
          else await link(STALE);
        } else if (asksLogin(m.content)) {
          consumed.push(m);
          await link(FRESH);
        } else if (now() - nudgedAt >= NUDGE_MS) {
          if (attempt && !attempt.settled) await tools.post(channel, NUDGE(attempt.url));
          else await link(NUDGE);
        }
      }
    } catch (err) {
      // The relay or the sign-in program did not answer: look again at the next round.
      const why = `${err?.message ?? err}`;
      if (why !== lastError) log(why);
      lastError = why;
    }
    if (signedIn() || attempt?.ok) break;
    await sleep(pollMs);
  }
  if (channel) await tools.post(channel, DONE).catch((err) => log(`${err?.message ?? err}`));
  onDone(consumed);
  return "signed-in";
}

/** Marks messages as delivered in the channel's state (id and time), so that the channel never gives them to the agent. */
export function markDelivered(file, messages, { State, now = () => Math.floor(Date.now() / 1000) } = {}) {
  const state = new State(file, { slack: 120, now }).load();
  for (const m of messages) state.seen.set(m.id, m.created_at);
  state.save();
}

/** Opens buzz-mcp's own `dm` tool, as the agent, and returns the channel it names. */
export async function openDm({ owner, secret, relay, authTag, mcp, env = process.env }) {
  const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
  const { StdioClientTransport } = await import("@modelcontextprotocol/sdk/client/stdio.js");
  const [command, ...args] = mcp ?? [process.execPath, join(GP_ROOT, "adapters/buzz/src/launch.mjs"), "buzz-mcp"];
  const transport = new StdioClientTransport({
    command,
    args,
    stderr: "ignore",
    env: {
      PATH: env.PATH ?? "/usr/local/bin:/usr/bin:/bin",
      HOME: env.HOME ?? "/tmp",
      ...(env.BUZZ_MCP_CACHE ? { BUZZ_MCP_CACHE: env.BUZZ_MCP_CACHE } : {}),
      BUZZ_PRIVATE_KEY: Buffer.from(secret).toString("hex"),
      BUZZ_RELAY_URL: relay,
      BUZZ_MCP_ROOT: tmpdir(),
      ...(authTag ? { BUZZ_AUTH_TAG: JSON.stringify(authTag) } : {}),
    },
  });
  const client = new Client({ name: "gp-signin", version: "1" });
  try {
    await client.connect(transport);
    const r = await client.callTool({ name: "dm", arguments: { to: [owner] } }, undefined, { timeout: 60_000 });
    const channel = UUID.exec((r.content ?? []).map((c) => c.text ?? "").join("\n"))?.[0];
    if (!channel || r.isError) throw new Error("buzz-mcp did not open the DM");
    return channel;
  } finally {
    await client.close().catch(() => {});
  }
}

/**
 * A message of the owner's, in the DM: a kind 9 event with the owner's key and the DM's `h` tag whose id and signature check. What a relay answers is not trusted until it is (the client's own
 * `query` says its events are unchecked): the link is in the DM, so the one who can open it could otherwise send a code for their own Claude account in the owner's name.
 */
export function ownerMessage(event, { owner, channel }) {
  try {
    return (
      event !== null && typeof event === "object" && event.pubkey === owner && event.kind === KIND_MESSAGE && typeof event.content === "string" && Array.isArray(event.tags) &&
      event.tags.some((t) => Array.isArray(t) && t[0] === "h" && t[1] === channel) && verifyEvent(event) === true
    );
  } catch {
    return false;
  }
}

/** The tools `wait` uses, over buzz-mcp (the DM) and the adapter's relay client (what is read and sent). */
export function buzzTools({ url, secret, authTag, owner, dm, Client }) {
  const use = async (fn) => {
    const client = await new Client({ url, secret, authTag, timeoutMs: 30_000 }).open();
    try {
      return await fn(client);
    } finally {
      client.close();
    }
  };
  return {
    channel: (who) => dm(who),
    post: (channel, text) =>
      use((c) => {
        const at = Date.now();
        return c.publish({ kind: KIND_MESSAGE, created_at: Math.floor(at / 1000), content: text, tags: [["h", channel], ["p", owner], ["ms", String(at % 1000)]] });
      }),
    since: (channel, seconds) => use(async (c) => (await c.query([{ kinds: [KIND_MESSAGE], "#h": [channel], authors: [owner], since: seconds, limit: 100 }])).filter((e) => ownerMessage(e, { owner, channel }))),
  };
}

/** The sign-in over `gp claude login`'s own: a link, then the owner's code to the process that made it. */
export function makeLogin({ login, out = () => ({}) } = {}) {
  return () => {
    const stdin = new PassThrough();
    let resolveUrl;
    const url = new Promise((r) => (resolveUrl = r));
    const sink = { header() {}, kv: (k, v) => (k === "CLAUDE_LOGIN_URL" ? resolveUrl(v) : undefined), log() {}, raw() {}, error() {}, ...out() };
    const done = login(sink, { stdin });
    done.catch(() => {});
    return { url, done, submit: (code) => stdin.write(`${code}\n`), cancel: () => stdin.end() };
  };
}

/** The agent's own settings for the wait, read from the volume: the key, the relay, the owner and the owner's tag. */
export async function settings() {
  const cfg = readJson(L.config);
  if (!cfg.relay_url || !/^[0-9a-f]{64}$/.test(cfg.owner ?? "") || !existsSync(L.key)) throw new GpError("signin-failed", "the agent is not set up: it has no relay, owner or key yet");
  const { parseSecretKey, publicKeyOf, relaySocketUrl } = await import(adapter("src/config.mjs"));
  const secret = parseSecretKey(readFileSync(L.key, "utf8").trim());
  let authTag = null;
  try {
    const t = JSON.parse(readFileSync(L.tag, "utf8"));
    if (Array.isArray(t) && t.length === 4) authTag = t;
  } catch {
    // none
  }
  return { owner: cfg.owner, relay: relaySocketUrl(cfg.relay_url), secret, agent: publicKeyOf(secret), authTag };
}

/** gp claude signin-buzz */
export async function signinBuzz(out, deps = {}) {
  const s = await (deps.settings ?? settings)();
  const { RelayClient } = await import(adapter("src/client.mjs"));
  const { State, stateFileFor } = await import(adapter("src/state.mjs"));
  const { login } = await import("./claude.mjs");
  const file = stateFileFor(L.buzz, s.relay, s.agent);
  // The channel's cursor starts here, so that what the owner says while the agent waits is read when it starts.
  new State(file, { slack: 120, now: () => Math.floor(Date.now() / 1000) }).load();
  const tools = deps.tools ?? buzzTools({ url: s.relay, secret: s.secret, authTag: s.authTag, owner: s.owner, Client: RelayClient, dm: (who) => openDm({ owner: who, secret: s.secret, relay: s.relay, authTag: s.authTag }) });
  const log = (line) => process.stderr.write(`${new Date().toISOString()} gp-signin: ${line}\n`);
  out.header();
  await wait({
    tools,
    startLogin: deps.startLogin ?? makeLogin({ login }),
    signedIn: deps.signedIn ?? signedInFast,
    owner: s.owner,
    store: { load: () => readJson(L.signin), save: (v) => writeJson(L.signin, v) },
    onDone: (messages) => markDelivered(file, messages, { State }),
    log,
    ...(deps.timing ?? {}),
  });
  out.kv("SIGNIN", "signed-in");
  return 0;
}
