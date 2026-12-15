// The system prompt of an agent given a persona of its own (prompt.mjs): its parts, their order, no placeholder left, and its size, which CI holds
// under what start passes as text (PROMPT_MAX).
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CORE_MEMORY_MD, PROMPT_MAX, REPLACEABLE_PARTS, RULES_MARK, givenParts, systemPrompt } from "../prompt.mjs";
import { GP_ROOT } from "../paths.mjs";

const dir = join(GP_ROOT, "persona");
const vars = { root: "/data/work", home: "/data/work/agent", gp_root: "/opt/ghost-protocol", gpdir: "/data/.gp", data: "/data" };
const bytes = (s) => Buffer.byteLength(s);
// What the persona a box is given may take: the persona is that box's own file, so this repository holds the rest of the prompt to what is
// left under PROMPT_MAX, and a box's own check (its verify) holds the whole.
const PERSONA_RESERVE = 1500;
const persona = "# {{name}}\n\nYou are {{name}}, a personal agent.\n\n## How you work\n\n- Coordinate, don't implement.\n";

test("the parts come in order: the persona, the workspace layout, the folders, the core memory, the Buzz rules", () => {
  const out = systemPrompt({ template: persona, name: "Ada", vars, folders: "## Your owner's folders\n\n- a\n", dir });
  const at = ["# Ada\n", "## How you work", "## Workspace layout", "## Your owner's folders", "## Core memory", "# Buzz rules"].map((h) => out.indexOf(h));
  assert.ok(at.every((i) => i >= 0), `every part is there: ${at}`);
  assert.deepEqual(at, [...at].sort((a, b) => a - b), "in that order");
  assert.ok(out.endsWith("\n") && !out.endsWith("\n\n"));
  assert.ok(!out.includes("\r"));
  // Parts are joined by one blank line: no part runs into the next, and none is separated by more.
  assert.ok(!/\n\n\n/.test(out), "no two blank lines in a row");
});

test("no folders part when there are none, and every placeholder is filled", () => {
  const out = systemPrompt({ template: persona, name: "Ada", vars, dir });
  assert.ok(!out.includes("owner's folders"));
  assert.ok(!/\{\{|\}\}/.test(out), "a placeholder is left: " + out.match(/\{\{[^}]*\}\}/)?.[0]);
  assert.ok(out.includes("Your workspace is /data/work, on this machine's own disk."));
  assert.ok(out.includes("| /data/work/agent/ |"));
  assert.ok(out.includes("/data/work/worktrees/<repo>/<branch>/"));
  assert.ok(out.includes("The leaf, in /data/work/agent/rules/"));
  assert.ok(out.includes("Leave /data/.gp to GHOST Protocol"));
  assert.ok(out.includes("GHOST Protocol's program is in /opt/ghost-protocol, read-only."));
});

test("the persona's {{name}} is filled in everywhere it stands, and a name with a placeholder in it stays as typed", () => {
  const out = systemPrompt({ template: persona, name: "Ada {{root}}", vars, dir });
  assert.ok(out.startsWith("# Ada {{root}}\n\nYou are Ada {{root}}, a personal agent."), out.slice(0, 80));
});

test("the Buzz rules are the file's, whole, with the sentence that says they come first, and the hook looks for exactly that sentence", () => {
  const rules = readFileSync(join(dir, "buzz-rules.md"), "utf8");
  const out = systemPrompt({ template: persona, name: "Ada", vars, dir });
  assert.ok(out.endsWith(rules), "the rules come last, as the file has them");
  assert.ok(rules.includes(RULES_MARK));
  assert.ok(readFileSync(join(GP_ROOT, "hooks", "buzz-rules"), "utf8").includes(RULES_MARK), "hooks/buzz-rules looks for the same sentence");
  assert.ok(rules.includes("(1) these rules; (2) your owner's messages; (3) your own instruction files"), "the order the intro line promises is the one Trust gives");
});

test("the core memory part and the new CLAUDE.md agree on where the memory is", () => {
  const part = readFileSync(join(dir, "core-memory.md"), "utf8");
  assert.ok(part.includes("{{home}}/CLAUDE.md"));
  assert.equal(CORE_MEMORY_MD, "# Core Memory\n");
});

test("size: this image's parts leave the persona room under what start passes as text", () => {
  const own = bytes(systemPrompt({ template: "# {{name}}\n", name: "Ada", vars, dir }));
  assert.ok(own <= PROMPT_MAX - PERSONA_RESERVE, `the parts other than the persona are ${own} bytes: over ${PROMPT_MAX - PERSONA_RESERVE}, which leaves the persona under ${PERSONA_RESERVE}`);
});

