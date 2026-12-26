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
//   gp managed install   the root helper's: checks the candidate the agent wrote (/data/.gp/managed/10-gp-baseline.json) and puts it in place, or leaves the file as it was;
//                        the same for the client candidate (90-client.json) when there is one: GP_MANAGED_CLIENT=installed, refused or none, or locked on a box that locks the model
//
// The agent (user `node`) cannot write /etc/claude-code, so a root helper does, and it believes nothing: the candidate is data the agent could have made anything of, so it is checked
// against the one shape this file may have (checkBaseline: every key and value the agent's own setup writes, and no other), read with no link followed, a regular file of at most
// 64 KiB owned by the volume's owner, and written to a temporary file in the drop-ins' folder, synced, and renamed over the old one. A candidate that fails any of it changes nothing,
// and the old file stays. One drop-in Claude Code cannot parse stops it from starting, which is why the check is of the text that goes in and not of the text the agent meant.
//
// The client drop-in, 90-client.json, is the owner's choice of model and effort on such a box. An image may ship a drop-in of its own that sets the model, and managed settings beat
// the user's settings, so a pick written there (gp claude model) would never be read, and an effort in managed settings outranks one saved there. The
// owner's pick therefore goes in a later drop-in, which wins by its name. The agent writes its candidate (/data/.gp/managed/90-client.json), and the same root helper checks it
// (checkClient: the model, the effort and the per-model effort, and nothing else) and puts it in place. Either file failing leaves the other's install as it would have been.
//
// A box whose image locks the model and effort (managedLock: a drop-in's env sets ANTHROPIC_MODEL and CLAUDE_CODE_EFFORT_LEVEL) has no owner's pick: Claude Code reads both variables
// before any setting, so a pick would never count. There the agent stages none, gp claude model refuses, and the root helper leaves a candidate unread and says GP_MANAGED_CLIENT=locked.
import { closeSync, constants, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, readSync, readdirSync, renameSync, rmSync, writeSync } from "node:fs";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { GpError } from "./out.mjs";
import { GPDIR, L, PLUGIN_ID, ROOT } from "./layout.mjs";
import { writeFileAtomic } from "./files.mjs";
import { GP_ROOT } from "./paths.mjs";
import { OLD_OPTIONS } from "./owner.mjs";

export const NAME = "10-gp-baseline.json";
export const CLIENT = "90-client.json";
export const MAX_BYTES = 64 * 1024;
export const managedDir = (env = process.env) => env.GP_MANAGED_DIR || "/etc/claude-code/managed-settings.d";
export const candidateDir = () => join(GPDIR, "managed");
export const candidatePath = () => join(candidateDir(), NAME);
export const clientCandidatePath = () => L.managedClient;
export const flagged = (env = process.env) => env.GP_MANAGED_BASELINE === "1";

const BUZZ_TOOLS = ["mcp__plugin_ghost-protocol_buzz", "mcp__plugin_ghost-protocol_buzz-channel"];
const CHANNEL_PLUGINS = [{ marketplace: "ghost-protocol", plugin: "ghost-protocol" }];
const HEX64 = /^[0-9a-f]{64}$/;
const HEX64_LIST = /^[0-9a-f]{64}(,[0-9a-f]{64})*$/;
const sha256 = (b) => createHash("sha256").update(b).digest("hex");

/** The key process's folder in a container (the adapter's signer.mjs, KEY_FOLDER; test/keywall.test.mjs holds the two together): root's check loads no code but its own. */
export const KEY_FOLDER = "/run/gp-key";

/** The plugin's options this file may carry, each with the rule its value must meet. A value the agent's own setup never writes is refused. */
const OPTION_RULES = {
  buzz_relay_url: (v) => typeof v === "string" && /^(https?|wss?):\/\/[^\s\u0000-\u001f\u007f]{1,2000}$/.test(v),
  buzz_key_command: (v) => v === "" || v === `cat ${L.key}`,
  buzz_watch_pubkey: (v) => typeof v === "string" && HEX64.test(v),
  buzz_key_socket: (v) => v === "" || v === KEY_FOLDER,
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
  // Options the plugin has no more (owner.mjs): never written now, but a candidate or a copy from an earlier release may hold one, and is no reason to refuse it.
  ...Object.fromEntries(OLD_OPTIONS.map((n) => [n, (v) => typeof v === "string" && /^[^\s\u0000-\u001f\u007f]{0,2048}$/.test(v)])),
};

