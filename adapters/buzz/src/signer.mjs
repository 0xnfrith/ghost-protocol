// The signer: the one place GHOST Protocol's own programs sign with the agent's key, and the one place that reads it.
//
// A signer is what a program holds in place of the key:
//   pubkey               the agent's public key (64 hex)
//   sign(event)          a promise of the event, signed: a new object, the template is left as it is
//   encrypt(for, text)   a promise of the text encrypted to the public key `for` (NIP-44 v2). The random number (the nonce) is
//                        always made here: whoever may choose it can decrypt with it. Neither it nor the key the two share is ever given out
//   close()              forgets the key; nothing is signed after it
//
// It has two forms, and no program knows which one it holds:
//   the key in hand      (keySigner): from the environment, where launch.mjs put it for the program it started (signerFromEnv), or
//                        from the agent's key file, <GP_DATA or /data>/.gp/agent.key (agentSigner)
//   a question           (socketSigner): another user on this machine holds the key, and its key process (sign-server.mjs) answers
//                        on <folder>/sign.sock. In a GHOST Protocol container that folder is /run/gp-key (docker/keeper). Where that
//                        folder is there, no key file is ever looked for: a key process that does not answer is an error.
// Both calls answer with a promise, and a signer answers or fails within a time of its own (ANSWER_MS): a program waits for it, and
// events that must keep their order wait for the one before them (inOrder).
//
// "Is there an agent here?" is asked here too (hasAgent), never of the file.
// test/one-signer.test.mjs reads the code and names every exception.
//
// Only Node.js built-ins are imported at the top, so that asking hasAgent() loads nothing else and needs no dependency.
import { accessSync, chmodSync, constants, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { createConnection } from "node:net";
import { dirname, isAbsolute, join } from "node:path";

/** The agent's own key file, where it holds one: in its data folder (GP_DATA, else /data), as docker/gp/layout.mjs lays it out. */
export const keyFileOf = (env = process.env) => join(env.GP_DATA || "/data", ".gp", "agent.key");

/** The folder of the key process that holds the key of /data, in a GHOST Protocol container. docker/keeper makes it before anything of the agent's runs. */
export const KEY_FOLDER = "/run/gp-key";
export const SIGN_SOCKET = "sign.sock";
/** The public key of the key that is held, which the keeper writes once the key process has answered with it: there is an agent. */
const PUBKEY_FILE = "pubkey";
/** How long a question to the key process may take, a key process that is being started again included. */
export const ANSWER_MS = 10_000;
/** How long a key that was just given may take to be signed with: longer than the keeper gives a key process on a slow machine (docker/keeper, READY_SECONDS). */
const TAKEN_MS = 75_000;
const ANSWER_MAX = 2 * 1024 * 1024;
const HEX64 = /^[0-9a-f]{64}$/;

/**
 * The folder of the key process to ask, or null where the key is in hand: the one BUZZ_KEY_SOCKET names, when it has a sign.sock
 * (a server's key service has none, and nothing here changes there), else KEY_FOLDER, for the agent whose data is /data.
 */
export function keyFolder(env = process.env) {
  const named = env.BUZZ_KEY_SOCKET?.trim();
  if (named && isAbsolute(named) && (named === KEY_FOLDER || existsSync(join(named, SIGN_SOCKET)))) return named;
  return (env.GP_DATA || "/data") === "/data" && existsSync(KEY_FOLDER) ? KEY_FOLDER : null;
}

/** Whether an agent has been made here (its key may still not be one this process can use). */
export function hasAgent(env = process.env) {
  const folder = keyFolder(env);
  return existsSync(folder ? join(folder, PUBKEY_FILE) : keyFileOf(env));
}

/** Whether this process can sign with the key file `file`: for the agent's own, whether its signer can. */
export function canSignWith(file) {
  if (keyFolder() && file === keyFileOf()) return hasAgent();
  try {
    accessSync(file, constants.R_OK);
    return true;
  } catch {
    return false;
  }
}

/** A signer with the key in hand: 32 bytes (copied), or its text, 64 hex characters or nsec1. Throws a ConfigError, with fixed words, for a text that is not a key. */
export async function keySigner(secret) {
  const [{ finalizeEvent }, nip44, { parseSecretKey, publicKeyOf }] = await Promise.all([import("nostr-tools/pure"), import("nostr-tools/nip44"), import("./config.mjs")]);
  const key = secret instanceof Uint8Array ? Uint8Array.from(secret) : parseSecretKey(secret);
  let closed = false;
  const open = () => {
    if (closed) throw new Error("the signer is closed");
  };
  return Object.freeze({
    pubkey: publicKeyOf(key),
    async sign(event) {
      open();
      return finalizeEvent({ ...event }, key);
    },
    async encrypt(to, text) {
      open();
      return nip44.encrypt(text, nip44.getConversationKey(key, to));
    },
    close() {
      closed = true;
      key.fill(0);
    },
  });
}

/** One question to the key process, one line each way. Rejects with { again: true } when no answer came that a new connection could not still bring. */
function askOnce(path, line, ms) {
  return new Promise((done, failed) => {
    const socket = createConnection(path);
    const chunks = [];
    let size = 0;
    const end = (settle, value) => {
      clearTimeout(timer);
      socket.destroy();
      settle(value);
    };
    const no = (message, again) => end(failed, Object.assign(new Error(message), { again }));
    const timer = setTimeout(() => no("the key process did not answer in time", false), ms);
    socket.on("connect", () => socket.write(line));
    socket.on("data", (chunk) => {
      size += chunk.length;
      if (size > ANSWER_MAX) return no("the key process's answer is too long", false);
      chunks.push(chunk);
      if (chunk[chunk.length - 1] !== 0x0a) return;
      try {
        end(done, JSON.parse(Buffer.concat(chunks).toString("utf8")));
      } catch {
        no("the key process's answer is not JSON", false);
      }
    });
    socket.on("error", (err) => no(`could not reach the key process (${err.code ?? "error"})`, err.code !== "EACCES"));
    socket.on("close", () => no("the key process closed the connection before it answered", true));
  });
}

/** Asks until there is an answer or ANSWER_MS is over: a question may be asked twice, since the same event signed twice is one event. */
async function ask(folder, question) {
  const until = Date.now() + ANSWER_MS;
  const line = `${JSON.stringify(question)}\n`;
  for (let wait = 50; ; wait = Math.min(wait * 2, 1000)) {
    try {
      const answer = await askOnce(join(folder, SIGN_SOCKET), line, Math.max(1, until - Date.now()));
      if (typeof answer?.error === "string") throw new Error(`the key process refused: ${answer.error}`);
      return answer;
    } catch (err) {
      if (!err.again || Date.now() + wait >= until) throw err;
    }
    await new Promise((r) => setTimeout(r, wait));
  }
}

/** A signer that asks the key process at `folder`, which another user runs. It holds no key, so there is nothing here to give away. */
export async function socketSigner(folder) {
  const { pubkey } = await ask(folder, { op: "pubkey" });
  if (!HEX64.test(pubkey ?? "")) throw new Error("the key process did not say its public key");
  let closed = false;
  const open = () => {
    if (closed) throw new Error("the signer is closed");
  };
  return Object.freeze({
    pubkey,
    sign: async (event) => {
      open();
      const { event: signed } = await ask(folder, { op: "sign", event });
      if (signed?.pubkey !== pubkey) throw new Error("the key process answered with another key");
      return signed;
    },
    encrypt: async (to, text) => {
      open();
      return (await ask(folder, { op: "encrypt", to, text })).text;
    },
    close() {
      closed = true;
    },
  });
}

/**
 * The signer of a program that launch.mjs started: the key process's, where launch.mjs left its folder in BUZZ_KEY_SOCKET, else the key is taken from BUZZ_PRIVATE_KEY and removed from `env` at once, before
 * this returns its promise. `missing` is what to say when there is none.
 */
export async function signerFromEnv(env = process.env, { missing } = {}) {
  const raw = env.BUZZ_PRIVATE_KEY;
  delete env.BUZZ_PRIVATE_KEY;
  if (!raw && env.BUZZ_KEY_SOCKET) {
    const folder = keyFolder(env);
    if (folder) return socketSigner(folder);
  }
  if (!raw && missing) throw new (await import("./config.mjs")).ConfigError(missing);
  return keySigner(String(raw ?? ""));
}

/** Why the key file gave no signer: `code` is "unreadable" (no file, or not this process's to read) or, with `hexOnly`, "not-a-key". */
export class KeyFileError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

function readKeyFile(file) {
  let text;
  try {
    text = readFileSync(file, "utf8").trim();
  } catch {
    throw new KeyFileError("unreadable", "the agent's key file cannot be read");
  }
  return text;
}

/**
 * The agent's signer: the key process's where there is one, else from its key file (64 hex characters or nsec1, or with `hexOnly` only
 * the first). Rejects with a KeyFileError before anything but Node.js itself is loaded, or with keySigner's ConfigError.
 */
export async function agentSigner({ file = keyFileOf(), hexOnly = false } = {}) {
  const folder = file === keyFileOf() ? keyFolder() : null;
  if (folder) {
    if (!hasAgent()) throw new KeyFileError("unreadable", "there is no agent key here");
    return socketSigner(folder);
  }
  const text = readKeyFile(file);
  if (hexOnly && !/^[0-9a-f]{64}$/.test(text)) throw new KeyFileError("not-a-key", "the agent's key file does not hold a key of 64 hex characters");
  return keySigner(text);
}

/**
 * The key itself (64 hex), for Block's Buzz tools alone: they take only the key, in their own environment. Nothing of ours may ask
 * for it to sign with. Where a key process holds the key, nobody gets it: the tools run on its side (keyFolder, as BUZZ_KEY_SOCKET).
 */
export async function keyForBuzzTools({ file = keyFileOf() } = {}) {
  const text = readKeyFile(file);
  const { parseSecretKey } = await import("./config.mjs");
  return Buffer.from(parseSecretKey(text)).toString("hex");
}

/**
 * What `gp status` says of the key: it tries to open it, as the agent's own user. "hidden" only when the system refused that; anything
 * else, a copy at the key's old place included, is "readable".
 */
export function keyIs(env = process.env) {
  const tried = (file) => {
    try {
      accessSync(file, constants.R_OK);
      return "OK";
    } catch (err) {
      return err.code;
    }
  };
  const data = env.GP_DATA || "/data";
  return tried(join(data, ".gp-key", "agent.key")) === "EACCES" && tried(keyFileOf(env)) === "ENOENT" ? "hidden" : "readable";
}

/** Makes a new agent: its key, made here and kept in the key file. Returns the public key. The caller has asked hasAgent() first: a key is never replaced. */
export async function makeAgent() {
  const { generateSecretKey, getPublicKey } = await import("nostr-tools/pure");
  const secret = generateSecretKey();
  const pubkey = getPublicKey(secret);
  await keepKey(Buffer.from(secret).toString("hex"), { pubkey });
  secret.fill(0);
  return pubkey;
}

/**
 * Keeps a key that was given to this agent (its order service's boot answer), in the key file. Where a key process holds the key, root
 * takes it from there (docker/keeper) and the file goes: the promise resolves once the key process signs with it, and rejects when it
 * does not, or holds another key (`pubkey`, when the caller knows it).
 */
export function keepKey(text, { file = keyFileOf(), pubkey } = {}) {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.tmp-${process.pid}`;
  writeFileSync(tmp, `${text}\n`, { mode: 0o600 });
  chmodSync(tmp, 0o600);
  renameSync(tmp, file);
  const folder = file === keyFileOf() ? keyFolder() : null;
  return folder ? taken(folder, pubkey) : Promise.resolve();
}

async function taken(folder, pubkey) {
  const until = Date.now() + TAKEN_MS;
  while (!existsSync(join(folder, PUBKEY_FILE))) {
    if (Date.now() > until) throw new Error("the key was not taken over: the key process does not answer (see the container's log)");
    await new Promise((r) => setTimeout(r, 50));
  }
  const held = readFileSync(join(folder, PUBKEY_FILE), "utf8").trim();
  if (pubkey && held !== pubkey) throw new Error("this volume holds another agent key already, and a key is never replaced");
}

/** Keeps the key an env file gave the container (GP_RELAY_KEY), when it gave one. */
export function keepKeyFromEnv(env = process.env) {
  const text = (env.GP_RELAY_KEY ?? "").trim();
  if (text) keepKey(text);
}

/**
 * send(template): signs the events it is given one after the other and hands each to `publish` in that order, however long a
 * signature takes (a template may be a promise too: its place is taken now); it resolves to what `publish` answers for that event. What `publish` answers is not waited for by the next one,
 * and one that could not be signed does not hold up the rest. send.settled() resolves once every event given so far was handed over.
 */
export function inOrder(signer, publish) {
  let last = Promise.resolve();
  const send = (template) => {
    Promise.resolve(template).catch(() => {}); // it is said below, once its turn comes
    // In an object, so that the queue goes on once the event is handed over, not once the relay has answered.
    const handed = last.then(async () => signer.sign(await template)).then((event) => ({ answer: publish(event) }));
    last = handed.then(
      () => {},
      () => {},
    );
    return handed.then(({ answer }) => answer);
  };
  send.settled = () => last;
  return send;
}
