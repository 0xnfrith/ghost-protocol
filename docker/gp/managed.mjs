// The managed baseline: the one drop-in of Claude Code's managed settings that carries what is fixed for a box and per box, in a place the agent cannot edit. A box that sets
// GP_MANAGED_BASELINE=1 (a hosted box with the root helper that installs it) has this file, /etc/claude-code/managed-settings.d/10-gp-baseline.json, and no copy of the same options in
// the user's settings, and no instance settings file at all (start's --settings):
//   - channelsEnabled and allowedChannelPlugins, which let the plugin's channel start with no dialog;
//   - the plugin's options (the relay, how the key is read, the owner's keys, the allowlist file, unattended on);
//   - permissions: the Buzz tools allowed, and the one workspace folder;
//   - unattended mode's three settings (permissions.denyInsteadOfPrompting, skillOverrides for the auto-mode setup offer, switchModelsOnFlag), so that start passes no --settings and no hook denies a dialog.
// Any other agent keeps the older way (setup.mjs writes those options to the user's settings), and the image's own copy of this file holds only the first of them.
//
//   gp managed show      what is installed, what is asked for, and whether they are the same
//   gp managed install   the root helper's: checks the candidate the agent wrote (/data/.gp/managed/10-gp-baseline.json) and puts it in place, or leaves the file as it was
//
// The agent (user `node`) cannot write /etc/claude-code, so a root helper does, and it believes nothing: the candidate is data the agent could have made anything of, so it is checked
// against the one shape this file may have (checkBaseline: every key and value the agent's own setup writes, and no other), read with no link followed, a regular file of at most
// 64 KiB owned by the volume's owner, and written to a temporary file in the drop-ins' folder, synced, and renamed over the old one. A candidate that fails any of it changes nothing,
// and the old file stays. One drop-in Claude Code cannot parse stops it from starting, which is why the check is of the text that goes in and not of the text the agent meant.
import { closeSync, constants, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, readSync, renameSync, rmSync, writeSync } from "node:fs";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { GpError } from "./out.mjs";
import { GPDIR, L, PLUGIN_ID, ROOT } from "./layout.mjs";
import { writeFileAtomic } from "./files.mjs";

export const NAME = "10-gp-baseline.json";
export const MAX_BYTES = 64 * 1024;
export const managedDir = (env = process.env) => env.GP_MANAGED_DIR || "/etc/claude-code/managed-settings.d";
export const candidateDir = () => join(GPDIR, "managed");
export const candidatePath = () => join(candidateDir(), NAME);
export const flagged = (env = process.env) => env.GP_MANAGED_BASELINE === "1";

const BUZZ_TOOLS = ["mcp__plugin_ghost-protocol_buzz", "mcp__plugin_ghost-protocol_buzz-channel"];
const CHANNEL_PLUGINS = [{ marketplace: "ghost-protocol", plugin: "ghost-protocol" }];
const HEX64 = /^[0-9a-f]{64}$/;
const HEX64_LIST = /^[0-9a-f]{64}(,[0-9a-f]{64})*$/;
const sha256 = (b) => createHash("sha256").update(b).digest("hex");

/** The plugin's options this file may carry, each with the rule its value must meet. A value the agent's own setup never writes is refused. */
const OPTION_RULES = {
  buzz_relay_url: (v) => typeof v === "string" && /^(https?|wss?):\/\/[^\s\u0000-\u001f\u007f]{1,2000}$/.test(v),
  buzz_key_command: (v) => v === "" || v === `cat ${L.key}`,
  buzz_watch_pubkey: (v) => typeof v === "string" && HEX64.test(v),
  buzz_key_socket: (v) => v === "",
  buzz_mcp_root: (v) => v === ROOT,
  buzz_channels: (v) => typeof v === "string" && /^[A-Za-z0-9*,._:-]{1,1024}$/.test(v),
  buzz_dm_messages: (v) => v === "all",
  buzz_allowed_pubkeys: (v) => typeof v === "string" && HEX64_LIST.test(v),
  buzz_allowlist_file: (v) => v === L.allowlist,
  buzz_trusted_pubkeys: (v) => typeof v === "string" && HEX64_LIST.test(v),
  buzz_operator_pubkeys: (v) => typeof v === "string" && HEX64_LIST.test(v),
  unattended: (v) => v === "on",
  load_proof: (v) => v === "off",
  status_line: (v) => v === "on" || v === "off",
};

