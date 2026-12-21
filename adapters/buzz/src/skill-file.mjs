// A tool's skill file, in the three-part form every tool's skill takes:
//   - `description`: one line, what the agent's harness reads to decide when to load the skill;
//   - the body: the full text the agent follows, everything after the frontmatter;
//   - `human`: one line, in plain words, for a person reading the list of tools.
// The frontmatter is one `key: value` a line (no value spans lines), between two `---` lines, and also names the `tool`, its
// `server` and the tool's `fields` (its input's properties, in order, comma-separated). `human_stamp` is the first 16 hex
// characters of the body's sha256 when `human` was last confirmed against the body: a body that changes no longer matches its
// stamp, and the Tools manifest's check fails until someone reads `human` again and stamps it (scripts/tool-manifest.mjs
// --stamp <file>). The same reader holds GHOST Protocol's other skill files (docker/gp/skills/) to this form.
import { createHash } from "node:crypto";

const FRONTMATTER = /^---\n([\s\S]*?)\n---\n/;

/** The first 16 hex of the sha256 of a skill's body. */
export const bodyStamp = (body) => createHash("sha256").update(body, "utf8").digest("hex").slice(0, 16);

/** A skill file's frontmatter and its body. Throws when it has no frontmatter, or a frontmatter line that is not `key: value`. */
export function parseSkillFile(text) {
  const m = FRONTMATTER.exec(text);
  if (!m) throw new Error("a skill file starts with its frontmatter, between two --- lines");
  const meta = {};
  for (const line of m[1].split("\n")) {
    const at = line.indexOf(":");
    if (at <= 0) throw new Error(`a frontmatter line is not key: value: ${JSON.stringify(line.slice(0, 60))}`);
    const key = line.slice(0, at).trim();
    if (key in meta) throw new Error(`the frontmatter names ${key} twice`);
    meta[key] = line.slice(at + 1).trim();
  }
  const list = (v) => (v ? v.split(",").map((x) => x.trim()).filter(Boolean) : []);
  const body = text.slice(m[0].length);
  return {
    meta,
    name: meta.name,
    description: meta.description,
    human: meta.human,
    humanStamp: meta.human_stamp,
    tool: meta.tool,
    server: meta.server,
    fields: list(meta.fields),
    actions: list(meta.actions),
    body,
    text,
  };
}

/** The file's text with `human_stamp` set to its body's stamp now (added after `human` when it has none). */
export function restamp(text) {
  const s = parseSkillFile(text);
  const stamp = bodyStamp(s.body);
  const front = FRONTMATTER.exec(text)[1].split("\n");
  const at = front.findIndex((l) => l.startsWith("human_stamp:"));
  if (at >= 0) front[at] = `human_stamp: ${stamp}`;
  else {
    const h = front.findIndex((l) => l.startsWith("human:"));
    if (h < 0) throw new Error("a skill with no human line cannot be stamped: write its human line first");
    front.splice(h + 1, 0, `human_stamp: ${stamp}`);
  }
  return `---\n${front.join("\n")}\n---\n${s.body}`;
}
