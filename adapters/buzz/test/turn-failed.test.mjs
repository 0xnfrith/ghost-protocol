// A turn that Claude's service ends with an error (hooks/hooks.json, StopFailure): the person who wrote hears of it on Buzz, or
// their message comes to the agent again. The real channel hands the message in; the real hooks run the way the instance's own
// claude runs them (a stand-in claude, as in load-proof.test.mjs), against the fake relay.
//
// What the customer sees when this is wrong: they write to their agent, the dots start and stop, and nothing comes: no answer and
// no reason, then or later. They cannot tell a weekly limit, which only waiting or a larger plan ends, from an agent that is broken.
//
// The promise: docs/quick-start.md, "the agent answers once the limit resets"; and hooks/reply-guard, "a message from the operator
// gets its answer on the relay, where the operator is. A reply in the terminal alone does not reach them."
//
// The sequence: the channel hands the message in and records it as delivered in the same step (src/relay.mjs, enqueue), so no
// catch-up brings it again. Claude Code ends the turn with StopFailure, not Stop, so the reply guard does not run. The two hooks
// that do run, turn-state and work-ledger, each write a local file. The inputs below are what Claude Code 2.1.354 (install/pins.env)
// gave a StopFailure hook when a stand-in service answered so. After neither does it try again by itself (it does after a five-hour
// limit, so that one is not here): a weekly limit leaves a question on the terminal's screen, which nobody sees.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { dirname, join } from "node:path";
import { after, before, test } from "node:test";
import { serveConnection } from "../src/sign-server.mjs";
import { keySigner } from "../src/signer.mjs";
import { message, startFakeRelay } from "./fake-relay.mjs";
import { ADAPTER, closeAll, identity, LAUNCH, startChannel, tempDir, waitFor } from "./helpers.mjs";

const REPO = join(ADAPTER, "..", "..");
const SESSION = "0b1c2d3e-4f50-4612-8a7b-9c0d1e2f3a4b";
const PROMPT = "7a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d";
const LONG = { timeout: 60_000 };

let relay;
before(async () => {
  relay = await startFakeRelay();
});
after(async () => {
  await closeAll();
  await relay.close();
});

function run(argv, env, input) {
  return new Promise((resolve) => {
    const child = spawn(argv[0], argv.slice(1), { env: { PATH: `${dirname(process.execPath)}:${process.env.PATH}`, LANG: "C", ...env }, stdio: ["pipe", "ignore", "pipe"] });
    let stderr = "";
    child.stderr.on("data", (d) => (stderr += d));
    child.on("close", (status) => resolve({ status, stderr }));
    child.stdin.end(input);
  });
}

