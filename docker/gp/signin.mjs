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
// address (on one of Claude's own hosts, on the authorize path, with one plain state: a terminal's escape bytes in it, say, make it none) is never posted: the program is asked again, and when it still gives none,
// the owner is told. Claude Code 2.1.337 prints a compact address instead of the full one, with no state in it (see COMPACT), and has a switch for the full one that login() sets; the compact address is the one
// address with no state that is a link, and a code for it has no state to match, so it goes to the current link's sign-in, and Claude's own sign-in refuses a code that is not that sign-in's (the code is bound to
// a verifier that stays in its process), which the owner is told in the words of any code that did not work.
//
// A link lives LINK_LIFE_MS (15 minutes: Claude's side does not keep one valid for ever), and the owner is told so with it. When its program ends before a code (that limit, or a crash), the link is dead, and a
// new one goes out at once, in words that say the old one expired; after a restart, the new link's words say the agent restarted. Either way the link the agent last sent is the live one, and its code is taken.
// An owner who is away is not sent links all night: after QUIET_LINKS links in a row that expired with no word of theirs, they are told once that the agent waits, and the next link goes out when they write.
//
// An agent that had a sign-in and lost it (L.signedIn, which the entrypoint keeps) waits again, while it runs or at a start: the first words then say that the sign-in ended, and only what
// the owner sends from that moment on is read, so that no old message is taken for a code. A message is dated by its sender's clock, which may be behind: so it reads LOOK_BACK_S further back, and what the relay
// already holds from before, at its first look and before its link goes out, is old and is left alone. What comes later is new, however it is dated.
import { PassThrough } from "node:stream";
import { verifyEvent } from "nostr-tools/pure";
import { existsSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { GpError } from "./out.mjs";
import { L } from "./layout.mjs";
import { readJson, writeJson } from "./files.mjs";
import { adapter, GP_ROOT } from "./paths.mjs";
import { agentSigner, hasAgent, keyFolder, keyForBuzzTools } from "./signer.mjs";

export const POLL_MS = 5000;
/** How long the sign-in program has to show its link. */
export const LINK_WAIT_MS = 30 * 1000;
/** The owner who says nothing new is nudged at most this often. */
export const NUDGE_MS = 5 * 60 * 1000;
/** How long a link lives: its sign-in program is ended after this long, and the owner is told the window with each link. A program that ends before a code (this limit, or a crash) has its link replaced at once,
 * in words that say so. */
export const LINK_LIFE_MS = 15 * 60 * 1000;
const WINDOW = `${LINK_LIFE_MS / 60_000} minutes`;
/** A code that Claude has not taken, one way or the other, in this long was not taken. */
export const CODE_WAIT_MS = 2 * 60 * 1000;
/** How many times a link is asked of the sign-in program before the owner is told there is none. */
export const LINK_TRIES = 3;
/** How many links in a row may expire with no word from the owner before the agent stops sending them. */
export const QUIET_LINKS = 3;
/** How far behind the owner's clock may be (in seconds) for their words to be read in a wait that comes after a sign-in ended. As far as a /stop may be (stop.mjs). */
export const LOOK_BACK_S = 15 * 60;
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

// A web address, with its scheme or without: what is in one is never a code.
const ADDRESS = /(?:https?:\/\/|www\.)\S+|(?:[\w-]+\.)+[a-z]{2,}\/\S*/gi;
// What may stand around a code that is a whole message: spaces, quotes, brackets, marks of emphasis.
const AROUND = /^[\s"'`<>()[\]*:,]+|[\s"'`<>()[\]*:,]+$/g;

/**
 * The code in a message, or null: a run of 20 or more code characters that has a `#` with the code before it (20 characters or more) and its state after it, in a sentence or not, or that is the whole message. Any
 * other long run (a file name, an address, a room's name) is the owner's words.
 */
export function codeIn(text) {
  const t = String(text ?? "");
  if (t.length > CODE_TEXT_MAX) return null;
  const whole = t.replace(AROUND, "");
  if (/^[A-Za-z0-9_\-.~][A-Za-z0-9_\-#.~]{19,}$/.test(whole)) return whole;
  const runs = (t.replace(ADDRESS, " ").match(CODE_RUN) ?? []).filter((r) => /^[^#]{20,}#[^#]/.test(r));
  return runs.sort((a, b) => b.length - a.length)[0] ?? null;
}

/** A longer message is the owner's words, and is not searched for a code. */
const CODE_TEXT_MAX = 2000;

const LABELLED = /^\W*(?:(?:here|this|that|the|my|your|is|it|its|it's|and|claude|sign-?in)\W+)*code\b[^A-Za-z0-9]*(?:is\b[^A-Za-z0-9]*)?[A-Za-z0-9_\-#.~]{20,}\W*$/i;

/**
 * Whether a message with no code in it was meant to give one: "address" when it has the address of one of Claude's sign-in pages, "code" when it says "Code: ..." with something that is not a whole code, or has the
 * end of the link's own code; else null.
 */
export function triedCode(text, state = "") {
  const t = String(text ?? "");
  if (t.length > CODE_TEXT_MAX) return null;
  if (LABELLED.test(t) || (state && t.includes(`#${state}`))) return "code";
  const page = (a) => {
    try {
      const u = new URL(a);
      return HOSTS.has(u.hostname) && u.pathname.includes("/oauth/");
    } catch {
      return false;
    }
  };
  return (t.match(ADDRESS) ?? []).some(page) ? "address" : null;
}

/** A request for a new link, in a short message: "sign in to Claude", "log in to claude", "/login". */
export const asksLogin = (text) => {
  const t = String(text ?? "");
  return t.length < 200 && (/(^|\s)\/login\b/i.test(t) || /\b(sign|log)\s?in\b[^.\n]{0,20}\bclaude\b/i.test(t));
};

// The state Claude Code makes is 43 characters of base64url; a shorter or longer one is allowed here, and no other character is.
const STATE = /^[A-Za-z0-9_-]{1,128}$/;
// The hosts Claude's own sign-in sends the owner to (claude.ai and claude.com for a Claude account, the platform's and the console's for the others). Exact names, read from the text of the address (what is
// between `https://` and the first `/`, in lower case letters, digits, dots and hyphens and nothing else) and then held to what `URL` reads as its host: a name that only starts or ends with one, a subdomain,
// a port, user information, a backslash, a percent-encoded character and a name in capitals are all some other address, and the owner is never sent to it.
const HOSTS = new Set(["claude.ai", "claude.com", "platform.claude.com", "console.anthropic.com"]);
const hostOf = (url) => /^https:\/\/([a-z0-9.-]+)\//.exec(String(url))?.[1];
// Claude Code 2.1.337 prints its address compacted (its own `Pkt`): the origin, `/oauth/authorize`, and a query that is ONE word and no `=`: one or two characters that say which client and which scopes, then the
// 43 characters of the PKCE challenge, which is 44 or 45 characters of base64url, and what else the address had after an `&`. The `state`, the `code_challenge` and the other fixed parameters are taken out (the site
// puts them back), so it is 79 characters on claude.ai. A word shorter than 44 is a cut address, and one that is not base64url is not Claude's: neither is a link. CLAUDE_CODE_FULL_SIGN_IN_LINK=1 makes 2.1.337
// print the full address (with its `state`), which login() asks for.
const COMPACT = /^[A-Za-z0-9_-]{44,45}(?:&.*)?$/;

/**
 * The state of a sign-in link: the one plain `state` it has, "" when it is the compact address of 2.1.337 (which has none, and is whole: see COMPACT), or null when it is not a link. A link is one https address in
 * printable ASCII (no escape or control byte, no space, no backslash) on one of HOSTS read from its text (so no port and no user information: no `:` or `@` can come before the path), with no fragment, on the OAuth authorize path. An address with no state
 * that is not the compact one is a cut or a strange address, and is not a link. A code ends with `#` and the same state when it is the link's own.
 */
export function linkState(url) {
  if (typeof url !== "string" || url.length > 4096 || !/^https:\/\/[\x21-\x5b\x5d-\x7e]+$/.test(url)) return null;
  const host = hostOf(url);
  if (host === undefined || !HOSTS.has(host)) return null;
  try {
    const u = new URL(url);
    if (u.hostname !== host || u.hash !== "" || !/\/oauth\/authorize$/.test(u.pathname)) return null;
    const states = u.searchParams.getAll("state");
    if (states.length > 1) return null;
    if (states.length === 1) return STATE.test(states[0]) ? states[0] : null;
    return COMPACT.test(u.search.slice(1)) ? "" : null;
  } catch {
    return null;
  }
}

/** What an address that is not usable looked like, as words and counts and no value of it: for the log. */
const shapeOf = (url) => {
  let parts = "";
  try {
    // Said as yes and no, never as a name or a value: whether the host is one of Claude's, whether the path is the authorize path, how many states.
    const u = new URL(String(url));
    parts = `, host ${HOSTS.has(hostOf(url)) && u.hostname === hostOf(url) ? "allowed" : "not allowed"}, authorize path ${/\/oauth\/authorize$/.test(u.pathname) ? "yes" : "no"}, ${u.searchParams.getAll("state").length} state parameters, compact form ${COMPACT.test(u.search.slice(1)) ? "yes" : "no"}`;
  } catch {
    parts = ", not an address that can be read";
  }
  return `${String(url).length} characters, ${(String(url).match(/https:\/\//g) ?? []).length} addresses, control bytes ${/[\x00-\x1f\x7f]/.test(url) ? "yes" : "no"}, characters that are not ASCII ${/[^\x00-\x7f]/.test(url) ? "yes" : "no"}${parts}`;
};

/** The state a sign-in link carries ("" for what has none, and for what is not a link). */
export const stateOfUrl = (url) => linkState(url) ?? "";

/** The state a pasted code ends with: what follows the last `#`, up to a character a state cannot have (a full stop that ends the owner's sentence, say). "" when it has no `#`. */
export const stateOfCode = (code) => (code.includes("#") ? /^[A-Za-z0-9_-]*/.exec(code.slice(code.lastIndexOf("#") + 1))[0] : "");

/** The code as the sign-in is given it: up to `#` and the state, and nothing after the state. */
export const cleanCode = (code) => (code.includes("#") ? code.slice(0, code.lastIndexOf("#") + 1) + stateOfCode(code) : code);

const FIRST = (url) => `Your agent is ready. First it needs your own Claude account, because it runs on your plan. Open this link, sign in with your Claude account, then paste the code it shows you as a reply here, within ${WINDOW}:\n\n${url}`;
const ENDED = (url) =>
  `Your agent's Claude sign-in has ended, so I can't answer until you sign in again. Open this link, sign in with your Claude account, then paste the code it shows you as a reply here, within ${WINDOW}. If you have just written to me, please send that again afterwards:\n\n${url}`;
const FRESH = (url) => `Here is a fresh sign-in link. Open it, sign in with your Claude account, then paste the code it shows you as a reply here, within ${WINDOW}:\n\n${url}`;
const STALE = (url) => `That code is from an older sign-in link. Use this one, then paste its code here:\n\n${url}`;
const EXPIRED = (url) => `That link expired after ${WINDOW}. Here is a fresh one; paste its code within ${WINDOW}:\n\n${url}`;
const RESTARTED = (url) => `I restarted, so the sign-in link I sent before no longer works. Here is a fresh one; paste its code within ${WINDOW}:\n\n${url}`;
const NUDGE = (url) => `I am waiting for your Claude sign-in before I can answer. Open this link, sign in, then paste the code it shows you here (or say "sign in to Claude" for a fresh link):\n\n${url}`;
const NOT_CODE = (url) => `I could not find the whole code in that. Open this link, sign in, then copy the code the page shows you and paste it here with nothing else:\n\n${url}`;
const WAITING = 'That link expired too, so I will send no more until I hear from you. When you are ready, write "sign in to Claude" here and I will send a fresh link.';
const FAILED = 'The Claude sign-in did not work: the code may be wrong, incomplete or expired. Say "sign in to Claude" for a fresh link.';
const NO_LINK = (reason) =>
  `I could not make a Claude sign-in link, so I cannot sign in yet. Please ask whoever set this agent up for help: the program that makes the link gave me none I can use. I keep trying, and I will send the link here as soon as I have one.${reason ? `\n\nFor whoever helps: ${reason}` : ""}`;
// The welcome: the one message after an accepted code, in the same DM. It says the sign-in worked and the agent is online, says hello, and gets things moving (the owner's row on the first production run).
// What the owner wrote while they waited is answered next: the agent's channel reads the DM from before the sign-in (docs/hosted.md, "The owner's Claude sign-in").
export const WELCOME = "Signed in, and I'm online. Hello! What would you like to start with? (Anything you wrote while you waited is next in line for me.)";

/**
 * The wait. `tools` is { channel(owner) -> id, post(channel, text), since(channel, seconds) -> the channel's messages }, `startLogin()` a sign-in { url, submit(code), done, cancel() }, `signedIn()` whether
 * the agent is signed in. Returns "signed-in" when it is. `store` keeps what was handled: { load(), save(state) }; `onDone(messages)` is told the messages that were the sign-in's (codes and
 * requests for a link), once it is done, so that they are not delivered to the agent as its owner's words. `again` is a wait for a new sign-in after one that ended.
 */
export async function wait({ tools, startLogin, signedIn, owner, store, onDone = () => {}, now = Date.now, sleep = sleepMs, pollMs = POLL_MS, log = () => {}, from, again = false }) {
  const saved = store.load();
  const handled = new Set(saved.handled ?? []);
  // Where the owner's words are read from: `from` (in seconds) when the caller says, which is the channel's cursor, or now.
  const start = Number.isInteger(from) ? from : Math.floor(now() / 1000);
  const since = Number.isInteger(saved.since) ? saved.since : again ? start - LOOK_BACK_S : start;
  // In a later wait, until its first look: what is there from before it began is still to be told from what is new. Kept, so that a restart after that look takes nothing new for old.
  let sorting = Number.isInteger(saved.since) ? saved.sorting === true : again;
  // Whether a link was posted before: a wait that starts again after one (a restart) has lost that link's sign-in program, and says so with the new one.
  let linked = saved.linked === true;
  // How many links in a row expired with no word from the owner. At QUIET_LINKS no link is sent until they write, after a restart too.
  let quiet = Number.isInteger(saved.quiet) ? saved.quiet : 0;
  const keep = () => store.save({ since, handled: [...handled].slice(-HANDLED_KEPT), linked, quiet, ...(sorting ? { sorting } : {}) });
  keep();
  const consumed = [];
  let channel = null;
  let attempt = null; // { url, submit, done, cancel, settled, ok, state }: the current link, and the one sign-in program that can use a code of it
  let owed = quiet >= QUIET_LINKS ? null : linked ? RESTARTED : again ? ENDED : FIRST; // the message that a new link is still to be posted with: the first one, then what the owner asked for or a code that had no link; null while the current link is posted
  let noLinkTold = false; // the owner was told there is no link, and has not been given one since
  let nudgedAt = 0;
  let lastError = ""; // a relay that is down is said once, not at every round
  let unsent = null; // { text, of }: a word to the owner that the relay has not taken yet, and the link it is about (null: none)

  // A word to the owner that is no new link. One the relay does not take is sent again at the next round; the owner may then read it twice, when only the relay's answer was lost.
  const tell = async (text, of = null) => {
    unsent = { text, of };
    await tools.post(channel, text);
    unsent = null;
  };

  // A sign-in link: a new one replaces the one there is. Each link is asked of its own sign-in program, which is ended when it is replaced. One that gives no usable link is asked again (LINK_TRIES times),
  // and the owner is told once when none comes, so that the wait is never silent about it: it goes on trying at every round, and `owed` keeps the link that is still to be posted.
  const link = async (say) => {
    owed = say;
    attempt?.cancel();
    attempt = null;
    let made = null;
    const why = []; // what each try that gave no usable link looked like, for the log: shapes and the program's own words, never a value
    let lastWhy = []; // the same for the last try, for the word to the owner
    for (let tries = 0; tries < LINK_TRIES && !made; tries++) {
      const a = startLogin();
      const url = await within(Promise.race([a.url, a.done.then(() => null, () => null)]), LINK_WAIT_MS);
      const state = linkState(url);
      if (state === null) {
        lastWhy = [url === null || url === undefined ? "no address came, within the time or before the sign-in program ended" : `an address that is not usable (${shapeOf(url)})`];
        for (const line of a.said?.() ?? []) lastWhy.push(`the sign-in program said: ${line}`);
        why.push(...lastWhy);
        a.cancel();
      } else made = { ...a, url, state, settled: false, ok: false };
    }
    if (!made) {
      // Said once, to the log and to the owner: a wait that goes on failing does not fill the log or the DM. The owner's words are the last try's, cut short, and never hold an address.
      if (!noLinkTold) {
        for (const line of why) log(line);
        await tools.post(channel, NO_LINK(lastWhy.join("; ").slice(0, REASON_LENGTH)));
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
    if (!linked) {
      linked = true;
      keep();
    }
    nudgedAt = now();
  };

  for (;;) {
    if (signedIn()) break;
    try {
      channel ??= await tools.channel(owner);
      if (sorting) {
        for (const m of await tools.since(channel, since)) if (m.created_at < since + LOOK_BACK_S) handled.add(m.id);
        sorting = false;
        keep();
      }
      // The current link's sign-in program ended by itself, with no code given to it (LINK_LIFE_MS, or a crash): its link is dead, so a new one goes out now, and the owner never pastes a code for a link
      // that can no longer take it.
      if (!owed && attempt && attempt.settled && !attempt.ok) {
        quiet++;
        keep();
        if (quiet < QUIET_LINKS) {
          log("the sign-in program of the current link ended by itself: a new link is sent");
          owed = EXPIRED;
        } else {
          log(`${quiet} links in a row expired with no word from the owner: no link is sent until they write`);
          attempt = null;
          await tell(WAITING);
        }
      }
      // A word about a link that is gone is not sent any more: the new link's own words are.
      if (unsent?.of && (unsent.of !== attempt || unsent.of.settled)) unsent = null;
      if (unsent) await tell(unsent.text, unsent.of);
      if (owed) await link(owed);
      const heard = await tools.since(channel, since);
      lastError = "";
      for (const m of heard) {
        if (handled.has(m.id) || m.pubkey !== owner || m.kind !== KIND_MESSAGE) continue;
        handled.add(m.id);
        quiet = 0;
        keep();
        const live = attempt && !attempt.settled;
        const code = codeIn(m.content);
        const tried = code ? null : triedCode(m.content, live ? attempt.state : "");
        if (code) {
          consumed.push(m);
          // A link with no state has none for a code to match: the code goes to its sign-in, which takes it only if it is its own (Claude's own check).
          if (attempt && !attempt.settled && (attempt.state === "" || !code.includes("#") || stateOfCode(code) === attempt.state)) {
            attempt.submit(cleanCode(code));
            const end = now() + CODE_WAIT_MS;
            while (!attempt.settled && !signedIn() && now() < end) await sleep(pollMs);
            if (attempt.ok || signedIn()) break;
            log("the code was not taken");
            attempt = null;
            await tell(FAILED);
          } else if (attempt && !attempt.settled) {
            log(`a code of another link: its state is ${stateOfCode(code).length} characters, the link's is ${attempt.state.length}`); // lengths only: never a value
            await tell(STALE(attempt.url), attempt);
          } else await link(STALE);
        } else if (asksLogin(m.content)) {
          consumed.push(m);
          await link(FRESH);
        } else if (tried) {
          // The address of the code page, or a code that is not whole: the link again, at once. Words beside an address are the agent's to read.
          if (tried === "code" || m.content.replace(ADDRESS, "").trim() === "") consumed.push(m);
          if (live) await tell(NOT_CODE(attempt.url), attempt);
          else await link(NOT_CODE);
        } else if (!live) await link(NUDGE);
        else if (now() - nudgedAt >= NUDGE_MS) await tell(NUDGE(attempt.url), attempt);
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
  if (channel) await tools.post(channel, WELCOME).catch((err) => log(`${err?.message ?? err}`));
  onDone(consumed);
  return "signed-in";
}

/** Marks messages as delivered in the channel's state (id and time), so that the channel never gives them to the agent. */
export function markDelivered(file, messages, { State, now = () => Math.floor(Date.now() / 1000) } = {}) {
  const state = new State(file, { slack: 120, now }).load();
  for (const m of messages) state.seen.set(m.id, m.created_at);
  state.save();
}

/**
 * Opens buzz-mcp's own `dm` tool, as the agent, and returns the channel it names. That tool is Block's and takes the key itself: the
 * signer gives it for this alone, when no `secret` (32 bytes, a test's) is passed. Where a key process holds the key, the tool runs on its side.
 */
export async function openDm({ owner, secret, relay, authTag, mcp, env = process.env }) {
  const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
  const { StdioClientTransport } = await import("@modelcontextprotocol/sdk/client/stdio.js");
  const [command, ...args] = mcp ?? [process.execPath, join(GP_ROOT, "adapters/buzz/src/launch.mjs"), "buzz-mcp"];
  const folder = secret ? null : keyFolder();
  const transport = new StdioClientTransport({
    command,
    args,
    stderr: "ignore",
    env: {
      PATH: env.PATH ?? "/usr/local/bin:/usr/bin:/bin",
      HOME: env.HOME ?? "/tmp",
      ...(env.BUZZ_MCP_CACHE ? { BUZZ_MCP_CACHE: env.BUZZ_MCP_CACHE } : {}),
      ...(folder ? { BUZZ_KEY_SOCKET: folder } : {
        BUZZ_PRIVATE_KEY: secret ? Buffer.from(secret).toString("hex") : await keyForBuzzTools(),
      }),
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
export function buzzTools({ url, signer, authTag, owner, dm, Client }) {
  const use = async (fn) => {
    const client = await new Client({ url, signer, authTag, timeoutMs: 30_000 }).open();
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

/** How many of the sign-in program's own lines are kept to say why no link came, and how long each may be. */
export const SAID_KEPT = 12;
export const SAID_LENGTH = 200;
/** How much of the reason no link came goes into the word to the owner. */
export const REASON_LENGTH = 400;

/**
 * The sign-in over `gp claude login`'s own: a link, then the owner's code to the process that made it. `said()` is what the program wrote before a code was given to it (its last SAID_KEPT lines,
 * with every address taken out of them), for the log when no usable link came. A line that comes after the code went in is never kept: it could say the code back.
 */
export function makeLogin({ login, out = () => ({}) } = {}) {
  return () => {
    const stdin = new PassThrough();
    let resolveUrl;
    let sent = false;
    const said = [];
    const url = new Promise((r) => (resolveUrl = r));
    const note = (line) => {
      if (sent) return;
      said.push(String(line).replace(/^claude: /, "").replace(/https?:\/\/\S+/g, "<address>").slice(0, SAID_LENGTH));
      if (said.length > SAID_KEPT) said.shift();
    };
    const sink = { header() {}, kv: (k, v) => (k === "CLAUDE_LOGIN_URL" ? resolveUrl(v) : undefined), log: note, raw() {}, error() {}, ...out() };
    // The program lives as long as the link does (LINK_LIFE_MS, the window the owner is told), and is then ended: the wait sends a new link at once.
    const done = login(sink, { stdin, timeoutMs: LINK_LIFE_MS });
    done.catch(() => {});
    return {
      url,
      done,
      submit: (code) => {
        sent = true;
        return stdin.write(`${code}\n`);
      },
      cancel: () => stdin.end(),
      said: () => said.slice(),
    };
  };
}

/** The agent's own settings for the wait, read from the volume: the signer, the relay, the owner and the owner's tag. */
export async function settings() {
  const cfg = readJson(L.config);
  if (!cfg.relay_url || !/^[0-9a-f]{64}$/.test(cfg.owner ?? "") || !hasAgent()) throw new GpError("signin-failed", "the agent is not set up: it has no relay, owner or key yet");
  const { relaySocketUrl } = await import(adapter("src/config.mjs"));
  const signer = await agentSigner();
  let authTag = null;
  try {
    const t = JSON.parse(readFileSync(L.tag, "utf8"));
    if (Array.isArray(t) && t.length === 4) authTag = t;
  } catch {
    // none
  }
  return { owner: cfg.owner, relay: relaySocketUrl(cfg.relay_url), signer, agent: signer.pubkey, authTag };
}

/** How long before the box booted the owner's words are read from: the agent is in Buzz from its Create, minutes before its box is up. */
export const BEFORE_BOOT_S = 3600;

/** Where the channel's cursor and the wait start, in seconds: an hour before the box booted (`hosted.json`'s `booted_at`), or now when that is not known. Never later than now. */
export function waitFrom(bootedAt, nowMs) {
  const nowS = Math.floor(nowMs / 1000);
  const booted = typeof bootedAt === "string" ? Date.parse(bootedAt) : NaN;
  return Number.isFinite(booted) ? Math.min(nowS, Math.floor(booted / 1000) - BEFORE_BOOT_S) : nowS;
}

/** gp claude signin-buzz */
export async function signinBuzz(out, deps = {}) {
  const s = await (deps.settings ?? settings)();
  const { RelayClient } = await import(adapter("src/client.mjs"));
  const { State, stateFileFor } = await import(adapter("src/state.mjs"));
  const { login } = await import("./claude.mjs");
  const file = stateFileFor(L.buzz, s.relay, s.agent);
  // The channel's cursor starts before the box booted, so that what the owner says before the wait (as soon as Buzz shows the agent, while
  // its box is still being made) and during it is read when the agent starts. An agent's key is new with its box, so nothing older is
  // there to replay; a cursor already made is kept.
  // A sign-in that ended, on a box that has been up for long: the owner's words are read from now on, and what came before was the agent's.
  const again = (deps.again ?? existsSync(L.signedIn)) === true;
  const from = again ? Math.floor(Date.now() / 1000) : waitFrom(readJson(L.hosted).booted_at, Date.now());
  new State(file, { slack: 120, now: () => from }).load();
  const tools = deps.tools ?? buzzTools({ url: s.relay, signer: s.signer, authTag: s.authTag, owner: s.owner, Client: RelayClient, dm: (who) => openDm({ owner: who, relay: s.relay, authTag: s.authTag }) });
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
    from,
    again,
    ...(deps.timing ?? {}),
  });
  out.kv("SIGNIN", "signed-in");
  return 0;
}
