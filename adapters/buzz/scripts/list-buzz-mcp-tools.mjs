#!/usr/bin/env node
// Lists the tools of a built buzz-mcp, the way the pinned build offers them
// (an MCP tools/list, standalone, with a throwaway key and a relay that is not
// there), and writes them to buzz-mcp.tools, the list that
// test/buzz-tools.test.mjs holds every hook's tool names to.
//
//   node scripts/list-buzz-mcp-tools.mjs [--write] [<buzz-mcp.mjs>]
//
// With no path it takes the build scripts/build-buzz-mcp.sh made, in
// $BUZZ_MCP_CACHE (default ${XDG_CACHE_HOME:-$HOME/.cache}/ghost-protocol/buzz).
// It refuses a build that is not of the commit in buzz-mcp.pin. Without
// --write it prints the file it would write.
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const TIMEOUT_MS = 20_000;

/** The names buzz-mcp's tools/list gives, sorted. */
export function listTools(bundle) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [bundle], {
      env: {
        PATH: process.env.PATH,
        BUZZ_PRIVATE_KEY: randomBytes(32).toString("hex"),
        BUZZ_RELAY_URL: "ws://127.0.0.1:9",
        BUZZ_MCP_ROOT: tmpdir(),
      },
      stdio: ["pipe", "pipe", "ignore"],
    });
    const done = (fn, value) => {
      clearTimeout(timer);
      child.kill();
      fn(value);
    };
    const timer = setTimeout(() => done(reject, new Error("buzz-mcp did not answer tools/list")), TIMEOUT_MS);
    const send = (message) => child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
    let buffer = "";
    child.stdout.on("data", (chunk) => {
      buffer += chunk;
      for (let at = buffer.indexOf("\n"); at >= 0; at = buffer.indexOf("\n")) {
        const line = buffer.slice(0, at).trim();
        buffer = buffer.slice(at + 1);
        if (!line) continue;
        const message = JSON.parse(line);
        if (message.id === 1) {
          send({ method: "notifications/initialized" });
          send({ id: 2, method: "tools/list" });
        } else if (message.id === 2) {
          done(resolve, message.result.tools.map((t) => t.name).sort());
        }
      }
    });
    child.on("error", (err) => done(reject, err));
    send({ id: 1, method: "initialize", params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "list-buzz-mcp-tools", version: "1" } } });
  });
}

/** The file's text for a commit and its tools. */
export function toolsFile(commit, tools) {
  return [
    "# The tools of buzz-mcp as the build of the commit below lists them, one name each, sorted.",
    "# Made by scripts/list-buzz-mcp-tools.mjs --write; test/buzz-tools.test.mjs holds every",
    "# tool name in hooks/hooks.json and in the hooks to it. Change it only with buzz-mcp.pin.",
    `commit=${commit}`,
    ...tools,
    "",
  ].join("\n");
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  const write = args.includes("--write");
  const given = args.filter((a) => a !== "--write");
  if (given.length > 1) {
    console.error("usage: list-buzz-mcp-tools.mjs [--write] [<buzz-mcp.mjs>]");
    process.exit(2);
  }
  const cache = process.env.BUZZ_MCP_CACHE || join(process.env.XDG_CACHE_HOME || join(homedir(), ".cache"), "ghost-protocol", "buzz");
  const bundle = given[0] ?? join(cache, "buzz-mcp.mjs");
  const pin = readFileSync(join(ROOT, "buzz-mcp.pin"), "utf8").match(/^commit=([0-9a-f]{40})$/m)?.[1];
  const built = readFileSync(join(dirname(bundle), "buzz-mcp.commit"), "utf8").trim();
  if (!pin || built !== pin) {
    console.error(`the build at ${bundle} is of ${built}, not of the pin ${pin}; run scripts/build-buzz-mcp.sh first`);
    process.exit(1);
  }
  const text = toolsFile(pin, await listTools(bundle));
  if (!write) process.stdout.write(text);
  else {
    const file = join(ROOT, "buzz-mcp.tools");
    writeFileSync(`${file}.tmp`, text);
    renameSync(`${file}.tmp`, file);
    console.log(`wrote ${file}`);
  }
}