/** An agent whose channel has just handed its session the owner's message, in a turn that has begun. */
async function agentWithAMessage() {
  const agent = identity();
  const owner = identity();
  const chan = randomUUID();
  const root = tempDir("turn-failed");
  const state = join(root, ".local", "state", "ghost-protocol", "instance");
  mkdirSync(state, { recursive: true });
  writeFileSync(join(state, "session-id"), `${SESSION}\n`);
  // The stand-in for the instance's claude: it writes its pid where start writes the pane's, and runs its arguments as a child.
  const claude = join(root, "claude");
  writeFileSync(claude, '#!/bin/bash\nprintf \'%s\\n\' "$$" >"$PANE_FILE"\n"$@"\nexit $?\n');
  chmodSync(claude, 0o755);

  const env = { BUZZ_CHANNELS: chan, BUZZ_WATCH_PUBKEY: agent.pubkey, BUZZ_STATE_DIR: join(root, "buzz"), BUZZ_LOG_FILE: join(root, "channel.log") };
  const log = () => readFileSync(env.BUZZ_LOG_FILE, "utf8");
  const ch = await startChannel({ relayUrl: relay.url, key: agent, env });
  await waitFor(() => log().includes("caught up"), { ...LONG, what: "the channel to listen" });
  const asked = message(owner.secret, { channel: chan, mention: agent.pubkey, content: "what time is the meeting?" });
  relay.publish(asked);
  await waitFor(() => ch.received.length === 1 && log().includes(`delivered ${asked.id}`), { ...LONG, what: "the message to be handed in" });

  // The turn, as Claude Code writes it to the transcript.
  const transcript = join(root, `${SESSION}.jsonl`);
  const { content, meta } = ch.received[0];
  const attrs = Object.entries(meta).map(([k, v]) => ` ${k}="${v}"`).join("");
  const line = { type: "user", isMeta: true, promptId: PROMPT, sessionId: SESSION, origin: { kind: "channel", server: "plugin:ghost-protocol:buzz-channel" } };
  line.message = { role: "user", content: `<channel source="plugin:ghost-protocol:buzz-channel"${attrs}>\n${content}\n</channel>` };
  writeFileSync(transcript, `${JSON.stringify(line)}\n`);

  /** Runs every command that hooks.json lists for `event`, as Claude Code does. */
  const hooks = async (event, more = {}) => {
    const input = JSON.stringify({ session_id: SESSION, transcript_path: transcript, cwd: root, prompt_id: PROMPT, hook_event_name: event, ...more });
    const { hooks: listed } = JSON.parse(readFileSync(join(REPO, "hooks", "hooks.json"), "utf8"));
    for (const { command } of listed[event].flatMap((g) => g.hooks)) {
      const r = await run([claude, "sh", "-c", command], {
        HOME: root,
        PANE_FILE: join(state, "pane-pid"),
        GP_INSTANCE_NAME: "instance",
        CLAUDE_PLUGIN_ROOT: REPO,
        CLAUDE_PLUGIN_DATA: join(root, "plugin-data"),
        CLAUDE_PLUGIN_OPTION_BUZZ_RELAY_URL: relay.url,
        CLAUDE_PLUGIN_OPTION_BUZZ_KEY_COMMAND: `printf %s ${agent.hex}`,
        CLAUDE_PLUGIN_OPTION_BUZZ_TRUSTED_PUBKEYS: owner.pubkey,
      }, input);
      assert.equal(r.status, 0, `${command}: ${r.stderr}`);
    }
  };
  return {
    asked,
    hooks,
    turn: () => readFileSync(join(state, "turn"), "utf8").trim(),
    /** The agent's own send, as a tool of its session makes it. */
    say: (text) => run([process.execPath, LAUNCH, "send", "--channel", chan, "--reply", asked.id], { HOME: root, BUZZ_RELAY_URL: relay.url, BUZZ_KEY_COMMAND: `printf %s ${agent.hex}` }, text),
    /** What the agent has posted in the room where it was asked. */
    posted: () => relay.stored().filter((e) => e.kind === 9 && e.pubkey === agent.pubkey && e.tags.some((t) => t[0] === "h" && t[1] === chan)),
    /** Whether the message is handed in again, now or when the channel next starts. */
    async handedInAgain() {
      await ch.close();
      const catchUps = () => log().split("caught up").length;
      const before = catchUps();
      const next = await startChannel({ relayUrl: relay.url, key: agent, env });
      await waitFor(() => catchUps() > before && log().includes(`skipped ${asked.id}: already delivered`) || next.received.length > 0, { ...LONG, what: "the next start to catch up" });
      const again = [...ch.received.slice(1), ...next.received];
      await next.close();
      return again.some((n) => n.meta.event_id === asked.id);
    },
  };
}

test("a turn that ends with an answer: it is in the room where the agent was asked", async () => {
  const agent = await agentWithAMessage();
  await agent.hooks("UserPromptSubmit");
  assert.equal(agent.turn(), `busy ${PROMPT}`);
  assert.deepEqual(await agent.say("At ten."), { status: 0, stderr: "" });
  assert.deepEqual(agent.posted().map((e) => e.content), ["At ten."]);
});