const isObject = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const sameList = (a, b) => Array.isArray(a) && a.length === b.length && b.every((x) => a.includes(x)) && new Set(a).size === a.length;

/**
 * The baseline for these plugin options: the static part, the options, the permissions block, and what unattended mode needs (the plugin option unattended is "on" in every baseline):
 * `permissions.denyInsteadOfPrompting` (Claude Code 2.1.319: a call that would wait at a permission prompt is denied, and the turn goes on), which replaces the PermissionRequest hook that did so;
 * `skillOverrides["auto-mode-setup"]` off (Claude Code offers to teach auto mode about the environment in a dialog of its own, which the key does not cover) and `switchModelsOnFlag` (a safeguard flag
 * switches the model with no question first, the other dialog it does not cover).
 */
export function baseline(options) {
  return {
    channelsEnabled: true,
    allowedChannelPlugins: CHANNEL_PLUGINS.map((p) => ({ ...p })),
    pluginConfigs: { [PLUGIN_ID]: { options: { ...options } } },
    permissions: {
      allow: [...BUZZ_TOOLS],
      additionalDirectories: [ROOT],
      denyInsteadOfPrompting: true,
    },
    skillOverrides: { "auto-mode-setup": "off" },
    switchModelsOnFlag: true,
  };
}

/** The reasons a value is not a baseline this module would put in place: [] when it is one. Never says what a value was. */
export function checkBaseline(v) {
  const bad = [];
  if (!isObject(v)) return ["not a JSON object"];
  for (const k of Object.keys(v)) if (!["channelsEnabled", "allowedChannelPlugins", "pluginConfigs", "permissions", "skillOverrides", "switchModelsOnFlag"].includes(k)) bad.push(`key ${k} is not allowed`);
  if (JSON.stringify(v.skillOverrides) !== JSON.stringify({ "auto-mode-setup": "off" })) bad.push("skillOverrides must switch the auto-mode-setup skill off, and nothing else");
  if (v.switchModelsOnFlag !== true) bad.push("switchModelsOnFlag must be true");
  if (v.channelsEnabled !== true) bad.push("channelsEnabled must be true");
  if (JSON.stringify(v.allowedChannelPlugins) !== JSON.stringify(CHANNEL_PLUGINS)) bad.push("allowedChannelPlugins is not GHOST Protocol's plugin alone");
  const pc = v.pluginConfigs;
  if (!isObject(pc) || Object.keys(pc).length !== 1 || !isObject(pc[PLUGIN_ID]) || Object.keys(pc[PLUGIN_ID]).join() !== "options" || !isObject(pc[PLUGIN_ID].options)) {
    bad.push("pluginConfigs must hold the plugin's options alone");
  } else {
    const o = pc[PLUGIN_ID].options;
    for (const [k, val] of Object.entries(o)) {
      if (!Object.hasOwn(OPTION_RULES, k)) bad.push(`option ${k} is not allowed`);
      else if (!OPTION_RULES[k](val)) bad.push(`option ${k} has a value this file may not carry`);
    }
    for (const k of ["buzz_relay_url", "buzz_allowed_pubkeys", "unattended"]) if (!(k in o)) bad.push(`option ${k} is missing`);
  }
  const p = v.permissions;
  if (!isObject(p)) bad.push("permissions must be an object");
  else {
    for (const k of Object.keys(p)) if (!["allow", "additionalDirectories", "denyInsteadOfPrompting"].includes(k)) bad.push(`permissions.${k} is not allowed`);
    if (!sameList(p.allow, BUZZ_TOOLS)) bad.push("permissions.allow is not the two Buzz tools alone");
    if (!sameList(p.additionalDirectories, [ROOT])) bad.push("permissions.additionalDirectories is not the workspace alone");
    if (p.denyInsteadOfPrompting !== true) bad.push("permissions.denyInsteadOfPrompting must be true");
  }
  return bad;
}

