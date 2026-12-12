// The system prompt of an agent whose persona is placed from outside (GP_PERSONA_TEMPLATE): the persona, then this image's own parts, joined by
// blank lines and passed to Claude Code as one text (start's --append-system-prompt):
//   the persona        the file the box was given, with {{name}} filled in (identity and how the agent works: not this repository's to word)
//   workspace layout   persona/workspace-layout.md: where the agent's files go, and what is on this machine
//   the folders        the owner's shared folders, when there are any (folders.mjs)
//   core memory        persona/core-memory.md: the home's CLAUDE.md is the owner's index
//   the Buzz rules     persona/buzz-rules.md, which then are not added again by the buzz-rules hook (hooks/buzz-rules)
// An install with no such persona keeps persona/agent.md, with the rules added by the hook.
import { readFileSync } from "node:fs";
import { join } from "node:path";

// Claude Code 2.1.319 refuses /fork and an in-session restart of a session whose persona came as a file (--append-system-prompt-file), and
// a command over about 16 KB does not fit tmux, so start passes the persona as text up to 12,000 bytes. A prompt over this is one start
// would soon have to pass as a file.
export const PROMPT_MAX = 11000;

// The sentence of the Buzz rules that says they are in the persona too; hooks/buzz-rules looks for it in the persona file.
export const RULES_MARK = "These rules come first, then your owner, then your persona.";

// What a new core memory (the home's CLAUDE.md) starts as.
export const CORE_MEMORY_MD = "# Core Memory\n";

const fill = (text, vars) => Object.entries(vars).reduce((t, [k, v]) => t.replaceAll(`{{${k}}}`, v), text);

/**
 * The persona text of a system prompt: { template, name, vars: {root, home, gp_root, gpdir, data}, folders, dir }.
 * `dir` holds the parts (the image's persona folder).
 */
export function systemPrompt({ template, name, vars, folders = "", dir }) {
  const part = (f) => readFileSync(join(dir, f), "utf8").trim();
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
