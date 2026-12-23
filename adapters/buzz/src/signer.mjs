// The signer: the one place GHOST Protocol's own programs sign with the agent's key, and the one place that reads it.
//
// A signer is what a program holds in place of the key:
//   pubkey               the agent's public key (64 hex)
//   sign(event)          a promise of the event, signed: a new object, the template is left as it is
//   encrypt(for, text)   a promise of the text encrypted to the public key `for` (NIP-44 v2). The random number (the nonce) is
//                        always made here: whoever may choose it can decrypt with it. Neither it nor the key the two share is ever given out
//   close()              forgets the key; nothing is signed after it
//
// Today it has one form, the key in hand (keySigner). Both calls answer with a promise all the same, so that a signer that asks
// another process can take its place and no program changes. A signer must answer or fail within a time of its own: a program
// waits for it, and events that must keep their order wait for the one before them (inOrder).
//
// Where the key is: in the environment, where launch.mjs put it for the program it started (signerFromEnv), or in the agent's key
// file, <GP_DATA or /data>/.gp/agent.key (agentSigner). "Is there an agent here?" is asked here too (hasAgent), never of the file.
// test/one-signer.test.mjs reads the code and names every exception.
//
// Only Node.js built-ins are imported at the top, so that asking hasAgent() loads nothing else and needs no dependency.
import { accessSync, chmodSync, constants, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

/** The agent's own key file, where it holds one: in its data folder (GP_DATA, else /data), as docker/gp/layout.mjs lays it out. */
export const keyFileOf = (env = process.env) => join(env.GP_DATA || "/data", ".gp", "agent.key");

/** Whether an agent has been made here (its key may still not be one this process can use). */
export const hasAgent = (env = process.env) => existsSync(keyFileOf(env));

/** Whether this process can sign with the key file `file`. */
export function canSignWith(file) {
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

/**
 * The signer of a program that launch.mjs started: the key is taken from BUZZ_PRIVATE_KEY and removed from `env` at once, before
 * this returns its promise. `missing` is what to say when there is none.
 */
export async function signerFromEnv(env = process.env, { missing } = {}) {
  const raw = env.BUZZ_PRIVATE_KEY;
  delete env.BUZZ_PRIVATE_KEY;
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
 * The agent's signer, from its key file (64 hex characters or nsec1, or with `hexOnly` only the first). Rejects with a KeyFileError
 * before anything but Node.js itself is loaded, or with keySigner's ConfigError.
 */
export async function agentSigner({ file = keyFileOf(), hexOnly = false } = {}) {
  const text = readKeyFile(file);
  if (hexOnly && !/^[0-9a-f]{64}$/.test(text)) throw new KeyFileError("not-a-key", "the agent's key file does not hold a key of 64 hex characters");
  return keySigner(text);
}

/**
 * The key itself (64 hex), for Block's Buzz tools alone: they take only the key, in their own environment. Nothing of ours may ask
 * for it to sign with.
 */
export async function keyForBuzzTools({ file = keyFileOf() } = {}) {
  const text = readKeyFile(file);
  const { parseSecretKey } = await import("./config.mjs");
  return Buffer.from(parseSecretKey(text)).toString("hex");
}

/** Makes a new agent: its key, made here and kept in the key file. Returns the public key. The caller has asked hasAgent() first: a key is never replaced. */
export async function makeAgent() {
  const { generateSecretKey, getPublicKey } = await import("nostr-tools/pure");
  const secret = generateSecretKey();
  keepKey(Buffer.from(secret).toString("hex"));
  const pubkey = getPublicKey(secret);
  secret.fill(0);
  return pubkey;
}

/** Keeps a key that was given to this agent (its order service's boot answer), in the key file. */
export function keepKey(text, file = keyFileOf()) {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.tmp-${process.pid}`;
  writeFileSync(tmp, `${text}\n`, { mode: 0o600 });
  chmodSync(tmp, 0o600);
  renameSync(tmp, file);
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
