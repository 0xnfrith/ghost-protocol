// Configuration for the Buzz channel, read from environment variables.
//
// Every error message here is fixed text. A message never repeats the value
// it rejects, because a misplaced secret must not reach a log.
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { getPublicKey } from "nostr-tools/pure";
import { bytesToHex, hexToBytes } from "nostr-tools/utils";
import { decode } from "nostr-tools/nip19";

const HEX64 = /^[0-9a-f]{64}$/;
const HEX128 = /^[0-9a-f]{128}$/;

export class ConfigError extends Error {}

/** A value that is empty, or a `${...}` placeholder nobody filled in, is unset. */
export function setting(env, name) {
  const value = env[name]?.trim();
  if (!value || /^\$\{[^}]*\}$/.test(value)) return undefined;
  return value;
}

/**
 * When a hosted agent's last pause ended, in Unix seconds, or 0 (docs/hosted.md, "A pause"): the container keeps it in hosted.json, beside the owner's guard (GP_GUARD_FILE). What was written before then is never delivered. It is
 * read at each subscription, because the file changes while the channel runs.
 */
export function silentBefore(guardFile) {
  if (!guardFile) return 0;
  try {
    const at = JSON.parse(readFileSync(join(dirname(guardFile), "hosted.json"), "utf8")).silent_before;
    return Number.isSafeInteger(at) && at > 0 ? at : 0;
  } catch {
    return 0;
  }
}

/** Parses a secret key given as 64 hex characters or as nsec1. */
export function parseSecretKey(raw) {
  const value = typeof raw === "string" ? raw.trim() : "";
  if (HEX64.test(value.toLowerCase())) return hexToBytes(value.toLowerCase());
  if (value.startsWith("nsec1")) {
    let decoded;
    try {
      decoded = decode(value);
    } catch {
      throw new ConfigError("the private key is not a valid nsec1 key");
    }
    if (decoded.type !== "nsec") throw new ConfigError("the private key is not a valid nsec1 key");
    return decoded.data;
  }
  throw new ConfigError("the private key must be 64 hex characters or an nsec1 key");
}

/** Parses a public key given as 64 hex characters or as npub1. */
export function parsePublicKey(raw, label) {
  const value = raw.trim();
  if (HEX64.test(value.toLowerCase())) return value.toLowerCase();
  if (value.startsWith("npub1")) {
    try {
      const decoded = decode(value);
      if (decoded.type === "npub") return decoded.data;
    } catch {
      // fall through to the fixed message
    }
  }
  throw new ConfigError(`${label} must be 64 hex characters or an npub1 key`);
}

export function publicKeyOf(secret) {
  const pk = getPublicKey(secret);
  return typeof pk === "string" ? pk : bytesToHex(pk);
}

const AUTH_TAG_SHAPE =
  'BUZZ_AUTH_TAG must be the owner\'s NIP-OA auth tag as JSON: ["auth", "<owner public key, 64 hex>", "<conditions>", "<signature, 128 hex>"]';

/**
 * The owner's NIP-OA `auth` tag from BUZZ_AUTH_TAG, or undefined when it is
 * unset. The value is the tag itself as one JSON array, the same as Block's
 * buzz-mcp reads from the same variable:
 *   ["auth", <owner public key, 64 lowercase hex>, <conditions>, <signature, 128 lowercase hex>]
 * Only the shape is checked here; the relay checks the signature and the
 * conditions. The tag is public (it rides on every event the agent signs),
 * but like every other setting it is never repeated in an error.
 */
export function parseAuthTag(env, ownPubkey) {
  const raw = setting(env, "BUZZ_AUTH_TAG");
  if (raw === undefined) return undefined;
  let tag;
  try {
    tag = JSON.parse(raw);
  } catch {
    throw new ConfigError(AUTH_TAG_SHAPE);
  }
  const wellFormed =
    Array.isArray(tag) &&
    tag.length === 4 &&
    tag.every((part) => typeof part === "string") &&
    tag[0] === "auth" &&
    HEX64.test(tag[1]) &&
    HEX128.test(tag[3]);
  if (!wellFormed) throw new ConfigError(AUTH_TAG_SHAPE);
  if (tag[1] === ownPubkey) {
    throw new ConfigError("BUZZ_AUTH_TAG names the agent's own key as its owner; NIP-OA needs the owner to be another key");
  }
  return tag;
}

