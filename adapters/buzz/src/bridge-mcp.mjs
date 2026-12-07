#!/usr/bin/env node
// The Buzz tools in their Desktop bridge form (README.md, "Desktop bridge"): a stdio MCP server, in buzz-mcp's place,
// for an agent whose key Buzz Desktop holds. It holds no key: each JSON-RPC message from the agent's claude goes through
// the hub (src/bridge.mjs) to the GHOST Protocol plugin, which answers it with Desktop's own Buzz tools for the agent.
// Desktop signs as the agent and attaches the owner's attestation and the NIP-FI evidence, renewing it as it runs out.
//
// Only GHOST Protocol's own Buzz tools go through (src/bridge-tools.mjs): `tools/list` is cut down to them and a call
// to any other is refused here, before it leaves the container. The plugin checks the same again, and decides.
// stdout belongs to the MCP stream, so this server says nothing else there.
import { realpathSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { BridgeClient, DEFAULT_SOCKET, MAX_LINE, readLines, parseLine, rpcError } from "./bridge.mjs";
import { MCP_METHODS, toolAllowed } from "./bridge-tools.mjs";

/** The tools/list answer cut down to the allowed tools. */
export function filterToolList(answer) {
  const tools = answer?.result?.tools;
  if (!Array.isArray(tools)) return answer;
  return { ...answer, result: { ...answer.result, tools: tools.filter((t) => toolAllowed(t?.name)) } };
}

/**
 * Why `message` from the agent's claude must not go to Desktop, or null. A JSON-RPC message with a method outside
 * MCP_METHODS, or a tools/call of a tool outside GP_TOOLS, never leaves the container.
 */
export function refusal(message) {
  if (!message || message.jsonrpc !== "2.0" || typeof message.method !== "string") return "not a JSON-RPC request";
  if (!MCP_METHODS.includes(message.method)) return `the method ${message.method.slice(0, 60)} is not carried to Buzz Desktop`;
  if (message.method === "tools/call" && !toolAllowed(message.params?.name)) {
    return `no Buzz tool named ${String(message.params?.name).slice(0, 60)} here: a GHOST Protocol agent has only its own Buzz tools`;
  }
  return null;
}

/** One message from the agent's claude: its answer, or undefined for a notification. `ask` sends it to Desktop. */
export async function answer(message, ask) {
  const why = refusal(message);
  if (why) return message?.method === "tools/call" ? toolError(message, why) : rpcError(message, why, -32601);
  const reply = await ask(message);
  if (reply === undefined) return undefined;
  return message.method === "tools/list" ? filterToolList(reply) : reply;
}

/** A refused tool call answers as a tool error, which the agent reads, rather than a protocol error. */
const toolError = (message, text) =>
  message.id === undefined || message.id === null ? undefined : { jsonrpc: "2.0", id: message.id, result: { content: [{ type: "text", text }], isError: true } };

async function main() {
  const socketPath = process.env.GP_BRIDGE_SOCKET || DEFAULT_SOCKET;
  let client = null;
  const connected = async () => {
    if (client && !client.gone) return client;
    const next = new BridgeClient({ socketPath });
    try {
      await next.open();
    } catch {
      return null;
    }
    client = next;
    return client;
  };
  const ask = async (message) => {
    const c = await connected();
    if (!c) return rpcError(message, "Buzz Desktop is not connected: it is closed, or it does not run this agent now");
    return c.request(message);
  };
  const write = (obj) => {
    if (obj !== undefined) process.stdout.write(`${JSON.stringify(obj)}\n`);
  };
  let inFlight = 0;
  let ending = false;
  const quit = () => {
    client?.close();
    process.exit(0);
  };
  readLines(process.stdin, {
    max: MAX_LINE,
    onDropped: () => {},
    onLine: async (text) => {
      if (!text.trim()) return;
      const message = parseLine(text);
      if (!message) return write({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "parse error" } });
      inFlight++;
      try {
        write(await answer(message, ask));
      } finally {
        inFlight--;
        if (ending && inFlight === 0) quit();
      }
    },
  });
  // At the end of its input, the answers still on their way are written first.
  process.stdin.on("end", () => {
    ending = true;
    if (inFlight === 0) quit();
  });
  for (const signal of ["SIGTERM", "SIGINT", "SIGHUP"]) process.on(signal, quit);
}

const started = (() => {
  try {
    return import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href;
  } catch {
    return false;
  }
})();
if (started) await main();
