// gp status [--json]: the agent's state, read from the volume alone.
//
// --json prints one JSON object and nothing else (no GP_INTERFACE line; its
// interface field carries the number):
//   interface, version, state, agent_pubkey, key, relay_url, relay, claude,
//   update, previous_version, error ({code, message} or null)
// update is {available: false, version: null}, or with a newer version on
// offer {available: true, version, image, digest}: image is that version
// pinned by its release manifest's digest, <repo>:<version>@sha256:<64 hex>,
// never a bare tag, and digest is its sha256:<64 hex> (both null only for a
// version a test put on offer without one).
// key is hidden when the agent's own user was refused the key's file, tried at
// each call, and readable when not (the first minutes after an update from a
// version before that; an image run with a user of its own); null with no key here.
// A hosted agent whose order service has backups on has one field more, last: backup, {state, last} and, when there is something to say, held, failing and left_out
// (backupstate.mjs `backupStatus`): state is on, or held while a restore on this machine is open or has failed ({why, step, path, at}); last is the day of the last good
// backup, or null; failing is {step, count, since} after failed runs in a row; left_out counts what the last pack left out. An agent with no such service has no such field.
// state is needs-claude, needs-auth-tag, connecting, running, updating or error;
// relay is connected, refused-not-member, refused-at-handshake or unreachable;
// claude is active or not-active. Without --json it prints the same as
// GP_<KEY> lines.
//
// refused-at-handshake: the relay answered the WebSocket upgrade with an HTTP
// 4xx (as a relay that gates the upgrade with Nostr HTTP auth answers 401 and
// `www-authenticate: Nostr`). Then error is {code: "relay-refused-at-handshake"}
// and its message names the status and what the relay asks for, such as "The
// relay refused the connection (401, needs Nostr HTTP auth)", read from the
// status and the `www-authenticate` the channel logged (or the relay check
// found). Waiting does not get past it: the relay must admit the agent.
//
// The relay result is the channel's own, from its log since the agent's last
// start. A channel that lost its connection is unreachable until it is in again.
// When every channel started since then has ended, nothing the owner writes
// reaches the agent, whatever the log said last: the relay is unreachable and
// error is {code: "channel-ended"}, whose message says to restart the agent.
// When the channel has not said yet (no sign-in, or it is starting), it
// is a login of its own with the agent's key and tag, at most once a minute
// for the same relay and tag (kept in .gp/relay-check.json).
//
// A new agent is needs-auth-tag first and needs-claude after it, whichever is
// done first; then connecting, then running. With a tag, a relay that refuses
// or cannot be reached keeps it connecting; the relay field says why. A refusal
// also sets error, {code: "relay-refused"}, whose message says what the relay
// needs (owner attestations on, and the owner a relay member): the login will
// not get in by waiting until then.
import { existsSync, readFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { INTERFACE, GpError } from "./out.mjs";
import { L } from "./layout.mjs";
import { bridged, readJson, writeJson } from "./setup.mjs";
import { adapter } from "./paths.mjs";
import { agentSigner, hasAgent, keyIs } from "./signer.mjs";
import { finish, updateState, FAILED_SHOWN_MS } from "./update.mjs";
import { updateField } from "./releases.mjs";
import { backupLines, backupStatus } from "./backupstate.mjs";

/** A failed update or way back in the last FAILED_SHOWN_MS: gp status says so, as state error. Not one that the agent took by itself: nobody waits for that, and the agent works. */
function failedSwap(now) {
  const h = readJson(L.handoff, null);
  return h && h.result === "failed" && !h.auto && now - Date.parse(h.at) < FAILED_SHOWN_MS ? h : null;
}

const read = (p) => {
  try {
    return readFileSync(p, "utf8").trim();
  } catch {
    return "";
  }
};

export function imageVersion() {
  // The image sets both to its tag; the environment first, so a test can set it.
  return process.env.GP_IMAGE_VERSION || read("/etc/gp-image-version") || "unknown";
}

// The channel's line for a refused upgrade (src/relay.mjs), with the status and the relay's www-authenticate.
const HANDSHAKE_REFUSED = / buzz-channel: the relay refused the connection at the handshake \(HTTP (\d{3})(?:, www-authenticate: (.*?))?\)(?:;.*)?$/;

/** The channel's last word on the relay since `since` (ISO time), or null. */
export function relayFromLog(text, since = "") {
  return relayLogResult(text, since).relay;
}

/** The same, with the refusal ({status, wwwAuthenticate}) when the last word is refused-at-handshake. */
export function relayLogResult(text, since = "") {
  let last = null;
  let refusal = null;
  for (const line of text.split("\n")) {
    if (since && line.slice(0, 19) < since.slice(0, 19)) continue;
    const refused = HANDSHAKE_REFUSED.exec(line);
    if (refused) {
      const status = Number(refused[1]);
      if (status >= 400 && status < 500) {
        last = "refused-at-handshake";
        refusal = { status, wwwAuthenticate: refused[2] ?? "" };
      } else last = "unreachable";
      continue;
    }
    // A connection that caught up is in, with a NIP-42 login or with none (a relay that took the upgrade's Nostr HTTP auth may ask for none).
    if (/ buzz-channel: (relay accepted AUTH|caught up: .*)$/.test(line)) last = "connected";
    else if (/ buzz-channel: relay refused AUTH/.test(line)) last = "refused-not-member";
    else if (/ buzz-channel: (could not open a connection|the connection did not open within)/.test(line)) last = "unreachable";
    // The connection it had is gone. A refusal before it stays the last word: that is why the relay does not let it in.
    else if (last === "connected" && / buzz-channel: reconnecting in \d+ ms/.test(line)) last = "unreachable";
  }
  return { relay: last, refusal: last === "refused-at-handshake" ? refusal : null };
}

// The channel's line at its start (src/channel.mjs), with its process.
const CHANNEL_STARTED = / buzz-channel: started \(pid (\d+)\)/;

// Whether a pid the log names is a channel now. Its command line is asked too, because a pid is given again to another program; one that ended and was not collected yet has an empty one.
// When /proc does not say (another user's rules, or no /proc), it counts as there: a healthy agent is never called deaf on a guess.
function channelLives(pid, proc) {
  try {
    return readFileSync(join(proc, pid, "cmdline"), "utf8").split("\0").some((word) => /(^|\/)channel(\.mjs)?$/.test(word));
  } catch (err) {
    return !["ENOENT", "ESRCH"].includes(err?.code) || !existsSync(proc);
  }
}

/**
 * Whether channels were started since `since` and none of them is there any more. All of them are asked, not the last one alone: a `claude -p` that the agent runs has a channel of its own, which
 * ends with it while the agent's lives on. A log that names none (an older version's) says nothing. Nor does one that was rotated (`rotated`: there is a file before it) and no longer reaches
 * back to the start: the line of the agent's own channel may be among those that are gone.
 */
export function channelsEnded(text, since, { rotated = false, proc = "/proc" } = {}) {
  if (!since) return false;
  const from = since.slice(0, 19);
  if (rotated && text.trimStart().slice(0, 19) >= from) return false;
  const pids = text.split("\n").filter((line) => line.slice(0, 19) >= from).map((line) => CHANNEL_STARTED.exec(line)?.[1]).filter(Boolean);
  return pids.length > 0 && !pids.some((pid) => channelLives(pid, proc));
}

/** What gp status says when the agent's channel has ended: Claude Code does not start it again by itself. */
export const CHANNEL_ENDED = "the agent's connection to Buzz has ended, so no message reaches it: restart the agent";

/** What gp status says of a refused upgrade: the status, and what the relay asks for when it is Nostr HTTP auth. */
export const handshakeRefusedMessage = (refusal) =>
  /^\s*Nostr(?:$|[\s,])/i.test(refusal.wwwAuthenticate ?? "") && refusal.status === 401
    ? "The relay refused the connection (401, needs Nostr HTTP auth)"
    : `The relay refused the connection (${refusal.status})`;

export function claudeActive(env = process.env) {
  if (read(L.token)) return true;
  try {
    const out = execFileSync(process.env.GP_CLAUDE || "claude", ["auth", "status", "--json"], {
      env: { ...env, CLAUDE_CODE_OAUTH_TOKEN: "" },
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 15000,
    });
    return JSON.parse(out.toString("utf8")).loggedIn === true;
  } catch {
    return false;
  }
}

async function relayProbe(cfg, now) {
  const cached = readJson(L.relayCheck, null);
  const tagText = read(L.tag);
  // Kept for a minute for the same version, relay and tag: a new tag is tried at once, and a new version has to reach the relay itself.
  if (cached && cached.url === cfg.relay_url && cached.version === imageVersion() && cached.tag === tagText && now - cached.at < 60000) return { relay: cached.relay, refusal: cached.refusal ?? null };
  const { relaySocketUrl } = await import(adapter("src/config.mjs"));
  const { relayCheck } = await import("./relaycheck.mjs");
  let relay = "unreachable";
  let refusal = null;
  try {
    const signer = await agentSigner();
    let tag;
    try {
      tag = tagText ? JSON.parse(tagText) : undefined;
    } catch {
      tag = undefined;
    }
    const r = await relayCheck({ url: relaySocketUrl(cfg.relay_url), signer, tag, timeoutMs: 5000 });
    relay = r.relay;
    if (relay === "refused-at-handshake") refusal = { status: r.status, wwwAuthenticate: r.wwwAuthenticate ?? "" };
    signer.close();
  } catch {
    relay = "unreachable";
  }
  try {
    writeJson(L.relayCheck, { url: cfg.relay_url, version: imageVersion(), tag: tagText, at: now, relay, refusal });
  } catch {
    // a read-only volume still gets an answer
  }
  return { relay, refusal };
}

/** Why a refused login does not get in by waiting, and what the relay needs. */
export const refusedMessage = (agentPubkey) =>
  `the relay refused the agent's login with the owner's attestation: the relay must have owner attestations on (BUZZ_ALLOW_NIP_OA_AUTH=true), and the owner must be a relay member there; then the agent (${agentPubkey}) gets in at its next try, within about a minute`;

/** What gp status says while Buzz Desktop does not run a Desktop bridge agent: it works only while Desktop runs it. */
export const DESKTOP_NOT_CONNECTED = "Buzz Desktop is not open, or it does not run this agent now: the agent's key is Desktop's, so it works only while Desktop runs it";

/** A Desktop bridge agent's relay: connected while Desktop runs it through `gp bridge` (adapters/buzz/src/bridge.mjs). */
async function bridgeProbe(env = process.env) {
  const { BridgeClient, DEFAULT_SOCKET } = await import(adapter("src/bridge.mjs"));
  const c = new BridgeClient({ socketPath: env.GP_BRIDGE_SOCKET || DEFAULT_SOCKET });
  try {
    await c.open();
    const answer = await Promise.race([c.state(), new Promise((r) => setTimeout(() => r({ attached: false }), 2000))]);
    return answer.attached === true ? "connected" : "unreachable";
  } catch {
    return "unreachable";
  } finally {
    c.close();
  }
}

export async function collect({ now = Date.now(), probe = relayProbe, claude = claudeActive, bridge = bridgeProbe, proc = "/proc" } = {}) {
  // A swap to this version is done once this container answers (the plugin
  // waits for a status with the new version).
  try {
    finish({ version: imageVersion(), now });
  } catch {
    // a read-only volume still gets an answer
  }
  const cfg = readJson(L.config);
  const [phase, since = ""] = read(L.agentState).split(/\s+/);
  let agentPubkey = null;
  const isBridged = bridged(cfg);
  try {
    // A Desktop bridge agent's key is Desktop's: init kept only its public key.
    agentPubkey = isBridged ? cfg.agent : hasAgent() ? (await agentSigner()).pubkey : null;
  } catch {
    agentPubkey = null;
  }
  const s = {
    interface: INTERFACE,
    version: imageVersion(),
    state: "connecting",
    agent_pubkey: agentPubkey,
    key: agentPubkey && !isBridged ? keyIs() : null,
    relay_url: cfg.relay_url ?? null,
    relay: "unreachable",
    claude: claude() ? "active" : "not-active",
    update: { available: false, version: null },
    previous_version: read(L.previousVersion) || null,
    error: null,
  };
  s.update = updateField(s.version);
  if (existsSync(L.backup)) s.backup = backupStatus();

  if (!cfg.relay_url || !agentPubkey) {
    s.state = "error";
    s.error = { code: "not-set-up", message: "the agent is not set up: run init" };
    return s;
  }
  const older = read(L.channelLog + ".1");
  const log = phase === "running" && !isBridged ? older + "\n" + read(L.channelLog) : "";
  const ended = channelsEnded(log, since, { rotated: older !== "", proc });
  const fromLog = ended ? { relay: "unreachable", refusal: null } : relayLogResult(log, since);
  // A probe answers {relay, refusal}; a bare string (a test's) is the relay alone. A Desktop bridge agent never opens
  // the relay itself: it is connected while Desktop runs it.
  const found = isBridged ? await bridge() : fromLog.relay ? fromLog : await probe(cfg, now);
  s.relay = typeof found === "string" ? found : found.relay;
  const refusal = typeof found === "string" ? null : found.refusal;
  if (phase === "error") {
    s.state = "error";
    s.error = { code: "agent-failed", message: "the agent could not start; see docker logs" };
  } else if (updateState()?.state === "updating") s.state = "updating";
  else if (failedSwap(now)) {
    const h = failedSwap(now);
    s.state = "error";
    s.error = {
      code: h.action === "rollback" ? "rollback-failed" : "update-failed",
      message: `${h.action === "rollback" ? "the way back" : "the update"} to ${h.to} failed (${h.reason || "see the helper's docker logs"}); the agent runs ${s.version}`,
    };
  }
  // A new agent: needs-auth-tag first, needs-claude after it, whichever of the
  // two is done first; then connecting, then running. An agent that the relay
  // takes without a tag (a relay member) needs none.
  // Desktop attaches the owner's attestation to what a Desktop bridge agent signs, so it needs no tag here.
  else if (!isBridged && !read(L.tag) && s.relay !== "connected") s.state = "needs-auth-tag";
  else if (s.claude === "not-active") s.state = "needs-claude";
  else if (s.relay === "connected" && phase === "running") s.state = "running";
  else {
    s.state = "connecting";
    if (s.relay === "refused-not-member") s.error = { code: "relay-refused", message: refusedMessage(s.agent_pubkey) };
  }
  // A refused upgrade is said whatever else the agent still needs: no tag or sign-in gets past it.
  if (isBridged && s.relay !== "connected" && !s.error) s.error = { code: "desktop-not-connected", message: DESKTOP_NOT_CONNECTED };
  // So is a channel that ended: no tag, sign-in or waiting starts it again. During an update the old agent is meant to stop.
  if (ended && !s.error && s.state !== "updating") s.error = { code: "channel-ended", message: CHANNEL_ENDED };
  if (s.relay === "refused-at-handshake" && !s.error) s.error = { code: "relay-refused-at-handshake", message: refusal ? handshakeRefusedMessage(refusal) : "The relay refused the connection" };
  return s;
}

export async function status(argv, out) {
  const json = argv.includes("--json");
  const bad = argv.find((a) => a !== "--json");
  if (bad !== undefined) throw new GpError("usage", "usage: gp status [--json]", 2);
  const s = await collect();
  if (json) {
    out.raw(JSON.stringify(s) + "\n");
    return 0;
  }
  out.header();
  out.kv("VERSION", s.version);
  out.kv("STATE", s.state);
  out.kv("AGENT_PUBKEY", s.agent_pubkey ?? "");
  if (s.key) out.kv("KEY", s.key);
  out.kv("RELAY_URL", s.relay_url ?? "");
  out.kv("RELAY", s.relay);
  out.kv("CLAUDE", s.claude);
  out.kv("UPDATE_AVAILABLE", s.update.available ? "yes" : "no");
  if (s.update.version) out.kv("UPDATE_VERSION", s.update.version);
  if (s.update.image) out.kv("UPDATE_IMAGE", s.update.image);
  if (s.update.digest) out.kv("UPDATE_DIGEST", s.update.digest);
  if (s.previous_version) out.kv("PREVIOUS_VERSION", s.previous_version);
  if (s.backup) for (const [k, v] of backupLines(s.backup)) out.kv(k, v);
  if (s.error) out.error(s.error.code, s.error.message);
  return 0;
}
