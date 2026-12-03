// Zernio's hosted tools for the agent's claude: one entry, `zernio`, in the user-level MCP servers of Claude Code's own file (/data/.claude.json), with the machine's own Zernio key as its bearer. The
// tools post only to the machine's own Zernio profile, because the key is the profile's alone. The entry is there while the order service gives a key, replaced when the key changes, and gone when it gives
// none; every other part of the file is left as it is (mcpentry.mjs). A file that is not a JSON object is left alone.
import { setMcpEntry } from "./mcpentry.mjs";

export const ZERNIO_MCP_URL = "https://mcp.zernio.com/mcp";

/** Puts the entry in (key a string) or takes it out (null); returns whether the file was written. */
export function setZernioTools(key, opts) {
  return setMcpEntry("zernio", key ? { type: "http", url: ZERNIO_MCP_URL, headers: { Authorization: `Bearer ${key}` } } : undefined, opts);
}