for (const [what, input] of [
  ["Claude's weekly limit", { error: "rate_limit", last_assistant_message: "You've hit your weekly limit · resets Dec 26 at 10:54pm (UTC)" }],
  ["an overloaded service, after Claude Code's own retries", { error: "server_error", last_assistant_message: "API Error: 529 Overloaded. This is a server-side issue, usually temporary — try again in a moment." }],
]) {
  test(`a turn ended by ${what}: whoever asked is told, or the message comes again`, async () => {
    const agent = await agentWithAMessage();
    await agent.hooks("UserPromptSubmit");
    await agent.hooks("StopFailure", input);
    assert.equal(agent.turn(), `idle ${PROMPT}`, "the hooks ran as the instance's own, and the turn is over");

    const told = agent.posted().length > 0;
    const again = await agent.handedInAgain();
    assert.ok(told || again, `the owner asked "${agent.asked.content}", ${what} ended the turn, and nothing follows: no word on Buzz, and the message is never handed in again`);
  });
}

// Whom the hook tells, and what: transcripts written here, in the shapes above, and the real hook against the fake relay.
const WEEKLY = { error: "rate_limit", last_assistant_message: "You've hit your weekly limit · resets Dec 26 at 10:54pm (UTC)" };
const FIVE_HOURS = { error: "rate_limit", last_assistant_message: "You've hit your session limit · resets 3pm (Europe/Rome)" };
const SERVER = { error: "server_error", error_details: "529 zebra-details", last_assistant_message: "API Error: 529 zebra-overloaded at https://service.example" };
const id = () => identity().pubkey; // any 64 hex characters

/** An agent with a transcript of the test's own. */
function agentWithATranscript({ relayUrl = relay.url } = {}) {
  const key = identity();
  const chan = randomUUID();
  const root = tempDir("turn-failed-who");
  const state = join(root, ".local", "state", "ghost-protocol", "instance");
  mkdirSync(state, { recursive: true });
  writeFileSync(join(state, "session-id"), `${SESSION}\n`);
  const claude = join(root, "claude");
  writeFileSync(claude, '#!/bin/bash\nif [ -n "${PANE_FILE:-}" ]; then printf \'%s\\n\' "$$" >"$PANE_FILE"; fi\nunset PANE_FILE\n"$@"\nexit $?\n');
  chmodSync(claude, 0o755);
  const transcript = join(root, `${SESSION}.jsonl`);
  const rows = [];
  const add = (row) => (rows.push(row), writeFileSync(transcript, rows.map((r) => `${JSON.stringify(r)}\n`).join("")));
  const env = {
    HOME: root,
    PANE_FILE: join(state, "pane-pid"),
    GP_INSTANCE_NAME: "instance",
    CLAUDE_PLUGIN_DATA: join(root, "plugin-data"),
    CLAUDE_PLUGIN_OPTION_BUZZ_RELAY_URL: relayUrl,
    CLAUDE_PLUGIN_OPTION_BUZZ_KEY_COMMAND: `printf %s ${key.hex}`,
  };
  const said = () => relay.stored().filter((e) => e.kind === 9 && e.pubkey === key.pubkey);
  const tag = (e, name) => e.tags.find((t) => t[0] === name)?.[1];
  return {
    add,
    key,
    state,
    /** A message handed in; `mid`: while the turn runs. Returns its id. */
    asks(author, { thread, attrs = "", mid = false, text: said = "zebra-question" } = {}) {
      const event = id();
      const text = `<channel source="plugin:ghost-protocol:buzz-channel" channel_id="${chan}" event_id="${event}" author="${author}" sent_at="2026-11-03T01:00:00Z"${thread ? ` thread_id="${thread}"` : ""}${attrs}>\n${said}\n</channel>`;
      const origin = { kind: "channel", server: "plugin:ghost-protocol:buzz-channel" };
      add(mid ? { type: "attachment", attachment: { type: "queued_command", commandMode: "prompt", origin, prompt: text } } : { type: "user", isMeta: true, promptId: randomUUID(), origin, message: { role: "user", content: text } });
      return event;
    },
    /** The agent's reply in a thread, as its Buzz tool shows in the transcript. */
    replies(event, author) {
      const call = randomUUID();
      add({ type: "assistant", message: { role: "assistant", content: [{ type: "tool_use", id: call, name: "mcp__plugin_ghost-protocol_buzz__send", input: { channel: chan, reply: event, mentions: [author], text: "zebra-answer" } }] } });
      add({ type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: call, content: "sent" }] } });
    },
    /** The error that ends the turn, and the hook. Returns what it posted: the thread, who is mentioned, the words. */
    async fails(input, { by = [claude], extra = {}, env: more = {} } = {}) {
      add({ type: "assistant", isApiErrorMessage: true, message: { role: "assistant", content: [{ type: "text", text: input.last_assistant_message }] } });
      const before = new Set(said().map((e) => e.id));
      const r = await run([...by, join(REPO, "hooks", "turn-failed")], { ...env, ...more }, JSON.stringify({ session_id: SESSION, transcript_path: transcript, cwd: root, prompt_id: PROMPT, hook_event_name: "StopFailure", ...input, ...extra }));
      assert.deepEqual(r, { status: 0, stderr: "" }, "it never harms the session");
      return said().filter((e) => !before.has(e.id)).map((e) => ({ thread: tag(e, "e"), to: tag(e, "p"), text: e.content }));
    },
    claude,
    /** An hour goes by for everyone who was told. */
    anHour() {
      const file = join(state, "turn-failed.json");
      const d = JSON.parse(readFileSync(file, "utf8"));
      for (const k of Object.keys(d.told)) d.told[k] -= 3601;
      writeFileSync(file, JSON.stringify(d));
    },
    log: () => readFileSync(join(env.CLAUDE_PLUGIN_DATA, "hooks", "turn-failed.log"), "utf8"),
  };
}
const heard = (told) => told.map((t) => [t.thread, t.to]).sort();

