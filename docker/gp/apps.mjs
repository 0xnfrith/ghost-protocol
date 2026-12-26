// gp apps: whether the agent has the apps its owner connected at claude.ai (mail, calendar, files and the like). Claude Code brings them by itself with the owner's own sign-in, and each owner can turn them off.
//
//   gp apps          how it stands, whose choice that is, and how the owner changes it
//   gp apps on|off   the choice, for a person who has the container (docker exec). On a hosted agent it is refused: there the owner's own message is the one way. `on` is refused from inside
//                   the agent's own session too, whatever agent it is
//
// On a hosted agent the owner sends `/apps off`, `/apps on` or `/apps` (or with `!`), and nothing else, in their direct message with the agent. `gp guard watch` (guard.mjs) reads it as it reads `/allow`: signed
// by the owner, in that direct message alone, not dated ahead of the clock, and an older one never over a newer one. It answers `on` and `off` itself. `/apps` alone is the agent's to answer, because only its
// session knows which apps it sees (rules/connected-apps.md); the watch answers it where no session runs.
//
// The choice is in one place, Claude Code's own setting in the agent's user settings: `disableClaudeAiConnectors: true` is off, and no such key is on, the default. Claude Code takes a `true` from any settings
// file, so `on` removes the key and never writes `false`. The file is in the data volume and in the backup, so the choice outlives a restart, an update and a move, and no start writes over it (settleApps, claudesettings.mjs). It
// is read when a session starts, so a change restarts the session.
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { GpError } from "./out.mjs";
import { L } from "./layout.mjs";
import { readJson, writeJson } from "./files.mjs";
import { APPS_KEY as KEY, readSettingsStrict } from "./claudesettings.mjs";
import { dropIns, managedDir } from "./managed.mjs";
import { consoleSignedIn } from "./signedin.mjs";
import { agentPhase, restartAgent } from "./agentctl.mjs";
import { booted } from "./hosted.mjs";

/** The variable that turns them off for every session of a box, whatever the settings say. */
export const VARIABLE = "ENABLE_CLAUDEAI_MCP_SERVERS";