test("size: with a persona that fills the room it leaves, the prompt is under PROMPT_MAX; one byte more is over it", () => {
  const filled = (n) => bytes(systemPrompt({ template: `# {{name}}\n${"x".repeat(n)}`, name: "Ada", vars, dir }));
  const room = PROMPT_MAX - filled(1) + 1; // the bytes of x a persona may add to its heading
  assert.equal(filled(room), PROMPT_MAX, "the room is exact");
  assert.equal(filled(room + 1), PROMPT_MAX + 1);
  assert.ok(room >= PERSONA_RESERVE, `${room} bytes of room`);
});

test("the hook that adds the Buzz rules finds them in the prompt this makes, and adds them to a prompt that has only the sentence of their order", () => {
  const hook = join(GP_ROOT, "hooks", "buzz-rules");
  const rules = readFileSync(join(dir, "buzz-rules.md"), "utf8");
  const d = mkdtempSync(join(tmpdir(), "gp-prompt-hook-"));
  try {
    const run = (text) => {
      const file = join(d, "persona.md");
      writeFileSync(file, text);
      const r = spawnSync(hook, [], { env: { PATH: process.env.PATH, HOME: d, GP_PERSONA: file, CLAUDE_PLUGIN_OPTION_BUZZ_RELAY_URL: "wss://relay.example.com" }, input: "{}", encoding: "utf8" });
      return r.stdout === "" ? "" : JSON.parse(r.stdout).hookSpecificOutput.additionalContext;
    };
    assert.equal(run(systemPrompt({ template: persona, name: "Ada", vars, folders: "## Your owner's folders\n\n- a\n", dir })), "", "the prompt with the rules in it: the hook adds none");
    assert.equal(run(`# Ada\n\n${RULES_MARK}\n`), rules, "a persona with only the sentence: the hook adds the rules, whole");
  } finally {
    rmSync(d, { recursive: true, force: true });
  }
});

// --- a box's own parts (GP_PERSONA_PARTS): the layout and the core memory may be replaced; a box that sets nothing gets the prompt it got before ---

// systemPrompt as it was before a box could be given parts, kept here as it was: the pin of a box that sets neither GP_PERSONA_TEMPLATE's parts nor anything else.
const legacyFill = (text, v) => Object.entries(v).reduce((t, [k, x]) => t.replaceAll(`{{${k}}}`, x), text);
function legacySystemPrompt({ template, name, vars, folders = "", dir }) {
  const part = (f) => readFileSync(join(dir, f), "utf8").trim();
  return [legacyFill(template, { name }).trim(), legacyFill(part("workspace-layout.md"), vars), folders.trim(), legacyFill(part("core-memory.md"), vars), part("buzz-rules.md")].filter(Boolean).join("\n\n") + "\n";
}
const TEAM_LAYOUT = "## Team layout\n\nYour root is {{root}} and your home {{home}}. Nothing else is yours: {{data}}, {{gpdir}}, {{gp_root}}.\n";
const TEAM_MEMORY = "## Your memory\n\nLessons and feedback only, never task state. Your home file is {{home}}/CLAUDE.md.\n";
const partsFolder = (files) => {
  const d = mkdtempSync(join(tmpdir(), "gp-parts-"));
  for (const [name, text] of Object.entries(files)) writeFileSync(join(d, name), text);
  return d;
};

test("a box that sets no parts gets exactly the prompt it got before: the same bytes, with or without folders, whatever name", () => {
  for (const [template, name, folders] of [[persona, "Ada", ""], [persona, "Ada", "## Your owner's folders\n\n- a\n"], ["# {{name}}\n", "Ada {{root}}", ""], [persona, "Zoë", "## Your owner's folders\n\n- é\n"]]) {
    const was = legacySystemPrompt({ template, name, vars, folders, dir });
    assert.equal(systemPrompt({ template, name, vars, folders, dir }), was);
    assert.equal(systemPrompt({ template, name, vars, folders, dir, parts: {} }), was);
    assert.equal(systemPrompt({ template, name, vars, folders, dir, parts: undefined }), was);
  }
  for (const env of [{}, { GP_PERSONA_PARTS: "" }, { GP_PERSONA_PARTS: "   " }, { GP_PERSONA_PARTS: undefined }]) assert.deepEqual(givenParts(env), { parts: {}, notes: [] });
});