test("only the messages of the failed turn that have no answer: not the answered one, and not one of an earlier failed turn", async () => {
  const a = agentWithATranscript();
  const [owner, other] = [id(), id()];
  const first = a.asks(owner);
  assert.deepEqual(heard(await a.fails(SERVER)), [[first, owner]]);
  a.anHour();
  const answered = a.asks(owner);
  a.replies(answered, owner);
  const open = a.asks(other, { mid: true });
  assert.deepEqual(heard(await a.fails(SERVER)), [[open, other]]);
  a.anHour();
  const last = a.asks(owner);
  a.replies(last, owner);
  assert.deepEqual(await a.fails(SERVER), [], "the last message has its answer: nobody is told otherwise");
});

test("a changed canvas asks for no answer, and a workflow's message is told to the person who set it up", async () => {
  const a = agentWithATranscript();
  const [relayKey, person] = [id(), id()];
  a.asks(person, { attrs: ' change="canvas"' });
  const event = a.asks(relayKey, { attrs: ` workflow_owner="${person}"` });
  assert.deepEqual(heard(await a.fails(SERVER)), [[event, person]]);
});

test("once an hour for one sender in one thread; another sender there, and another thread, hear it at once", async () => {
  const a = agentWithATranscript();
  const [owner, other] = [id(), id()];
  const root = a.asks(owner);
  assert.deepEqual(heard(await a.fails(WEEKLY)), [[root, owner]]);
  a.asks(owner, { thread: root });
  assert.deepEqual(await a.fails(WEEKLY), [], "told already, less than an hour ago");
  a.asks(owner, { thread: root });
  a.asks(other, { thread: root });
  const elsewhere = a.asks(owner);
  assert.deepEqual(heard(await a.fails(WEEKLY)), [[root, other], [elsewhere, owner]].sort());
  a.anHour();
  a.asks(owner, { thread: root });
  assert.deepEqual(heard(await a.fails(WEEKLY)), [[root, owner]]);
});

test("the words are true and plain, with nothing of the error's own text", async () => {
  const a = agentWithATranscript();
  const say = async (input) => (a.asks(id()), (await a.fails(input))[0].text);
  assert.equal(await say(WEEKLY), "I could not answer this: I reached Claude's weekly usage limit. I will not come back to it by myself, so please write again once the limit resets: Dec 26 at 10:54pm (UTC).");
  assert.equal(await say(FIVE_HOURS), "I reached Claude's five-hour usage limit before I could answer this. I will go on with it by myself once the limit resets: 3pm (Europe/Rome).");
  assert.equal(await say(SERVER), "I could not answer this: Claude's service had an error. I will not come back to it by myself, so please write again in a while.");
  assert.match(await say({ error: "rate_limit", last_assistant_message: "zebra · resets soon at https://zebra.example" }), /^I could not answer this: I reached a usage limit at Claude\. .* once the limit resets\.$/);
  assert.match(await say({ error: "authentication_failed", last_assistant_message: "zebra" }), /does not accept my account.* once my owner has looked at it\.$/);
  assert.doesNotMatch(a.log(), /zebra/, "nor is any text in the log");
});

