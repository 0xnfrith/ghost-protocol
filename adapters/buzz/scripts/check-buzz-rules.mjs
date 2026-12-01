#!/usr/bin/env node
// Holds persona/buzz-rules.md to the Buzz sections it was adapted from.
//
//   node scripts/check-buzz-rules.mjs [--write] [<buzz-app checkout>]
//
// persona/buzz-rules.source names the commit of block/buzz-app the rules were
// adapted at, and lists each section file they come from
// (src/features/agent-harness/sections/<name>) with the first 32 hex digits of its sha256 at that commit
// (a whole sha256 reads as a stray key to the public scan).
// With a checkout of block/buzz-app (default: the one scripts/build-buzz-mcp.sh
// keeps in $BUZZ_MCP_CACHE, at buzz-mcp.pin's commit), this prints the sections
// whose text is not what the file recorded and exits 1; with --write it records
// what the checkout has, once the rules have been adapted to it again.
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const SOURCE = join(ROOT, "persona", "buzz-rules.source");
const SECTIONS = "src/features/agent-harness/sections";

/** The source file's parts: its commit, and each ported section with its recorded hash. */
export function readSource(text) {
  const commit = text.match(/^commit=([0-9a-f]{40})$/m)?.[1];
  const sections = [...text.matchAll(/^sections\/(\S+) sha256\/32=([0-9a-f]{32})$/gm)].map((m) => ({ name: m[1], sha256: m[2] }));
  // Every line is a comment, the commit or a section: a line that is none of them (a hash cut short, say) is not skipped.
  for (const line of text.split("\n")) {
    if (line && !line.startsWith("#") && !/^commit=[0-9a-f]{40}$/.test(line) && !/^sections\/\S+ sha256\/32=[0-9a-f]{32}$/.test(line)) throw new Error(`persona/buzz-rules.source: not a record line: ${line.slice(0, 60)}`);
  }
  return { commit, sections };
}

/** The first 32 hex digits of the sha256 of each of the named sections in a checkout of block/buzz-app. */
export function hashSections(checkout, names) {
  return names.map((name) => ({ name, sha256: createHash("sha256").update(readFileSync(join(checkout, SECTIONS, name))).digest("hex").slice(0, 32) }));
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  const write = args.includes("--write");
  const given = args.filter((a) => a !== "--write");
  const cache = process.env.BUZZ_MCP_CACHE || join(process.env.XDG_CACHE_HOME || join(homedir(), ".cache"), "ghost-protocol", "buzz");
  const checkout = given[0] ?? join(cache, "buzz-app");
  const text = readFileSync(SOURCE, "utf8");
  const recorded = readSource(text);
  const pin = readFileSync(join(ROOT, "adapters", "buzz", "buzz-mcp.pin"), "utf8").match(/^commit=([0-9a-f]{40})$/m)?.[1];
  const head = spawnSync("git", ["-C", checkout, "rev-parse", "HEAD"], { encoding: "utf8" }).stdout.trim();
  if (head !== pin) {
    console.error(`the checkout at ${checkout} is at ${head || "no commit"}, not at the pin ${pin}; run scripts/build-buzz-mcp.sh first`);
    process.exit(1);
  }
  const now = hashSections(checkout, recorded.sections.map((s) => s.name));
  const changed = now.filter((s, i) => s.sha256 !== recorded.sections[i].sha256);
  if (write) {
    let out = text.replace(/^commit=.*$/m, `commit=${pin}`);
    for (const s of now) out = out.replace(new RegExp(`^sections/${s.name.replace(/[.]/g, "\\.")} sha256/32=.*$`, "m"), `sections/${s.name} sha256/32=${s.sha256}`);
    writeFileSync(`${SOURCE}.tmp`, out);
    renameSync(`${SOURCE}.tmp`, SOURCE);
    console.log(`recorded ${now.length} sections at ${pin}${changed.length ? `; their text changed since the record: ${changed.map((s) => s.name).join(", ")}` : ""}`);
  } else if (recorded.commit !== pin || changed.length) {
    if (recorded.commit !== pin) console.error(`the rules were adapted at ${recorded.commit}, and the pin is ${pin}`);
    for (const s of changed) console.error(`sections/${s.name} is not the text the rules were adapted from`);
    console.error("adapt persona/buzz-rules.md to the sections that changed, then run this with --write");
    process.exit(1);
  } else console.log(`persona/buzz-rules.md is adapted from the sections at the pin ${pin}`);
}
