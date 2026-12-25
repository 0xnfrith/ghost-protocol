#!/usr/bin/env node
// The Buzz tools in their Desktop bridge form (README.md, "Desktop bridge"): a stdio MCP server, in buzz-mcp's place,
// for an agent whose key Buzz Desktop holds. It holds no key: each JSON-RPC message from the agent's claude goes through
// the hub (src/bridge.mjs) to the GHOST Protocol plugin, which answers it with Desktop's own Buzz tools for the agent.
// Desktop signs as the agent and attaches the owner's attestation and the NIP-FI evidence, renewing it as it runs out.
//
// Only GHOST Protocol's own Buzz tools go through (src/bridge-tools.mjs): `tools/list` is cut down to them and a call
// to any other is refused here, before it leaves the container. The plugin checks the same again, and decides.
//
// Claude Code asks a stdio server for its handshake once, and the container often starts before Buzz is open. So with no hub
// there this server answers `initialize` itself, offers no tools, and looks for the hub every LOOK_MS. Once it is there the
// kept handshake goes to Desktop, whose answer stays here since the session has one already, and the session is told that
// the list of tools changed.
//
// stdout belongs to the MCP stream, so this server says nothing else there.
import { realpathSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { BridgeClient, DEFAULT_SOCKET, DESKTOP_GONE, MAX_LINE, readLines, parseLine, rpcError } from "./bridge.mjs";
import { refusal, toolAllowed } from "./bridge-tools.mjs";

// `refusal` is in src/bridge-tools.mjs, beside the lists it checks, so that the hub can hold it too; it stays importable from here.
export { refusal };

/** How long between two looks for the hub, for a session that started before it. */
const LOOK_MS = 2000;
/** The MCP version named to a client that asked for none. */
const PROTOCOL_VERSION = "2025-06-18";

/** The tools/list answer cut down to the allowed tools. */
export function filterToolList(answer) {
  const tools = answer?.result?.tools;
  if (!Array.isArray(tools)) return answer;
  return { ...answer, result: { ...answer.result, tools: tools.filter((t) => toolAllowed(t?.name)) } };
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

/**
 * This server's own answer to a session that started before Buzz was open, or undefined for a notification. It names
 * the protocol version the session asked for: nothing here depends on it, and Desktop is asked for the same one later.
 */
export function answerAlone(message) {
  if (message.id === undefined || message.id === null) return undefined;
  const result = (r) => ({ jsonrpc: "2.0", id: message.id, result: r });
  switch (message.method) {
    case "initialize":
      return result({
        protocolVersion: message.params?.protocolVersion ?? PROTOCOL_VERSION,
        capabilities: { tools: { listChanged: true } },
        serverInfo: { name: "buzz", version: "0.1.0" },
      });
    case "ping":
      return result({});
    case "tools/list":
      return result({ tools: [] });
    default:
      return toolError(message, `${DESKTOP_GONE}. Your Buzz tools come by themselves once it does.`);
  }
}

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
  const write = (obj) => {
    if (obj !== undefined) process.stdout.write(`${JSON.stringify(obj)}\n`);
  };
  // The session's `initialize` while Desktop has not had it, or null: until it has, this server answers alone.
  let owed = null;
  let initialized = null; // the session's notifications/initialized, once it came
  let timer;
  // Looks for the hub again in LOOK_MS. Only a session that has finished its handshake may be sent a notification, so the
  // first look waits for that. The timer never keeps this process running by itself.
  const lookLater = () => {
    clearTimeout(timer);
    if (owed && initialized) timer = setTimeout(look, LOOK_MS).unref();
  };
  const look = async () => {
    const c = await connected();
    const reply = c && (await c.request(owed));
    // No hub yet, or it went away again before Desktop answered, or Desktop refused.
    if (!reply?.result) return lookLater();
    // Desktop hears the rest of the handshake before anything else the session asks.
    c.request(initialized);
    owed = null;
    write({ jsonrpc: "2.0", method: "notifications/tools/list_changed" });
  };
  const ask = async (message) => {
    if (message.method === "notifications/initialized") {
      initialized = message;
      lookLater();
    }
    if (owed) return answerAlone(message);
    const c = await connected();
    const reply = c ? await c.request(message) : rpcError(message, DESKTOP_GONE);
    // The hub may also go away with the handshake unanswered: that session too started before Buzz was there.
    if (message.method === "initialize" && reply?.error?.message === DESKTOP_GONE) {
      owed = message;
      lookLater();
      return answerAlone(message);
    }
    return reply;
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
