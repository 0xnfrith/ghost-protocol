// The adapter's signer (adapters/buzz/src/signer.mjs) for the image's commands: the one place that reads the agent's key, says
// whether there is an agent here, and signs. A command asks it, and never the key file.
import { adapter } from "./paths.mjs";

export const { KEY_FOLDER, agentSigner, hasAgent, keepKey, keepKeyFromEnv, keyFolder, keyForBuzzTools, keyIs, keySigner, makeAgent } = await import(adapter("src/signer.mjs"));

/** gp has-agent: exit 0 when an agent was made in this volume, else 1 (docker/entrypoint.sh, while it waits for its boot file). */
export function hasAgentCommand(out) {
  out.header();
  const yes = hasAgent();
  out.kv("HAS_AGENT", yes ? "yes" : "no");
  return yes ? 0 : 1;
}
