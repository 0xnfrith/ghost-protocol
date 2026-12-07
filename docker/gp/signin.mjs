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
//
// A link and the verifier that makes its code useful live in one process (the sign-in program's), so a link is only ever the current one while that program runs: a new link, whether the owner asked for
// it or a restart made it, replaces the old, and a code that ends with the state of any other link is answered with the current one and never given to the sign-in. A link that is not one clean https
// address with one plain state (a terminal's escape bytes in it, say) is never posted, since nothing the owner pasted could match it: the program is asked again, and when it still gives none, the owner is told.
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
/** How many times a link is asked of the sign-in program before the owner is told there is none. */
export const LINK_TRIES = 3;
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

// The state Claude Code makes is 43 characters of base64url; a shorter or longer one is allowed here, and no other character is.
const STATE = /^[A-Za-z0-9_-]{1,128}$/;

/**
 * The state of a sign-in link, or null when it is not one: one https address in printable ASCII (no escape or control byte, no space), the OAuth authorize path, and exactly one `state` that is
 * plain. A code ends with `#` and the same state when it is the link's own.
 */
export function linkState(url) {
  if (typeof url !== "string" || url.length > 4096 || !/^https:\/\/[\x21-\x7e]+$/.test(url)) return null;
  try {
    const u = new URL(url);
    const states = u.searchParams.getAll("state");
    return /\/oauth\/authorize$/.test(u.pathname) && states.length === 1 && STATE.test(states[0]) ? states[0] : null;
  } catch {
    return null;
  }
}

/** The state a sign-in link carries ("" for what is not a link). */
export const stateOfUrl = (url) => linkState(url) ?? "";

/** The state a pasted code ends with: what follows the last `#`, up to a character a state cannot have (a full stop that ends the owner's sentence, say). "" when it has no `#`. */
export const stateOfCode = (code) => (code.includes("#") ? /^[A-Za-z0-9_-]*/.exec(code.slice(code.lastIndexOf("#") + 1))[0] : "");

/** The code as the sign-in is given it: up to `#` and the state, and nothing after the state. */
export const cleanCode = (code) => (code.includes("#") ? code.slice(0, code.lastIndexOf("#") + 1) + stateOfCode(code) : code);

const FIRST = (url) => `Your agent is ready. First it needs your own Claude account, because it runs on your plan. Open this link, sign in with your Claude account, then paste the code it shows you as a reply here:\n\n${url}`;
const FRESH = (url) => `Here is a fresh sign-in link. Open it, sign in with your Claude account, then paste the code it shows you as a reply here:\n\n${url}`;
const STALE = (url) => `That code is from an older sign-in link. Use this one, then paste its code here:\n\n${url}`;
const NUDGE = (url) => `I am waiting for your Claude sign-in before I can answer. Open this link, sign in, then paste the code it shows you here (or say "sign in to Claude" for a fresh link):\n\n${url}`;
const FAILED = 'The Claude sign-in did not work: the code may be wrong, incomplete or expired. Say "sign in to Claude" for a fresh link.';
const NO_LINK = "I could not make a Claude sign-in link, so I cannot sign in yet. Please ask whoever set this agent up for help: the program that makes the link gave me none I can use. I keep trying, and I will send the link here as soon as I have one.";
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
  let attempt = null; // { url, submit, done, cancel, settled, ok, state }: the current link, and the one sign-in program that can use a code of it
  let owed = FIRST; // the message that a new link is still to be posted with: the first one, then what the owner asked for or a code that had no link; null while the current link is posted
  let noLinkTold = false; // the owner was told there is no link, and has not been given one since
  let nudgedAt = 0;
  let lastError = ""; // a relay that is down is said once, not at every round

  // A sign-in link: a new one replaces the one there is. Each link is asked of its own sign-in program, which is ended when it is replaced. One that gives no usable link is asked again (LINK_TRIES times),
  // and the owner is told once when none comes, so that the wait is never silent about it: it goes on trying at every round, and `owed` keeps the link that is still to be posted.
  const link = async (say) => {
    owed = say;
    attempt?.cancel();
    attempt = null;
    let made = null;
    for (let tries = 0; tries < LINK_TRIES && !made; tries++) {
      const a = startLogin();
      const url = await within(Promise.race([a.url, a.done.then(() => null, () => null)]), LINK_WAIT_MS);
      const state = linkState(url);
      if (state === null) a.cancel();
      else made = { ...a, url, state, settled: false, ok: false };
    }
    if (!made) {
      if (!noLinkTold) {
        await tools.post(channel, NO_LINK);
        noLinkTold = true;
      }
      throw new Error("the sign-in gave no usable link");
    }
    noLinkTold = false;
    // The handlers hold this attempt itself: the sign-in of a link that was replaced ends later, and must not mark the link that replaced it.
    const mine = made;
    mine.done.then(() => ((mine.settled = true), (mine.ok = true)), () => (mine.settled = true));
    attempt = mine;
    await tools.post(channel, say(mine.url));
    owed = null;
    nudgedAt = now();
  };

  for (;;) {
    if (signedIn()) break;
    try {
      channel ??= await tools.channel(owner);
      if (owed) await link(owed);
      const heard = await tools.since(channel, since);
      lastError = "";
      for (const m of heard) {
        if (handled.has(m.id) || m.pubkey !== owner || m.kind !== KIND_MESSAGE) continue;
        handled.add(m.id);
        keep();
        const code = codeIn(m.content);
        if (code) {
          consumed.push(m);
          if (attempt && !attempt.settled && (!code.includes("#") || stateOfCode(code) === attempt.state)) {
            attempt.submit(cleanCode(code));
            const end = now() + CODE_WAIT_MS;
            while (!attempt.settled && !signedIn() && now() < end) await sleep(pollMs);
            if (attempt.ok || signedIn()) break;
            log("the code was not taken");
            attempt = null;
            await tools.post(channel, FAILED);
          } else if (attempt && !attempt.settled) {
            log(`a code of another link: its state is ${stateOfCode(code).length} characters, the link's is ${attempt.state.length}`); // lengths only: never a value
            await tools.post(channel, STALE(attempt.url));
          } else await link(STALE);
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
