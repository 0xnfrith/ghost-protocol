// The Buzz tools a Desktop bridge agent may use (README.md, "Desktop bridge"): the tools of the buzz-mcp this adapter
// builds (buzz-mcp.pin: block/buzz-app at v1.0.9, src/buzz-mcp/tools.ts TOOLS and src/buzz-mcp/solo-worker.ts
// SOLO_WORKER_TOOLS), less BRIDGE_EXCLUDED. Buzz Desktop's handler for an agent offers many more (its plugins, apps,
// GitHub, decisions and others), and under these names it acts as Desktop, not as buzz-mcp; none of those is reached
// through the bridge. The plugin keeps the same lists and is the one that decides (plugins/ghost-protocol/src/bridge/
// protocol.ts in buzz-plugins); this copy only spares a round trip and keeps the agent's tool list honest. A change
// here is a change there, in the same release.

/**
 * buzz-mcp's tools a bridged agent does not get. Through Desktop they reach past the agent's own conversations: drafts
 * of the owner's agents and teams, the owner's Solo workers, and work queued for the agent elsewhere. An agent that
 * answers mentions and direct messages needs none of them.
 */
export const BRIDGE_EXCLUDED = Object.freeze([
  "agent_create",
  "agent_update",
  "self_handoff",
  "solo_worker_archive",
  "solo_worker_connections",
  "solo_worker_create",
  "solo_worker_list",
  "solo_worker_read",
  "solo_worker_readiness",
  "solo_worker_send",
  "solo_worker_stop",
  "team_update",
]);

export const GP_TOOLS = Object.freeze([
  "agent_read",
  "agent_types",
  "buzz_help",
  "canvas_get",
  "canvas_history",
  "canvas_restore",
  "canvas_set",
  "channel_archive",
  "channel_create",
  "channel_delete",
  "channel_get",
  "channel_join",
  "channel_leave",
  "channel_list",
  "channel_move",
  "channel_unarchive",
  "channel_update",
  "delete",
  "dm",
  "edit",
  "media_get",
  "member_add",
  "member_list",
  "member_remove",
  "mem_get",
  "mem_rm",
  "mem_set",
  "notes_get",
  "notes_rm",
  "notes_set",
  "pin",
  "react",
  "read",
  "reply_in_subthread",
  "repo",
  "search",
  "send",
  "tabs",
  "team_read",
  "users",
  "workspace_list",
]);

/** The JSON-RPC methods the bridge carries from the agent's claude to Desktop: MCP's handshake, the tools, and the notifications. */
export const MCP_METHODS = Object.freeze(["initialize", "notifications/initialized", "ping", "tools/list", "tools/call", "notifications/cancelled"]);

const allowed = new Set(GP_TOOLS);
export const toolAllowed = (name) => typeof name === "string" && allowed.has(name);

/**
 * Why `message`, a JSON-RPC message for Desktop's Buzz tools, must not go to Desktop, or null. A message with a method
 * outside MCP_METHODS, or a tools/call of a tool outside GP_TOOLS, never leaves the container: the tools' MCP server
 * (src/bridge-mcp.mjs) refuses it first, and the hub (src/bridge.mjs) refuses it again, so a process that opens the
 * hub's socket itself gets no more through than that server does.
 */
export function refusal(message) {
  if (!message || message.jsonrpc !== "2.0" || typeof message.method !== "string") return "not a JSON-RPC request";
  if (!MCP_METHODS.includes(message.method)) return `the method ${message.method.slice(0, 60)} is not carried to Buzz Desktop`;
  if (message.method === "tools/call" && !toolAllowed(message.params?.name)) {
    return `no Buzz tool named ${String(message.params?.name).slice(0, 60)} here: a GHOST Protocol agent has only its own Buzz tools`;
  }
  return null;
}