test("what only the owner can put right is asked of the owner in their own message, and of nobody else", async () => {
  const a = agentWithATranscript();
  const [owner, other] = [id(), id()];
  const env = { CLAUDE_PLUGIN_OPTION_BUZZ_TRUSTED_PUBKEYS: owner };
  const say = async (error) => {
    a.asks(owner);
    a.asks(other);
    return Object.fromEntries((await a.fails({ error, last_assistant_message: "zebra" }, { env })).map((t) => [t.to, t.text]));
  };
  const signIn = await say("authentication_failed");
  assert.match(signIn[owner], /does not accept my account.* please write again once you have signed me in to Claude again\.$/);
  assert.match(signIn[other], /once my owner has looked at it\.$/);
  const billing = await say("billing_error");
  assert.match(billing[owner], /please write again once you have looked at it\.$/);
  assert.match(billing[other], /once my owner has looked at it\.$/);
});

test("a promise to go on by itself is taken back when the agent then fails for good, within the hour too", async () => {
  const a = agentWithATranscript();
  const owner = id();
  const event = a.asks(owner);
  assert.match((await a.fails(FIVE_HOURS))[0].text, /go on with it by myself/);
  const goesOn = () => a.add({ type: "user", promptId: randomUUID(), message: { role: "user", content: "Continue." } });
  goesOn(); // a turn of its own, that no new message is in
  const told = await a.fails(WEEKLY);
  assert.deepEqual(heard(told), [[event, owner]]);
  assert.match(told[0].text, /please write again/);
  a.anHour();
  goesOn();
  assert.deepEqual(await a.fails(WEEKLY), [], "and that is said once");
});

test("a send that fails is not counted as told, and a key service with no socket for it is said in the log", async () => {
  const a = agentWithATranscript();
  const owner = id();
  const root = a.asks(owner);
  assert.deepEqual(await a.fails(WEEKLY, { env: { CLAUDE_PLUGIN_OPTION_BUZZ_RELAY_URL: "ws://127.0.0.1:9" } }), []);
  assert.match(a.log(), /decision=not-told .*why=send-failed/);
  a.asks(owner, { thread: root });
  assert.deepEqual(heard(await a.fails(WEEKLY)), [[root, owner]]);
  a.asks(id());
  assert.deepEqual(await a.fails(WEEKLY, { env: { CLAUDE_PLUGIN_OPTION_BUZZ_KEY_COMMAND: "", CLAUDE_PLUGIN_OPTION_BUZZ_KEY_SOCKET: a.state } }), []);
  assert.match(a.log().trim().split("\n").at(-1), /decision=not-told .*why=send-failed/);
});

test("another agent is answered by a send for agents, the operator is not; and a reaction that only says seen answers nobody", async () => {
  const a = agentWithATranscript();
  const [owner, agent2, third] = [id(), id(), id()];
  const env = { CLAUDE_PLUGIN_OPTION_BUZZ_TRUSTED_PUBKEYS: owner };
  const tool = (name, input) => {
    const call = randomUUID();
    a.add({ type: "assistant", message: { role: "assistant", content: [{ type: "tool_use", id: call, name: `mcp__plugin_ghost-protocol_buzz__${name}`, input }] } });
    a.add({ type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: call, content: "sent" }] } });
  };
  const [fromAgent, fromOwner, seen, thumbs] = [a.asks(agent2), a.asks(owner), a.asks(third), a.asks(id())];
  tool("send", { reply: fromAgent, mentions: [agent2], audience: "agents", text: "42" });
  tool("send", { reply: fromOwner, mentions: [owner], audience: "agents", text: "working" });
  tool("react", { id: seen, emoji: "\u{1F440}" });
  tool("react", { id: thumbs, emoji: "\u{1F44D}" });
  assert.deepEqual(heard(await a.fails(WEEKLY, { env })), [[fromOwner, owner], [seen, third]].sort());
});