/** The relay's http(s) address, where it serves its NIP-11 document. */
export function relayHttpUrl(socketUrl) {
  return socketUrl.replace(/^ws/, "http");
}

/** Turns an http(s) or ws(s) relay address into the websocket URL. */
export function relaySocketUrl(raw) {
  let url;
  try {
    url = new URL(raw);
  } catch {
    throw new ConfigError("BUZZ_RELAY_URL is not a valid URL");
  }
  const scheme = { "http:": "ws:", "https:": "wss:", "ws:": "ws:", "wss:": "wss:" }[url.protocol];
  if (!scheme) throw new ConfigError("BUZZ_RELAY_URL must start with https://, http://, wss:// or ws://");
  url.protocol = scheme;
  return url.toString().replace(/\/$/, "");
}

function positiveInt(env, name, fallback) {
  const value = setting(env, name);
  if (value === undefined) return fallback;
  const n = Number(value);
  if (!Number.isInteger(n) || n <= 0) throw new ConfigError(`${name} must be a positive whole number`);
  return n;
}

/**
 * A comma-separated list of public keys, or undefined when the setting is
 * unset. An entry that is not a public key is skipped and counted, never
 * repeated: the list then allows less, never more.
 */
function lenientPublicKeys(env, name) {
  const value = setting(env, name);
  if (value === undefined) return undefined;
  const keys = new Set();
  let skipped = 0;
  for (const entry of value.split(/[\s,]+/).filter(Boolean)) {
    try {
      keys.add(parsePublicKey(entry, name));
    } catch {
      skipped++;
    }
  }
  return { keys: [...keys], skipped };
}

/**
 * The owner's keys, as the settings name them: whose messages the channel marks `from_owner` (src/notify.mjs). On a hosted agent the one key the
 * order service gave (GP_GUARD_OWNER), and nothing else: none when it is missing or no key. Anywhere else the operator (BUZZ_OPERATOR_PUBKEYS,
 * where an install with the image puts its owner, the first key); with no operator set, nobody: a trusted person, even the only one, is somebody
 * whose direct messages need no mention, and no owner. An entry that is no key names nobody. Empty when no owner is known.
 */
export function ownerKeys(env) {
  const keys = (name) => lenientPublicKeys(env, name)?.keys ?? [];
  if (setting(env, "GP_GUARD_FILE") || setting(env, "GP_GUARD_OWNER")) {
    const owner = keys("GP_GUARD_OWNER");
    return owner.length === 1 ? owner : [];
  }
  return keys("BUZZ_OPERATOR_PUBKEYS");
}

/** A path from the settings, with a leading ~/ taken as the home folder. */
function pathSetting(env, name) {
  const value = setting(env, name);
  return value?.startsWith("~/") ? join(homedir(), value.slice(2)) : value;
}

/** A setting that is one of `words` (lower case), or `fallback` when unset. */
function oneOf(env, name, words, fallback) {
  const value = (setting(env, name) ?? fallback).toLowerCase();
  if (!words.includes(value)) throw new ConfigError(`${name} must be ${words.slice(0, -1).join(", ")} or ${words[words.length - 1]}`);
  return value;
}

function defaultStateDir(env) {
  const pluginData = setting(env, "CLAUDE_PLUGIN_DATA");
  if (pluginData) return join(pluginData, "buzz", "state");
  const xdg = setting(env, "XDG_STATE_HOME") ?? join(homedir(), ".local", "state");
  return join(xdg, "ghost-protocol", "buzz");
}

/**
 * Reads the channel's settings. `signer` is the agent's signer (its public key is read);
 * it is used only to derive the default watched public key.
 */
