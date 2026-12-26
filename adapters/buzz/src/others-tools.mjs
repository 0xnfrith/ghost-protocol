// What stays shut in work that somebody other than the owner began, on a hosted agent (the hook others-guard asks): the owner's connectors, whatever would go on after the work under the owner's name, and the
// agent's settings. Every MCP server is taken for a connector of the owner's unless it is one the machine came with.

import { realpathSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve, sep } from "node:path";

/**
 * The machine's own MCP servers (.mcp.json and docker/gp/mcpentry.mjs), by the exact name their tools carry. Two that the machine brings are not among them, and are shut like a connector until the owner opens
 * them: the browser, whose profile keeps the owner's sign-ins, and `zernio`, which posts to the social accounts the owner connected.
 */
export const MACHINE_SERVERS = ["plugin_ghost-protocol_buzz", "plugin_ghost-protocol_buzz-channel", "buzz", "buzz-channel", "buzz-megatech", "trendtrack"];
const SERVER = /^[A-Za-z0-9_-]{1,64}$/;
/** Tools of Claude Code's own that reach an MCP server by its name. */
const RESOURCES = ["ListMcpResourcesTool", "ReadMcpResourceTool", "ReadMcpResourceDirTool"];
/** Tools that start work later, when nobody's message is there to say whose it is. */
const LATER = ["CronCreate", "ScheduleWakeup", "RemoteTrigger"];
/** The tool that goes on with a helper: one that the owner's work left would go on as the owner's. */
const RESUMES = "SendMessage";
/** Tools that run a command, and tools that write a file. */
const RUNS = ["Bash", "Monitor"];
const WRITES = ["Write", "Edit", "MultiEdit", "NotebookEdit"];
const SEARCHES = ["Grep", "Glob"];
/** The agent's settings, rules and sign-ins, by a file's whole path. What people sent the agent is kept under .gp/buzz/media, which is theirs to read. */
const MEDIA = /\/\.gp\/buzz\/media(?:\/|$)/;
const PRIVATE = /^\/proc(?:\/|$)|\/(?:\.gp|\.config\/(?:anthropic|ghost-protocol))(?:\/|$)|\/\.claude\/\.credentials[^/]*$|\/\.claude\.json[^/]*$/;
const SETTINGS = /\/\.claude\/(?:settings[^/]*|rules(?:\/|$)|hooks(?:\/|$)|agents(?:\/|$)|skills(?:\/|$)|commands(?:\/|$)|plugins(?:\/|$))|\/\.mcp\.json$|\/CLAUDE(?:\.local)?\.md$|\/\.ghost-protocol(?:\/|$)/;
/**
 * The commands that stay shut: every `claude` (one started with other settings has none of these hooks), what names the folders of the settings and the sign-ins, and the `gp` commands that change how the agent is
 * set up or, as `gp profile`, serve the tools of its own server. The ones that only show something, and `gp name set`, which checks the owner's own message, are open. A command can hide what it does, so this stops what somebody asks for in words, not a program written to get round it.
 */