/**
 * What the agent's setup wrote into the user's settings before the box had the baseline, and the baseline carries now: every plugin option it may carry, and the allow of the two Buzz tools.
 * Takes exactly those out of `s` (the parsed user's settings), empty containers with them, and says what it took, by name and never by value. An option setup never writes (the owner's
 * time zone, say), any other allow, another plugin's configuration and every other key stay.
 */
export function dropCopies(s) {
  const gone = [];
  const configs = s.pluginConfigs;
  const mine = isObject(configs) && isObject(configs[PLUGIN_ID]) ? configs[PLUGIN_ID] : null;
  if (mine && isObject(mine.options)) {
    const names = Object.keys(mine.options).filter((k) => Object.hasOwn(OPTION_RULES, k));
    for (const k of names) delete mine.options[k];
    if (names.length) gone.push(`${names.length} plugin option${names.length === 1 ? "" : "s"}`);
    if (names.length && Object.keys(mine.options).length === 0) delete mine.options;
    if (names.length && Object.keys(mine).length === 0) delete configs[PLUGIN_ID];
    if (names.length && Object.keys(configs).length === 0) delete s.pluginConfigs;
  }
  const p = s.permissions;
  if (isObject(p) && Array.isArray(p.allow)) {
    const keep = p.allow.filter((x) => !BUZZ_TOOLS.includes(x));
    if (keep.length !== p.allow.length) {
      gone.push("the Buzz tools' allow");
      if (keep.length) p.allow = keep;
      else delete p.allow;
    }
  }
  return gone;
}

export const textOf = (obj) => JSON.stringify(obj, null, 2) + "\n";

/** The sha256 of the installed baseline, or null when there is none. The drop-in is world-readable, so the agent can read it. */
export function installedSha(env = process.env) {
  try {
    return sha256(readFileSync(join(managedDir(env), NAME)));
  } catch {
    return null;
  }
}

const sleepMs = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * The agent's side, first half: checks the baseline for these options and writes it as the candidate. { state: "unchanged", want } when the installed file is already these bytes
 * (nothing is written), { state: "staged", want } when the candidate was written. A baseline that fails its own check is a GpError: the agent's setup is wrong, and nothing is written.
 */
export function stage(options, { env = process.env } = {}) {
  const obj = baseline(options);
  const bad = checkBaseline(obj);
  if (bad.length) throw new GpError("managed-baseline", `the managed baseline fails its own check: ${bad.join("; ")}`);
  const text = textOf(obj);
  const want = sha256(text);
  if (installedSha(env) === want) return { state: "unchanged", want };
  writeFileAtomic(candidatePath(), text, 0o644);
  return { state: "staged", want };
}

/** Second half: waits for the root helper to put the candidate in place. "installed" when the file is these bytes, "pending" when the wait ended first (the agent starts with the file it has, and the next start or pull asks again). */
export async function waitInstalled(want, { env = process.env, waitMs = Number(env.GP_MANAGED_WAIT_S ?? 30) * 1000, pollMs = 250, sleep = sleepMs } = {}) {
  const until = Date.now() + waitMs;
  while (Date.now() < until) {
    if (installedSha(env) === want) return "installed";
    await sleep(pollMs);
  }
  return installedSha(env) === want ? "installed" : "pending";
}

/** Both halves, for a caller that is already async (the pull's heartbeat): "unchanged", "installed" or "pending". */
export async function prepare(options, opts = {}) {
  const st = stage(options, opts);
  return st.state === "unchanged" ? "unchanged" : waitInstalled(st.want, opts);
}