test("a turn that a crash cut off, given again by start, and then failed: its sender is told", async () => {
  const a = agentWithATranscript();
  const [before, owner, other] = [id(), id(), id()];
  a.asks(before);
  await a.fails(SERVER);
  a.anHour();
  const event = a.asks(owner);
  const words = (text) => a.add({ type: "assistant", message: { role: "assistant", content: [{ type: "text", text }] } });
  words("Working on it.");
  const start = readFileSync(join(REPO, "install", "service", "start"), "utf8");
  const prompt = /"(Your last turn was cut off: [^"]+)"/.exec(start)[1]; // start's own words
  a.add({ type: "user", promptId: randomUUID(), message: { role: "user", content: `A note for you.\n\n${prompt}` } });
  assert.deepEqual(heard(await a.fails(WEEKLY)), [[event, owner]], "and not the one of the turn before");
  a.anHour();
  // The same words in someone's message are only a message.
  const quoted = a.asks(other, { text: prompt });
  assert.deepEqual(heard(await a.fails(WEEKLY)), [[quoted, other]]);
});

test("in a direct message and in a Solo chat too, once an hour", async () => {
  for (const attrs of [' dm="true"', ' solo="true"']) {
    const a = agentWithATranscript();
    const owner = id();
    a.asks(owner, { attrs });
    assert.equal((await a.fails(WEEKLY)).length, 1);
    a.asks(owner, { attrs });
    assert.equal((await a.fails(WEEKLY)).length, 0, attrs);
  }
});

test("start is left a note while the agent waits for a limit, and whoever could not be told is told at the next failure", async () => {
  const a = agentWithATranscript();
  const [owner, other] = [id(), id()];
  const note = join(a.state, "limit-wait");
  a.asks(owner);
  await a.fails(FIVE_HOURS);
  assert.ok(existsSync(note));
  const lost = a.asks(owner);
  await a.fails(SERVER, { env: { CLAUDE_PLUGIN_OPTION_BUZZ_RELAY_URL: "ws://127.0.0.1:9" } });
  assert.equal(existsSync(note), false, "it waits for nothing any more");
  const next = a.asks(other);
  const told = heard(await a.fails(SERVER));
  assert.ok(told.some(([thread]) => thread === lost) && told.some(([thread]) => thread === next), JSON.stringify(told));
});

test("an agent whose key another user holds: its key process signs the word", async () => {
  const a = agentWithATranscript();
  const signer = await keySigner(a.key.hex);
  const open = new Set();
  const server = createServer((s) => (open.add(s), serveConnection(s, signer)));
  const folder = tempDir("turn-failed-sign");
  await new Promise((done) => server.listen(join(folder, "sign.sock"), done));
  try {
    const event = a.asks(id());
    const told = await a.fails(WEEKLY, { env: { CLAUDE_PLUGIN_OPTION_BUZZ_KEY_COMMAND: "", CLAUDE_PLUGIN_OPTION_BUZZ_KEY_SOCKET: folder } });
    assert.equal(told[0]?.thread, event, a.log());
  } finally {
    server.close();
    open.forEach((s) => s.destroy());
  }
});

test("only the instance's own conversation: not a claude it started, not a subagent, not another session; and no transcript or a broken state harm nothing", async () => {
  const a = agentWithATranscript();
  a.asks(id());
  assert.deepEqual(await a.fails(WEEKLY, { by: [a.claude, a.claude] }), []);
  assert.deepEqual(await a.fails(WEEKLY, { extra: { agent_id: "a1" } }), []);
  assert.deepEqual(await a.fails(WEEKLY, { extra: { session_id: PROMPT } }), []);
  assert.deepEqual(await a.fails(WEEKLY, { extra: { transcript_path: "/nonexistent/x.jsonl" } }), []);
  writeFileSync(join(a.state, "turn-failed.json"), "[not json");
  const root = a.asks(id());
  assert.equal((await a.fails(WEEKLY))[0].thread, root);
});