const COMMANDS = /(?:^|[\s;&|(`"'/])gp\s+(?:allow\s+(?:add|remove)|apps\s+(?:on|off)|claude\s+(?!status\b)|guard\s+watch|hosted\b|init\b|managed\b|owner\s+(?!show\b)|profile\b|setup\b|update\b)|(?:^|[\s;&|(`"'/])claude(?=$|[\s;&|)`"'])|\.claude(?:\b|\/)|\.gp(?=$|[\s/"';&|)])|\.config\/(?:anthropic|ghost-protocol)|\/proc\/[^\s"']*(?:environ|cmdline|fd|root|cwd|mem)|(?:^|[\s;&|(`])(?:printenv\b|env\s*(?=$|[|;&>)`]))|\bGP_GUARD_|CLAUDE_CODE_OAUTH_TOKEN|ANTHROPIC_API_KEY/;

/** A file's path with every `..` and link in it followed, as far as it exists. */
function wholePath(path, cwd) {
  const said = path.trim().replace(/^~(?=\/|$)/, homedir()); // as the tools themselves read it
  let at = resolve(typeof cwd === "string" && cwd ? cwd : "/", said);
  const rest = [];
  for (;;) {
    try {
      return join(realpathSync(at), ...rest);
    } catch {
      if (dirname(at) === at) return join(at, ...rest);
      rest.unshift(basename(at));
      at = dirname(at);
    }
  }
}

/** The private places that a search of a folder above them would read. */
const privatePlaces = () => ["/proc", ...[".gp", ".claude.json", ".claude/.credentials.json", ".config/anthropic", ".config/ghost-protocol"].map((p) => wholePath(join(homedir(), p), "/"))];

/** Whether a search reaches a private place: it starts in one, or, as Grep reads whole folders, in a folder above one. */
function searchesPrivate(tool, input, cwd) {
  const pattern = tool === "Glob" && typeof input?.pattern === "string" ? input.pattern : "";
  const start = pattern.split(/[*?[{]/)[0]; // what comes before the first wildcard
  const from = wholePath(typeof input?.path === "string" && input.path ? input.path : ".", cwd);
  const path = wholePath(start, from);
  if (MEDIA.test(path)) return pattern.slice(start.length).includes("..");
  if (PRIVATE.test(path) || PRIVATE.test(pattern)) return true;
  const under = (dir) => (dir === path ? true : dir.startsWith(path.endsWith(sep) ? path : path + sep));
  return tool === "Grep" && privatePlaces().some(under);
}

/** The connector a call reaches, by its server's name, or null for none. */
export function connectorOf(tool, input) {
  if (RESOURCES.includes(tool)) {
    const server = input?.server;
    return typeof server === "string" ? (MACHINE_SERVERS.includes(server) ? null : server.replace(/[^A-Za-z0-9_-]/g, "_")) : tool === "ListMcpResourcesTool" ? "every connector" : "a connector";
  }
  if (!tool.startsWith("mcp__") || MACHINE_SERVERS.some((s) => tool.startsWith(`mcp__${s}__`))) return null;
  const at = tool.indexOf("__", 5);
  return at < 0 ? tool.slice(5) : tool.slice(5, at);
}

const REACH = "Somebody other than your owner began this work (or wrote to you while you did it), so what is your owner's alone stays shut until your owner writes to you in a new turn.";
const DONT = "Nothing was done. Don't retry, and don't look for another way to it.";

/** Why a call is refused in work that somebody else began, or null when it is not. `open` is what the owner opened for the others, `cwd` the folder the call is made in. */
export async function refusedForOthers(tool, input, open = [], cwd = undefined) {
  const connector = connectorOf(tool, input);
  if (connector !== null) {
    if (open.includes(connector)) return null;
    const shown = SERVER.test(connector) ? `\`${connector}\`` : connector;
    return `Refused: ${REACH} ${shown} is a connector of your owner's (mail, calendar, files, their browser, their social accounts and the like), and your owner has not opened it for other people. ${DONT} Say plainly that you can't do this for them. Only your owner can open it, in this agent's tab in Buzz or by telling you.`;
  }
  if (LATER.includes(tool)) return `Refused: ${REACH} Work planned for later would run as your owner's. ${DONT} Do it now, or say that only your owner can plan it.`;
  if (tool === RESUMES) return `Refused: ${REACH} A helper you write to could go on with your owner's work. ${DONT} Do the work yourself, or start a new helper for it.`;
  if (tool.startsWith("mcp__")) {
    const name = tool.slice(tool.lastIndexOf("__") + 2);
    if (/buzz-channel__senders$/.test(tool) && ["on", "add", "open"].includes(input?.action)) return `Refused: ${REACH} Letting people in, or opening a connector for them, is your owner's to ask for in a turn of their own. ${DONT}`;
    if (/buzz-channel__set_reminder$/.test(tool)) return `Refused: ${REACH} A reminder comes back later as your owner's own work. ${DONT} Do it now, or say that only your owner can have one set.`;
    if (/buzz-channel__remove_reminder$/.test(tool)) return `Refused: ${REACH} Your reminders are your owner's. ${DONT}`;
    const shown = /^[a-zA-Z_]{1,64}$/.test(name) ? `\`${name}\`` : "This tool";
    // The agent's own server: its profile, its storage with what it kept for its owner, and the tools of the service that hosts it, which takes each call as the owner's and adds tools without a new version of this
    // file. So none is open but the one that puts a file into the storage, without a link that opens it to anybody.
    if (tool.startsWith("mcp__buzz-megatech__")) {
      if (name === "uploadStorage" && [undefined, null, false].includes(input?.share)) return null;
      return `Refused: ${REACH} ${shown} works on what is your owner's: your profile, the files in your storage and links that share them, their account and machines, and what is asked in their name. ${DONT} You can still store a file without sharing it, and attach a file of this work to your answer.`;
    }
    const { classify } = await import("./owner-guard.mjs");
    if (!/buzz-channel__/.test(tool) && /buzz__/.test(tool) && classify(name) === "destructive") return `Refused: ${REACH} ${shown} takes something away, which is your owner's to ask for, whatever they allowed you. ${DONT}`;
    return null;
  }
  const settings = `Refused: ${REACH} This changes how you are set up, which is your owner's to ask for. ${DONT}`;
  if (WRITES.includes(tool) || tool === "Read") {
    const given = input?.file_path ?? input?.notebook_path;
    if (typeof given !== "string") return null;
    const path = wholePath(given, cwd);
    if (!MEDIA.test(path) && (PRIVATE.test(path) || (tool !== "Read" && SETTINGS.test(path)))) return tool === "Read" ? `Refused: ${REACH} This file holds how you are set up or signed in. ${DONT}` : settings;
    return null;
  }
  if (SEARCHES.includes(tool)) return searchesPrivate(tool, input, cwd) ? `Refused: ${REACH} This search reaches how you are set up or signed in: search a folder of your work. ${DONT}` : null;
  if (RUNS.includes(tool)) {
    const command = String(input?.command ?? "");
    return COMMANDS.test(command.includes("..") ? command : command.replaceAll(".gp/buzz/media/", "")) ? settings : null;
  }
  return null;
}

/** The name to keep of a connector the agent called, for the owner to pick from, or null. */
export const seenName = (tool, input) => {
  const c = connectorOf(tool, input);
  return c !== null && SERVER.test(c) ? c : null;
};
