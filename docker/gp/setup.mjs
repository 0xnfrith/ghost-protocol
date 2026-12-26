// The agent's setup at each container start, run by the entrypoint before it
// hands over to install/service/start. It writes, in the data volume:
//   - Claude Code's own state: onboarding done, the instance's home trusted;
//   - the plugin's options, in ~/.claude/settings.json and in the instance's
//     settings file (start's GP_SETTINGS), with unattended on and load_proof off;
//   - the persona, from the image's persona/agent.md with the name filled in, or, where the box was given a persona of its own
//     (GP_PERSONA_TEMPLATE), that persona with the workspace layout, the core memory and the Buzz rules after it (prompt.mjs), the
//     layout and the core memory being the box's own where it was given a folder of parts (GP_PERSONA_PARTS);
//   - the instance's home, a git checkout with a minimal instance manifest;
//   - Claude Code's model and its effort, once per volume, where the owner set
//     none (claudeDefaults);
//   - GHOST Protocol's workspace layout around the home, by the installer's own
//     layout step (install/lib/layout.sh): the shared folders, the worktree
//     hook and the folders in permissions.additionalDirectories (layout);
//   - a CLAUDE.md in the home that describes that layout, from the image's
//     persona/agent-workspace.md (with such a persona, just the title of the core memory), never over one the owner wrote (claudeMd).
// The agent's settings come from .gp/config.json (init writes it). For a start
// with an env file instead, the older way, these seed the volume first:
//   GP_RELAY_KEY (the agent's secret key), BUZZ_RELAY_URL, BUZZ_ALLOWED_PUBKEYS
//   (its first key is the owner, the others go in the allowlist file), BUZZ_AUTH_TAG, CLAUDE_CODE_OAUTH_TOKEN, GP_NAME.
// Prints one line, "ok", or "error <reason>", and never a secret. With GP_SETUP_STEPS=1 (the entrypoint) a line before it says how long its parts took: "steps load=80 files=9 ...".
import { existsSync, lstatSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { createHash } from "node:crypto";
import { readJson, writeFileAtomic, writeJson } from "./files.mjs";
import { hasAgent, keepKeyFromEnv, keyFolder } from "./signer.mjs";
import { stepTimes } from "./steps.mjs";
import { dirname, join } from "node:path";
import { execFileSync, spawnSync } from "node:child_process";
import { DATA, GPDIR, L, NAME, ROOT, PLUGIN_ID } from "./layout.mjs";
import { GP_ROOT, shared } from "./paths.mjs";
import { CORE_MEMORY_MD, PROMPT_MAX, givenParts, systemPrompt } from "./prompt.mjs";
import { addLocal, ensureAllowlist } from "./allow.mjs";
import { currentFolders, foldersText } from "./folders.mjs";
import { DEFAULT_PROFILE_SERVER, OLD_PROFILE_SERVER, profileFromPlugin, profileServerName, retireProfileTool, setProfileTool } from "./mcpentry.mjs";
import { OLD_OPTIONS, keepLast, readOwner } from "./owner.mjs";
import { syncRules } from "./rules.mjs";
import { settleApps } from "./claudesettings.mjs";
import { checkClient, clientCandidatePath, dropCopies, flagged as managedBaseline, installedSha, managedDir, managedLock, managedSetsModel, CLIENT, stage as stageBaseline, stageClient, waitInstalled } from "./managed.mjs";

const { isProgram } = await import(shared("is-program.mjs"));

export { readJson, writeFileAtomic, writeJson } from "./files.mjs";

// The managed baseline this run staged, which the run waits for after setup (managed.mjs), and the client drop-in it staged, if any.
let staged = null;
let stagedClient = null;
// How long this run's parts took (steps.mjs).
const times = stepTimes();

// A line for the container's log (stderr): stdout carries only the result.
const note = (line) => process.stderr.write(`setup: ${line}\n`);

export function slugOf(name) {
  const s = String(name).toLowerCase().normalize("NFKD").replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
  return s.slice(0, 40).replace(/-+$/, "") || "agent";
}

/** Seeds the volume from the environment, for a start with an env file. */
export function seedFromEnv(env) {
  const v = (n) => (env[n] ?? "").trim();
  keepKeyFromEnv(env);
  if (v("BUZZ_AUTH_TAG")) writeFileAtomic(L.tag, v("BUZZ_AUTH_TAG") + "\n", 0o644);
  if (v("CLAUDE_CODE_OAUTH_TOKEN")) writeFileAtomic(L.token, v("CLAUDE_CODE_OAUTH_TOKEN") + "\n");
  const cfg = readJson(L.config);
  let changed = false;
  if (v("BUZZ_RELAY_URL")) (cfg.relay_url = v("BUZZ_RELAY_URL")), (changed = true);
  // The first key is the owner. The others are senders and go in the allowlist file (allow.mjs), never in the owner's place.
  const keys = v("BUZZ_ALLOWED_PUBKEYS").split(",").map((k) => k.trim()).filter(Boolean);
  if (keys.length) (cfg.owner = keys[0]), (changed = true);
  if (v("BUZZ_CHANNELS")) (cfg.channels = v("BUZZ_CHANNELS")), (changed = true);
  if (v("GP_NAME")) (cfg.name = v("GP_NAME")), (changed = true);
  // The status line (the plugin's status_line): the plugin's own setting is the one the channel reads, so a
  // BUZZ_STATUS in the start's environment reaches it only through here. Off stays the default.
  const status = v("BUZZ_STATUS").toLowerCase();
  if (status === "on" || status === "off") (cfg.status_line = status), (changed = true);
  else if (status) note("BUZZ_STATUS must be on or off; it is left as it was");
  if (changed) {
    cfg.name ??= "GHOST";
    cfg.slug = slugOf(cfg.name);
    writeJson(L.config, cfg);
  }
  if (keys.length > 1) {
    ensureAllowlist();
    for (const k of keys.slice(1)) if (!/^[0-9a-f]{64}$/.test(k)) note("BUZZ_ALLOWED_PUBKEYS: a key after the owner's is not 64 lower-case hex characters, and is left out");
    else addLocal(k, cfg.owner);
  }
}

/** Whether the volume is a Desktop bridge agent's: Buzz Desktop holds its key (init --agent; adapters/buzz/README.md, "Desktop bridge"). */
export const bridged = (cfg) => cfg.bridge === true && /^[0-9a-f]{64}$/.test(cfg.agent ?? "");

export function pluginOptions(cfg) {
  return {
    buzz_relay_url: cfg.relay_url,
    // A bridged agent has no key here: the adapter's launcher runs the bridge forms of the channel and the Buzz tools,
    // which reach Desktop through GP_BRIDGE_SOCKET (the entrypoint sets it), and the channel watches the agent's key.
    // Where a key process holds the key (the image's own start, docker/keeper), nothing on this side reads it: the servers get its folder.
    buzz_key_command: bridged(cfg) || keyFolder() ? "" : `cat ${L.key}`,
    ...(bridged(cfg) ? { buzz_watch_pubkey: cfg.agent } : {}),
    buzz_key_socket: bridged(cfg) ? "" : (keyFolder() ?? ""),
    // buzz-mcp sends files from the workspace, not only the home (the outbox attach hook checks each one).
    buzz_mcp_root: ROOT,
    buzz_channels: cfg.channels || "*",
    buzz_dm_messages: "all",
    buzz_allowed_pubkeys: cfg.owner,
    buzz_allowlist_file: L.allowlist,
    buzz_trusted_pubkeys: cfg.owner,
    buzz_operator_pubkeys: cfg.owner,
    unattended: "on",
    load_proof: "off",
    status_line: cfg.status_line === "on" ? "on" : "off",
  };
}

/**
 * Takes out of the plugin options in the user's settings the ones an earlier release's setup wrote and the plugin has no more (`wrote`, its record). One the owner
 * wrote there by hand stays: Claude Code passes over an option the plugin does not have. Returns the names it took out.
 */
export function dropOldOptions(options, wrote) {
  const gone = OLD_OPTIONS.filter((n) => Array.isArray(wrote) && wrote.includes(n) && n in options);
  for (const n of gone) delete options[n];
  return gone;
}

export function manifestText() {
  // Schema v1, so the plugin's hooks know the instance. The installer's keys
  // ([github], [claude], [setup]) are required by the schema but never read in
  // the image: the image has no GitHub sign-in and no installer run.
  return [
    "# The instance manifest of a GHOST Protocol agent in its container.",
    "# Written by the image at each start; edits are replaced.",
    'schema = "ghost-protocol/instance/v1"',
    `name = "${NAME}"`,
    `root = "${ROOT}"`,
    "",
    "[github]",
    'login = "none"',
    "",
    "[claude]",
    'email = "agent@example.com"',
    "",
    "[setup]",
    'command = "none"',
    "",
    "[memory_guard]",
    'enabled = "false"',
    "",
    "[automode_guard]",
    'enabled = "false"',
    "",
    "[memory_backup]",
    'enabled = "false"',
    "",
  ].join("\n");
}

// The model and effort an agent runs at unless its owner picks others (gp claude
// model). Claude Code keeps an effort per model, in its settings'
// modelSettings.<model>.effortLevel: a top-level effortLevel in the user's
// settings is an older key that it no longer reads for current models.
export const CLAUDE_DEFAULTS = { model: "claude-opus-5-5", effort: "medium" };

export const effortOf = (s, m) => (s.modelSettings && typeof s.modelSettings === "object" ? s.modelSettings[m]?.effortLevel : undefined);
export function setEffort(s, m, level) {
  if (s.modelSettings === undefined || s.modelSettings === null) s.modelSettings = {};
  s.modelSettings[m] = { ...(s.modelSettings[m] ?? {}), effortLevel: level };
}
export function dropEffort(s, m) {
  const e = s.modelSettings?.[m];
  if (!e || typeof e !== "object") return;
  delete e.effortLevel;
  if (!Object.keys(e).length) delete s.modelSettings[m];
  if (!Object.keys(s.modelSettings).length) delete s.modelSettings;
}

/**
 * Puts CLAUDE_DEFAULTS into Claude Code's user settings s (model, and
 * modelSettings.<that model>.effortLevel), once per volume and key: a value the
 * settings already have is the owner's and stays as it is, and a key the image
 * has had its turn at (in .gp/claude-defaults.json) is never set again, so an
 * owner who takes one out gets Claude Code's own default. An older volume
 * upgrades the same way: nothing set, the defaults go in; a model or effort
 * set before stays. Returns the keys it set, and the record for
 * .gp/claude-defaults.json when that changed (else null).
 */
export function claudeDefaults(s, now = new Date(), { managedModel = false } = {}) {
  const seen = readJson(L.claudeDefaults);
  const m = CLAUDE_DEFAULTS.model;
  // A managed drop-in sets the model: the user's settings are not read for it, so the image sets nothing there, and takes back what it set itself, while it is still what it set. The
  // owner's values (and those it found and kept) stay. The record stays as it is, so the defaults come back only on a volume whose record never had them.
  if (managedModel) {
    const removed = [];
    if (seen.model?.set !== undefined && s.model === seen.model.set) {
      delete s.model;
      removed.push("model");
    }
    if (seen.effort?.set !== undefined && isObject(s.modelSettings) && effortOf(s, m) === seen.effort.set) {
      dropEffort(s, m);
      removed.push("effort");
    }
    return { set: [], seen: null, removed };
  }
  const keys = {
    model: { get: () => s.model, set: () => (s.model = m) },
    effort: {
      get: () => (s.modelSettings === undefined || s.modelSettings === null || (typeof s.modelSettings === "object" && !Array.isArray(s.modelSettings)) ? effortOf(s, m) : "not-an-object"),
      set: () => setEffort(s, m, CLAUDE_DEFAULTS.effort),
    },
  };
  const set = [];
  let changed = false;
  for (const [k, { get, set: put }] of Object.entries(keys)) {
    if (seen[k]) continue;
    changed = true;
    const had = get();
    if (had === undefined || had === null) {
      put();
      set.push(k);
      seen[k] = { set: CLAUDE_DEFAULTS[k], at: now.toISOString() };
    } else seen[k] = { kept: had, at: now.toISOString() };
  }
  return { set, seen: changed ? seen : null, removed: [] };
}

const isObject = (v) => v !== null && typeof v === "object" && !Array.isArray(v);

/**
 * The owner's choice that `gp claude model` recorded in the user's settings before the box had a managed model, as the client drop-in (managed.mjs) would hold it, or null when the
 * record holds no owner's choice. The effort was recorded for the image's default model, unless the record names another.
 */
export function ownerClient(seen) {
  const model = seen.model?.owner;
  const effort = seen.effort?.owner;
  if (model === undefined && effort === undefined) return null;
  const obj = {};
  if (typeof model === "string" && model !== "default") obj.model = model;
  if (typeof effort === "string" && effort !== "default") {
    const em = seen.effort.model ?? CLAUDE_DEFAULTS.model;
    obj.modelSettings = { [em]: { effortLevel: effort } };
    if (obj.model !== undefined && obj.model.replace(/\[1m\]$/, "") === em) obj.effortLevel = effort;
  }
  return obj;
}

const sha256 = (b) => createHash("sha256").update(b).digest("hex");

export function claudeMdText() {
  const tpl = readFileSync(join(GP_ROOT, "persona", "agent-workspace.md"), "utf8");
  return tpl.replaceAll("{{root}}", ROOT).replaceAll("{{home}}", L.home);
}

/**
 * The home's CLAUDE.md, the layout for the agent's first message. Written when
 * there is none; replaced only while it is the copy the image last wrote
 * (its sha256 in .gp/claude-md.json), so a newer image brings its newer text;
 * an edited file, or one the image never wrote (the owner's own), is kept.
 * Returns written, updated, current or kept.
 */
export function claudeMd(text = claudeMdText()) {
  const want = sha256(text);
  const st = readJson(L.claudeMdState);
  let cur = null;
  try {
    const l = lstatSync(L.claudeMd);
    cur = l.isFile() ? sha256(readFileSync(L.claudeMd)) : "not-a-file";
  } catch {
    // none
  }
  if (cur === want) {
    if (st.sha256 !== want) writeJson(L.claudeMdState, { sha256: want });
    return "current";
  }
  if (cur !== null && cur !== st.sha256) return "kept";
  writeFileAtomic(L.claudeMd, text, 0o644);
  writeJson(L.claudeMdState, { sha256: want });
  return cur === null ? "written" : "updated";
}

// The installer's layout step for <root>, sourced from the image's checkout.
// Its lines go to stderr (the container's log); the last line on stdout is
// "<1 when a folder's place held something else, else 0> <hook state> <dirs state>".
const LAYOUT_SH = `set -u
GP_DIR=$1
. "$GP_DIR/install/lib/common.sh"
. "$GP_DIR/install/lib/instance.sh"
. "$GP_DIR/install/lib/layout.sh"
bad=0
layout_make_dirs "$2" 0 >&2 || bad=1
layout_wire_hook "$2" 0 >&2
# The folder list is the managed baseline's when the box has one (managed.mjs): the workspace folder is there once, and the user's settings get no copy.
if [ "\${3:-0}" = 1 ]; then DIRS_STATE=skipped; else
    layout_add_dirs "$2" 0
    [ "$DIRS_STATE" = already ] || say "$DIRS_LINE" >&2
fi
printf '%s %s %s\n' "$bad" "$HOOK_STATE" "$DIRS_STATE"
`;

/**
 * GHOST Protocol's workspace layout around the home, as the installer builds
 * it for every instance (docs/layout.md): the shared folders beside the home,
 * the worktree hook and the shared folders in permissions.additionalDirectories
 * of ~/.claude/settings.json (a jq merge that keeps every other key and entry,
 * with no pruning of another root's entries). Each part
 * already there is left as it is; a part that cannot be done is said in the
 * log and the start goes on. Returns { bad, hook, dirs, log }.
 */
export function layout({ skipDirs = false } = {}) {
  const r = spawnSync("bash", ["-c", LAYOUT_SH, "layout", GP_ROOT, ROOT, skipDirs ? "1" : "0"], {
    encoding: "utf8",
    // LAYOUT_PRUNE=false, as the installer's update does: only add. Shared
    // folders the owner put in the list under another parent stay there.
    env: { ...process.env, HOME: DATA, LAYOUT_PRUNE: "false" },
    stdio: ["ignore", "pipe", "pipe"],
  });
  const last = String(r.stdout ?? "").trim().split("\n").pop() ?? "";
  const [bad, hook, dirs] = /^[01] \S+ \S+$/.test(last) ? last.split(" ") : ["1", "not", "not"];
  const log = String(r.stderr ?? "") + (r.error ? `${r.error.message}\n` : "") + (r.status ? `the layout step ended with ${r.status}\n` : "");
  return { bad: bad !== "0", hook, dirs, log };
}

/** The persona's part about this container: the tools in it, where files can be sent from, and the agent's own profile. */
export const CONTAINER_PART = [
  "## In this container",
  "",
  "- Python 3 with pip, Pillow, pandas, openpyxl, python-docx and pypdf, and ffmpeg, are installed. `pip install` and `npm install -g` keep what you install in /data, so it stays across updates.",
  "- Buzz sends files from /data/work (your home, media, scratch and the rest of the workspace) and from your owner's shared folders: give send the file's path. If a send is refused, the reason says why; gp-attach <file> prints a path that can be sent.",
  "- To change your profile's about text or picture, use profile_update, not agent_update, which cannot change you here. Your name is your owner's to change.",
  "",
].join("\n");

/**
 * The persona as this install runs it: a hosted agent (one an order service booted, `hosted.json`) runs on its own virtual machine, not in a
 * container on its owner's machine, and says so; every other install keeps the template's words.
 */
export function personaText(tpl, name, hosted) {
  const text = tpl.replaceAll("{{name}}", name);
  if (!hosted) return `${text}\n${CONTAINER_PART}`;
  const own = text.replace("You run in a container on your\nowner's machine, with Claude Code,", "You run on your own virtual\nmachine, with Claude Code,");
  return `${own}\n${CONTAINER_PART.replace("## In this container", "## On this machine")}`;
}

/**
 * The persona this box was given, the file GP_PERSONA_TEMPLATE names ({{name}} in it is filled in), or null: an install that was given none
 * keeps the image's persona/agent.md. A file that cannot be read is said in the log and the image's persona is used.
 */
export function givenPersona(env = process.env) {
  const path = (env.GP_PERSONA_TEMPLATE ?? "").trim();
  if (!path) return null;
  try {
    const text = readFileSync(path, "utf8");
    if (text.trim()) return text;
    note(`the persona ${path} is empty; the image's persona is used`);
  } catch (err) {
    note(`the persona ${path} cannot be read (${err.code ?? err.message}); the image's persona is used`);
  }
  return null;
}

/** The allowed folders with the owner's folders as they are now: every entry under /host replaced by the kept mirrors, the rest kept. */
export function sharedDirectories(list, kept) {
  const others = (Array.isArray(list) ? list : []).filter((d) => typeof d !== "string" || !(d === "/host" || d.startsWith("/host/")));
  return [...others, ...kept.map((f) => f.path)];
}

export function setup(env = process.env) {
  seedFromEnv(env);
  for (const d of [GPDIR, L.buzz, L.home, dirname(L.manifest), dirname(L.claudeSettings), L.startState]) mkdirSync(d, { recursive: true, mode: 0o700 });
  const cfg = readJson(L.config);
  if (!cfg.relay_url || !cfg.owner) return "error not set up: run init first (no relay or owner)";
  ensureAllowlist();
  if (!hasAgent() && !bridged(cfg)) return "error not set up: run init first (no agent key)";
  if (hasAgent() && cfg.bridge === true) return "error the volume holds an agent key and says Buzz Desktop holds it: one of the two is wrong";

  const cj = readJson(L.claudeJson);
  cj.hasCompletedOnboarding = true;
  cj.projects ??= {};
  cj.projects[L.home] = { ...(cj.projects[L.home] ?? {}), hasTrustDialogAccepted: true };
  writeJson(L.claudeJson, cj);

  // The agent's own profile tool (profile_update, profiletool.mjs), which says so itself when Buzz Desktop holds the key. Its server is named GP_PROFILE_SERVER where the box sets one; the entry
  // this image wrote before, under the default name or the old one, is taken out then (exactly that entry), so a volume that moves to another name keeps one tool.
  // GP_PROFILE_PLUGIN=1: the image gives the tool through a plugin of its own, so a user-level server would be a second copy. The entries this image wrote before go, under the
  // default name, the old one and the box's name, and only when they are exactly its own: an entry of any other shape is the owner's.
  if (profileFromPlugin(env)) {
    for (const name of new Set([DEFAULT_PROFILE_SERVER, OLD_PROFILE_SERVER, profileServerName(env, note)])) if (retireProfileTool(name)) note(`the profile tool comes from a plugin: the user-level entry ${name} is taken out`);
  } else setProfileTool(true, { name: profileServerName(env, note) });
  // A name the box sets that is not used (a hosted agent's checks do not read it) keeps no entry of an earlier start either: that would be a second copy, past those checks.
  const asked = (env.GP_PROFILE_SERVER ?? "").trim();
  if (asked && asked !== profileServerName(env)) retireProfileTool(asked);
  const opts = pluginOptions(cfg);
  const s = readJson(L.claudeSettings);
  // The owner's choice on their connected apps (apps.mjs) is kept as it is; only a value Claude Code cannot read is put right.
  const appsNote = settleApps(s);
  if (appsNote) note(appsNote);
  // A box with the root helper (GP_MANAGED_BASELINE=1) keeps the plugin's options and the Buzz tools' allow in the managed baseline (managed.mjs), once; any other agent keeps them here.
  const managed = managedBaseline(env);
  if (!managed) {
    s.pluginConfigs ??= {};
    s.pluginConfigs[PLUGIN_ID] = { ...(s.pluginConfigs[PLUGIN_ID] ?? {}), options: { ...(s.pluginConfigs[PLUGIN_ID]?.options ?? {}), ...opts } };
    const gone = dropOldOptions(s.pluginConfigs[PLUGIN_ID].options, readJson(L.ownerOptions).names);
    if (gone.length) note(`plugin options no longer used, taken out: ${gone.join(", ")}`);
    s.permissions ??= {};
    s.permissions.allow = [...new Set([...(s.permissions.allow ?? []), "mcp__plugin_ghost-protocol_buzz", "mcp__plugin_ghost-protocol_buzz-channel"])].sort();
  } else s.permissions ??= {};
  // The owner's folders (folders.mjs): those this start was given and the container really has go into the allowed folders; one under
  // /host that it no longer has comes out. The workspace's own folders are the layout step's, below.
  const shared = currentFolders(env);
  for (const l of shared.left) note(`folders: left out ${l.host || "an entry"}: ${l.why}`);
  s.permissions.additionalDirectories = sharedDirectories(s.permissions.additionalDirectories, shared.kept);
  const managedModel = managedSetsModel();
  const defaults = claudeDefaults(s, new Date(), { managedModel });
  writeJson(L.claudeSettings, s);
  if (!managed) rmSync(L.ownerOptions, { force: true });
  if (defaults.seen) writeJson(L.claudeDefaults, defaults.seen);
  for (const k of defaults.removed) note(`a managed drop-in sets the model: the ${k} the image set in the user's settings is taken out`);
  if (managed && managedModel) stagedClient = migrateOwnerChoice();
  if (defaults.set.includes("model")) note(`Claude Code's model set to ${CLAUDE_DEFAULTS.model} (the owner had set none)`);
  if (defaults.set.includes("effort")) note(`Claude Code's effort for ${CLAUDE_DEFAULTS.model} set to ${CLAUDE_DEFAULTS.effort} (the owner had set none)`);
  // The instance's settings file (start's --settings) carries the same options for start's own reads, and unattended mode's settings are made from it; with the managed baseline all of them are there and nowhere
  // else, and the file is not made (one an earlier start made is taken away: start passes no --settings then).
  if (managed) rmSync(L.settings, { force: true });
  else writeJson(L.settings, { pluginConfigs: { [PLUGIN_ID]: { options: opts } } });
  if (managed) {
    // The candidate is written here; the wait for the root helper is the entrypoint run's, below, so that setup stays synchronous.
    staged = stageBaseline(opts);
    note(`managed baseline ${staged.state}`);
  }

  const foldersPart = foldersText(shared);
  const given = givenPersona(env);
  const ownParts = givenParts(env);
  for (const line of ownParts.notes) note(line);
  if (!given && Object.keys(ownParts.parts).length) note("GP_PERSONA_PARTS is set but no persona was given (GP_PERSONA_TEMPLATE): the image's persona has no parts to replace");
  if (given) {
    const prompt = systemPrompt({
      template: given,
      name: cfg.name || "GHOST",
      vars: { root: ROOT, home: L.home, gp_root: GP_ROOT, gpdir: dirname(L.persona), data: DATA },
      folders: foldersPart,
      dir: join(GP_ROOT, "persona"),
      parts: ownParts.parts,
    });
    const bytes = Buffer.byteLength(prompt);
    if (bytes > PROMPT_MAX) note(`the system prompt is ${bytes} bytes, over ${PROMPT_MAX}: start passes one this long as a file, which Claude Code's /fork refuses`);
    writeFileAtomic(L.persona, prompt, 0o644);
  } else {
    const tpl = readFileSync(join(GP_ROOT, "persona", "agent.md"), "utf8");
    writeFileAtomic(L.persona, personaText(tpl, cfg.name || "GHOST", existsSync(L.hosted)) + (foldersPart ? `\n${foldersPart}` : ""), 0o644);
  }

  if (!existsSync(join(L.home, ".git"))) execFileSync("git", ["init", "-q", L.home]);
  writeFileAtomic(L.manifest, manifestText(), 0o644);

  times.mark("files");
  const lay = layout({ skipDirs: managed });
  times.mark("layout");
  for (const line of lay.log.split("\n")) if (line.trim()) note(`layout: ${line.trim()}`);
  if (lay.bad || lay.hook === "not" || lay.dirs === "not") note(`layout: not all of it is in place (folders ${lay.bad ? "in the way" : "ok"}, worktree hook ${lay.hook}, shared folders ${lay.dirs}); the start goes on`);
  // GHOST Protocol's rules files, and the one made from the owner's settings (rules.mjs): Claude Code loads them as user rules, outside the system prompt.
  const rules = syncRules({ owner: readOwner({ note }) });
  if (rules.state === "refused") note(`rules: ${rules.why}; the rules files are not put in place`);
  else if (rules.state === "changed") note(`rules: wrote ${rules.wrote.join(", ") || "none"}; took out ${rules.removed.join(", ") || "none"}`);
  for (const n of rules.kept) note(`rules: ${n} in the rules folder is not one GHOST Protocol wrote: kept, and the shipped one is not put`);
  const md = claudeMd(given ? CORE_MEMORY_MD : undefined);
  if (md === "kept") note(`${L.claudeMd} is not the copy GHOST Protocol wrote: kept as it is`);
  else if (md !== "current") note(`${L.claudeMd} ${md}`);
  times.mark("rules");
  return "ok";
}

/**
 * An owner who picked a model or effort with `gp claude model` before the box had a managed model has it in the user's settings, where it is no longer read. Once, while there is no
 * client candidate and the client drop-in holds no choice, that choice is staged as the client candidate for the root helper. The box may place an empty client drop-in ({}) before
 * setup runs, so that an owner with no choice has one too: that is no choice yet. Returns the stage ({ state, want }), or null when there was nothing to do. A box that locks the model
 * and effort (managedLock) takes no owner's pick, so none is staged there.
 */
export function migrateOwnerChoice(env = process.env) {
  if (managedLock(env)) {
    if (ownerClient(readJson(L.claudeDefaults)) !== null) note("this box locks the model and effort: the owner's earlier pick is not staged");
    return null;
  }
  if (existsSync(clientCandidatePath())) return null;
  let have;
  try {
    have = readFileSync(join(managedDir(env), CLIENT), "utf8");
  } catch {
    have = null;
  }
  if (have !== null) {
    let v;
    try {
      v = JSON.parse(have);
    } catch {
      return null;
    }
    if (!isObject(v) || Object.keys(v).length) return null;
  }
  const obj = ownerClient(readJson(L.claudeDefaults));
  if (obj === null) return null;
  if (checkClient(obj).length) {
    note("the owner's model or effort cannot go in the client drop-in (not a plain Claude model id): it is left in the user's settings");
    return null;
  }
  const st = stageClient(obj, { env });
  note(`the owner's model and effort staged for the client drop-in (${st.state})`);
  return st;
}

/** After setup: waits for the root helper to put a staged client drop-in in place, as for the baseline, so that the first start already runs with the owner's model. */
export async function settleClient(st, env = process.env, wait = waitInstalled) {
  if (st?.state !== "staged") return null;
  const got = await wait(st.want, { env, name: CLIENT });
  note(`managed client ${got}`);
  return got;
}

/**
 * The baseline is in place: the copies setup wrote into the user's settings before the box had one are taken out (managed.mjs dropCopies), so the options are in one file. Only when the installed
 * file is the one this run staged: while the root helper has not taken it, the agent still starts on those copies. Returns what it took out, [] for nothing.
 */
export function dropOldCopies(want, env = process.env) {
  if (!want || installedSha(env) !== want) return [];
  const s = readJson(L.claudeSettings);
  const gone = dropCopies(s);
  if (gone.length) {
    writeJson(L.claudeSettings, s);
    note(`user settings: took out what the managed baseline now carries (${gone.join(", ")})`);
  }
  return gone;
}

/** After setup: waits for the root helper to put a staged baseline in place, and once it is (or was), takes the old copies out of the user's settings. */
export async function settleBaseline(st, env = process.env, wait = waitInstalled) {
  if (!st) return;
  if (st.state === "staged") {
    const got = await wait(st.want, { env });
    note(`managed baseline ${got}`);
    if (got === "pending") note("the root helper did not take the managed baseline in time; the agent starts with the file it has");
  }
  dropOldCopies(st.want, env);
}

/** After setup: the copy of the owner's last good settings (owner.mjs, keepLast). It never stops a start. */
export async function settleOwner() {
  try {
    if ((await keepLast()) === "kept") note("owner settings: kept a copy of the last good ones");
  } catch (err) {
    note(`owner settings: no copy of the last good ones was kept (${err?.message ?? err})`);
  }
}

if (isProgram(import.meta.url)) {
  process.umask(0o077);
  let r;
  times.mark("load");
  try {
    r = setup();
    // An update to this image's version is done once it starts (update.mjs).
    if (r === "ok") (await import("./update.mjs")).finish();
    if (r === "ok") await settleOwner();
    if (r === "ok") await settleBaseline(staged);
    if (r === "ok") await settleClient(stagedClient);
    times.mark("settle");
  } catch (err) {
    r = `error ${String(err?.message ?? err).split("\n")[0]}`;
  }
  if (process.env.GP_SETUP_STEPS === "1") process.stdout.write(`steps ${times.text()}\n`);
  process.stdout.write(r + "\n");
  process.exitCode = r === "ok" ? 0 : 1;
}
