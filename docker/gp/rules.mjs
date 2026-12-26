// GHOST Protocol's rules files: general rules for every personal agent, shipped in this repository's rules/ folder, which Claude Code loads as user
// rules (~/.claude/rules/*.md) in every session, outside the system prompt and its cap (prompt.mjs, PROMPT_MAX).
//   - They go to ~/.claude/rules/ at each start (setup.mjs) and after each change of the owner's settings (gp owner), each named
//     ghost-protocol-<its name>: rules/manners.md is ~/.claude/rules/ghost-protocol-manners.md. They sit at the top of the folder, where Claude Code
//     reads every file, rather than in a folder of their own.
//   - Those files are GHOST Protocol's: one it shipped is written again whenever it differs, so an update brings the new text; one it shipped
//     before and ships no more is taken out. .gp/rules.json records what it wrote, and a file of such a name that it never wrote is left as it is.
//   - The owner's own rules (any other name in ~/.claude/rules) and the owner's core memory are never touched.
//   - instructions.md is made from what the owner of a hosted agent signed (instructions.mjs), not shipped: it is there only while there is such a text.
//   - owner.md is made from the owner's settings (owner.mjs), not shipped: it is there only while the owner has decided something it speaks of.
// rules/README.md says what the folder is for and is never copied. A name must be lower-case letters, digits, '.', '_' or '-', ending in .md.
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { createHash } from "node:crypto";
import { dirname, join } from "node:path";
import { GP_ROOT } from "./paths.mjs";
import { L } from "./layout.mjs";
import { readJson, writeFileAtomic, writeJson } from "./files.mjs";
import { ownerRules, readOwner } from "./owner.mjs";
import { instructionsRules, readInstructions } from "./instructions.mjs";

export const RULE_NAME = /^[a-z0-9][a-z0-9._-]{0,63}\.md$/;
export const OWNER_FILE = "owner.md";
export const INSTRUCTIONS_FILE = "instructions.md";
export const PREFIX = "ghost-protocol-";
export const shippedDir = () => join(GP_ROOT, "rules");
const sha256 = (b) => createHash("sha256").update(b).digest("hex");

/** The rules files this image ships: { "<name>": text }. README.md, owner.md and instructions.md (which are made, never shipped) are not rules files. */
export function shippedRules(dir = shippedDir()) {
  const out = {};
  let names = [];
  try {
    names = readdirSync(dir);
  } catch {
    return out;
  }
  for (const n of names.sort()) {
    if (!RULE_NAME.test(n) || n === "readme.md" || n === OWNER_FILE || n === INSTRUCTIONS_FILE) continue;
    const p = join(dir, n);
    if (!lstatSync(p).isFile()) continue;
    const text = readFileSync(p, "utf8");
    if (text.trim()) out[n] = text.endsWith("\n") ? text : `${text}\n`;
  }
  return out;
}

/**
 * Puts the rules files in place: the shipped ones, owner.md and instructions.md. Returns { state: "current" | "changed" | "refused", wrote, removed, kept, why? }.
 * `kept` names a file in the folder that GHOST Protocol did not write and that a shipped one would replace: it stays, and the shipped one is not put.
 * A folder that is not a real folder (a link, a file) is refused, and nothing is written.
 */
export function syncRules({ dir = L.rules, state = L.rulesState, shipped = shippedRules(), owner = readOwner(), instructions = readInstructions() } = {}) {
  const want = Object.fromEntries(Object.entries(shipped).map(([n, t]) => [PREFIX + n, t]));
  const own = ownerRules(owner);
  if (own) want[PREFIX + OWNER_FILE] = own;
  const told = instructionsRules(instructions);
  if (told) want[PREFIX + INSTRUCTIONS_FILE] = told;
  const rec = readJson(state);
  const had = rec.files && typeof rec.files === "object" ? rec.files : {};
  // The rules folder, and the one above it (~/.claude), must be real folders: a link would put the files where it points.
  for (const d of [dirname(dir), dir]) {
    try {
      const st = lstatSync(d);
      if (!st.isDirectory()) return { state: "refused", wrote: [], removed: [], kept: [], why: `${d} is not a folder` };
    } catch {
      // not there: made below
    }
  }
  if (!Object.keys(want).length && !Object.keys(had).length) return { state: "current", wrote: [], removed: [], kept: [] };
  mkdirSync(dir, { recursive: true, mode: 0o755 });
  const wrote = [];
  const removed = [];
  const kept = [];
  const files = {};
  for (const [n, text] of Object.entries(want)) {
    const p = join(dir, n);
    const sha = sha256(text);
    let cur = null;
    try {
      const st = lstatSync(p);
      cur = st.isFile() ? sha256(readFileSync(p)) : "not-a-file";
    } catch {
      // none
    }
    if (cur === sha) {
      files[n] = sha;
      continue;
    }
    // The owner's signed instructions have this one place: whatever else is there gives way.
    if (cur !== null && !Object.hasOwn(had, n) && n !== PREFIX + INSTRUCTIONS_FILE) {
      kept.push(n);
      continue;
    }
    if (cur === "not-a-file") rmSync(p, { recursive: true, force: true });
    writeFileAtomic(p, text, 0o644);
    files[n] = sha;
    wrote.push(n);
  }
  for (const n of Object.keys(had)) {
    if (Object.hasOwn(want, n) || !n.startsWith(PREFIX) || !RULE_NAME.test(n)) continue;
    const p = join(dir, n);
    if (existsSync(p) && lstatSync(p).isFile()) rmSync(p, { force: true });
    removed.push(n);
  }
  if (JSON.stringify(files) !== JSON.stringify(had)) writeJson(state, { files });
  return { state: wrote.length || removed.length ? "changed" : "current", wrote, removed, kept };
}
