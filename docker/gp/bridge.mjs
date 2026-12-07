// gp bridge: the container's end of the Desktop bridge (adapters/buzz/README.md, "Desktop bridge"), for an agent whose
// key Buzz Desktop holds. GHOST Protocol's Buzz plugin runs it with `docker exec -i` while Desktop runs the agent, and
// speaks the bridge's JSON lines on its stdin and stdout (adapters/buzz/src/bridge.mjs). It holds no key and no token,
// and prints nothing else on stdout: what it has to say goes to .gp/bridge.log, never a line's text. It ends when its
// stdin closes, after telling the agent's Buzz servers that Desktop is gone.
import { L, GPDIR } from "./layout.mjs";
import { join } from "node:path";
import { readJson, bridged } from "./setup.mjs";
import { GpError } from "./out.mjs";
import { adapter } from "./paths.mjs";

export const BRIDGE_LOG = join(GPDIR, "bridge.log");

export async function bridge(argv, _out, { input = process.stdin, output = process.stdout, env = process.env } = {}) {
  if (argv.length) throw new GpError("usage", "usage: gp bridge (its stdin and stdout are the plugin's)", 2);
  // Before anything goes on stdout: an agent with a key of its own talks to its relay itself.
  if (!bridged(readJson(L.config))) throw new GpError("not-bridged", "this agent's key is in its volume, not Buzz Desktop's: it has no bridge");
  const { startHub, DEFAULT_SOCKET } = await import(adapter("src/bridge.mjs"));
  const { createLog } = await import(adapter("src/log.mjs"));
  const log = createLog({ file: BRIDGE_LOG, stderr: { write: () => {} } });
  const { done } = await startHub({ input, output, socketPath: env.GP_BRIDGE_SOCKET || DEFAULT_SOCKET, log });
  await done;
  return 0;
}
