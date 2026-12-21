// review-broker.mjs: gp-github-review's way through the review broker: the
// service at GP_SITREP_URL that holds the reviewer Apps' keys and posts a
// review for a reviewer agent it knows ("the broker" below). When
// GP_SITREP_URL is set, a review is not posted by a GitHub App key on this
// machine (the key service's GitHub slot): it is one request to the broker's
// `POST <GP_SITREP_URL>/github/review`, signed with the agent's relay key, and
// the broker posts it as the reviewer App of the repo's organisation. No App key,
// JWT or token is on this machine at all.
//
// THE REQUEST. The body is exactly {"repo","pr","head_sha","event","body"} (and "comments", the inline findings, when there are any),
// checked here first with the key service's own checks (github-review.mjs
// parseRequest), so a request the broker would refuse for its form costs none of
// the agent's ten a minute. The broker posts APPROVE or REQUEST_CHANGES only, so
// COMMENT is refused here. The Authorization is `Nostr <base64 event>`, a
// NIP-98 event of kind 27235 with exactly the tags u (the exact address),
// method (POST), payload (the sha256 of the exact body bytes) and a random
// nonce. It is signed by the first of these that is there, a signer named
// outright before one found by default:
//   1. the key service's git.sock in the --socket <folder> (a --socket folder
//      with no git.sock, a GitHub slot's, names no signer);
//   2. the key file GP_KEY_FILE names;
//   3. the key service's git.sock in the GP_KEY_SOCKET folder;
//   4. the default key file, <GP_DATA or /data>/.gp/agent.key, when this
//      process can read it (the box where the agent holds its own key file);
//   5. the one key service on this machine with a git.sock.
// A key file signs as gp-github-token signs its /github/token asks:
// nip98.mjs, GHOST Protocol's own NIP-98 signer. A key service's git.sock
// signs with its review-broker op (git-auth.mjs), for the broker's review
// endpoint at the address setup pinned, and for nothing else. The two
// addresses must be the same, or nothing is sent.
//
// THE ANSWER. Nothing is ever retried: a review may have been posted.
//   - {"ok":true,"posted":true,"review_id",...}: posted; exit 0.
//   - "posted":true with "check":"moved" (409: after the post the head moved,
//     the pull request became held or a draft, or it could not be read again):
//     printed as posted, with the review_id and a warning; exit 3, so
//     the caller notices. Any other answer with "posted":true and not ok is
//     printed as posted too, with a warning, and exits 3.
//   - {"ok":false,"check","why"}: `refused: <check>: <why>`, as the key
//     service's refusals read; exit 1.
//   - a redirect, 404 or 405 that is not the broker's answer: exit 1, not
//     posted (the request reached no review endpoint).
//   - no answer, or another one that is not the broker's: exit 1, and it says
//     it is not known whether the review was posted.
// The event and the header are never printed; what the broker says is printed
// only as printable ASCII, cut short.
//
// Only Node.js built-ins here, and nip98.mjs (nostr-tools) only on the key
// file's path: the key service's path needs no dependency.
import { createHash } from "node:crypto";
import { accessSync, constants, lstatSync, readdirSync, readFileSync } from "node:fs";
import { createConnection } from "node:net";
import { join } from "node:path";

/** The one path on the broker this client posts to, and the key service signs for. */
export const REVIEW_PATH = "/github/review";
/** The broker posts these; COMMENT is not one. */
export const BROKER_EVENTS = new Set(["APPROVE", "REQUEST_CHANGES"]);
/** The agent's own key file where it holds one: in its data folder (GP_DATA, else /data), as docker/gp/layout.mjs lays it out. */
export const defaultKeyFileOf = (env) => join(env.GP_DATA || "/data", ".gp", "agent.key");
export const GIT_SOCKET = "git.sock";
/** The request's body: the broker takes at most this many bytes. */
export const MAX_REQUEST = 128 * 1024;
/** The NIP-98 event in the header, base64: the broker takes at most this many characters. */
export const MAX_AUTH_EVENT = 8192;
/** Exit codes: posted, refused (or not known), usage, posted but the pull request changed after the post (the broker's moved). */
export const EXIT = { posted: 0, refused: 1, usage: 2, moved: 3 };
const LOOPBACK = new Set(["127.0.0.1", "localhost", "[::1]"]);
const HEX64 = /^[0-9a-f]{64}$/;
const B64 = /^[A-Za-z0-9+/]+=*$/;
const RE_CHECK = /^[a-z][a-z-]{0,29}$/;
/** The broker answers within this; it makes a token, reads the pull request, posts and reads it again. */
const WAIT_MS = 90_000;
const KEY_SERVICE_WAIT_MS = 10_000;
const ANSWER_MAX = 64 * 1024;

