#!/usr/bin/env node
// buzz-standin.mjs: a stand-in for Block's buzz-mcp, for the live test of the
// outbox attach hook (outbox-attach-claude.sh). A stdio MCP server with no
// dependencies, run by Claude Code under the server name `buzz`, so the
// plugin's matcher (^mcp__.*buzz__(send|reply_in_subthread|mem_set|notes_set|canvas_set)$) fires on its tools.
//
// It talks to no relay and posts nothing. Its tools (send, reply_in_subthread,
// mem_set, notes_set, canvas_set) take buzz-mcp's arguments, record the exact input they were called
// with, and read each file argument (`path`, and every string in `files` for
// send and reply_in_subthread) as buzz-mcp reads it: resolved against STANDIN_ROOT (buzz-mcp's
// BUZZ_MCP_ROOT), then refused when its real path is outside that root. For
// each file read it records the sha256 and size of the bytes it got.
//
//   STANDIN_ROOT=<files folder> STANDIN_LOG=<file> node buzz-standin.mjs
//
// One JSON line per call is appended to STANDIN_LOG:
//   {"tool":"send","input":{...},"read":[{"arg":"files[0]","path":"...","full":"...","sha256":"...","size":3}],"error":null}
import { createHash } from "node:crypto";
import { appendFileSync, readFileSync, realpathSync } from "node:fs";
import { isAbsolute, relative, resolve } from "node:path";

const ROOT = process.env.STANDIN_ROOT || process.cwd();
const LOG = process.env.STANDIN_LOG || "";

const str = { type: "string" };
const strs = { type: "array", items: { type: "string" } };
const TOOLS = [
  {
    name: "send",
    description: "Post a message (stand-in: records the call, reads the files, posts nothing).",
    inputSchema: {
      type: "object",
      properties: {
        text: str, path: str, channel: str, reply: str, files: strs, mentions: strs,
        audience: { type: "string", enum: ["everyone", "agents"] },
        final: { type: "boolean" },
      },
      required: ["audience"],
    },
  },
  { name: "mem_set", description: "Write memory (stand-in).", inputSchema: { type: "object", properties: { slug: str, text: str, path: str, expected: str }, required: ["slug"] } },
  { name: "notes_set", description: "Publish a note (stand-in).", inputSchema: { type: "object", properties: { name: str, title: str, summary: str, tags: strs, text: str, path: str }, required: ["name"] } },
  {
    name: "reply_in_subthread",
    description: "Reply under a message (stand-in).",
    inputSchema: {
      type: "object",
      properties: { parent: str, text: str, path: str, files: strs, mentions: strs, audience: { type: "string", enum: ["everyone", "agents"] }, final: { type: "boolean" } },
      required: ["parent", "audience"],
    },
  },
  { name: "canvas_set", description: "Write a canvas (stand-in).", inputSchema: { type: "object", properties: { channel: str, content: str, path: str, expected: str } } },
];

/** buzz-mcp's read(): resolve against the root, refuse what is outside it. */
function read(path) {
  const full = realpathSync(resolve(ROOT, path));
  const inside = relative(realpathSync(ROOT), full);
  if (inside.startsWith("..") || isAbsolute(inside)) throw new Error(`${path} is outside ${ROOT}`);
  const data = readFileSync(full);
  return { full, sha256: createHash("sha256").update(data).digest("hex"), size: data.length };
}

function call(name, args) {
  const a = args && typeof args === "object" ? args : {};
  const record = { tool: name, input: a, read: [], error: null };
  try {
    if ((name === "send" || name === "reply_in_subthread") && Array.isArray(a.files)) {
      a.files.forEach((f, i) => {
        if (typeof f === "string") record.read.push({ arg: `files[${i}]`, path: f, ...read(f) });
      });
    }
    if (typeof a.path === "string" && a.path.trim()) record.read.push({ arg: "path", path: a.path.trim(), ...read(a.path.trim()) });
  } catch (e) {
    record.error = e.code ? `${e.code}: ${e.message}` : e.message;
  }
  if (LOG) appendFileSync(LOG, `${JSON.stringify(record)}\n`);
  if (record.error) return { content: [{ type: "text", text: record.error }], isError: true };
  const sums = record.read.map((r) => `${r.arg} ${r.sha256.slice(0, 12)} ${r.size} bytes from ${r.full}`).join("; ");
  return { content: [{ type: "text", text: `stand-in: recorded, nothing posted. read: ${sums || "no files"}` }] };
}

function answer(id, result) {
  process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id, result })}\n`);
}

let buffered = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  buffered += chunk;
  let nl;
  while ((nl = buffered.indexOf("\n")) >= 0) {
    const line = buffered.slice(0, nl).trim();
    buffered = buffered.slice(nl + 1);
    if (!line) continue;
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      continue;
    }
    if (msg.id === undefined) continue; // a notification
    if (msg.method === "initialize") {
      answer(msg.id, {
        protocolVersion: msg.params?.protocolVersion ?? "2025-06-18",
        capabilities: { tools: {} },
        serverInfo: { name: "buzz-standin", version: "0.0.1" },
      });
    } else if (msg.method === "tools/list") {
      answer(msg.id, { tools: TOOLS });
    } else if (msg.method === "tools/call") {
      answer(msg.id, call(msg.params?.name, msg.params?.arguments));
    } else {
      process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: "no such method" } })}\n`);
    }
  }
});
process.stdin.on("end", () => process.exit(0));
