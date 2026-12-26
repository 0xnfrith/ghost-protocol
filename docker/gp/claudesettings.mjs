// Claude Code's own user settings (~/.claude/settings.json), read strictly by the commands that write into it, and a start's look at the owner's choice on their connected apps in them (apps.mjs).
// setup loads this at every start: it needs no package, and must not.
import { existsSync, readFileSync } from "node:fs";
import { GpError } from "./out.mjs";
import { L } from "./layout.mjs";

/** The setting that turns off the apps the owner connected at claude.ai: true is off, and no such key is on (apps.mjs). */
export const APPS_KEY = "disableClaudeAiConnectors";

/** ~/.claude/settings.json, strictly: {} when there is none, else a JSON object, or a bad-settings refusal. */
export function readSettingsStrict() {
  if (!existsSync(L.claudeSettings)) return {};
  let v;
  try {
    const text = readFileSync(L.claudeSettings, "utf8");
    v = text.trim() ? JSON.parse(text) : {};
  } catch {
    throw new GpError("bad-settings", `${L.claudeSettings} is not valid JSON; fix it by hand first (nothing was written)`);
  }
  if (!v || typeof v !== "object" || Array.isArray(v)) throw new GpError("bad-settings", `${L.claudeSettings} is not a JSON object; fix it by hand first (nothing was written)`);
  return v;
}

/**
 * A start's look at the choice, on the settings `s` that setup read and is about to write. A value that is no true or false makes Claude Code drop the whole file and ask a question no one answers, and a file
 * that is not JSON was read as empty: whoever wrote either meant to turn something off, so both end as off. Returns what to say in the log, or "".
 */
export function settleApps(s, path = L.claudeSettings) {
  if (Object.hasOwn(s, APPS_KEY)) {
    if (typeof s[APPS_KEY] === "boolean") return "";
    s[APPS_KEY] = true;
    return `${APPS_KEY} was not true or false: the connected apps are off`;
  }
  let text;
  try {
    text = readFileSync(path, "utf8");
  } catch {
    return "";
  }
  try {
    JSON.parse(text);
    return "";
  } catch {
    if (!new RegExp(`"${APPS_KEY}"\\s*:\\s*(?!false\\b)\\S`).test(text)) return "";
    s[APPS_KEY] = true;
    return "the settings file could not be read, and it turned the connected apps off: they stay off";
  }
}
