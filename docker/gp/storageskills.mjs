// The skills of the two storage tools (storagetool.mjs), and of profile_update (profiletool.mjs), served by the same MCP server as the tools (profiletool.mjs serve), in the two ways an MCP server can give text:
//   - as resources, skill://storage/<tool> (text/markdown), which the agent reads itself (Claude Code's ReadMcpResource) before it calls the tool: the server's instructions and each tool's own
//     description tell it to;
//   - as prompts, <tool>, which the owner can run as a slash command (Claude Code shows them as /mcp__<server>__<tool>), and which give the same text.
// Each skill is a file of skills/ (uploadStorage.md, downloadStorage.md) with a frontmatter that names its tool, the tool's fields and, for downloadStorage, its actions. The first step of each is to
// check that skill and tool agree; test/storagetool.test.mjs holds the frontmatter, the text and the tool's schema to each other, so that a change of the tool that the skill does not follow fails there.
import { readFileSync } from "node:fs";
import { TOOLS } from "./storagetool.mjs";

export const SKILL_DIR = new URL("./skills/", import.meta.url);
export const uriOf = (tool) => `skill://storage/${tool}`;

/** A skill file's frontmatter (one `key: value` a line) and its text. */
export function parseSkill(text) {
  const m = /^---\n([\s\S]*?)\n---\n/.exec(text);
  if (!m) throw new Error("a skill file starts with its frontmatter");
  const meta = Object.fromEntries(m[1].split("\n").map((line) => {
    const at = line.indexOf(":");
    return [line.slice(0, at).trim(), line.slice(at + 1).trim()];
  }));
  const list = (v) => (v ? v.split(",").map((x) => x.trim()) : []);
  return { name: meta.name, description: meta.description, tool: meta.tool, fields: list(meta.fields), actions: list(meta.actions), text };
}

/** The skills, one per storage tool, in the tools' order. */
export function skills() {
  return TOOLS.map((t) => ({ ...parseSkill(readFileSync(new URL(`${t.name}.md`, SKILL_DIR), "utf8")), uri: uriOf(t.name) }));
}

// profile_update's skill (skills/profile_update.md), which the server serves always, as it lists that tool always.
export const PROFILE_URI = "skill://gp-profile/profile_update";
export const profileSkill = () => ({ ...parseSkill(readFileSync(new URL("profile_update.md", SKILL_DIR), "utf8")), uri: PROFILE_URI });
export const PROFILE_INSTRUCTIONS = `Your own Buzz profile: profile_update. Its skill is served by this server as a resource: read ${PROFILE_URI} before you call profile_update, and follow it; its first step is to check that the skill and the tool agree. Your owner can also run it as a prompt of the same name.`;

/** The server's instructions, while the storage tools are listed. */
export const INSTRUCTIONS =
  "Your own file storage: uploadStorage and downloadStorage. Each has a skill, served by this server as a resource: read skill://storage/uploadStorage before you call uploadStorage, and skill://storage/downloadStorage before you call downloadStorage, and follow it; its first step is to check that the skill and the tool agree. Your owner can also run each skill as a prompt of the same name.";

// The skills served: profile_update's always, and the storage tools' with storage on.
const served = (storage) => [profileSkill(), ...(storage ? skills() : [])];
export const listResources = (storage = true) => served(storage).map((s) => ({ uri: s.uri, name: s.name, description: s.description, mimeType: "text/markdown" }));
export function readResource(uri, storage = true) {
  const s = served(storage).find((x) => x.uri === uri);
  return s ? { contents: [{ uri: s.uri, mimeType: "text/markdown", text: s.text }] } : null;
}
export const listPrompts = (storage = true) => served(storage).map((s) => ({ name: s.name, description: s.description }));
export function getPrompt(name, storage = true) {
  const s = served(storage).find((x) => x.name === name);
  return s ? { description: s.description, messages: [{ role: "user", content: { type: "text", text: s.text } }] } : null;
}