/** Reads the candidate with no link followed: a regular file, at most MAX_BYTES, owned by the volume's owner. Throws a GpError naming the refusal and never the text. */
export function readCandidate(path = candidatePath()) {
  let dirStat;
  try {
    dirStat = lstatSync(join(path, ".."));
  } catch {
    throw new GpError("no-candidate", "there is no candidate baseline");
  }
  if (!dirStat.isDirectory()) throw new GpError("bad-candidate", "the candidate's folder is not a folder");
  let fd;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  } catch (err) {
    throw new GpError(err?.code === "ENOENT" ? "no-candidate" : "bad-candidate", err?.code === "ENOENT" ? "there is no candidate baseline" : "the candidate could not be opened (a link, or not readable)");
  }
  try {
    const st = fstatSync(fd);
    if (!st.isFile()) throw new GpError("bad-candidate", "the candidate is not a regular file");
    if (st.size > MAX_BYTES) throw new GpError("bad-candidate", "the candidate is over 64 KiB");
    if (st.uid !== dirStat.uid) throw new GpError("bad-candidate", "the candidate is not owned by the volume's owner");
    const buf = Buffer.alloc(st.size);
    let n = 0;
    while (n < st.size) {
      const r = readSync(fd, buf, n, st.size - n, n);
      if (r === 0) break;
      n += r;
    }
    return buf.subarray(0, n);
  } finally {
    closeSync(fd);
  }
}

/** Puts bytes at <dir>/<name> by a temporary file in the same folder, synced, then a rename; the folder is made when it is not there. */
function placeAtomic(dir, name, bytes, mode = 0o644) {
  mkdirSync(dir, { recursive: true, mode: 0o755 });
  const tmp = join(dir, `.${name}.new-${process.pid}`);
  rmSync(tmp, { force: true });
  const fd = openSync(tmp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, mode);
  try {
    writeSync(fd, bytes);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  renameSync(tmp, join(dir, name));
}

/**
 * The root helper: the candidate, checked, put in place. Returns "installed" or "unchanged" (the installed file is already these bytes, so a rerun of the same candidate installs
 * nothing). Anything that fails leaves the installed file as it was and throws a GpError. The only thing it writes is the drop-in, in a folder only root can change: the agent
 * learns that it is in place by reading the drop-in (installedSha), and root never writes into the agent's own folder, where the agent could put a link. `afterCheck` is called
 * between the check and the write (a test swaps the agent's folder there).
 */
export function install({ env = process.env, afterCheck = () => {} } = {}) {
  const bytes = readCandidate();
  let obj;
  try {
    obj = JSON.parse(bytes.toString("utf8"));
  } catch {
    throw new GpError("bad-candidate", "the candidate is not JSON");
  }
  const bad = checkBaseline(obj);
  if (bad.length) throw new GpError("bad-candidate", `the candidate is refused: ${bad.join("; ")}`);
  // The bytes that go in are the checked object's own text, never the candidate's: a comment or a key the parse dropped cannot ride along.
  const text = Buffer.from(textOf(obj));
  const sha = sha256(text);
  afterCheck();
  const dir = managedDir(env);
  const had = installedSha(env);
  if (had !== sha) placeAtomic(dir, NAME, text);
  return had === sha ? "unchanged" : "installed";
}

export async function managed(argv, out, { env = process.env } = {}) {
  const [sub, ...rest] = argv;
  if (!["show", "install"].includes(sub) || rest.length) throw new GpError("usage", "usage: gp managed show | gp managed install", 2);
  out.header();
  if (sub === "show") {
    const have = installedSha(env);
    let asked = null;
    try {
      asked = sha256(readCandidate());
    } catch {
      // none
    }
    out.kv("MANAGED_FLAG", flagged(env) ? "on" : "off");
    out.kv("MANAGED_INSTALLED", have ?? "none");
    out.kv("MANAGED_CANDIDATE", asked ?? "none");
    out.kv("MANAGED_STATE", asked === null ? "no-candidate" : have === asked ? "same" : "differs");
    return 0;
  }
  if (typeof process.getuid === "function" && process.getuid() !== 0 && !env.GP_MANAGED_DIR) throw new GpError("not-root", "gp managed install puts a file in /etc/claude-code and runs as root", 1);
  out.kv("MANAGED", install({ env }));
  return 0;
}

