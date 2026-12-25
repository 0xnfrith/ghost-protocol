// A message whose turn is cut off by a stop: the owner writes, the agent is at work on it, and the computer shuts down,
// Docker is quit, Claude crashes or a hosted box is stopped. Then the agent starts again.
//
// What the owner sees when this is wrong: the working dots stop, the agent is back and looks healthy, and their message is
// never answered. Nothing tells them to ask again.
//
// The promise: ".claude-plugin/plugin.json", reply_guard ("a turn in which your operator messaged the agent on Buzz cannot end
// until each message has an answer on Buzz"), and adapters/buzz/README.md:660, "Reconnect and catch-up" (a restart picks up what was missed).
//
// The sequence: the channel records a message as delivered the moment it is written to the session (src/relay.mjs:1330-1337), so
// the catch-up after a restart skips it (src/relay.mjs:1271); install/service/start resumes the conversation with no prompt and
// deletes the marker that says a turn was at work (install/service/start:911, 1702); and hooks/resume-recover speaks only of the
// background tasks of the last turn that ended (hooks/resume-recover:60-75). A resumed Claude Code waits for its next input.
//
// Here the start script, the plugin's hooks and the channel are the real ones. tmux and claude are the installer tests' own
// stand-ins (install/test/fixtures/stubs): what claude is given at its start is read from there, and each hook runs as a child of
// a process that stands for the instance's claude (hooks/lib/own-claude.sh).
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { message, startFakeRelay } from "./fake-relay.mjs";
import { ADAPTER, closeAll, identity, startChannel, tempDir, waitFor } from "./helpers.mjs";

