// Zernio's hosted tools for the agent's claude: one entry, `zernio`, in the user-level MCP servers of Claude Code's own file (/data/.claude.json), with the machine's own Zernio key as its bearer. The
// tools post only to the machine's own Zernio profile, because the key is the profile's alone. The entry is there while the order service gives a key, replaced when the key changes, and gone when it gives
// none; every other part of the file is left as it is. Claude reads the file at its start, so a key that comes at the first boot is there for the first start. A file that is not a JSON object is left alone.
import { existsSync, readFileSync } from "node:fs";
import { L } from "./layout.mjs";
import { writeFileAtomic } from "./files.mjs";

export const ZERNIO_MCP_URL = "https://mcp.zernio.com/mcp";

/** Puts the entry in (key a string) or takes it out (null); returns whether the file was written. */
export function setZernioTools(key, { file = L.claudeJson } = {}) {
  let doc = {};
  if (existsSync(file)) {
    try {
      doc = JSON.parse(readFileSync(file, "utf8"));
    } catch {
      return false;
    }
    if (!doc || typeof doc !== "object" || Array.isArray(doc)) return false;
  } else if (!key) return false;
  const servers = doc.mcpServers && typeof doc.mcpServers === "object" && !Array.isArray(doc.mcpServers) ? doc.mcpServers : {};
  const want = key ? { type: "http", url: ZERNIO_MCP_URL, headers: { Authorization: `Bearer ${key}` } } : undefined;
  if (JSON.stringify(servers.zernio) === JSON.stringify(want)) return false;
  const next = { ...servers };
  if (want) next.zernio = want;
  else delete next.zernio;
  const out = { ...doc, mcpServers: next };
  if (!want && Object.keys(next).length === 0) delete out.mcpServers;
  writeFileAtomic(file, JSON.stringify(out, null, 2) + "\n", 0o600);
  return true;
}
