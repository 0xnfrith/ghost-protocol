// One entry among the user-level MCP servers of Claude Code's own file (/data/.claude.json): put in, replaced or taken out, with every other part of the file left as it is. Claude reads the file at its
// start, so an entry that is there at the first boot is there for the first start. A file that is not a JSON object is left alone, and the file is kept readable by the agent's user only.
import { existsSync, readFileSync } from "node:fs";
import { L } from "./layout.mjs";
import { writeFileAtomic } from "./files.mjs";

/** Puts `name`'s entry in (`want` an object) or takes it out (undefined); returns whether the file was written. */
export function setMcpEntry(name, want, { file = L.claudeJson } = {}) {
  let doc = {};
  if (existsSync(file)) {
    try {
      doc = JSON.parse(readFileSync(file, "utf8"));
    } catch {
      return false;
    }
    if (!doc || typeof doc !== "object" || Array.isArray(doc)) return false;
  } else if (!want) return false;
  const servers = doc.mcpServers && typeof doc.mcpServers === "object" && !Array.isArray(doc.mcpServers) ? doc.mcpServers : {};
  if (JSON.stringify(servers[name]) === JSON.stringify(want)) return false;
  const next = { ...servers };
  if (want) next[name] = want;
  else delete next[name];
  const out = { ...doc, mcpServers: next };
  if (!want && Object.keys(next).length === 0) delete out.mcpServers;
  writeFileAtomic(file, JSON.stringify(out, null, 2) + "\n", 0o600);
  return true;
}

/** Takes `name`'s entry out only when it is exactly `ours`, the entry this image writes: one the owner made, or changed, stays. Returns whether the file was written. */
export function removeMcpEntryIfOurs(name, ours, { file = L.claudeJson } = {}) {
  let doc;
  try {
    doc = JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return false;
  }
  const have = doc && typeof doc === "object" && doc.mcpServers && typeof doc.mcpServers === "object" ? doc.mcpServers[name] : undefined;
  if (have === undefined || JSON.stringify(have) !== JSON.stringify(ours)) return false;
  return setMcpEntry(name, undefined, { file });
}

const TREND_TRACKER = { type: "stdio", command: "gp", args: ["ads", "trendtrack"] };
/** The entry that makes Trend Tracker's tools (gp ads trendtrack, ads.mjs) the agent's claude's: put in (`on`) or taken out; returns whether the file was written. */
export const setTrendTrackerTools = (on, opts) => setMcpEntry("trendtrack", on ? TREND_TRACKER : undefined, opts);
/** For a machine the order service says has no Trend Tracker: the entry this image wrote is taken out, any other entry of that name is the owner's and stays. */
export const retireTrendTrackerTools = (opts) => removeMcpEntryIfOurs("trendtrack", TREND_TRACKER, opts);

/** The entry that makes the browser tools (gp chrome mcp, chrome.mjs) the agent's claude's: put in (`on`) or taken out; returns whether the file was written. */
export const setChromeTools = (on, opts) => setMcpEntry("chrome", on ? { type: "stdio", command: "gp", args: ["chrome", "mcp"] } : undefined, opts);

const PROFILE_TOOL = { type: "stdio", command: "gp", args: ["profile", "mcp"] };
/** The name the profile tool's MCP server has when the box names none, and the one that earlier versions gave it. */
export const DEFAULT_PROFILE_SERVER = "buzz-megatech";
export const OLD_PROFILE_SERVER = "gp-profile";
// Names that are other entries of the same file.
const TAKEN = new Set(["chrome", "trendtrack", "zernio"]);

/**
 * The name of the profile tool's MCP server: GP_PROFILE_SERVER where the box sets one (lower-case letters, digits and dashes, 2 to 40 characters, starting with a letter, and not another
 * of the image's entries), else DEFAULT_PROFILE_SERVER. The tool's own name, profile_update, is the same under any server; Claude Code calls it mcp__<server>__profile_update.
 * A hosted agent (`hosted`) keeps to a name that the checks on its tools read (hooks/hooks.json, hosted-guard): one that ends in `buzz-megatech`. Under another they would let a tool that deletes through.
 */
export function profileServerName(env = process.env, note = () => {}, hosted = existsSync(L.hosted)) {
  const want = (env.GP_PROFILE_SERVER ?? "").trim();
  if (!want) return DEFAULT_PROFILE_SERVER;
  if (!/^[a-z][a-z0-9-]{1,39}$/.test(want) || TAKEN.has(want) || want.endsWith("-")) {
    note(`GP_PROFILE_SERVER is not a name this image can use (lower-case letters, digits and dashes, starting with a letter): ${DEFAULT_PROFILE_SERVER} is used`);
    return DEFAULT_PROFILE_SERVER;
  }
  if (hosted && !want.endsWith(DEFAULT_PROFILE_SERVER)) {
    note(`GP_PROFILE_SERVER is a name that a hosted agent's checks do not read: ${DEFAULT_PROFILE_SERVER} is used`);
    return DEFAULT_PROFILE_SERVER;
  }
  return want;
}

/**
 * The entry that makes the agent's own profile tool (gp profile mcp, profiletool.mjs) the agent's claude's: put in (`on`) under `name` or taken out; returns whether the file was written.
 * The entry this image wrote before under the default name, or under the old one, is taken out where `name` is another (and only that exact entry).
 */
export function setProfileTool(on, { name = DEFAULT_PROFILE_SERVER, file } = {}) {
  const opts = file ? { file } : undefined;
  let wrote = setMcpEntry(name, on ? PROFILE_TOOL : undefined, opts);
  for (const before of [DEFAULT_PROFILE_SERVER, OLD_PROFILE_SERVER]) if (name !== before && removeMcpEntryIfOurs(before, PROFILE_TOOL, opts)) wrote = true;
  return wrote;
}

/** Whether the image gives the profile tool through a plugin of its own (GP_PROFILE_PLUGIN=1): setup then registers no user-level server. */
export const profileFromPlugin = (env = process.env) => env.GP_PROFILE_PLUGIN === "1";

/** Takes out `name`'s entry when it is exactly the profile tool's entry this image writes; any other entry of that name stays. Returns whether the file was written. */
export const retireProfileTool = (name, opts) => removeMcpEntryIfOurs(name, PROFILE_TOOL, opts);