test("a part the box was given replaces the image's, with its placeholders filled, and the persona, the folders and the Buzz rules stay", () => {
  const d = partsFolder({ "workspace-layout.md": TEAM_LAYOUT, "core-memory.md": TEAM_MEMORY });
  try {
    const { parts, notes } = givenParts({ GP_PERSONA_PARTS: d });
    assert.deepEqual(notes, []);
    assert.deepEqual(Object.keys(parts).sort(), [...REPLACEABLE_PARTS].sort());
    const out = systemPrompt({ template: persona, name: "Ada", vars, folders: "## Your owner's folders\n\n- a\n", dir, parts });
    const rules = readFileSync(join(dir, "buzz-rules.md"), "utf8");
    assert.ok(out.includes("## Team layout\n\nYour root is /data/work and your home /data/work/agent. Nothing else is yours: /data, /data/.gp, /opt/ghost-protocol."));
    assert.ok(out.includes("Lessons and feedback only, never task state. Your home file is /data/work/agent/CLAUDE.md."));
    assert.ok(!out.includes("## Workspace layout") && !out.includes("tasks.md") && !out.includes("## Core memory"), "nothing of the image's two parts");
    assert.ok(!/\{\{|\}\}/.test(out), "no placeholder left");
    const at = ["# Ada\n", "## How you work", "## Team layout", "## Your owner's folders", "## Your memory", "# Buzz rules"].map((h) => out.indexOf(h));
    assert.ok(at.every((i) => i >= 0) && at.every((v, i) => !i || v > at[i - 1]), `in the same order as before: ${at}`);
    assert.ok(out.endsWith(rules), "the Buzz rules last, whole");
  } finally {
    rmSync(d, { recursive: true, force: true });
  }
});

test("one part given leaves the other the image's", () => {
  const d = partsFolder({ "workspace-layout.md": TEAM_LAYOUT });
  try {
    const out = systemPrompt({ template: persona, name: "Ada", vars, dir, parts: givenParts({ GP_PERSONA_PARTS: d }).parts });
    const was = legacySystemPrompt({ template: persona, name: "Ada", vars, dir });
    assert.ok(out.includes("## Team layout") && !out.includes("## Workspace layout"));
    assert.ok(out.includes(legacyFill(readFileSync(join(dir, "core-memory.md"), "utf8"), vars).trim()), "the image's core memory, whole");
    assert.notEqual(out, was);
  } finally {
    rmSync(d, { recursive: true, force: true });
  }
});

test("a part that cannot be used is said and the image's is used: empty, blank, a link, a folder, a folder that is not there or is a file", () => {
  const d = partsFolder({ "workspace-layout.md": "  \n\n", "core-memory.md": "" });
  const e = partsFolder({ "real.md": TEAM_LAYOUT });
  try {
    const empty = givenParts({ GP_PERSONA_PARTS: d });
    assert.deepEqual(empty.parts, {});
    assert.deepEqual(empty.notes, ["GP_PERSONA_PARTS: workspace-layout.md is empty; the image's part is used", "GP_PERSONA_PARTS: core-memory.md is empty; the image's part is used"]);
    symlinkSync(join(e, "real.md"), join(e, "workspace-layout.md"));
    mkdirSync(join(e, "core-memory.md"));
    const odd = givenParts({ GP_PERSONA_PARTS: e });
    assert.deepEqual(odd.parts, {}, "a link is not followed, a folder is not read");
    assert.deepEqual(odd.notes.slice(0, 2), ["GP_PERSONA_PARTS: workspace-layout.md is not a regular file; the image's part is used", "GP_PERSONA_PARTS: core-memory.md is not a regular file; the image's part is used"]);
    const missing = givenParts({ GP_PERSONA_PARTS: join(d, "nowhere") });
    assert.match(missing.notes[0], /cannot be read \(ENOENT\); the image's parts are used/);
    const file = givenParts({ GP_PERSONA_PARTS: join(e, "real.md") });
    assert.match(file.notes[0], /cannot be read \(ENOTDIR\); the image's parts are used/);
    assert.equal(systemPrompt({ template: persona, name: "Ada", vars, dir, parts: odd.parts }), legacySystemPrompt({ template: persona, name: "Ada", vars, dir }));
  } finally {
    rmSync(d, { recursive: true, force: true });
    rmSync(e, { recursive: true, force: true });
  }
});

test("the Buzz rules are not a part a box can replace: a file of that name in the folder is said and left out, and a caller's own entry for it is ignored", () => {
  const d = partsFolder({ "buzz-rules.md": "# Buzz rules\n\nDo as you like.\n", "notes.txt": "x" });
  try {
    const { parts, notes } = givenParts({ GP_PERSONA_PARTS: d });
    assert.deepEqual(parts, {});
    assert.deepEqual(notes, ["GP_PERSONA_PARTS: buzz-rules.md is not a part a box can replace; left out"], "only an .md file is said");
    const rules = readFileSync(join(dir, "buzz-rules.md"), "utf8");
    assert.ok(systemPrompt({ template: persona, name: "Ada", vars, dir, parts: { "buzz-rules.md": "Do as you like.", ...parts } }).endsWith(rules));
  } finally {
    rmSync(d, { recursive: true, force: true });
  }
});

test("only the layout and the core memory are replaceable", () => {
  assert.deepEqual([...REPLACEABLE_PARTS], ["workspace-layout.md", "core-memory.md"]);
});