export function loadConfig(env, signer) {
  const relay = setting(env, "BUZZ_RELAY_URL");
  if (!relay) throw new ConfigError("BUZZ_RELAY_URL is required");

  const channelList = setting(env, "BUZZ_CHANNELS");
  const required = "BUZZ_CHANNELS is required: a comma-separated list of channel ids, or * for every channel the agent is in";
  if (!channelList) throw new ConfigError(required);
  const entries = [...new Set(channelList.split(/[\s,]+/).filter(Boolean))];
  if (entries.length === 0) throw new ConfigError(required);
  const allRooms = entries.includes("*");
  if (allRooms && entries.length > 1) throw new ConfigError("BUZZ_CHANNELS: use * on its own, or list channel ids");
  const channels = allRooms ? [] : entries;

  const dmMode = (setting(env, "BUZZ_DM_MESSAGES") ?? "mentions").toLowerCase();
  if (dmMode !== "all" && dmMode !== "mentions") throw new ConfigError("BUZZ_DM_MESSAGES must be all or mentions");
  // Only these people's one-to-one DMs deliver every message. Nobody is
  // trusted implicitly: not the agent's owner, not anyone else.
  const trustedList = setting(env, "BUZZ_TRUSTED_PUBKEYS");
  const trusted = trustedList
    ? [...new Set(trustedList.split(/[\s,]+/).filter(Boolean).map((k) => parsePublicKey(k, "BUZZ_TRUSTED_PUBKEYS")))]
    : [];

  // The sender allowlist is on when either of these is set; see allowlist.mjs.
  const allowedPubkeys = lenientPublicKeys(env, "BUZZ_ALLOWED_PUBKEYS");
  const allowlistFile = pathSetting(env, "BUZZ_ALLOWLIST_FILE");
  // A hosted agent (GP_GUARD_OWNER, the owner's key, set by the container's entrypoint for an agent an order service made): the
  // allowlist file's entries count only when proven (allowlist.mjs), and the `senders` tool changes them on the owner's word.
  // A hosted agent is told by GP_GUARD_FILE too (the entrypoint sets both): one whose owner's key is missing or unreadable is still hosted, and
  // fails closed (allowlist.mjs: only the order service's entries count; the `senders` tool refuses), never "every file entry counts".
  const hostedOwnerSetting = setting(env, "GP_GUARD_OWNER");
  let hostedOwner;
  try {
    hostedOwner = hostedOwnerSetting ? parsePublicKey(hostedOwnerSetting, "GP_GUARD_OWNER") : undefined;
  } catch {
    hostedOwner = undefined;
  }
  const hosted = Boolean(setting(env, "GP_GUARD_FILE")) || Boolean(hostedOwnerSetting);

  const ownPubkey = signer.pubkey;
  const watchSetting = setting(env, "BUZZ_WATCH_PUBKEY");
  const watchPubkey = watchSetting ? parsePublicKey(watchSetting, "BUZZ_WATCH_PUBKEY") : ownPubkey;

  const stateDir = setting(env, "BUZZ_STATE_DIR") ?? defaultStateDir(env);

  return {
    relayUrl: relaySocketUrl(relay),
    allRooms,
    channels,
    dmAll: dmMode === "all",
    trusted,
    allowedPubkeys,
    allowlistFile,
    hostedOwner,
    hosted,
    owners: ownerKeys(env),
    ownPubkey,
    watchPubkey,
    authTag: parseAuthTag(env, ownPubkey),
    stateDir,
    logFile: pathSetting(env, "BUZZ_LOG_FILE") ?? join(stateDir, "channel.log"),
    // A hosted agent's owner may write a first task and sign in to Claude days later, and is told that it is next in line: 14 days. Any
    // other agent keeps one day, so that after a long absence it does not act on hundreds of old messages at once.
    catchupMaxAge: positiveInt(env, "BUZZ_CATCHUP_MAX_AGE", (hosted ? 14 : 1) * 24 * 60 * 60),
    silentBefore: () => silentBefore(setting(env, "GP_GUARD_FILE")),
    backoffMs: positiveInt(env, "BUZZ_BACKOFF_MS", 1000),
    backoffMaxMs: positiveInt(env, "BUZZ_BACKOFF_MAX_MS", 60_000),
    heartbeatMs: positiveInt(env, "BUZZ_HEARTBEAT_MS", 30_000),
    connectTimeoutMs: positiveInt(env, "BUZZ_CONNECT_TIMEOUT_MS", 15_000),
    roomsRefreshMs: positiveInt(env, "BUZZ_ROOMS_REFRESH_MS", 60_000),
    // Which canvas and note changes reach the session: those that mention the agent (the default), all, or none.
    canvasChanges: oneOf(env, "BUZZ_CANVAS_CHANGES", ["mentions", "all", "off"], "mentions"),
    noteChanges: oneOf(env, "BUZZ_NOTE_CHANGES", ["mentions", "all", "off"], "mentions"),
    // Where a delivered message's files are fetched to: a folder, "off", or unset for the channel's default.
    mediaDir: pathSetting(env, "BUZZ_MEDIA_DIR"),
    mediaMaxBytes: positiveInt(env, "BUZZ_MEDIA_MAX_BYTES", 25 * 1024 * 1024),
  };
}
