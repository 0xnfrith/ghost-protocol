// A stand-in for buzz-mcp for signin.test: an MCP server on stdio with one tool, `dm`. It answers a channel for the owner it is asked for, and writes down what it was started with
// (never the key itself: only that there is one) in fake-mcp-saw.json under the HOME it was given.
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";

const say = (message) => process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
createInterface({ input: process.stdin }).on("line", (line) => {
  const m = JSON.parse(line);
  if (m.method === "initialize") say({ id: m.id, result: { protocolVersion: m.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "fake-buzz-mcp", version: "1" } } });
  else if (m.method === "tools/call" && m.params.name === "dm") {
    const to = m.params.arguments.to;
    writeFileSync(join(process.env.HOME, "fake-mcp-saw.json"), JSON.stringify({ to, relay: process.env.BUZZ_RELAY_URL, key: /^[0-9a-f]{64}$/.test(process.env.BUZZ_PRIVATE_KEY ?? "") ? "set" : "missing", tag: Boolean(process.env.BUZZ_AUTH_TAG) }));
    if (to[0] === "no-dm") say({ id: m.id, result: { content: [{ type: "text", text: "no channel for that person" }], isError: false } });
    else say({ id: m.id, result: { content: [{ type: "text", text: "Opened a DM: channel 22222222-2222-4222-8222-222222222222 with the person." }] } });
  } else if (m.id !== undefined) say({ id: m.id, result: {} });
});