/**
 * The one address of the broker's review endpoint, from GP_SITREP_URL: https (or
 * http to this machine's loopback, for a test), a host and an optional port,
 * then /github/review. No path (the broker routes /github/review at its root
 * alone, so a prefixed address would only ever meet its 404), user, password,
 * query or fragment. Null when unset; throws when it is not such an address.
 * The key service pins the same address from its own settings, with this
 * same function.
 */
export function brokerReviewUrl(raw) {
  if (raw === undefined || raw === null || raw === "") return null;
  let url;
  try {
    url = new URL(raw);
  } catch {
    throw new Error("GP_SITREP_URL is not a valid URL");
  }
  if (url.protocol !== "https:" && !(url.protocol === "http:" && LOOPBACK.has(url.hostname))) throw new Error("GP_SITREP_URL must be https://");
  if (url.username || url.password || url.search || url.hash || /[?#@]/.test(String(raw))) throw new Error("GP_SITREP_URL must have no user, query or fragment");
  if (url.pathname !== "/") throw new Error("GP_SITREP_URL must have no path: the broker's address is https://<host>[:port]");
  return `${url.origin}${REVIEW_PATH}`;
}

/** A word of someone else's made safe to print: printable ASCII, at most `max` characters. */
export const printable = (s, max = 200) => String(s).replace(/[^\x20-\x7e]/g, "?").slice(0, max);

function isSocket(path) {
  try {
    return lstatSync(path).isSocket();
  } catch {
    return false;
  }
}

/** Whether this process may read `path`. */
function readable(path) {
  try {
    accessSync(path, constants.R_OK);
    return true;
  } catch {
    return false;
  }
}

/** The GP_KEY_SOCKET folder when it holds a git.sock; else null. */
function namedKeyService(env) {
  return env.GP_KEY_SOCKET && isSocket(join(env.GP_KEY_SOCKET, GIT_SOCKET)) ? env.GP_KEY_SOCKET : null;
}

/** The key service's folder whose git.sock signs: GP_KEY_SOCKET when it holds a git.sock, else the one key service here that has one; else null. */
export function keyServiceFolder(env, run = "/run/ghost-protocol-key") {
  const named = namedKeyService(env);
  if (named) return named;
  let found = [];
  try {
    found = readdirSync(run).filter((n) => isSocket(join(run, n, GIT_SOCKET)));
  } catch {
    // no key service here
  }
  return found.length === 1 ? join(run, found[0]) : null;
}

/**
 * How the request is signed: { keyFile } or { folder }, or { error }, in the
 * header's order, a signer named outright before one found by default:
 * --socket when that folder has a git.sock (a reviewer may pass --socket for
 * its GitHub slot on a box that signs with its key file, and that folder has
 * none); GP_KEY_FILE; GP_KEY_SOCKET when it has a git.sock; the default key
 * file when it is readable; the one key service found on this machine.
 */
export function chooseSigner(given, env, { run, defaultKeyFile = defaultKeyFileOf(env) } = {}) {
  if (given && isSocket(join(given, GIT_SOCKET))) return { folder: given };
  if (env.GP_KEY_FILE) return { keyFile: env.GP_KEY_FILE };
  const named = namedKeyService(env);
  if (named) return { folder: named };
  if (readable(defaultKeyFile)) return { keyFile: defaultKeyFile };
  const folder = keyServiceFolder(env, run);
  if (folder) return { folder };
  return { error: `no relay key to sign with: no key file (GP_KEY_FILE, ${defaultKeyFile}) and no key service with a ${GIT_SOCKET} (--socket <folder>, GP_KEY_SOCKET)` };
}

/** One request line to the key service's git.sock; its answer, or { ok: false, error }. */
export function askKeyService(folder, request, timeoutMs = KEY_SERVICE_WAIT_MS) {
  return new Promise((resolve) => {
    const path = join(folder, GIT_SOCKET);
    const conn = createConnection(path);
    const chunks = [];
    let size = 0;
    let done = false;
    const finish = (r) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      conn.destroy();
      resolve(r);
    };
    const timer = setTimeout(() => finish({ ok: false, error: "the key service did not answer in time" }), timeoutMs);
    conn.on("connect", () => conn.write(`${JSON.stringify(request)}\n`));
    conn.on("data", (c) => {
      size += c.length;
      if (size > ANSWER_MAX) return finish({ ok: false, error: "the key service's answer is too long" });
      chunks.push(c);
      const text = Buffer.concat(chunks).toString("utf8");
      const nl = text.indexOf("\n");
      if (nl < 0) return;
      try {
        const a = JSON.parse(text.slice(0, nl));
        finish(a && typeof a === "object" && typeof a.ok === "boolean" ? a : { ok: false, error: "the key service's answer was not one" });
      } catch {
        finish({ ok: false, error: "the key service's answer is not JSON" });
      }
    });
    conn.on("error", (e) => finish({ ok: false, error: `could not reach the key service at ${path} (${e.code ?? "error"})` }));
    conn.on("close", () => finish({ ok: false, error: "the key service closed the connection before answering" }));
  });
}

/** The base64 event for `url` and `body`, from the key file or the key service: { event } or { error }. */
async function sign(signer, url, body) {
  const payload = createHash("sha256").update(body).digest("hex");
  if (signer.keyFile) {
    let text;
    try {
      text = readFileSync(signer.keyFile, "utf8").trim();
    } catch {
      return { error: "the agent's key file cannot be read" };
    }
    if (!HEX64.test(text)) return { error: "the agent's key file does not hold a key of 64 hex characters" };
    let nip98;
    try {
      ({ nip98 } = await import("./nip98.mjs"));
    } catch {
      return { error: "GHOST Protocol's Nostr library is not installed beside this tool" };
    }
    // nip98 puts the payload's sha256 in when it is given a body; the u tag is the address as given.
    const header = nip98(text, url, "POST", url, body);
    return { event: header.slice("Nostr ".length) };
  }
  const a = await askKeyService(signer.folder, { op: "review-broker", method: "POST", url, payload });
  if (a.ok !== true) return { error: `the key service refused to sign: ${printable(typeof a.error === "string" ? a.error : "no reason given")}` };
  if (typeof a.event !== "string" || !B64.test(a.event)) return { error: "the key service's answer held no event" };
  return { event: a.event };
}

/**
 * Posts one review through the broker. `request` is the command line's
 * { repo, pr, head_sha, event, body } and, when given, its inline findings (comments). Returns the exit code (EXIT).
 */
export async function reviewViaBroker(request, { env = process.env, socket = null, json = false, out, err, run, defaultKeyFile, waitMs } = {}) {
  const refused = (why) => {
    err(`refused: ${why}\n`);
    return EXIT.refused;
  };
  let url;
  try {
    url = brokerReviewUrl(env.GP_SITREP_URL);
  } catch (e) {
    err(`gp-github-review: ${e.message}\n`);
    return EXIT.usage;
  }
  // The key service's own checks of the fields, before anything is signed or sent.
  const { parseRequest, Refusal } = await import("./github-review.mjs");
  const fields = { repo: request.repo, pr: request.pr, head_sha: request.head_sha, event: request.event, body: request.body, ...(request.comments === undefined ? {} : { comments: request.comments }) };
  try {
    parseRequest(JSON.stringify({ action: "review", ...fields }));
  } catch (e) {
    if (e instanceof Refusal) return refused(e.message);
    throw e;
  }
  if (!BROKER_EVENTS.has(fields.event)) return refused("event: the broker posts APPROVE or REQUEST_CHANGES only, never COMMENT");
  const body = JSON.stringify(fields);
  // A body of 60,000 bytes can grow when it is written as JSON (a control character takes six).
  if (Buffer.byteLength(body, "utf8") > MAX_REQUEST) return refused(`the request is longer than the broker takes (${MAX_REQUEST} bytes as JSON)`);
  const signer = chooseSigner(socket, env, { run, defaultKeyFile });
  if (signer.error) return refused(signer.error);
  const signed = await sign(signer, url, body);
  if (signed.error) return refused(signed.error);
  if (signed.event.length > MAX_AUTH_EVENT) return refused("the signed event is longer than the broker takes");
  // The key service signs only for the address it was set up with: the event's u must be this one, or the broker would refuse it.
  try {
    const ev = JSON.parse(Buffer.from(signed.event, "base64").toString("utf8"));
    const u = Array.isArray(ev?.tags) ? ev.tags.find((t) => Array.isArray(t) && t[0] === "u")?.[1] : undefined;
    if (u !== url) return refused("the key service signed for another broker address than GP_SITREP_URL: set the two alike");
  } catch {
    return refused("the key service's answer held no event");
  }
  let res;
  try {
    res = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Nostr ${signed.event}` },
      body,
      redirect: "manual",
      signal: AbortSignal.timeout(waitMs ?? WAIT_MS),
    });
  } catch {
    return refused("the broker gave no answer: it is not known whether the review was posted; read the pull request's reviews before asking again");
  }
  let a = null;
  try {
    const text = await res.text();
    a = Buffer.byteLength(text, "utf8") > ANSWER_MAX ? null : JSON.parse(text);
  } catch {
    a = null;
  }
  // As it came, but with the C1 controls and the direction marks JSON.stringify leaves as they are written as escapes.
  if (json && a !== null && typeof a === "object") out(`${JSON.stringify(a).replace(/[\u007f-\u009f\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`)}\n`);
  if (a === null || typeof a !== "object" || Array.isArray(a)) {
    // A redirect (never followed), a 404 or a 405 with no answer of the broker's: the request met no review door, so nothing was posted.
    if ((res.status >= 300 && res.status < 400) || res.status === 404 || res.status === 405) {
      return refused(`not posted: GP_SITREP_URL answered HTTP ${res.status} and no broker's answer, so the request reached no review endpoint; check GP_SITREP_URL`);
    }
    return refused(`the broker's answer was not one (HTTP ${res.status}): it is not known whether the review was posted; read the pull request's reviews before asking again`);
  }
  const where = `${fields.repo}#${fields.pr}`;
  const id = Number.isSafeInteger(a.review_id) ? a.review_id : "?";
  // ok with 200 is posted; posted:true is a posted review whatever ok and the status say. Neither is ever sent again.
  if (a.ok === true && res.status === 200) {
    if (!json) out(`posted: ${fields.event} on ${where} at ${fields.head_sha} (review ${id}${typeof a.app === "string" ? `, as ${printable(a.app, 60)}` : ""})\n`);
    return EXIT.posted;
  }
  if (a.posted === true && a.check === "moved") {
    // The broker says moved when, after its post, the head is not head_sha, the pull request became held or a draft, or it could not be read again.
    err(`posted, but the pull request changed: review ${id} on ${where} was posted at ${fields.head_sha}, and then its head moved, it became held or a draft, or the broker could not read it again (moved: ${printable(a.why ?? "no reason given")}). It is not posted again: read the pull request, and review its new head if asked\n`);
    return EXIT.moved;
  }
  // Posted, but not an answer the broker's interface names: printed as posted, and never sent again.
  if (a.posted === true) {
    err(`posted: review ${id} on ${where} was posted, but the broker's answer was not the usual one (HTTP ${res.status}${typeof a.check === "string" ? `, ${printable(a.check, 20)}` : ""}). It is not posted again: read the pull request\n`);
    return EXIT.moved;
  }
  if (typeof a.check === "string" && RE_CHECK.test(a.check)) return refused(`${a.check}: ${printable(a.why ?? "no reason given")}`);
  return refused(`the broker's answer was not one (HTTP ${res.status}): it is not known whether the review was posted; read the pull request's reviews before asking again`);
}