// AUTO MODE'S RULES. GHOST Protocol ships two lists of auto-mode rules, settings/automode.json: hard_deny (actions that are never allowed) and soft_deny (actions that
// need the owner's word). Never allow: a list that lets the agent do more is not GHOST Protocol's to ship. Claude Code merges a list from every settings source, and a list that is
// set replaces its own defaults unless it holds "$defaults", so each list that has rules goes out with "$defaults" first: Claude Code's own rules stay, and so do the owner's, in
// their own settings. The free build carries them in the image's managed-settings.json (imageManaged, at the image's build); a box with the managed baseline in the baseline,
// whose check takes exactly the image's lists and nothing else.
export const AUTOMODE_LISTS = ["hard_deny", "soft_deny"];
export const AUTOMODE_RULE_MAX = 2000;
export const automodePath = () => join(GP_ROOT, "settings", "automode.json");

/** The reasons the shipped auto-mode file's value is not one GHOST Protocol may ship: [] when it is. */
export function checkShippedAutoMode(v) {
  if (!isObject(v)) return ["not a JSON object"];
  const bad = [];
  for (const k of Object.keys(v)) if (!AUTOMODE_LISTS.includes(k)) bad.push(`key ${k} is not allowed: only ${AUTOMODE_LISTS.join(" and ")}`);
  for (const k of AUTOMODE_LISTS) {
    if (!(k in v)) continue;
    const l = v[k];
    if (!Array.isArray(l)) bad.push(`${k} must be a list`);
    else {
      if (l.some((r) => typeof r !== "string" || !r.trim() || r.length > AUTOMODE_RULE_MAX || /[\u0000-\u001f\u007f]/.test(r))) bad.push(`each rule of ${k} must be one line of 1 to ${AUTOMODE_RULE_MAX} characters`);
      if (l.some((r) => typeof r === "string" && r.trim().startsWith("$"))) bad.push(`${k} may not hold a $ entry: "$defaults" is added`);
      if (new Set(l).size !== l.length) bad.push(`${k} has the same rule twice`);
    }
  }
  return bad;
}

/**
 * The auto-mode rules this image ships, as settings carry them ({ hard_deny?: ["$defaults", ...], soft_deny?: [...] }), or null when both lists are empty. A shipped file that
 * fails checkShippedAutoMode is a GpError: the image is wrong (a test holds the file), and nothing should carry it.
 */
export function shippedAutoMode(path = automodePath()) {
  let v;
  try {
    v = JSON.parse(readFileSync(path, "utf8"));
  } catch (err) {
    if (err?.code === "ENOENT") return null;
    throw new GpError("bad-automode", `${path} is not JSON`);
  }
  const bad = checkShippedAutoMode(v);
  if (bad.length) throw new GpError("bad-automode", `${path} is refused: ${bad.join("; ")}`);
  const out = {};
  for (const k of AUTOMODE_LISTS) if (Array.isArray(v[k]) && v[k].length) out[k] = ["$defaults", ...v[k]];
  return Object.keys(out).length ? out : null;
}

/** The image's own managed settings with the shipped auto-mode rules in them (the free build's place for them): `base` is docker/managed-settings.json's value. */
export function imageManaged(base, am = shippedAutoMode()) {
  const out = { ...base };
  delete out.autoMode;
  if (am) out.autoMode = am;
  return out;
}

/** The image's build: rewrites the managed settings file with the shipped auto-mode rules (Dockerfile). */
export function writeImageManaged(path, am = shippedAutoMode()) {
  const base = JSON.parse(readFileSync(path, "utf8"));
  writeFileAtomic(path, textOf(imageManaged(base, am)), 0o644);
}

const isObject = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const sameList = (a, b) => Array.isArray(a) && a.length === b.length && b.every((x) => a.includes(x)) && new Set(a).size === a.length;

