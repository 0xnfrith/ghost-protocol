#!/usr/bin/env node
// gp: GHOST Protocol's commands in the image, for the Buzz plugin, the evals
// and people. The output follows interface 1 (out.mjs).
//
//   gp attest <agent-pubkey> ...   the owner's NIP-OA tag for an agent key (attest.mjs)
//   gp status [--json]             the agent's state (status.mjs)
//   gp init --name --relay --owner set up the agent in its volume; gp slug <name> (init.mjs)
//   gp auth-tag set|show           the owner's tag, on stdin (authtag.mjs)
//   gp claude status|login|token   the Claude sign-in; gp claude model, its model and effort (claude.mjs)
//   gp update request|rollback|... updates and the way back (update.mjs)
//   gp updater --target <container> the update helper, in a container of its own (updater.mjs)
//   gp profile publish [--retry]   the agent's own Buzz profile, its name (profile.mjs)
//   gp folders [--json]            the owner's folders the agent has, and where (folders.mjs)
//   gp name show|set               the agent's name, kept as it was given and changed only on its owner's own message (name.mjs)
//   gp allow list|add|remove       the senders besides the owner, in a file the adapter reads again (allow.mjs)
//   gp hosted start|sync|pulse|report  an agent made by an order service: its boot, config, skills pack, busy or idle and status (hosted.mjs)
//   gp stop watch|now|restart      the owner's `!cancel` or `/stop` from Buzz ends the turn under way and its jobs, and the owner's `!restart` or `/restart` restarts the session (stop.mjs)
//   gp guard watch|show            the owner's `/allow` from Buzz decides which Buzz tools that delete something a hosted agent may use (guard.mjs)
//   gp apps [on|off]              whether the agent has the apps its owner connected at claude.ai; a hosted agent's owner sends `/apps on` or `/apps off` (apps.mjs)
//   gp notes take|pending|start-prompt  the notes for the agent, given as Claude Code's own additional context at each prompt (notes.mjs)
//   gp onboarding status|next|answer  what a hosted agent asks its owner first, and the answers (onboarding.mjs)
//   gp ads sign|trendtrack         the paid tools for ads through the order service, which holds the keys: a signed call's URL, and Trend Tracker's tools for claude (ads.mjs)
//   gp chrome start|mcp            the agent's one shared Chrome on the machine's desktop, and the browser tools for claude (chrome.mjs)
//   gp order call POST <path> ...  one signed call of a hosted agent to its order service: media links and reel counts (order.mjs)
//   gp brand status|name|create|wait|look|join|media|posted|sync|watch  the brand's Buzz git repository: made or joined with the owner's yes, and saved by itself (brand.mjs)
//   gp owner show|set|unset|add|remove|repair   what the owner decided about their agent: the decisions they keep, how they read, id patterns (owner.mjs)
//   gp managed show|install        the managed baseline drop-in of a box with a root helper: what is installed, and the helper's check and install of the agent's candidate (managed.mjs)
//   gp backup status|list|run|pack|unpack  the agent packed for a backup, encrypted on the machine to the order service's backup recipient, one backup end to end (backuprun.mjs), and a backup unpacked into a new folder (backup.mjs)
//   gp has-agent                   whether an agent was made in this volume, as its signer says (signer.mjs): exit 0 or 1
//   gp key put-back                the owner's, as root (the wrapper, docker/gp/gp): the key at its old place, for a way back by hand to a version from before it was hidden
//   gp bridge                      the Desktop bridge's container end, for an agent whose key Buzz Desktop holds: JSON lines on stdin and stdout (bridge.mjs)
import { GpError, makeOut } from "./out.mjs";
import { shared } from "./paths.mjs";

const { isProgram } = await import(shared("is-program.mjs"));

const COMMANDS = {
  attest: async (argv, out) => (await import("./attest.mjs")).attest(argv, out),
  status: async (argv, out) => (await import("./status.mjs")).status(argv, out),
  init: async (argv, out) => (await import("./init.mjs")).init(argv, out),
  slug: async (argv, out) => (await import("./init.mjs")).slug(argv, out),
  "auth-tag": async (argv, out) => (await import("./authtag.mjs")).authTag(argv, out),
  claude: async (argv, out) => (await import("./claude.mjs")).claude(argv, out),
  update: async (argv, out) => (await import("./update.mjs")).update(argv, out),
  updater: async (argv, out) => (await import("./updater.mjs")).updater(argv, out),
  profile: async (argv, out) => (await import("./profile.mjs")).profile(argv, out),
  folders: async (argv, out) => (await import("./folders.mjs")).folders(argv, out),
  name: async (argv, out) => (await import("./name.mjs")).name(argv, out),
  allow: async (argv, out) => (await import("./allow.mjs")).allow(argv, out),
  hosted: async (argv, out) => (await import("./hosted.mjs")).hosted(argv, out),
  ads: async (argv, out) => (await import("./ads.mjs")).ads(argv, out),
  chrome: async (argv, out) => (await import("./chrome.mjs")).chrome(argv, out),
  order: async (argv, out) => (await import("./order.mjs")).order(argv, out),
  brand: async (argv, out) => (await import("./brand.mjs")).brand(argv, out),
  stop: async (argv, out) => (await import("./stop.mjs")).stop(argv, out),
  guard: async (argv, out) => (await import("./guard.mjs")).guard(argv, out),
  apps: async (argv, out) => (await import("./apps.mjs")).apps(argv, out),
  onboarding: async (argv, out) => (await import("./onboarding.mjs")).onboarding(argv, out),
  notes: async (argv, out) => (await import("./notes.mjs")).notes(argv, out),
  managed: async (argv, out) => (await import("./managed.mjs")).managed(argv, out),
  owner: async (argv, out) => (await import("./owner.mjs")).owner(argv, out),
  bridge: async (argv, out) => (await import("./bridge.mjs")).bridge(argv, out),
  "has-agent": async (argv, out) => (await import("./signer.mjs")).hasAgentCommand(out),
  key: async () => {
    throw new GpError("owner-only", "gp key put-back is the owner's, where a keeper holds the key: docker exec gp-<name> gp key put-back");
  },
  backup: async (argv, out) => (await import("./backup.mjs")).backup(argv, out),
};

export async function main(argv, out = makeOut()) {
  const [cmd, ...rest] = argv;
  try {
    const run = COMMANDS[cmd];
    if (!run) throw new GpError("usage", `usage: gp <${Object.keys(COMMANDS).join("|")}> ...`, 2);
    return await run(rest, out);
  } catch (err) {
    if (err instanceof GpError) {
      out.error(err.code, err.message);
      return err.exitCode;
    }
    out.log(`gp: ${err?.stack ?? err}`);
    out.error("internal", "an unexpected error; the line before says what");
    return 1;
  }
}

if (isProgram(import.meta.url)) {
  process.exitCode = await main(process.argv.slice(2));
}
