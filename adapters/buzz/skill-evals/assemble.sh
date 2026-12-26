#!/usr/bin/env bash
# assemble.sh <out folder>: puts the reminder tools' scored cases together as one plugin folder for `claude plugin eval`: the skills
# as the channel serves them, the tools' real names, descriptions and schemas (src/channel-tools.mjs), the cases of buzz-channel/
# and a mocked server that a model plays (world/buzz-channel.md). It writes only <out folder>, which must not exist yet.
# Then, in it: claude plugin eval . --trust-plugin --tag reminders --json result.json
set -euo pipefail
[ $# -eq 1 ] || { echo "usage: assemble.sh <out folder>" >&2; exit 2; }
out="$1"
[ ! -e "$out" ] || { echo "assemble: $out exists already: give a new folder" >&2; exit 2; }
here="$(cd "$(dirname "$0")" && pwd -P)"
mkdir -p "$out/.claude-plugin" "$out/evals/mocks/buzz-channel"
cp -R "$here"/buzz-channel/* "$out/evals/"
for t in set_reminder list_reminders remove_reminder; do
  mkdir -p "$out/skills/$t"
  cp "$here/../skills/$t.md" "$out/skills/$t/SKILL.md"
done
OUT="$out" HERE="$here" node --input-type=module -e '
  import { randomBytes } from "node:crypto";
  import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
  const { OUT: out, HERE: here } = process.env;
  const { SET_REMINDER_TOOL, LIST_REMINDERS_TOOL, REMOVE_REMINDER_TOOL } = await import(`${here}/../src/channel-tools.mjs`);
  const { NOT_HOSTED } = await import(`${here}/../src/reminder-store.mjs`);
  const json = (f, v) => writeFileSync(`${out}/${f}`, `${JSON.stringify(v, null, 2)}\n`);
  json(".claude-plugin/plugin.json", { name: "reminders", version: "0.1.0", description: "The reminder tools of the Buzz channel and their skills, with a scored case of each thing an owner asks." });
  json(".mcp.json", { mcpServers: { "buzz-channel": { type: "stdio", command: "node", args: ["channel"] } } });
  json("evals/mocks/buzz-channel/_tools.json", { tools: [SET_REMINDER_TOOL, LIST_REMINDERS_TOOL, REMOVE_REMINDER_TOOL] });
  // The message of each case has an id made here.
  for (const c of readdirSync(`${out}/evals`)) {
    const f = `${out}/evals/${c}/prompt.md`;
    if (existsSync(f)) writeFileSync(f, readFileSync(f, "utf8").replace("{{SAID}}", randomBytes(32).toString("hex")));
  }
  const world = readFileSync(`${here}/world/buzz-channel.md`, "utf8");
  writeFileSync(`${out}/evals/mocks/buzz-channel/_server.md`, world.replaceAll("{{NOW}}", new Date().toISOString().slice(0, 16)).replaceAll("{{NOT_HOSTED}}", NOT_HOSTED));
'
echo "assembled: $out"
