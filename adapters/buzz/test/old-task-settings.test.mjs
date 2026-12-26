// The task tools and task roots are gone from the channel: it lists none of the
// four tools, delivers as before, and the settings an earlier release had never
// stop it, whatever they hold. End to end: the real launcher and channel server
// as a child process, over MCP stdio, against the fake relay.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { message, startFakeRelay } from "./fake-relay.mjs";
import { closeAll, identity, startChannel, tempDir, waitFor } from "./helpers.mjs";

const GONE = ["task", "task_list", "task_open", "task_update"];
const OLD = {
  BUZZ_TASK_ROOTS: "on",
  BUZZ_TASK_OPEN_EMOJI: "open-loop",
  BUZZ_TASK_OPEN_EMOJI_URL: "https://media.example.com/open-loop.gif",
  BUZZ_TASK_DONE_EMOJI: "done-loop",
  BUZZ_TASK_DONE_EMOJI_URL: "https://media.example.com/done-loop.gif",
  BUZZ_TASK_EMERGENCY_EMOJI: "🚨",
  BUZZ_TASK_EMERGENCY_EMOJI_URL: "",
  BUZZ_TASK_CHANNEL: "d3d3d3d3-0000-4000-8000-000000000001",
  BUZZ_TASK_ASSIGNEE_LABEL: "Owner",
};
const agent = identity();
const operator = identity();
let relay;
before(async () => {
  relay = await startFakeRelay();
});
after(async () => {
  await closeAll();
  await relay.close();
});

async function open(extra = {}) {
  const dir = tempDir("old-task-settings");
  const chan = randomUUID();
  const log = join(dir, "channel.log");
  const reqs = relay.stats.reqs.length;
  const ch = await startChannel({
    relayUrl: relay.url,
    key: agent,
    env: { BUZZ_CHANNELS: chan, BUZZ_STATE_DIR: join(dir, "state"), BUZZ_LOG_FILE: log, ...extra },
  });
  await waitFor(() => relay.stats.reqs.slice(reqs).some((r) => r.subId.startsWith("buzz-channel-sub-")), { what: "the subscription" });
  return { ch, chan, log: () => readFileSync(log, "utf8") };
}

/** It answers tools/list with none of the four, refuses a call of one, and delivers a message. */
async function works({ ch, chan }, listed) {
  assert.deepEqual((await ch.client.listTools()).tools.map((t) => t.name).filter((n) => !/_reminders?$/.test(n)), listed);
  for (const name of GONE) {
    const r = await ch.client.callTool({ name, arguments: { channel: chan, id: "ab".repeat(32), state: "open", title: "x", detail: "y" } });
    assert.equal(r.isError, true, name);
  }
  const m = message(operator.secret, { channel: chan, mention: agent.pubkey, content: "merge the two fixes" });
  relay.publish(m);
  await waitFor(() => ch.received.length === 1, { what: "the message" });
  assert.equal(ch.received[0].meta.event_id, m.id);
  assert.ok(!relay.stored().some((e) => e.pubkey === agent.pubkey && e.tags.some((t) => t[1] === m.id)), "the channel put nothing on the message");
}

test("with nothing else on, the channel lists no tool but the reminders', says nothing of tasks, and still delivers", async () => {
  const a = await open();
  await works(a, []);
  const instructions = a.ch.client.getInstructions();
  assert.match(instructions, /That holds in a direct message \(dm="true"\) too: answer in its thread, never at the top level of the DM\./);
  assert.ok(
    instructions.includes("To attach a file, pass its own path in send (files, or path); if that ever fails, run gp-attach <file> and send the path it prints."),
    "one line on attaching a file, with gp-attach as the fallback",
  );
  assert.equal(instructions.split("gp-attach").length, 2, "gp-attach is named once");
  assert.doesNotMatch(instructions, /task root|task_|undefined/i);
  assert.doesNotMatch(a.log(), /BUZZ_TASK_/);
  await a.ch.close();
});

test("with the other features on, their tools are listed and none of the four", async () => {
  const a = await open({ BUZZ_STATUS: "on", GP_INSTANCE_NAME: "t-agent", BUZZ_ALLOWED_PUBKEYS: operator.pubkey });
  const names = (await a.ch.client.listTools()).tools.map((t) => t.name).filter((n) => !/_reminders?$/.test(n));
  assert.ok(names.includes("status") && names.includes("agent_status"), names.join());
  await works(a, names.filter((n) => !GONE.includes(n)));
  await a.ch.close();
});

test("every old setting, good or bad, is ignored: the channel starts and delivers, and one log line names them", async () => {
  for (const env of [OLD, Object.fromEntries(Object.keys(OLD).map((k) => [k, "a bad\tvalue-canary"]))]) {
    const a = await open(env);
    await works(a, []);
    const lines = a.log().split("\n").filter((l) => /BUZZ_TASK_/.test(l));
    assert.equal(lines.length, 1, a.log());
    for (const [k, v] of Object.entries(env)) assert.equal(lines[0].includes(k), v !== "", k);
    assert.match(lines[0], /ignored/);
    assert.ok(!a.log().includes("value-canary"), "a value is never logged");
    await a.ch.close();
  }
});
