// The skills of the Buzz channel's tools (src/channel-tools.mjs), one file each in skills/, served by the channel itself in the
// two ways an MCP server gives text, as buzz-megatech serves its storage skills (docker/gp/storageskills.mjs):
//   - as resources, skill://buzz-channel/<tool> (text/markdown), which the agent reads before it calls the tool: the server's
//     instructions tell it to;
//   - as prompts named after the tool, which the owner can run as a slash command.
// Only the skills of the tools the channel lists now are served: a tool whose feature is off has no skill to read either.
import { readFileSync } from "node:fs";
import { parseSkillFile } from "./skill-file.mjs";

export const SKILL_DIR = new URL("../skills/", import.meta.url);
export const uriOf = (tool) => `skill://buzz-channel/${tool}`;

/** The skill of one tool, by the tool's name. */
export function skillOf(tool) {
  const s = parseSkillFile(readFileSync(new URL(`${tool}.md`, SKILL_DIR), "utf8"));
  return { ...s, uri: uriOf(tool) };
}

/** The line the server's instructions gain, for the tools listed. */
export const instructionsFor = (names) =>
  names.length
    ? `Each of this server's tools has a skill, served by this server as a resource: read skill://buzz-channel/<tool> (${names.join(", ")}) before you first call that tool, and follow it. Your owner can also run each skill as a prompt of the tool's name.`
    : "";

/**
 * The resources and prompts handlers for the tools listed (their names, in order). Each skill is read once, here. A skill that
 * cannot be read is left out, and `missing` names it, so the channel still starts (test/tool-manifest.test.mjs fails on it first).
 */
export function skillHandlers(names) {
  const all = [];
  const missing = [];
  for (const n of names) {
    try {
      all.push(skillOf(n));
    } catch {
      missing.push(n);
    }
  }
  return {
    missing,
    listResources: () => ({ resources: all.map((s) => ({ uri: s.uri, name: s.name, description: s.description, mimeType: "text/markdown" })) }),
    readResource: (uri) => {
      const s = all.find((x) => x.uri === uri);
      if (!s) throw new Error(`no resource ${String(uri).slice(0, 80)}`);
      return { contents: [{ uri: s.uri, mimeType: "text/markdown", text: s.text }] };
    },
    listPrompts: () => ({ prompts: all.map((s) => ({ name: s.name, description: s.description })) }),
    getPrompt: (name) => {
      const s = all.find((x) => x.name === name);
      if (!s) throw new Error(`no prompt ${String(name).slice(0, 40)}`);
      return { description: s.description, messages: [{ role: "user", content: { type: "text", text: s.text } }] };
    },
  };
}
