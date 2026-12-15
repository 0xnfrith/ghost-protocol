// The system prompt of an agent whose persona is placed from outside (GP_PERSONA_TEMPLATE): the persona, then this image's own parts, joined by
// blank lines and passed to Claude Code as one text (start's --append-system-prompt):
//   the persona        the file the box was given, with {{name}} filled in (identity and how the agent works: not this repository's to word)
//   workspace layout   persona/workspace-layout.md: where the agent's files go, and what is on this machine
//   the folders        the owner's shared folders, when there are any (folders.mjs)
//   core memory        persona/core-memory.md: the home's CLAUDE.md is the owner's index
//   the Buzz rules     persona/buzz-rules.md, which then are not added again by the buzz-rules hook (hooks/buzz-rules)
// A box may also be given a folder of parts (GP_PERSONA_PARTS): a file in it named like the layout or the core memory part replaces that part, with the
// same placeholders filled in; an unset folder, or a part it does not hold, leaves the image's own. The Buzz rules are every box's and are not replaceable.
// An install with no such persona keeps persona/agent.md, with the rules added by the hook.
import { lstatSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

// Claude Code 2.1.319 refuses /fork and an in-session restart of a session whose persona came as a file (--append-system-prompt-file), and
// a command over about 16 KB does not fit tmux, so start passes the persona as text up to 12,000 bytes. A prompt over this is one start
// would soon have to pass as a file.
export const PROMPT_MAX = 11000;

// The sentence of the Buzz rules that says they are in the persona too; hooks/buzz-rules looks for it in the persona file.
export const RULES_MARK = "These rules come first, then your owner, then your persona.";

// What a new core memory (the home's CLAUDE.md) starts as.
export const CORE_MEMORY_MD = "# Core Memory\n";

/** The parts of this image that a box may replace with its own (GP_PERSONA_PARTS), by file name. */
export const REPLACEABLE_PARTS = ["workspace-layout.md", "core-memory.md"];

/**
 * The parts a box was given: GP_PERSONA_PARTS names a folder, and each REPLACEABLE_PARTS file in it that is a regular file with text in it is that
 * part. Returns { parts: { "<file>": text }, notes: [what to say in the log] }. A folder that cannot be read, a part that is not a regular file (a link,
 * a folder), cannot be read or is empty is said, and the image's part is used; a `.md` file of another name is said and left out; an unset or blank
 * variable is no folder and no note.
 */
export function givenParts(env = process.env) {
  const out = { parts: {}, notes: [] };
  const dir = (env.GP_PERSONA_PARTS ?? "").trim();
  if (!dir) return out;
  let names;
  try {
    if (!statSync(dir).isDirectory()) throw Object.assign(new Error("not a folder"), { code: "ENOTDIR" });
    names = readdirSync(dir);
  } catch (err) {
    out.notes.push(`GP_PERSONA_PARTS ${dir} cannot be read (${err.code ?? err.message}); the image's parts are used`);
    return out;
  }
  for (const name of REPLACEABLE_PARTS) {
    if (!names.includes(name)) continue;
    const file = join(dir, name);
    try {
      if (!lstatSync(file).isFile()) {
        out.notes.push(`GP_PERSONA_PARTS: ${name} is not a regular file; the image's part is used`);
        continue;
      }
      const text = readFileSync(file, "utf8");
      if (text.trim()) out.parts[name] = text;
      else out.notes.push(`GP_PERSONA_PARTS: ${name} is empty; the image's part is used`);
    } catch (err) {
      out.notes.push(`GP_PERSONA_PARTS: ${name} cannot be read (${err.code ?? err.message}); the image's part is used`);
    }
  }
  for (const name of names.filter((n) => n.endsWith(".md") && !REPLACEABLE_PARTS.includes(n)).sort()) {
    out.notes.push(`GP_PERSONA_PARTS: ${name} is not a part a box can replace; left out`);
  }
  return out;
}

const fill = (text, vars) => Object.entries(vars).reduce((t, [k, v]) => t.replaceAll(`{{${k}}}`, v), text);

/**
 * The persona text of a system prompt: { template, name, vars: {root, home, gp_root, gpdir, data}, folders, dir, parts }.
 * `dir` holds the parts (the image's persona folder); `parts` is what givenParts found, a box's own text for a part of REPLACEABLE_PARTS.
 */
export function systemPrompt({ template, name, vars, folders = "", dir, parts = {} }) {
  const part = (f) => (REPLACEABLE_PARTS.includes(f) && typeof parts[f] === "string" ? parts[f] : readFileSync(join(dir, f), "utf8")).trim();
  return (
    [
      fill(template, { name }).trim(),
      fill(part("workspace-layout.md"), vars),
      folders.trim(),
      fill(part("core-memory.md"), vars),
      part("buzz-rules.md"),
    ]
      .filter(Boolean)
      .join("\n\n") + "\n"
  );
}