// What Claude Code 2.1.356 showed when the first prompt after a start met a five-hour limit: its wait for the reset is set, and its menu is open over it.
const RULE = "\u2500".repeat(80);
const CONVERSATION = ["\u276f second question", "  \u23bf  You've hit your 5-hour limit \u00b7 resets 1:13pm (UTC)", "\u2237 Usage limit reached \u00b7 set to continue automatically at 1:13pm"];
const MENU = ["  What do you want to do?", "", "  \u276f 1. Stop and wait for limit to reset", "    2. Don\u2019t continue automatically", "    3. Upgrade your plan", "", "  enter to confirm \u00b7 esc to cancel"];
const WAITS = [RULE, "\u276f ", RULE, "  \u26a0 Usage limit reached \u00b7 limit resets 1:13pm", "    Continuing automatically at 1:13pm \u00b7 esc to cancel", "  \u23f5\u23f5 auto mode on (shift+tab to cycle)"];

/** A stand-in for tmux: it shows `screen`, notes each call, and an Escape turns the screen into `then`. */
function paneOf(a, screen, then = WAITS) {
  const dir = tempDir("turn-failed-tmux");
  const show = (lines) => writeFileSync(join(dir, "screen"), `${lines.join("\n")}\n`);
  show(screen);
  writeFileSync(join(dir, "then"), `${then.join("\n")}\n`);
  writeFileSync(join(dir, "calls"), "");
  writeFileSync(join(a.state, "pane-id"), "%7\n");
  writeFileSync(join(dir, "tmux"), `#!/bin/bash\ncd '${dir}' || exit 1\n[ ! -e gone ] || exit 1\necho "$*" >>calls\ncase "$3" in capture-pane) cat screen ;; send-keys) cp then screen ;; esac\n`);
  chmodSync(join(dir, "tmux"), 0o755);
  const calls = () => readFileSync(join(dir, "calls"), "utf8").trim().split("\n").filter(Boolean);
  return {
    env: { PATH: `${dir}:${dirname(process.execPath)}:${process.env.PATH}` },
    show,
    keys: () => calls().filter((c) => c.includes("send-keys")),
    looks: (n) => waitFor(() => calls().filter((c) => c.includes("capture-pane")).length >= n, { ...LONG, what: `${n} looks at the pane` }),
    end: () => writeFileSync(join(dir, "gone"), ""), // the helper stops at a pane that is not there
  };
}

test("Claude Code's limit menu is closed with one Escape, also when it opens only after the hook has ended; the wait it covered is left alone", async () => {
  const a = agentWithATranscript();
  const pane = paneOf(a, [...CONVERSATION, ...WAITS]);
  a.asks(id());
  await a.fails(FIVE_HOURS, { env: pane.env });
  await pane.looks(1);
  assert.deepEqual(pane.keys(), [], "with no menu an Escape would end the wait");
  pane.show([...CONVERSATION, "\u276f /rate-limit-options", RULE, ...MENU, `${RULE} agent \u2500`]);
  await waitFor(() => pane.keys().length > 0, { ...LONG, what: "the menu to be closed" });
  await pane.looks(4);
  pane.end();
  assert.deepEqual(pane.keys(), ["-L instance send-keys -t %7 Escape"]);
  assert.match(a.log(), /decision=menu-closed/);
});

test("no key for words that only look like the menu, for another dialog, or after another error", async () => {
  const a = agentWithATranscript();
  for (const [error, screen] of [
    [WEEKLY, [...CONVERSATION, ...MENU, ...WAITS]], // someone's message quotes it
    [WEEKLY, ["  Do you trust the files in this folder?", "  \u276f 1. Yes", "    2. No", "  enter to confirm \u00b7 esc to cancel"]],
  ]) {
    const pane = paneOf(a, screen);
    a.asks(id());
    await a.fails(error, { env: pane.env });
    await pane.looks(3);
    pane.end();
    assert.deepEqual(pane.keys(), []);
  }
  const pane = paneOf(a, MENU);
  a.asks(id());
  await a.fails(SERVER, { env: pane.env });
  await new Promise((r) => setTimeout(r, 1500));
  pane.end();
  assert.deepEqual(pane.keys(), [], "no limit, so not the hook's menu");
});
