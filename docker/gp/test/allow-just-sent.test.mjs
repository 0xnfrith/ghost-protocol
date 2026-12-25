// A tool the owner has just allowed, used at once: the real `gp guard watch` at its own pace, over a relay on 127.0.0.1, and the real hosted-guard hook as Claude Code runs it before the agent's `delete`.
//
// What the customer sees when this is wrong: their agent asks for `/allow delete`, and they send it. The agent tries again and says that it still is not allowed, please send `/allow delete`; and in the same thread their
// machine says "You've allowed me to use: `delete`". Nothing is deleted until they ask once more.
//
// The promise: the hook refuses these tools "unless the owner allowed them", and the owner allows them "by sending the agent `/allow <tool>`" (docs/hosted.md:158).
//
// The sequence: the channel gives the owner's message to the agent the moment it comes, but the watch that keeps it for the hook looks every four seconds only (docker/gp/guard.mjs:17, :55-74). A call before that look finds
// nothing kept (adapters/buzz/hooks/hosted-guard.mjs:63), and the refusal says that the owner has not allowed it, and "Don't retry" (adapters/buzz/src/owner-guard.mjs:80-81).
// Made-up values only.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { text } from "node:stream/consumers";

const data = mkdtempSync(join(tmpdir(), "gp-allow-just-sent-"));
process.env.GP_DATA = data;
const { L } = await import("../layout.mjs");
const { keySigner } = await import("../signer.mjs");
const { guard } = await import("../guard.mjs");
const { adapter, GP_ROOT } = await import("../paths.mjs");
const { message, startFakeRelay } = await import(adapter("test/fake-relay.mjs"));
const { identity, waitFor } = await import(adapter("test/helpers.mjs"));
test.after(() => rmSync(data, { recursive: true, force: true }));

test("the agent may use a tool its owner has just allowed: at once, or at the one more try the refusal asks for", async (t) => {
  const relay = await startFakeRelay();
  const [agent, owner, dm] = [identity(), identity(), randomUUID()];
  // The hook, with what the entrypoint gives a hosted agent's claude (docker/entrypoint.sh): the reason it refuses `delete` with, or "" when it lets it pass.
  const refusalOfDelete = async () => {
    const hook = spawn(join(GP_ROOT, "adapters/buzz/hooks/hosted-guard"), [], { env: { PATH: process.env.PATH, HOME: data, CLAUDE_PLUGIN_DATA: join(data, "plugin"), GP_GUARD_FILE: L.guard, GP_GUARD_OWNER: owner.pubkey } });
    hook.stdin.end(JSON.stringify({ session_id: "s1", hook_event_name: "PreToolUse", tool_name: "mcp__plugin_ghost-protocol_buzz__delete", tool_input: { channel: dm, event: "1".repeat(64) } }));
    const out = await text(hook.stdout);
    return out === "" ? "" : JSON.parse(out).hookSpecificOutput.permissionDecisionReason;
  };
  // The watch, at its own pace; `over` ends it.
  let end;
  const over = new Promise((_resolve, reject) => (end = () => reject(new Error("over"))));
  let looks = 0;
  const sleep = (ms) => (looks++, Promise.race([new Promise((r) => setTimeout(r, ms).unref()), over]));
  const settings = async () => ({ owner: owner.pubkey, relay: relay.url, signer: await keySigner(agent.secret), agent: agent.pubkey, authTag: null });
  const watching = guard(["watch"], { header() {} }, { settings, openDm: async () => dm, timing: { sleep } }).catch((e) => e);
  t.after(async () => {
    end();
    await watching;
    await relay.close();
  });

  await waitFor(() => looks === 1, { timeout: 30_000, what: "the watch's first look" });
  assert.match(await refusalOfDelete(), /your owner has not allowed it/, "nothing is allowed yet");

  // The owner allows it, just after a look of the watch, and the agent tries again.
  await waitFor(() => looks === 2, { timeout: 30_000, what: "the watch's second look" });
  const allow = message(owner.secret, { channel: dm, content: "/allow delete" });
  relay.publish(allow);
  const refused = await refusalOfDelete();

  const answer = await waitFor(() => relay.stats.events.find((e) => e.pubkey === agent.pubkey && e.tags.some((g) => g[0] === "e" && g[1] === allow.id)), { timeout: 30_000, what: "the watch's answer to the owner" });
  assert.match(answer.content, /^You've allowed me to use: `delete`\./);
  assert.equal(await refusalOfDelete(), "", "a few seconds later it passes");
  // Refused before the watch's look, the agent is told to try once more, and it then passes.
  assert.match(refused, /^$|If your owner sent you `\/allow` for it a moment ago, wait ten seconds and try once more/, `the owner had sent "/allow delete", and the agent was told: "${refused}" Then their machine wrote in the same thread: "${answer.content.split(". ")[0]}."`);
});
