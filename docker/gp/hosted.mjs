// gp hosted: a container that an order service made, started with a boot token and the service's address and nothing else (docs/hosted.md).
//   gp hosted start            what the entrypoint runs first: spends the token once (POST /v1/machine/boot) on a volume never booted, then pulls the config as on every start
//   gp hosted sync             one pull of the config (GET /v1/machine/config, a NIP-98 event of the agent's key), applied
//   gp hosted heartbeat        what the entrypoint repeats: a pull, then `error` if it failed, or `online` if the agent runs
//   gp hosted pulse           what the entrypoint repeats every few seconds: `busy` while the agent has work, `idle` after it (POST /v1/machine/status), when one is due
//   gp hosted gifs            the two waking gifs, shipped in the image, put once on the agent's own relay (wakinggifs.mjs); never fails
//   gp hosted others [change]  whether other people may talk to the agent: a light pull of the list alone, or a change the owner asked for (others.mjs)
//   gp hosted report <status>  online, error, stopping, busy or idle (POST /v1/machine/status)
// The agent's key is kept in the volume the moment it arrives, before anything is checked, because it is given once. The token is read from the environment or from the boot
// file (bootfile.mjs), sent once and never written; the file is removed once the service has answered. Nothing here prints the key, the token, a body the service sent or the pack's address.
import { spawn } from "node:child_process";
import { existsSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { GpError } from "./out.mjs";
import { L } from "./layout.mjs";
import { readJson, writeFileAtomic, writeJson } from "./files.mjs";
import { agentSigner, hasAgent, keepKey, keySigner } from "./signer.mjs";
import { pluginOptions, slugOf } from "./setup.mjs";
import { candidateDir, flagged as managedBaseline, prepare as prepareBaseline } from "./managed.mjs";
import { adapter } from "./paths.mjs";
import { ensureAllowlist } from "./allow.mjs";
import { handOver, keepOthers, othersCommand, othersFrom, othersReport, sendOwed } from "./others.mjs";
import { refusePrivateRelay } from "./relayaddr.mjs";
import { installPack } from "./pack.mjs";
import { readBootFile, wipeBootFile } from "./bootfile.mjs";
import { busyReasons, due } from "./pulse.mjs";
import { backingOff, backupHeld, clearLeftovers, endDeadRun, heldLines, lockHeld, roundOwed, takeLock } from "./backupstate.mjs";
import { keepQuestions, onboardingFrom } from "./onboarding.mjs";
import { setZernioTools } from "./zernio.mjs";
import { parseRecipient } from "./age.mjs";
import { stepTimes } from "./steps.mjs";
import { instructionsRecord, keepNewest, takeInstructions } from "./instructions.mjs";
import { INSTRUCTIONS_FILE, PREFIX, syncRules } from "./rules.mjs";
import { retireTrendTrackerTools, setTrendTrackerTools, setChromeTools } from "./mcpentry.mjs";

// The adapter's own check, not by way of nipoa.mjs: that one also signs, with a package that only the image has beside gp/, and the adapter's tests load this file from a checkout.
const { verifyAuthTag } = await import(adapter("src/attestation.mjs"));

const HEX64 = /^[0-9a-f]{64}$/;
const ZERNIO_KEY = /^[A-Za-z0-9_.\-]{16,400}$/;
const TOKEN = /^[0-9a-f]{32}$/;
const STATUSES = ["online", "error", "stopping", "busy", "idle"];
const LOOPBACK = /^(localhost|127(\.\d+){3}|\[::1\])$/;
const MAX_ANSWER = 64 * 1024;
const bad = (m) => new GpError("bad-config", `the order service's config is refused: ${m}`);

/** The origin of the order service's address: https, or http on the machine itself; no credentials, path, query or fragment. */
export function orderOrigin(raw) {
  let u;
  try {
    u = new URL(String(raw ?? "").trim());
  } catch {
    throw new GpError("bad-order-url", "GP_ORDER_URL is not an address");
  }
  const ok = (u.protocol === "https:" || (u.protocol === "http:" && LOOPBACK.test(u.hostname))) && !u.username && !u.password && !u.search && !u.hash && u.pathname === "/";
  if (!ok) throw new GpError("bad-order-url", "GP_ORDER_URL must be an https address of the order service alone (http only for this machine's own loopback)");
  return u.origin;
}

// One request to the order service. Returns { status, body, retryAfter } where body is the parsed JSON or null and retryAfter the header as it came; the answer is read under a cap (`max`, 64 KiB unless the caller names one: a storage listing is larger), and a redirect is an error.
// It waits `wait` ms for the whole answer: twenty seconds, unless the caller knows that the service has more to do first (a backup's report, backuprun.mjs).
export async function request(origin, method, path, { body, authorization, fetchImpl, max = MAX_ANSWER, wait = 20_000, headers: more = {} }) {
  const headers = { ...more, accept: "application/json", ...(body === undefined ? {} : { "content-type": "application/json" }), ...(authorization ? { authorization } : {}) };
  let res;
  try {
    res = await fetchImpl(new URL(path, origin), { method, headers, body, redirect: "error", signal: AbortSignal.timeout(wait) });
  } catch {
    throw new GpError("order-unreachable", "the order service did not answer");
  }
  const retryAfter = res.headers?.get?.("retry-after") ?? null;
  const chunks = [];
  let n = 0;
  for await (const c of res.body ?? []) {
    n += c.length;
    if (n > max) throw new GpError("order-unreachable", "the order service's answer is too large");
    chunks.push(c);
  }
  try {
    return { status: res.status, body: JSON.parse(Buffer.concat(chunks).toString("utf8")), retryAfter };
  } catch {
    return { status: res.status, body: null, retryAfter };
  }
}

// The NIP-98 `Authorization` of a request: kind 27235, the request's own URL and method, and the sha256 of the body when there is one. The adapter's
// one copy (src/nip98.mjs), which the relay connection's WebSocket upgrade signs with too.
export async function nip98(signer, origin, method, path, body) {
  return (await import(adapter("src/nip98.mjs"))).nip98(signer, origin, method, path, body);
}

/** The address of the server's own tools (servertools.mjs), as the config names it, or null: https (http on the machine itself), written as it prints, with no credentials, query or fragment. An address of another shape is none, and never stops the agent. */
export function toolsAddress(raw) {
  try {
    const u = new URL(raw);
    const ok = typeof raw === "string" && raw.length <= 300 && u.href === raw && (u.protocol === "https:" || (u.protocol === "http:" && LOOPBACK.test(u.hostname))) && !u.username && !u.password && !u.search && !u.hash;
    return ok ? raw : null;
  } catch {
    return null;
  }
}

/** The address of the picture the order service keeps for the agent, or null: https (http on the machine itself), with no credentials. An address of another shape is none, and never stops the agent. */
export function pictureAddress(raw) {
  try {
    const u = new URL(raw);
    const ok = typeof raw === "string" && raw.length <= 2000 && u.href === raw && (u.protocol === "https:" || (u.protocol === "http:" && LOOPBACK.test(u.hostname))) && !u.username && !u.password;
    return ok ? raw : null;
  } catch {
    return null;
  }
}

/** The config's own checks. `owner` is the owner the first boot set, or null at the first boot. Returns the config as it is used. */
export function checkConfig(c, { owner = null } = {}) {
  if (!c || typeof c !== "object") throw bad("it is not an object");
  const { agentPubkey, ownerPubkey, relayUrl, attestation, senders, claudeToken, pack, zernioKey } = c;
  if (!HEX64.test(agentPubkey ?? "") || !HEX64.test(ownerPubkey ?? "")) throw bad("a key is not 64 lower-case hex characters");
  if (owner !== null && ownerPubkey !== owner) throw bad("the owner is not the one this agent was made for, and an owner never changes");
  if (!Array.isArray(senders) || senders.length < 1 || senders.length > 8 || !senders.every((k) => HEX64.test(k ?? "")) || new Set(senders).size !== senders.length) throw bad("the senders are not one to eight different keys");
  if (senders[0] !== ownerPubkey) throw bad("the first sender is not the owner");
  if (!Array.isArray(attestation) || attestation.length !== 4 || !attestation.every((x) => typeof x === "string") || attestation[0] !== "auth" || attestation[1] !== ownerPubkey) throw bad("the attestation is not the owner's");
  if (!verifyAuthTag(attestation, agentPubkey)) throw bad("the attestation is not a valid one for this agent's key");
  if (typeof relayUrl !== "string" || relayUrl.length > 200) throw bad("the relay is not an address");
  if (claudeToken !== undefined && claudeToken !== null && (typeof claudeToken !== "string" || !claudeToken.trim())) throw bad("the Claude token is not a token or null");
  if (pack !== undefined && pack !== null && (typeof pack !== "object" || typeof pack.name !== "string" || !HEX64.test(pack.sha256 ?? "") || typeof pack.url !== "string")) throw bad("the pack is not described");
  if (zernioKey !== undefined && zernioKey !== null && (typeof zernioKey !== "string" || !ZERNIO_KEY.test(zernioKey))) throw bad("the Zernio key is not a key or null");
  let backup = null;
  if (c.backup !== undefined && c.backup !== null) {
    try { backup = { recipient: (parseRecipient(c.backup?.recipient), c.backup.recipient) }; } catch { throw bad("the backup is not an age recipient or null"); }
  }
  if (c.trendtrack !== undefined && c.trendtrack !== null && typeof c.trendtrack !== "boolean") throw bad("trendtrack is not true, false or null");
  if (c.storage !== undefined && c.storage !== null && typeof c.storage !== "boolean") throw bad("storage is not true, false or null");
  if (c.paused !== undefined && c.paused !== null && typeof c.paused !== "boolean") throw bad("paused is not true, false or null");
  if (c.silentBefore !== undefined && c.silentBefore !== null && !(Number.isSafeInteger(c.silentBefore) && c.silentBefore >= 0)) throw bad("silentBefore is not a time in seconds or null");
  const others = othersFrom(c.others);
  if (others === undefined) throw bad("whether other people may talk to the agent is not described");
  // Questions that are not of the shape are none: they never stop the agent from starting.
  return { agentPubkey, ownerPubkey, relayUrl, attestation, senders, others, claudeToken: claudeToken ?? null, pack: pack ?? null, onboarding: onboardingFrom(c.onboarding), zernioKey: zernioKey ?? null, backup, trendtrack: c.trendtrack !== false, paused: c.paused === true, silentBefore: c.silentBefore ?? 0, storage: c.storage === true, toolsUrl: toolsAddress(c.toolsUrl), picture: pictureAddress(c.picture), instructions: c.instructions ?? null, name: typeof c.name === "string" && c.name.trim() && !/[\u0000-\u001f\u007f]/.test(c.name) ? c.name.trim() : null };
}

// What a checked config puts in the volume. The relay is checked first, and a refused one is not written. Nothing here writes the agent's own key. Returns what became of the owner's instructions.
async function apply(cfg, { lookup }) {
  const { relaySocketUrl } = await import(adapter("src/config.mjs"));
  let socket;
  try {
    socket = relaySocketUrl(cfg.relayUrl);
  } catch {
    throw bad("the relay's address must start with https://, http://, wss:// or ws://");
  }
  // The relay's name is resolved once here and again by each program that connects to it (the adapter, buzz-mcp), so a name that changes its answer in between is not stopped by
  // the check below alone. TLS stops it: a relay on another address than the checked one is reached only if it holds a certificate for the relay's own name, and a plain ws://
  // connection, which would send its request to whatever answers, is not taken.
  if (new URL(socket).protocol !== "wss:") throw new GpError("relay-not-tls", "the relay must be reached over TLS (wss:// or https://): a hosted agent does not connect to a plain ws:// relay");
  await refusePrivateRelay(cfg.relayUrl, { lookup });
  const had = readJson(L.config);
  const name = cfg.name ?? had.name ?? "GHOST";
  writeJson(L.config, { ...had, name, slug: slugOf(name), relay_url: cfg.relayUrl, owner: cfg.ownerPubkey, picture: cfg.picture ?? undefined });
  writeFileAtomic(L.tag, JSON.stringify(cfg.attestation) + "\n", 0o644);
  if (cfg.claudeToken) writeFileAtomic(L.token, cfg.claudeToken + "\n");
  ensureAllowlist();
  keepOthers({ owner: cfg.ownerPubkey, senders: cfg.senders, others: cfg.others });
  keepQuestions(cfg.onboarding);
  // The key of the machine's own Zernio profile, for the skill that posts (the order service gives it in this answer alone): kept readable by the agent's user only, and gone when the service says none.
  if (cfg.zernioKey) {
    if (!existsSync(L.zernioKey) || readFileSync(L.zernioKey, "utf8").trim() !== cfg.zernioKey) writeFileAtomic(L.zernioKey, cfg.zernioKey + "\n", 0o600);
  } else rmSync(L.zernioKey, { force: true });
  // Zernio's own tools for the agent's claude, with that key: an entry of its user-level MCP servers, which it reads at its start.
  setZernioTools(cfg.zernioKey);
  // The backup recipient: kept while the order service names one, removed when it names none (backup.mjs reads it).
  if (cfg.backup) {
    if (readJson(L.backup, {}).recipient !== cfg.backup.recipient) writeJson(L.backup, cfg.backup, 0o600);
  } else rmSync(L.backup, { force: true });
  // And Trend Tracker's, through the order service, which holds the key and the machine's allowance: the machine holds no provider's key (gp ads). Where the service says the machine has none
  // (`trendtrack: false`), the entry this image wrote is taken out and any other of that name stays; a config with no word on it keeps them, as every config did before.
  if (cfg.trendtrack) setTrendTrackerTools(true);
  else retireTrendTrackerTools();
  // Whether the agent has its own file storage (storagetool.mjs): the profile tool's server lists the two storage tools only where the last config said so. No word on it is none.
  // And where the tools of the server are (servertools.mjs): no address, no such tools.
  // And a pause (docs/hosted.md, "A pause"): whether the agent rests now, which the entrypoint reads before it starts one, and since when it hears again (silentBefore, below, and the channel).
  const h = readJson(L.hosted);
  const word = { storage: cfg.storage, tools_url: cfg.toolsUrl, paused: cfg.paused, silent_before: cfg.silentBefore };
  if (Object.keys(h).length > 0 && Object.entries(word).some(([k, v]) => (h[k] ?? ({ paused: false, silent_before: 0 }[k] ?? null)) !== v)) writeJson(L.hosted, { ...h, ...word });
  // The browser tools, when the image has them (GP_CHROME_MCP_JS names the server's script): the agent's claude drives the machine's one shared Chrome (gp chrome).
  setChromeTools(existsSync(process.env.GP_CHROME_MCP_JS ?? ""));
  // What the owner wants of the agent, in their own signed word (instructions.mjs), as a rules file. A running session has read its rules already, so a change owes it a restart (settleRestart).
  const told = await takeInstructions(cfg.instructions, { owner: cfg.ownerPubkey, agent: cfg.agentPubkey });
  // On every pull, so that a file that was lost or changed is made again.
  const rules = syncRules();
  if (rules.state === "refused" && told.state !== "refused") return { state: "refused", why: rules.why };
  if ([...rules.wrote, ...rules.removed].includes(PREFIX + INSTRUCTIONS_FILE) && agentRuns()) writeFileAtomic(L.restartOwed, "1\n", 0o644);
  return told;
}

export function booted() {
  const h = readJson(L.hosted);
  return HEX64.test(h.agent_pubkey ?? "") && typeof h.order_url === "string" ? h : null;
}
// Whether the agent runs, as the entrypoint says it.
const agentRuns = () => /^running\b/.test(existsSync(L.agentState) ? readFileSync(L.agentState, "utf8") : "");

async function boot(env, { fetchImpl, lookup }) {
  const token = (env.GP_BOOT_TOKEN ?? "").trim();
  const origin = orderOrigin(env.GP_ORDER_URL);
  if (!TOKEN.test(token)) throw new GpError("bad-boot-token", "GP_BOOT_TOKEN must be the boot token: 32 lower-case hex characters");
  const res = await request(origin, "POST", "/v1/machine/boot", { body: JSON.stringify({ token }), fetchImpl });
  if (res.status === 401) throw new GpError("boot-refused", "the order service refused the boot token: it is spent, expired or unknown, and a spent one is not given again");
  const c = res.body?.config;
  if (res.status !== 200 || res.body?.ok !== true || !c) throw new GpError("boot-failed", `the order service did not boot the agent (it answered ${res.status})`);
  const secret = c.agentSecretKey;
  if (!HEX64.test(secret ?? "") || (await keySigner(secret)).pubkey !== c.agentPubkey) throw bad("the agent's key is not the key of the agent's public key");
  // The key first: the service gives it once, and everything after this can be asked again.
  const kept = keepKey(secret, { pubkey: c.agentPubkey });
  kept.catch(() => {}); // awaited below
  writeJson(L.hosted, { order_url: origin, agent_pubkey: c.agentPubkey, booted_at: new Date().toISOString() });
  // a box booted to bring the agent back from its backup: the run and its one-time nonce are in this answer alone (restore.mjs).
  const { restoreOf } = await import("./restore.mjs");
  const restore = restoreOf(c.restore);
  if (restore) writeJson(L.restoreRun, restore, 0o600);
  // The key is on the disk, and so is what this answer alone says: a start that ends while the key process takes the key goes on from here the next time.
  await kept;
  await apply(checkConfig(c), { lookup });
}

/**
 * A box with the managed baseline (managed.mjs) keeps the plugin's options there, so a pull that changed one (the relay, the owner's keys) has to reach the root helper and the session:
 * the baseline is made again, from the config as setup makes it, and, when it changed, the agent's session is restarted by the existing restart path (agentctl restartAgent), which loads it. A session that is in a turn
 * or has work running is left, and the restart is owed (a file) until the next look finds it quiet, so that a config change never ends a turn. Returns what it did, for the log.
 */
export async function refreshBaseline({ env = process.env, restart = null, busy = (e) => busyReasons({ env: e }) } = {}) {
  if (!managedBaseline(env)) return "off";
  const owed = join(candidateDir(), "restart-owed");
  const got = await prepareBaseline(pluginOptions(readJson(L.config)), { env });
  const running = agentRuns();
  if (got === "installed" && running) writeFileAtomic(owed, "1\n", 0o644);
  if (!existsSync(owed)) return got;
  if (!running) return `${got}, restart owed`;
  if (busy(env).length > 0) return `${got}, restart owed (busy)`;
  const go = restart ?? (await import("./agentctl.mjs")).restartAgent;
  rmSync(owed, { force: true });
  rmSync(L.restartOwed, { force: true }); // one restart is enough for both
  go();
  return `${got}, restarted`;
}

/** The restart that new instructions owe the running session: made when the agent is quiet, by the same path, and until then owed. Returns what it did, for the log, or null when none is owed. */
export async function settleRestart({ env = process.env, restart = null, busy = (e) => busyReasons({ env: e }) } = {}) {
  if (!existsSync(L.restartOwed)) return null;
  if (!agentRuns()) return "restart owed";
  if (busy(env).length > 0) return "restart owed (busy)";
  const go = restart ?? (await import("./agentctl.mjs")).restartAgent;
  rmSync(L.restartOwed, { force: true });
  go();
  return "restarted";
}

// The config as the order service gives it now, checked: for a whole pull (sync) and for one of the list alone (pullOthers).
async function askConfig({ fetchImpl, wait }) {
  const h = booted();
  if (!h || !hasAgent()) throw new GpError("not-booted", "this volume was not booted from an order service");
  // What the owner took away and the service does not have yet goes first, so that this answer has it.
  await sendOwed({ fetchImpl });
  const res = await request(h.order_url, "GET", "/v1/machine/config", { authorization: await nip98(await agentSigner(), h.order_url, "GET", "/v1/machine/config"), fetchImpl, ...(wait === undefined ? {} : { wait }) });
  // A 5xx is the service being down (its database failing, or the edge with no Worker behind it): no answer. A 4xx, a 401 included, is an answer.
  if (res.status >= 500) throw new GpError("order-unreachable", `the order service is down (it answered ${res.status})`);
  if (res.status !== 200 || res.body?.ok !== true) throw new GpError("config-failed", `the order service did not give the config (it answered ${res.status})`);
  const cfg = checkConfig(res.body.config, { owner: readJson(L.config).owner ?? null });
  if (cfg.agentPubkey !== h.agent_pubkey) throw bad("the agent's key is not this agent's");
  return { h, cfg };
}

/** One light pull: whom the agent hears, and nothing else of the config. */
export async function pullOthers({ fetchImpl = fetch, now = Date.now() } = {}) {
  const { cfg } = await askConfig({ fetchImpl, wait: 5_000 });
  ensureAllowlist();
  const got = keepOthers({ owner: cfg.ownerPubkey, senders: cfg.senders, others: cfg.others }, now);
  await handOver({ fetchImpl });
  return got;
}

/** One pull of the config, applied. */
export async function sync({ fetchImpl = fetch, lookup, steps = null } = {}) {
  const { h, cfg } = await askConfig({ fetchImpl });
  steps?.mark("pull");
  const instructions = await apply(cfg, { lookup });
  await handOver({ fetchImpl });
  steps?.mark("apply");
  const pack = cfg.pack ? await installPack(cfg.pack, h.order_url, { fetchImpl }) : "none";
  steps?.mark("pack");
  return { pack, instructions };
}

/**
 * Tells the order service how the agent is, and returns what it was told. The service keeps one value, and what it stops a quiet machine by is `busy`: so while the agent has
 * work (pulse.mjs), `online` and `error` say `busy`, and a beat of the heartbeat or a report at the agent's start can not hide the work it was sent in the middle of.
 * What was sent is kept in pulse.json, so that the next look at the work knows what the service holds.
 */
export async function reportStatus(status, { fetchImpl = fetch, env = process.env, now = Date.now(), proc } = {}) {
  if (!STATUSES.includes(status)) throw new GpError("usage", `usage: gp hosted report <${STATUSES.join("|")}>`, 2);
  const h = booted();
  if (!h || !hasAgent()) throw new GpError("not-booted", "this volume was not booted from an order service");
  const sent = (status === "online" || status === "error") && busyReasons({ env, now, proc }).length > 0 ? "busy" : status;
  // Whether somebody has to sign its Claude in, once the entrypoint knows it.
  const signIn = /^needs-claude\b/.test(existsSync(L.agentState) ? readFileSync(L.agentState, "utf8") : "") ? true : agentRuns() ? false : undefined;
  const body = JSON.stringify({ status: sent, signIn, others: othersReport() });
  const res = await request(h.order_url, "POST", "/v1/machine/status", { body, authorization: await nip98(await agentSigner(), h.order_url, "POST", "/v1/machine/status", body), fetchImpl });
  if (res.status !== 200) throw new GpError("report-failed", `the order service did not take the status (it answered ${res.status})`);
  writeJson(L.pulse, { status: sent, at: now });
  return sent;
}

// `gp backup run`, apart from the pulse: detached, its output nowhere, so the pulse goes on at once. The lock is taken for it here, with its own pid, so that the next look,
// seconds later, finds it and starts no second one while the first is still starting.
export let startBackup = (now = Date.now()) => {
  const p = spawn(process.execPath, [fileURLToPath(new URL("./gp.mjs", import.meta.url)), "backup", "run"], { detached: true, stdio: "ignore" });
  p.on("error", () => {});
  p.unref();
  if (p.pid !== undefined) takeLock(p.pid, now);
  return "started";
};
export const setStartBackup = (f) => { startBackup = f; };

// Whether the order service has backups on for this machine: it names a recipient to encrypt them to.
function backupsOn() {
  try {
    parseRecipient(readJson(L.backup).recipient);
    return true;
  } catch {
    return false;
  }
}

/** One look at the agent's work, and the report that is due, if any: `busy` while it has work (repeated every minute), `idle` once after it. Returns what was sent, or `quiet`, and what it did about a backup. */
export async function pulse({ env = process.env, fetchImpl = fetch, now = Date.now(), proc } = {}) {
  const h = booted();
  if (!h || !hasAgent()) throw new GpError("not-booted", "this volume was not booted from an order service");
  const reasons = busyReasons({ env, now, proc });
  const last = readJson(L.pulse);
  const send = due(typeof last.status === "string" && Number.isFinite(last.at) ? last : null, reasons.length > 0, now);
  // What was sent is kept only after the service took it (reportStatus), so a report it did not take is due again at the next look.
  if (send) await reportStatus(send, { fetchImpl, env, now, proc });
  if (!backupsOn()) return { sent: send ?? "quiet", reasons };
  // A machine whose restore is open or has failed makes no backup (backupstate.mjs).
  const held = backupHeld();
  if (held) return { sent: send ?? "quiet", reasons, backup: "held", held };
  // A run that is gone and left its lock was killed: it is a failure like any other, so the next one waits, and the order service is told.
  const dead = endDeadRun(now);
  if (dead) await (await import("./backuprun.mjs")).tellFailure(dead, { fetchImpl });
  // An agent that just went idle backs up (gp backup run) before the order service puts its box to sleep: the run checks itself whether one is due (one a day, and only when
  // something changed). An agent with no good backup yet does not wait for work: it makes its first one as soon as it runs and has nothing to do. So does one whose last
  // backup the order service has not confirmed. After a failure none starts until its backoff ends, so a backup that keeps failing lets the box go quiet.
  const first = reasons.length === 0 && agentRuns() && roundOwed();
  const backup = (send === "idle" || first) && backingOff(now) === null && !lockHeld(now) ? startBackup(now) : null;
  return { sent: send ?? "quiet", reasons, ...(backup ? { backup } : {}) };
}

const sayInstructions = (out, told) => {
  if (told.why) out.log(`the owner's instructions are refused: ${told.why}; the agent keeps what it had`);
  out.kv("INSTRUCTIONS", told.state);
};

export async function hosted(argv, out, { env = process.env, fetchImpl = fetch, lookup, publish, restart, busy, stdin } = {}) {
  const [sub, arg, ...rest] = argv;
  if (!["start", "sync", "heartbeat", "pulse", "report", "gifs", "others"].includes(sub) || rest.length || (sub === "others" ? ![undefined, "change"].includes(arg) : (sub === "report") !== (arg !== undefined))) throw new GpError("usage", `usage: gp hosted start | gp hosted sync | gp hosted heartbeat | gp hosted pulse | gp hosted others [change] | gp hosted gifs | gp hosted report <${STATUSES.join("|")}>`, 2);
  out.header();
  if (sub === "gifs") {
    // The waking gifs on the agent's relay (wakinggifs.mjs): only a booted hosted agent, and never a failure of the command.
    if (!booted()) {
      out.kv("GIFS", "skipped: not hosted");
      return 0;
    }
    const { uploadWakingGifs } = await import("./wakinggifs.mjs");
    const r = await uploadWakingGifs({ fetchImpl });
    out.kv("GIFS", r.result);
    return 0;
  }
  if (sub === "others") return othersCommand(arg, out, { fetchImpl, stdin, pull: () => pullOthers({ fetchImpl }), publish: publish ?? (await import("./profile.mjs")).publishOnce });
  if (sub === "pulse") {
    const r = await pulse({ env, fetchImpl });
    out.kv("PULSE", r.sent);
    out.kv("BUSY", r.reasons.join(",") || "none");
    if (r.backup) out.kv("BACKUP", r.backup);
    if (r.held) for (const [k, v] of heldLines()) out.kv(k, v);
    return 0;
  }
  if (sub === "report") {
    out.kv("REPORTED", await reportStatus(arg, { fetchImpl, env }));
    return 0;
  }
  if (sub === "sync") {
    const r = await sync({ fetchImpl, lookup });
    out.kv("PACK", r.pack);
    sayInstructions(out, r.instructions);
    return 0;
  }
  if (sub === "heartbeat") {
    // What the entrypoint repeats: a pull, then the agent's state as the status. A failed pull is `error`; a good one after it is `online` again, once the agent runs.
    try {
      sayInstructions(out, (await sync({ fetchImpl, lookup })).instructions);
    } catch (err) {
      await reportStatus("error", { fetchImpl, env }).catch(() => {});
      throw err;
    }
    // The managed baseline, made again from what the pull gave (a box with one): a failure of it is said, and never the pull's.
    try {
      const b = await refreshBaseline({ env });
      if (b !== "off") out.log(`managed baseline: ${b}`);
    } catch (err) {
      out.log(`managed baseline: ${err?.message ?? err}`);
    }
    const settled = await settleRestart({ env, restart, busy });
    if (settled) out.log(`new instructions: ${settled}`);
    // A name or a picture that the pull brought goes to the agent's profile. The first profile is the entrypoint's to send (gp profile publish --retry); a try that fails is made again at the next beat.
    if (existsSync(L.profile)) {
      try {
        out.kv("PROFILE", await (publish ?? (await import("./profile.mjs")).publishOnce)());
      } catch (err) {
        out.log(`profile: ${err?.message ?? err}`);
      }
    }
    const running = agentRuns();
    out.kv("REPORTED", running ? await reportStatus("online", { fetchImpl, env }) : "none");
    return 0;
  }
  // How long each part took: a line for the entrypoint's own (docker/entrypoint.sh).
  const steps = stepTimes();
  steps.mark("load");
  rmSync(L.restartOwed, { force: true }); // this start reads the instructions anew
  const before = booted();
  // The boot file (GP_BOOT_FILE) gives the two values where the environment does not, and only to a volume with nothing yet: a value in the environment is the explicit one, and
  // a volume that has a key, its own or the one a boot made, is not read. On a volume that was booted the file is a leftover, and goes.
  const bootFile = (env.GP_BOOT_FILE ?? "").trim();
  const fromFile = bootFile && !hasAgent() && !env.GP_BOOT_TOKEN && !env.GP_ORDER_URL ? readBootFile(bootFile) : null;
  if (bootFile && before) out.kv("BOOTFILE", wipeBootFile(bootFile));
  const values = fromFile ?? env;
  const token = (values.GP_BOOT_TOKEN ?? "").trim();
  const asked = token !== "" || (values.GP_ORDER_URL ?? "").trim() !== "";
  if (before) {
    out.kv("HOSTED", "ready");
  } else if (!asked) {
    out.kv("HOSTED", "none");
    return 0;
  } else if (hasAgent()) {
    out.log("the boot token is ignored: this volume already has an agent key, and was not made by an order service");
    out.kv("HOSTED", "none");
    return 0;
  } else {
    try {
      await boot(values, { fetchImpl, lookup });
    } catch (err) {
      // The token is spent when the service answered 200, which left the key in the volume, or 401, which says it was spent already. Any other end (nothing sent, no answer, a 5xx
      // the service gave before it spent the token) leaves the file, so the next start can ask again within the token's fifteen minutes.
      if (fromFile && (err?.code === "boot-refused" || hasAgent())) out.kv("BOOTFILE", wipeBootFile(bootFile));
      throw err;
    }
    if (fromFile) out.kv("BOOTFILE", wipeBootFile(bootFile));
    out.kv("HOSTED", "booted");
    steps.mark("boot");
  }
  try {
    const r = await sync({ fetchImpl, lookup, steps });
    out.kv("PACK", r.pack);
    sayInstructions(out, r.instructions);
  } catch (err) {
    steps.mark("pull-failed");
    // A volume that was booted has its config, senders and pack: an order service that does not answer must not stop it from starting. Nor must a new pack that is refused, when an earlier one
    // is installed and stays: every start would meet the same pack. An agent with no pack yet does not start without its skills in silence. Any other refusal, a 401 included, still stops it.
    const packRefused = ["pack-refused", "pack-checksum"].includes(err?.code) && existsSync(L.pack);
    if (!before || !(packRefused || ["order-unreachable", "pack-unreachable"].includes(err?.code))) throw err;
    out.log(`${err.message}: the agent starts with what it has`);
    out.kv("PACK", packRefused ? "refused" : "unchecked");
  }
  // The pack of a backup that was killed, or cut off when the machine went down.
  clearLeftovers(Date.now());
  // a restore of this agent onto this box runs before the agent starts. A failure is said and the agent starts with what it had; the restore workflow takes
  // the run back when it is not done in time. Until a later start finishes the restore, and for good when the run is over, this box makes no backup (backupstate.mjs).
  if (existsSync(L.restoreRun) || existsSync(L.restoreFailed)) {
    try {
      const { runRestore } = await import("./restore.mjs");
      const told = instructionsRecord();
      const r = await runRestore({ fetchImpl }).finally(() => keepNewest(told));
      if (r.state === "over") out.log("the restore of this box is over, so it is not the agent's box and makes no backup");
      out.kv("RESTORE", r.state);
    } catch (err) {
      out.log(`the restore did not finish: ${err?.message ?? err}`);
      out.kv("RESTORE", "failed");
      for (const [k, v] of heldLines()) out.kv(k, v);
    }
    steps.mark("restore");
  }
  out.kv("STEPS", steps.text());
  return 0;
}
