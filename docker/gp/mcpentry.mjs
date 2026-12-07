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

/** The entry that makes Trend Tracker's tools (gp ads trendtrack, ads.mjs) the agent's claude's: put in (`on`) or taken out; returns whether the file was written. */
export const setTrendTrackerTools = (on, opts) => setMcpEntry("trendtrack", on ? { type: "stdio", command: "gp", args: ["ads", "trendtrack"] } : undefined, opts);

/** The entry that makes the browser tools (gp chrome mcp, chrome.mjs) the agent's claude's: put in (`on`) or taken out; returns whether the file was written. */
export const setChromeTools = (on, opts) => setMcpEntry("chrome", on ? { type: "stdio", command: "gp", args: ["chrome", "mcp"] } : undefined, opts);

/** The entry that makes the agent's own profile tool (gp profile mcp, profiletool.mjs) the agent's claude's: put in (`on`) or taken out; returns whether the file was written. */
export const setProfileTool = (on, opts) => setMcpEntry("gp-profile", on ? { type: "stdio", command: "gp", args: ["profile", "mcp"] } : undefined, opts);