/**
 * The baseline for these plugin options: the static part, the options, the permissions block, and what unattended mode needs (the plugin option unattended is "on" in every baseline):
 * `permissions.denyInsteadOfPrompting` (Claude Code 2.1.319: a call that would wait at a permission prompt is denied, and the turn goes on), which replaces the PermissionRequest hook that did so;
 * `skillOverrides["auto-mode-setup"]` off (Claude Code offers to teach auto mode about the environment in a dialog of its own, which the key does not cover) and `switchModelsOnFlag` (a safeguard flag
 * switches the model with no question first, the other dialog it does not cover).
 */
export function baseline(options, { autoMode: am = shippedAutoMode() } = {}) {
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
    ...(am ? { autoMode: am } : {}),
  };
}

/** The reasons a value is not a baseline this module would put in place: [] when it is one. Never says what a value was. */
export function checkBaseline(v, { autoMode: am = shippedAutoMode() } = {}) {
  const bad = [];
  if (!isObject(v)) return ["not a JSON object"];
  for (const k of Object.keys(v)) if (!["channelsEnabled", "allowedChannelPlugins", "pluginConfigs", "permissions", "skillOverrides", "switchModelsOnFlag", "autoMode"].includes(k)) bad.push(`key ${k} is not allowed`);
  // Auto mode's rules: exactly the image's own lists, or none when it ships none. The agent wrote the candidate, so a rule of its own (an allow, above all) never goes in.
  if (am === null ? "autoMode" in v : JSON.stringify(v.autoMode) !== JSON.stringify(am)) bad.push(am === null ? "autoMode is not allowed: this image ships no auto-mode rules" : "autoMode is not the image's own auto-mode rules");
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

export const CLIENT_MODEL = /^claude-[a-z0-9][a-z0-9.-]{0,63}$/;
export const CLIENT_EFFORTS = ["low", "medium", "high", "xhigh"];
// A model may carry Claude Code's one-million-token suffix, [1m], at its end; a key of modelSettings may not (Claude Code reads the effort under the plain id).
const isModel = (v) => typeof v === "string" && CLIENT_MODEL.test(v.endsWith("[1m]") ? v.slice(0, -4) : v);
const isEffort = (v) => typeof v === "string" && CLIENT_EFFORTS.includes(v);

/**
 * The reasons a value is not a client drop-in this module would put in place: [] when it is one. It fails closed: the model, the effort, and the effort per model, and nothing
 * else at any depth, since whatever passes here becomes managed settings that the agent could not otherwise write (hooks, permissions, an API key helper). Never says what a value was.
 */
export function checkClient(v) {
  if (!isObject(v)) return ["not a JSON object"];
  const bad = [];
  for (const k of Object.keys(v)) if (!["model", "effortLevel", "modelSettings"].includes(k)) bad.push(`key ${k} is not allowed`);
  if ("model" in v && !isModel(v.model)) bad.push("model is not a Claude model id");
  if ("effortLevel" in v && !isEffort(v.effortLevel)) bad.push(`effortLevel is not one of ${CLIENT_EFFORTS.join(", ")}`);
  if ("modelSettings" in v) {
    const ms = v.modelSettings;
    if (!isObject(ms)) bad.push("modelSettings must be an object");
    else
      for (const [m, e] of Object.entries(ms)) {
        if (!CLIENT_MODEL.test(m)) bad.push("a key of modelSettings is not a Claude model id");
        else if (!isObject(e)) bad.push(`modelSettings.${m} must be an object`);
        else {
          for (const k of Object.keys(e)) if (k !== "effortLevel") bad.push(`modelSettings.${m}.${k} is not allowed`);
          if ("effortLevel" in e && !isEffort(e.effortLevel)) bad.push(`modelSettings.${m}.effortLevel is not one of ${CLIENT_EFFORTS.join(", ")}`);
        }
      }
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
export function installedSha(env = process.env, name = NAME) {
  try {
    return sha256(readFileSync(join(managedDir(env), name)));
  } catch {
    return null;
  }
}

/** The names of the drop-ins Claude Code reads in a folder, in no order: [] when there is no folder. */
export function dropIns(dir) {
  try {
    return readdirSync(dir).filter((n) => n.endsWith(".json") && !n.startsWith("."));
  } catch {
    return [];
  }
}

/**
 * The model and effort the managed drop-ins give, merged as Claude Code merges them: every *.json of the folder in name order, a later file's single value over an earlier one's, and
 * modelSettings key by key. `over` stands in for the client drop-in (a candidate not yet installed). A file that cannot be read or parsed is skipped. Returns { model, effortLevel, modelSettings }.
 */
export function managedModel(env = process.env, { over } = {}) {
  const dir = managedDir(env);
  const names = dropIns(dir);
  if (over !== undefined && !names.includes(CLIENT)) names.push(CLIENT);
  const got = { model: undefined, effortLevel: undefined, modelSettings: {} };
  for (const n of names.sort()) {
    let v;
    if (n === CLIENT && over !== undefined) v = over;
    else
      try {
        v = JSON.parse(readFileSync(join(dir, n), "utf8"));
      } catch {
        continue;
      }
    if (!isObject(v)) continue;
    if (typeof v.model === "string") got.model = v.model;
    if (typeof v.effortLevel === "string") got.effortLevel = v.effortLevel;
    if (isObject(v.modelSettings)) for (const [m, e] of Object.entries(v.modelSettings)) if (isObject(e)) got.modelSettings[m] = { ...(got.modelSettings[m] ?? {}), ...e };
  }
  return got;
}

/** Whether a managed drop-in sets the model: then a model in the user's settings is never read. */
export const managedSetsModel = (env = process.env) => managedModel(env).model !== undefined;

/**
 * The model and effort this box is locked to, { model, effort }, or null when the choice is the owner's. Locked is: the `env` of the image's own drop-ins (every one but the two this
 * module installs from what the agent asked for) sets both ANTHROPIC_MODEL and CLAUDE_CODE_EFFORT_LEVEL. Claude Code reads both before the settings an owner's pick is written to. One of
 * them alone is no lock. Merged as Claude Code merges env: name by name, a later file's value over an earlier one's, and an empty value is the variable unset.
 */
export function managedLock(env = process.env) {
  const dir = managedDir(env);
  const got = {};
  for (const n of dropIns(dir).sort()) {
    if (n === NAME || n === CLIENT) continue;
    let v;
    try {
      v = JSON.parse(readFileSync(join(dir, n), "utf8"));
    } catch {
      continue;
    }
    if (!isObject(v) || !isObject(v.env)) continue;
    for (const k of ["ANTHROPIC_MODEL", "CLAUDE_CODE_EFFORT_LEVEL"]) if (typeof v.env[k] === "string") got[k] = v.env[k].trim();
  }
  return got.ANTHROPIC_MODEL && got.CLAUDE_CODE_EFFORT_LEVEL ? { model: got.ANTHROPIC_MODEL, effort: got.CLAUDE_CODE_EFFORT_LEVEL } : null;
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

/**
 * The owner's choice, staged for the root helper: the client candidate, written unless the installed client drop-in is already these bytes. { state, want } as stage's. A choice that
 * fails checkClient is a GpError and nothing is written: the helper would refuse it.
 */
export function stageClient(obj, { env = process.env } = {}) {
  const bad = checkClient(obj);
  if (bad.length) throw new GpError("bad-model", `that choice cannot go in the client drop-in: ${bad.join("; ")}`);
  const text = textOf(obj);
  const want = sha256(text);
  if (installedSha(env, CLIENT) === want) return { state: "unchanged", want };
  writeFileAtomic(clientCandidatePath(), text, 0o644);
  return { state: "staged", want };
}

/** Second half: waits for the root helper to put the candidate in place (the baseline, or the drop-in `name`). "installed" when the file is these bytes, "pending" when the wait ended first (the agent starts with the file it has, and the next start or pull asks again). */
export async function waitInstalled(want, { env = process.env, name = NAME, waitMs = Number(env.GP_MANAGED_WAIT_S ?? 30) * 1000, pollMs = 250, sleep = sleepMs } = {}) {
  const until = Date.now() + waitMs;
  while (Date.now() < until) {
    if (installedSha(env, name) === want) return "installed";
    await sleep(pollMs);
  }
  return installedSha(env, name) === want ? "installed" : "pending";
}

/** Both halves, for a caller that is already async (the pull's heartbeat): "unchanged", "installed" or "pending". */
export async function prepare(options, opts = {}) {
  const st = stage(options, opts);
  return st.state === "unchanged" ? "unchanged" : waitInstalled(st.want, opts);
}

/** Reads the candidate with no link followed: a regular file, at most MAX_BYTES, owned by the volume's owner. Throws a GpError naming the refusal and never the text. */
export function readCandidate(path = candidatePath(), what = "candidate baseline") {
  let dirStat;
  try {
    dirStat = lstatSync(join(path, ".."));
  } catch {
    throw new GpError("no-candidate", `there is no ${what}`);
  }
  if (!dirStat.isDirectory()) throw new GpError("bad-candidate", "the candidate's folder is not a folder");
  let fd;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  } catch (err) {
    throw new GpError(err?.code === "ENOENT" ? "no-candidate" : "bad-candidate", err?.code === "ENOENT" ? `there is no ${what}` : `the ${what} could not be opened (a link, or not readable)`);
  }
  try {
    const st = fstatSync(fd);
    if (!st.isFile()) throw new GpError("bad-candidate", `the ${what} is not a regular file`);
    if (st.size > MAX_BYTES) throw new GpError("bad-candidate", `the ${what} is over 64 KiB`);
    if (st.uid !== dirStat.uid) throw new GpError("bad-candidate", `the ${what} is not owned by the volume's owner`);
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
  return installOne({ env, afterCheck, path: candidatePath(), name: NAME, what: "candidate baseline", check: checkBaseline });
}

/** The root helper for the client drop-in: as install, for the client candidate and checkClient. "locked" on a box that locks the model: a candidate is not read, and nothing is written. */
export function installClient({ env = process.env, afterCheck = () => {} } = {}) {
  if (managedLock(env)) return "locked";
  return installOne({ env, afterCheck, path: clientCandidatePath(), name: CLIENT, what: "client candidate", check: checkClient });
}

function installOne({ env, afterCheck, path, name, what, check }) {
  const bytes = readCandidate(path, what);
  let obj;
  try {
    obj = JSON.parse(bytes.toString("utf8"));
  } catch {
    throw new GpError("bad-candidate", `the ${what} is not JSON`);
  }
  const bad = check(obj);
  if (bad.length) throw new GpError("bad-candidate", `the ${what} is refused: ${bad.join("; ")}`);
  // The bytes that go in are the checked object's own text, never the candidate's: a comment or a key the parse dropped cannot ride along.
  const text = Buffer.from(textOf(obj));
  const sha = sha256(text);
  afterCheck();
  const dir = managedDir(env);
  const had = installedSha(env, name);
  if (had !== sha) placeAtomic(dir, name, text);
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
    let client = null;
    try {
      client = sha256(readCandidate(clientCandidatePath(), "client candidate"));
    } catch {
      // none
    }
    out.kv("MANAGED_CLIENT_INSTALLED", installedSha(env, CLIENT) ?? "none");
    out.kv("MANAGED_CLIENT_CANDIDATE", client ?? "none");
    return 0;
  }
  if (typeof process.getuid === "function" && process.getuid() !== 0 && !env.GP_MANAGED_DIR) throw new GpError("not-root", "gp managed install puts a file in /etc/claude-code and runs as root", 1);
  // Each file on its own: one refused never stops the other's install. A candidate that is not there is no failure; one that is there and is refused is, after both were tried.
  const failed = [];
  try {
    out.kv("MANAGED", install({ env }));
  } catch (err) {
    if (err?.code !== "no-candidate") failed.push(err);
    else out.log(err.message);
  }
  try {
    const locked = installClient({ env }) === "locked";
    out.kv("MANAGED_CLIENT", locked ? "locked" : "installed");
    if (locked) out.log("this box locks the model and effort: a client candidate is left unread, and none is put in place");
  } catch (err) {
    if (err?.code === "no-candidate") out.kv("MANAGED_CLIENT", "none");
    else {
      out.kv("MANAGED_CLIENT", "refused");
      failed.push(err);
    }
  }
  if (failed.length) throw failed.length === 1 ? failed[0] : new GpError("bad-candidate", failed.map((e) => e.message).join("; "));
  return 0;
}