/** What a message asks: { show: true }, { on: true | false }, { unknown: true } for `/apps` with other words, or null when it is no `/apps`. Mentions in it do not count. */
export function parseApps(content) {
  if (typeof content !== "string") return null;
  const m = /^\s*[!/]apps(?:\s+([\s\S]*))?$/i.exec(content.replace(/nostr:npub1[0-9a-z]+|@\S+/g, " ").trim());
  if (!m) return null;
  const word = (m[1] ?? "").trim().toLowerCase().replace(/[.!`]+$/, "");
  if (!word) return { show: true };
  return word === "on" || word === "off" ? { on: word === "on" } : { unknown: true };
}

/** Whether whoever runs this box turned them off: the variable, or a managed settings file. */
function boxOff(env) {
  if (/^(?:0|false|no|off)$/i.test((env[VARIABLE] ?? "").trim())) return true;
  const dir = managedDir(env);
  return [join(dirname(dir), "managed-settings.json"), ...dropIns(dir).map((n) => join(dir, n))].some((f) => readJson(f)[KEY] === true);
}

/**
 * How it stands: { on, by }. `by` is "default" (nobody chose, so on), "owner" (off, by the owner's choice), "box" (off for every agent of this box: no choice of the owner's turns them on) or "folder" (off by a
 * settings file in the agent's own folder). A value that is no true or false counts as off: the next start makes it so.
 */
export function appsState(env = process.env) {
  if (boxOff(env)) return { on: false, by: "box" };
  if (![undefined, false].includes(readJson(L.claudeSettings)[KEY])) return { on: false, by: "owner" };
  if (["settings.json", "settings.local.json"].some((n) => readJson(join(L.home, ".claude", n))[KEY] === true)) return { on: false, by: "folder" };
  return { on: true, by: "default" };
}

/** Writes the choice; true when that changed the file. */
export function setApps(on) {
  const s = readSettingsStrict();
  if (on ? !Object.hasOwn(s, KEY) : s[KEY] === true) return false;
  if (on) delete s[KEY];
  else s[KEY] = true;
  writeJson(L.claudeSettings, s);
  return true;
}

/** Why no app would load though they are on, or "": Claude Code loads them only with the owner's plan, signed in at an address. */
function signInWords(env) {
  let token = false;
  try {
    token = readFileSync(L.token, "utf8").trim() !== "";
  } catch {
    // none
  }
  if (token) return " But I'm signed in to Claude with a setup token, and with that Claude loads no connected apps.";
  if (consoleSignedIn(env)) return " But I'm signed in with a Claude Console account, and with that Claude loads no connected apps.";
  return "";
}

const LATER = " An app you connect at claude.ai later shows up only after a restart.";
const SINGLE = " To choose single apps, connect or disconnect them at claude.ai.";
const BOX = "The apps you connected at claude.ai are off for me. Whoever runs this machine turned them off, so neither of us can turn them on here.";
const FOLDER = "The apps you connected at claude.ai are off for me, because a settings file in my own folder (`.claude/settings.json` or `.claude/settings.local.json`) turns them off. `/apps on` doesn't change that file.";

/** How it stands, in the words the owner gets. `change` says how they change it. */
export function appsWords(st, { env = process.env, off = "send `/apps off`", on = "send `/apps on`" } = {}) {
  if (st.by === "box") return BOX;
  if (st.by === "folder") return FOLDER;
  if (st.on) return `The apps you connected at claude.ai are on for me.${signInWords(env)}${LATER} To turn them all off, ${off}.${SINGLE}`;
  return `The apps you connected at claude.ai are off for me and for my helpers. The tools I came with stay. To turn them on, ${on}.`;
}

/**
 * What the owner's `/apps` does, and the answer to it, or null where the agent's own session answers. `restart` ends the session, so that the next one starts with the choice, and says whether there was one.
 */
export async function takeApps(asked, { env = process.env, phase = agentPhase, restart, log = () => {} } = {}) {
  if ("unknown" in asked) return `I didn't change anything: I take \`/apps off\`, \`/apps on\`, or \`/apps\` alone. ${appsWords(appsState(env), { env })}`;
  if ("show" in asked) return phase() === "running" ? null : appsWords(appsState(env), { env });
  if (appsState(env).by === "box") return BOX;
  let changed;
  try {
    changed = setApps(asked.on);
  } catch (err) {
    log(`the connected apps were not turned ${asked.on ? "on" : "off"}: ${err?.message ?? err}`);
    return "I couldn't change that, because my settings file can't be read. Send `/restart`, then send it again.";
  }
  const st = appsState(env);
  if (!changed) return `Nothing to change. ${appsWords(st, { env })}`;
  log(`the owner turned the connected apps ${asked.on ? "on" : "off"}`);
  if (st.by === "folder") return FOLDER;
  const when = (await restart()) ? "I'm restarting my session now, and it holds from then on, and after every restart and update." : "It holds from my next start on, and after every restart and update.";
  return asked.on
    ? `The apps you connected at claude.ai are on for me again. ${when}${signInWords(env)}${LATER} Send \`/apps\` to see which ones I have.`
    : `The apps you connected at claude.ai are off for me and for my helpers. ${when} The tools I came with stay. To turn them on again, send \`/apps on\`.`;
}

export function apps(argv, out, { env = process.env, restart = restartAgent, hosted = () => Boolean(booted()) } = {}) {
  const [word, ...rest] = argv;
  if (rest.length || ![undefined, "on", "off"].includes(word)) throw new GpError("usage", "usage: gp apps [on|off]", 2);
  out.header();
  if (word) {
    if (hosted()) throw new GpError("owner-only", "only the owner turns the connected apps on or off: they send /apps on or /apps off, alone, in their direct message with the agent");
    // Claude Code sets CLAUDECODE for what its session runs: the agent never gives itself the apps, on anybody's word. Off only takes away, so it may.
    if (word === "on" && env.CLAUDECODE) throw new GpError("owner-only", "the agent does not turn the connected apps on itself: the owner runs this command in a terminal of their own");
    if (appsState(env).by === "box") throw new GpError("apps-locked", "whoever runs this box turned the connected apps off for its agents; nothing was changed");
    if (setApps(word === "on") && restart()) out.log("the agent restarts to use it, and resumes its conversation");
  }
  const st = appsState(env);
  out.kv("APPS", st.on ? "on" : "off");
  out.kv("APPS_BY", st.by);
  out.kv("APPS_SAY", appsWords(st, { env, ...(hosted() ? {} : { off: "run `docker exec gp-<name> gp apps off`", on: "run `docker exec gp-<name> gp apps on`" }) }));
  return 0;
}
