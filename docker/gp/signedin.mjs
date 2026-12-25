// Whether the agent has a Claude sign-in, read from its files alone: no program is started, and nothing of the relay or the agent's key is loaded.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { L } from "./layout.mjs";
import { readJson } from "./files.mjs";

/**
 * Whether Claude Code has a Claude Console sign-in, which pays by use. `claude auth login --console` makes an API key in the owner's Console account and keeps it as primaryApiKey in ~/.claude.json
 * (seen with 2.1.356); the sign-in with no key, which its /login screen offers, is a user_oauth profile with a stored credential in the Anthropic configuration folder. Only whether one is there is read out.
 */
export function consoleSignedIn(env = process.env) {
  if (readJson(L.claudeJson).primaryApiKey) return true;
  const dir = env.ANTHROPIC_CONFIG_DIR || L.anthropicConfig;
  let profile = env.ANTHROPIC_PROFILE;
  if (!profile) {
    try {
      profile = readFileSync(join(dir, "active_config"), "utf8").split("\n")[0].trim();
    } catch {
      // none is named
    }
  }
  profile ||= "default";
  if (!/^[A-Za-z0-9._-]+$/.test(profile)) return false;
  return readJson(join(dir, "configs", `${profile}.json`)).authentication?.type === "user_oauth" && Boolean(readJson(join(dir, "credentials", `${profile}.json`)).access_token);
}

/** Whether the agent has a Claude sign-in, as the entrypoint reads it: a setup token in the volume, Claude Code's own sign-in with a plan, or one with a Console account. */
export function signedInFast() {
  try {
    if (readFileSync(L.token, "utf8").trim()) return true;
  } catch {
    // none
  }
  try {
    if (JSON.parse(readFileSync(L.claudeCredentials, "utf8")).claudeAiOauth?.accessToken) return true;
  } catch {
    // none
  }
  return consoleSignedIn();
}