const REPO = join(ADAPTER, "..", "..");
const STUBS = join(REPO, "install", "test", "fixtures", "stubs");
const PLUGIN = "ghost-protocol@ghost-protocol";
const WAIT = { timeout: 60_000 };
const agent = identity();
const owner = identity();
const dirs = [];
let relay;
before(async () => {
  relay = await startFakeRelay();
});
after(async () => {
  await closeAll();
  await relay.close();
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

/** A machine on which the instance "inst" is ready to start, as install/test/service.test.sh makes one. */
function machine() {
  const dir = realpathSync(tempDir("cut-turn"));
  dirs.push(dir);
  const put = (path, text, mode = 0o644) => (mkdirSync(join(path, ".."), { recursive: true }), writeFileSync(path, text, { mode }));
  const stub = (name, to) => (mkdirSync(join(to, ".."), { recursive: true }), copyFileSync(join(STUBS, name), to), chmodSync(to, 0o755));
  const home = join(dir, "home");
  const inst = join(home, "work", "inst");
  const state = join(home, ".local", "state", "ghost-protocol", "inst");
  mkdirSync(join(inst, ".git"), { recursive: true });
  mkdirSync(join(dir, "stub-state"));
  stub("tmux", join(dir, "bin", "tmux"));
  stub("claude", join(home, ".local", "bin", "claude"));
  put(join(dir, "pane", "claude"), '#!/bin/bash\nprintf "%s\\n" "$$" >"$PANE_FILE"\n"$@"\nexit $?\n', 0o755);
  put(join(home, ".claude", "plugins", "installed_plugins.json"), JSON.stringify({ version: 2, plugins: { [PLUGIN]: [{ scope: "user" }] } }, null, 1));
  put(join(home, ".claude", "settings.json"), JSON.stringify({ enabledPlugins: { [PLUGIN]: true } }));
  put(join(home, ".claude.json"), JSON.stringify({ projects: { [inst]: { hasTrustDialogAccepted: true } } }));
  put(join(home, ".cache", "ghost-protocol", "buzz", "buzz-mcp.mjs"), "built\n");
  put(join(dir, "managed.json"), JSON.stringify({ channelsEnabled: true, allowedChannelPlugins: [{ plugin: "ghost-protocol", marketplace: "ghost-protocol" }] }));
  const env = {
    HOME: home,
    PATH: `${join(dir, "bin")}:${process.env.PATH}`,
    LANG: "C",
    TMPDIR: dir,
    GP_TEST: "1",
    STUB_STATE: join(dir, "stub-state"),
    TMUX_TMPDIR: dir,
    GP_MANAGED_SETTINGS: join(dir, "managed.json"),
  };
  const session = () => readFileSync(join(state, "session-id"), "utf8").trim();
  const run = (flags, more) => spawnSync(join(REPO, "install", "service", "start"), ["--root", join(home, "work"), "--name", "inst", ...flags], { env: { ...env, ...more }, encoding: "utf8", timeout: 120_000 });

  return {
    env: { BUZZ_CHANNELS: "*", BUZZ_DM_MESSAGES: "all", BUZZ_TRUSTED_PUBKEYS: owner.pubkey, BUZZ_STATE_DIR: join(dir, "buzz"), BUZZ_LOG_FILE: join(dir, "channel.log"), XDG_STATE_HOME: join(home, ".local", "state"), GP_INSTANCE_NAME: "inst" },
    /** The start script, up to claude's launch: the arguments claude gets. Its conversation is then on disk, as Claude Code keeps it. */
    start(more = {}) {
      rmSync(join(state, "quick-exits"), { force: true }); // the stand-in claude ends at once; each start here is one after a longer run
      const r = run([], more);
      assert.match(r.stdout + r.stderr, /starting claude in tmux/, "start launches claude");
      put(join(home, ".claude", "projects", inst.replace(/[^A-Za-z0-9]/g, "-"), `${session()}.jsonl`), "{}\n");
      return readFileSync(join(env.STUB_STATE, "tmux.args"), "utf8").trim().split("\n");
    },
    dryRun: (more = {}) => run(["--dry-run"], more),
    /** A start whose tmux cannot open a session. */
    failingStart() {
      const tmux = join(dir, "bin", "tmux");
      const kept = readFileSync(tmux, "utf8");
      writeFileSync(tmux, '#!/bin/bash\nfor a in "$@"; do [ "$a" = new-session ] && exit 1; done\nexit 0\n');
      const r = run([], {});
      writeFileSync(tmux, kept);
      assert.match(r.stdout + r.stderr, /tmux new-session failed/);
    },
    /** A start prompt file with `text`. */
    put: (text) => (put(join(dir, "prompt.txt"), text), join(dir, "prompt.txt")),
    /** The plugin's hooks for `event`, run as the instance's claude runs them: what they add to the session. */
    hooks(event, input = {}) {
      const said = [];
      for (const { hooks } of JSON.parse(readFileSync(join(REPO, "hooks", "hooks.json"), "utf8")).hooks[event])
        for (const { command } of hooks) {
          const r = spawnSync(join(dir, "pane", "claude"), ["bash", "-c", command], {
            env: { ...env, GP_INSTANCE_NAME: "inst", CLAUDE_PLUGIN_ROOT: REPO, PANE_FILE: join(state, "pane-pid") },
            input: JSON.stringify({ hook_event_name: event, session_id: session(), transcript_path: join(dir, "none.jsonl"), cwd: inst, ...input }),
            encoding: "utf8",
            timeout: 60_000,
          });
          if (event === "SessionStart" && r.stdout.trim()) said.push(r.stdout.trim());
        }
      return said;
    },
    turn: () => readFileSync(join(state, "turn"), "utf8").trim(),
    state,
    /** A turn begins, for a message in the conversation. */
    begin(prompt_id) {
      this.hooks("UserPromptSubmit", { prompt_id, prompt: "a message" });
      assert.equal(this.turn(), `busy ${prompt_id}`);
    },
    /** What the conversation's transcript holds. */
    transcript: (...entries) => put(join(home, ".claude", "projects", inst.replace(/[^A-Za-z0-9]/g, "-"), `${session()}.jsonl`), entries.map((e) => `${JSON.stringify(e)}\n`).join("")),
  };
}

/** The first prompt among claude's arguments, on a start that resumes; null when there is none. */
function resumedWith(args) {
  const resume = args.indexOf("--resume");
  assert.ok(resume >= 0, "the same conversation is resumed");
  return args[resume + 2] === "--channels" ? null : args[resume + 2];
}

/**
 * The owner's message is given to the agent and its turn begins. With `ends`, the turn ends as Claude Code ends one, with `tasks` left
 * running; else the machine stops in the middle of it. Then the agent starts again. Returns the message and what the resumed agent is
 * given: a first prompt, the hooks' context, and the messages the channel delivers up to one that was sent while it was down.
 */
async function stopped({ ends, tasks = [] }) {
  const m = machine();
  const dm = randomUUID();
  relay.metadata(dm, { type: "dm", members: [agent.pubkey, owner.pubkey] });
  relay.roster(dm, [agent.pubkey, owner.pubkey]);
  const say = (content) => {
    const e = message(owner.secret, { channel: dm, content });
    relay.publish(e);
    return e.id;
  };
  const channel = async () => {
    const before = relay.stats.reqs.length;
    const ch = await startChannel({ relayUrl: relay.url, key: agent, env: m.env });
    await waitFor(() => relay.stats.reqs.slice(before).some((r) => r.subId.startsWith("buzz-channel-sub-")), { ...WAIT, what: "the channel to subscribe" });
    return ch;
  };
  const gets = (ch, id) => waitFor(() => ch.received.some((r) => r.meta.event_id === id), { ...WAIT, what: "the owner's message" });

  m.start();
  m.hooks("SessionStart", { source: "startup" });
  const first = await channel();
  const asked = say("Please write the offer for our new customer.");
  await gets(first, asked);
  const prompt_id = randomUUID();
  m.hooks("UserPromptSubmit", { prompt_id, prompt: first.received[0].content });
  assert.equal(m.turn(), `busy ${prompt_id}`, "the agent is at work on it");
  if (ends) m.hooks("Stop", { prompt_id, stop_hook_active: false, background_tasks: tasks });
  process.kill(first.pid, "SIGKILL"); // the machine stops
  await first.close();

  const later = say("Are you there?");
  const args = m.start();
  const resume = args.indexOf("--resume");
  assert.ok(resume >= 0, "the same conversation is resumed");
  const prompt = args[resume + 2] === "--channels" ? null : (args[resume + 2] ?? null);
  const context = m.hooks("SessionStart", { source: "resume" });
  const second = await channel();
  await gets(second, later);
  const messages = second.received.map((r) => r.meta.event_id);
  await second.close();
  return { asked, later, prompt, context, messages };
}

test("stopped after a turn that had ended: the message is not given again, and a job it left running is told", async () => {
  const quiet = await stopped({ ends: true });
  assert.deepEqual(quiet.messages, [quiet.later], "only what was sent while it was down");
  assert.equal(quiet.prompt, null);
  const job = await stopped({ ends: true, tasks: [{ id: "t1", type: "shell", status: "running", description: "render the video" }] });
  assert.equal(job.context.length, quiet.context.length + 1);
  assert.ok(job.context.some((c) => c.includes("render the video") && c.includes("cut off")), "the resumed agent is told of the job");
});

test("stopped in the middle of a turn: the resumed agent hears of the message it had not answered", async () => {
  const quiet = await stopped({ ends: true });
  const cut = await stopped({ ends: false });
  const told = cut.messages.includes(cut.asked) || cut.prompt !== null || cut.context.length > quiet.context.length;
  assert.ok(told, "the agent was stopped while it worked on its owner's message, and after the restart nothing tells it so: not the message again, no prompt, no note. The owner waits for an answer that never comes");
});

test("a second crash, in the turn that was given again: it is not given a third time, and a later turn that is cut off is", () => {
  const m = machine();
  m.start();
  m.begin("p1");
  const words = m.dryRun().stdout.replaceAll("\\", "");
  assert.match(words, /Your last turn was cut off: .* the last one above all, answer it now, where it was asked/);
  assert.match(words, /If its sender asked you to stop, do not go on/);
  assert.ok(resumedWith(m.start()), "the turn is given again");
  assert.equal(readFileSync(join(m.state, "cut-turn"), "utf8"), "busy p1\n", "it is on disk before claude has the prompt");
  m.begin("p2"); // the prompt's own turn, and the machine stops in it again
  assert.equal(resumedWith(m.start()), null, "a task that brings the machine down is not started at every start");
  assert.equal(resumedWith(m.start()), null, "nor at the one after");
  m.begin("p3"); // a new message
  assert.ok(resumedWith(m.start()), "another turn is told once too");
});

test("the turn that was given again ended: the next one that is cut off in the same claude is given again", () => {
  const m = machine();
  m.start();
  m.begin("p1");
  assert.ok(resumedWith(m.start()));
  m.begin("p2");
  m.hooks("Stop", { prompt_id: "p2", stop_hook_active: false, background_tasks: [] });
  assert.equal(existsSync(join(m.state, "cut-turn")), false);
  m.begin("p3");
  assert.ok(resumedWith(m.start()));
});

test("a turn a person stopped is not gone on with: not after gp stop, which leaves the marker idle, and not after an Esc in the terminal, which leaves it busy", () => {
  const m = machine();
  m.start();
  m.begin("p1");
  writeFileSync(join(m.state, "turn"), "idle p1\n"); // as docker/gp/stop.mjs writes it (docker/gp/test/stop.test.mjs)
  assert.equal(resumedWith(m.start()), null);

  m.begin("p2");
  const asked = { type: "user", promptId: "p2", message: { role: "user", content: "a message" } };
  const stopped = { type: "user", message: { role: "user", content: [{ type: "text", text: "[Request interrupted by user]" }] } };
  m.transcript(asked, stopped);
  assert.equal(resumedWith(m.start()), null);
  // What a person types in the terminal after the Esc hides nothing: a local command, its output, a note of Claude Code's own.
  const typed = (content, more = {}) => ({ type: "user", ...more, message: { role: "user", content } });
  m.begin("p2");
  m.transcript(asked, stopped, typed("<local-command-caveat>local</local-command-caveat>", { isMeta: true }), typed("<command-name>/exit</command-name>"), typed("<local-command-stdout>Bye!</local-command-stdout>"));
  assert.equal(resumedWith(m.start()), null, "an Esc, then /exit");

  // A stop that found no claude to stop (docker/gp/stop.mjs): busy, with its note.
  m.begin("p2b");
  m.transcript(asked);
  writeFileSync(join(m.state, "cut-turn"), "stopped\n");
  assert.equal(resumedWith(m.start()), null, "stopped while claude was not up");

  // A message from a channel is marked meta too, and is a turn of its own, whatever its text begins with.
  m.begin("p4");
  m.transcript(asked, stopped, typed("<command-name>/exit</command-name>", { isMeta: true, promptId: "p4", origin: { kind: "channel" } }));
  assert.ok(resumedWith(m.start()), "a message after the stop");
  m.hooks("UserPromptSubmit", { prompt_id: "p4b", prompt: "x" });
  m.hooks("Stop", { prompt_id: "p4b", stop_hook_active: false, background_tasks: [] });

  m.begin("p3");
  m.transcript(asked, stopped, { ...asked, promptId: "p3" });
  assert.ok(resumedWith(m.start()), "a turn after the one that was stopped is another one");
});

test("a dry run, a start prompt of the operator's, and a note that cannot be written", () => {
  const m = machine();
  m.start();
  m.begin("p1");
  assert.match(m.dryRun().stdout, /cut\\ off/, "a dry run shows the prompt");
  assert.equal(existsSync(join(m.state, "cut-turn")), false, "a dry run writes nothing");
  assert.equal(m.turn(), "busy p1");
  const morning = { GP_START_PROMPT: m.put("Good morning.") };
  assert.match(m.dryRun(morning).stdout.replaceAll("\\", ""), /Good morning\..*Your last turn was cut off/s, "the operator's own prompt comes first, and the cut-off turn is not lost behind it");
  assert.notEqual(resumedWith(m.start(morning)), "Good morning.");
  m.begin("p1b");
  m.hooks("Stop", { prompt_id: "p1b", stop_hook_active: false, background_tasks: [] });
  assert.equal(resumedWith(m.start(morning)), "Good morning.", "with nothing cut off, the operator's prompt alone");
  m.begin("p2");
  mkdirSync(join(m.state, "cut-turn")); // a folder where the note goes
  assert.equal(resumedWith(m.start()), null, "what cannot be noted could be given at every start");
});

test("claude could not be started: the cut-off turn is given at the next start", () => {
  const m = machine();
  m.start();
  m.begin("p1");
  m.failingStart();
  assert.equal(m.turn(), "busy p1");
  assert.equal(existsSync(join(m.state, "cut-turn")), false);
  assert.ok(resumedWith(m.start()));
});

test("a second stop before the resumed claude began: the prompt it never read is given again", () => {
  const m = machine();
  m.start();
  m.begin("p1");
  assert.ok(resumedWith(m.start()));
  assert.ok(resumedWith(m.start()), "no turn began in between");
  m.begin("p2");
  assert.equal(resumedWith(m.start()), null, "now it was read, and cut off again");
  assert.equal(resumedWith(m.start()), null);
});

test("restarted while it waited for a usage limit to reset: it goes on, as its sender was told", () => {
  const m = machine();
  const limited = (p) => {
    m.begin(p);
    m.hooks("StopFailure", { prompt_id: p, error: "rate_limit", last_assistant_message: "You've hit your session limit" });
    writeFileSync(join(m.state, "limit-wait"), "1\n"); // as hooks/turn-failed writes it (turn-failed.test.mjs)
    assert.equal(m.turn(), `idle ${p}`);
  };
  m.start();
  limited("p1");
  m.failingStart();
  assert.ok(resumedWith(m.start()), "a start that failed in between loses nothing");
  assert.equal(existsSync(join(m.state, "limit-wait")), false);
  m.begin("p2");
  assert.equal(resumedWith(m.start()), null, "once");

  limited("p3");
  m.begin("p4"); // the limit is over: Claude Code went on by itself
  m.hooks("Stop", { prompt_id: "p4", stop_hook_active: false, background_tasks: [] });
  assert.equal(existsSync(join(m.state, "limit-wait")), false);
  assert.equal(resumedWith(m.start()), null, "nothing waits any more");
});
