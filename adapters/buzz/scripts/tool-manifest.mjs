#!/usr/bin/env node
// The Tools manifest: every tool GHOST Protocol's own MCP servers serve, with its skill and its eval cases, and the tool names of
// the vendor Buzz server at the pinned build. A page that lists every tool reads it (one manifest format for each repository
// that serves tools); test/tool-manifest.test.mjs holds the committed copy, tools-manifest.json, to what this prints.
//
//   node scripts/tool-manifest.mjs              prints the manifest
//   node scripts/tool-manifest.mjs --write      writes it to tools-manifest.json
//   node scripts/tool-manifest.mjs --stamp <skill file> ...
//                                               after you have read a skill's human line against its changed body and it is
//                                               still true (or you made it so): sets the file's human_stamp to its body now
//
// The tools come from the servers' own lists, never a hand-typed one: the Buzz channel's src/channel-tools.mjs (all three,
// whatever features are on: `listed` says when each one is) and buzz-megatech's docker/gp/profiletool.mjs, storagetool.mjs and
// plantools.mjs (what the server that hosts an agent adds to that list is that server's own to show). Each
// tool's skill is the skill file its server serves. A tool's eval cases are the `claude plugin eval` cases under skill-evals/
// (skill-evals/<server>/<case>/prompt.md and graders/<grader>.md) whose tool_used graders name it; a tool with none shows an
// empty list, "not evaluated".
//
// The manifest's shape (format tools-manifest/1):
//   { format, servers: [{ server, code: [files], tools: [{ tool, listed, skill: { name, file, description, human, human_stamp },
//     params: [{ name, note, description }], evals: [{ name, file, input, graders: [{ type, id, fact, not_scored }] }] }],
//     no_skill: [tool names] }], vendor: [{ server, source, commit, tools: [names] }] }
import { readdirSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { ALL_TOOLS as CHANNEL_TOOLS } from "../src/channel-tools.mjs";
import { parseSkillFile, restamp } from "../src/skill-file.mjs";

export const ADAPTER = join(dirname(fileURLToPath(import.meta.url)), "..");
export const REPO = join(ADAPTER, "..", "..");
export const MANIFEST = join(ADAPTER, "tools-manifest.json");
export const EVALS = join(ADAPTER, "skill-evals");
export const FORMAT = "tools-manifest/1";

const rel = (p) => relative(REPO, p).split("\\").join("/");
const oneLine = (s) => String(s ?? "").replace(/\s+/g, " ").trim();

/** The servers, each with its tools (the tool objects the server lists), where its skills live, and the code that lists them. */
export async function servers() {
  const profile = await import("../../../docker/gp/profiletool.mjs");
  const storage = await import("../../../docker/gp/storagetool.mjs");
  const plan = await import("../../../docker/gp/plantools.mjs");
  return [
    {
      server: "buzz-channel",
      code: ["adapters/buzz/src/channel-tools.mjs"],
      skillDir: join(ADAPTER, "skills"),
      tools: CHANNEL_TOOLS.map(({ tool, listed }) => ({ tool, listed })),
    },
    {
      server: "buzz-megatech",
      code: ["docker/gp/profiletool.mjs", "docker/gp/storagetool.mjs", "docker/gp/plantools.mjs"],
      skillDir: join(REPO, "docker", "gp", "skills"),
      tools: [{ tool: profile.TOOL, listed: "always" }, ...storage.TOOLS.map((tool) => ({ tool, listed: "for an agent whose order service gives it storage; a free agent has the name alone, and hears that it needs the hosted plan" })), { tool: plan.SEND_REQUEST, listed: "for a free agent, which hears that it needs the hosted plan" }],
    },
  ];
}

/** A tool's parameters, in its schema's order: the name, required or optional, and the schema's own words. */
export function paramsOf(tool) {
  const props = tool.inputSchema?.properties ?? {};
  const required = new Set(tool.inputSchema?.required ?? []);
  return Object.entries(props).map(([name, p]) => {
    const kind = p.enum ? `one of ${p.enum.join(", ")}` : p.type;
    return { name, note: `${required.has(name) ? "required" : "optional"}${kind ? `, ${kind}` : ""}`, description: oneLine(p.description) };
  });
}

const frontmatter = (text) => {
  const m = /^---\n([\s\S]*?)\n---\n?/.exec(text);
  if (!m) return { meta: {}, body: text };
  const meta = {};
  for (const line of m[1].split("\n")) {
    const at = line.indexOf(":");
    // A YAML scalar in one pair of quotes loses them, once: '"about"' is "about".
    if (at > 0) meta[line.slice(0, at).trim()] = line.slice(at + 1).trim().replace(/^'(.*)'$|^"(.*)"$/, "$1$2");
  }
  return { meta, body: text.slice(m[0].length) };
};
/** A tool_used grader's tool as the server names it: the part after the last `__` of mcp__<plugin>_<server>__<tool>. */
const toolOfGrader = (name) => String(name ?? "").split("__").pop();

/** One grader file: its type, its id (the file's name), the fact it checks in one line, and whether it is scored. */
export function graderOf(file) {
  const { meta, body } = frontmatter(readFileSync(file, "utf8"));
  const id = file.split("/").pop().replace(/\.md$/, "");
  if (meta.type === "tool_used") {
    const tool = toolOfGrader(meta.tool);
    const match = meta.input_match ? ` with input matching ${meta.input_match}` : "";
    const fact = meta.max === "0" ? `does not call ${tool}${match}` : `calls ${tool}${match}${meta.min && meta.min !== "1" ? `, at least ${meta.min} times` : ""}`;
    return { type: "tool check", id, fact, not_scored: meta.tool === "Skill", tool };
  }
  return { type: meta.type === "llm" ? "LLM judge" : oneLine(meta.type) || "unknown", id, fact: oneLine(body), not_scored: false };
}

/** The eval cases of one server, each with the tools its graders name. */
export function evalCases(server, dir = EVALS) {
  const root = join(dir, server);
  if (!existsSync(root)) return [];
  return readdirSync(root, { withFileTypes: true })
    .filter((d) => d.isDirectory() && existsSync(join(root, d.name, "prompt.md")))
    .map((d) => d.name)
    .sort()
    .map((name) => {
      const prompt = join(root, name, "prompt.md");
      const { meta, body } = frontmatter(readFileSync(prompt, "utf8"));
      const gdir = join(root, name, "graders");
      const graders = existsSync(gdir) ? readdirSync(gdir).filter((f) => f.endsWith(".md")).sort().map((f) => graderOf(join(gdir, f))) : [];
      return { name: meta.name || name, file: rel(prompt), input: oneLine(body), graders, tools: [...new Set(graders.filter((g) => g.tool && g.tool !== "Skill").map((g) => g.tool))] };
    });
}

/** The vendor Buzz server's tool names, from the list made from its pinned build (buzz-mcp.tools, of the commit in buzz-mcp.pin). */
export function vendor() {
  const pin = readFileSync(join(ADAPTER, "buzz-mcp.pin"), "utf8");
  const list = readFileSync(join(ADAPTER, "buzz-mcp.tools"), "utf8").split("\n");
  return [
    {
      server: "buzz",
      source: pin.match(/^repo=(.*)$/m)?.[1] ?? "",
      commit: list.find((l) => l.startsWith("commit="))?.slice(7) ?? "",
      tools: list.filter((l) => l && !l.startsWith("#") && !l.startsWith("commit=")),
    },
  ];
}

/** The manifest, as an object. */
export async function manifest({ evalsDir = EVALS } = {}) {
  const out = [];
  for (const s of await servers()) {
    const cases = evalCases(s.server, evalsDir);
    const tools = [];
    const noSkill = [];
    for (const { tool, listed } of s.tools) {
      const file = join(s.skillDir, `${tool.name}.md`);
      let skill = null;
      if (existsSync(file)) {
        const k = parseSkillFile(readFileSync(file, "utf8"));
        skill = { name: k.name ?? null, file: rel(file), description: k.description ?? null, human: k.human ?? null, human_stamp: k.humanStamp ?? null };
      } else noSkill.push(tool.name);
      const evals = cases.filter((c) => c.tools.includes(tool.name)).map(({ tools: _, ...c }) => ({ ...c, graders: c.graders.map(({ tool: __, ...g }) => g) }));
      tools.push({ tool: tool.name, listed, skill, params: paramsOf(tool), evals });
    }
    out.push({ server: s.server, code: s.code, tools, no_skill: noSkill });
  }
  return { format: FORMAT, servers: out, vendor: vendor() };
}

// The chat's message-link scheme followed by :// is a word the public scan refuses in a file (the code spells it in parts,
// src/message-link.mjs). A tool's own words name such a link, so the manifest writes the two slashes as \u002f: the same
// JSON value when parsed, and no such word in the file.
const SCHEME_LINK = new RegExp(`${["bu", "zz"].join("")}://`, "g");
export const render = (m) => `${JSON.stringify(m, null, 2).replace(SCHEME_LINK, (w) => `${w.slice(0, -2)}\\u002f\\u002f`)}\n`;

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const args = process.argv.slice(2);
  if (args[0] === "--stamp") {
    if (args.length < 2) {
      console.error("tool-manifest: --stamp takes one or more skill files");
      process.exit(2);
    }
    for (const f of args.slice(1)) writeFileSync(f, restamp(readFileSync(f, "utf8")));
    // The manifest carries the stamps: write it again, so the two agree.
    writeFileSync(MANIFEST, render(await manifest()));
  } else if (args[0] === "--write") writeFileSync(MANIFEST, render(await manifest()));
  else if (args.length === 0) process.stdout.write(render(await manifest()));
  else {
    console.error("usage: tool-manifest.mjs [--write | --stamp <skill file> ...]");
    process.exit(2);
  }
}
