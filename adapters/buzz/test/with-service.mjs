// A hosted agent with its order service, for the tests of the channel: the container's own `gp` against the fake order service (docker/gp/test/fake-order.mjs), and the channel with the settings the container
// gives it, against a fake relay. One volume for a test file (`GP_DATA` is read once), made new for each agent.
import { chmodSync, cpSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ADAPTER, startChannel, tempDir, waitFor } from "./helpers.mjs";

const REPO = join(ADAPTER, "..", "..");
const dir = tempDir("with-service");
const data = join(dir, "data");
process.env.GP_DATA = data;
process.env.GP_ROOT = REPO;
const gp = join(dir, "gp");
cpSync(join(REPO, "docker", "gp"), gp, { recursive: true });
symlinkSync(join(ADAPTER, "node_modules"), join(gp, "node_modules"));
const bin = join(dir, "bin");
mkdirSync(bin);
writeFileSync(join(bin, "gp"), `#!/bin/sh\nexec "${process.execPath}" "${join(gp, "gp.mjs")}" "$@"\n`);
chmodSync(join(bin, "gp"), 0o755);
export const { L } = await import(join(gp, "layout.mjs"));
const { pluginOptions } = await import(join(gp, "setup.mjs"));
const { hosted } = await import(join(gp, "hosted.mjs"));
const { fakeOrder } = await import(join(gp, "test", "fake-order.mjs"));
const quiet = { log() {}, kv() {}, header() {} };

/** What the service holds for an agent whose switch can be turned on. */
export const switchOff = (more = {}) => ({ on: false, people: [], open: [], rev: 0, available: true, imported: true, ...more });
export const pull = () => hosted(["sync"], quiet);
export const others = () => JSON.parse(readFileSync(L.others, "utf8"));
export const heardNow = () => JSON.parse(readFileSync(L.allowlist, "utf8")).entries.map((e) => e.pubkey);

/** A booted agent: its order service, its keys, and `start`, which starts its channel. `before` runs with the volume made and the agent booted. */
export async function hostedAgent(relay, { others: state = switchOff() } = {}) {
  rmSync(data, { recursive: true, force: true });
  const order = await fakeOrder();
  order.others = state ?? undefined; // null: a service that has no switch
  await hosted(["start"], quiet, { env: { GP_BOOT_TOKEN: order.token, GP_ORDER_URL: order.origin } });
  const agent = { hex: order.agentSecretKey, pubkey: order.agentPubkey };
  const start = async (env = {}) => {
    const cfg = JSON.parse(readFileSync(L.config, "utf8"));
    const options = pluginOptions({ ...cfg, relay_url: relay.url }); // the config's own relay is a public address: a hosted agent takes no other
    const server = JSON.parse(readFileSync(join(REPO, ".mcp.json"), "utf8")).mcpServers["buzz-channel"].env;
    const filled = Object.fromEntries(Object.entries(server).map(([k, v]) => [k, v.replace(/\$\{user_config\.(\w+)\}/, (_, name) => options[name] ?? "")]));
    const subs = relay.stats.reqs.length;
    const ch = await startChannel({ relayUrl: relay.url, key: agent, env: { ...filled, BUZZ_STATE_DIR: L.buzz, GP_GUARD_FILE: L.guard, GP_GUARD_OWNER: cfg.owner, GP_DATA: data, GP_ROOT: REPO, PATH: `${bin}:/usr/bin:/bin`, ...env } });
    await waitFor(() => relay.stats.reqs.slice(subs).some((r) => r.subId.startsWith("buzz-channel-sub-")), { timeout: 60_000, what: "the channel to listen" });
    return ch;
  };
  return { order, agent, owner: { secret: order.ownerSecret, pubkey: order.ownerPubkey }, start };
}
export const cleanUp = () => rmSync(dir, { recursive: true, force: true });
