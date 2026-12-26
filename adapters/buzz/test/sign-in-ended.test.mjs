// A hosted agent whose Claude sign-in ends later (revoked, run out, or signed out elsewhere): the container's real entrypoint (docker/entrypoint.sh), its
// sign-in over Buzz (docker/gp/signin.mjs) and the plugin's hooks as Claude Code runs them (hooks/hooks.json), against the fake relay.
//
// What the owner sees when this is wrong: from one day to the next the agent answers nothing. No message says why, no new sign-in link comes, and writing
// "sign in to Claude", which brought a link when the agent was new, does nothing. It stays so for as long as the box stays awake: only the box's next start asks.
//
// The promise: "A hosted agent that has no Claude sign-in waits for one, and its owner is not at a terminal, so it asks them on Buzz" (docs/hosted.md:123).
//
// The sequence: Claude refuses to renew the sign-in, and Claude Code (2.1.354, the image's) empties it in its credentials file and ends each turn with an
// authentication error, for which it runs the StopFailure hooks: the two there are (hooks/hooks.json:165-180) keep a marker and a ledger, and tell nobody.
// The agent has no sign-in from then on, but only the start of the box looks for one (docker/entrypoint.sh:250-255), not the loop that starts claude again (:338).
//
// The two last tests are the owner's change to their other Claude account while the agent runs (`/login console`, docker/gp/stop.mjs): the same entrypoint and sign-in, with the image's own watch for the owner's words.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { chmodSync, cpSync, existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { after, before, test } from "node:test";
import { message, startFakeRelay } from "./fake-relay.mjs";
import { ADAPTER, identity, tempDir, waitFor } from "./helpers.mjs";

const REPO = join(ADAPTER, "..", "..");
const WAIT = { timeout: 90_000 };
const LINK = "https://claude.ai/oauth/authorize?code=true&state=ST1";
const dir = tempDir("sign-in-ended");
const data = join(dir, "data"); // the agent's volume
process.env.GP_DATA = data;
process.env.GP_ROOT = REPO;
// The container's own code beside the adapter's dependencies, as the image has it (docker/Dockerfile).
const gp = join(dir, "gp");
cpSync(join(REPO, "docker", "gp"), gp, { recursive: true });
rmSync(join(gp, "node_modules"), { recursive: true, force: true });
symlinkSync(join(ADAPTER, "node_modules"), join(gp, "node_modules"));
const { L } = await import(join(gp, "layout.mjs"));

// The entrypoint as docker/gp/test/helpers.test.mjs runs it: its paths put in this folder and its waits cut short. Stand-ins: claude, which has a sign-in
// link to show and whose Claude refuses the saved sign-in; the service that launches it; the calls to the order service and the watches; and buzz-mcp, which
// would open the direct message (the rest of the sign-in over Buzz is the image's own).
const bin = join(dir, "bin");
const log = join(dir, "log");
mkdirSync(bin);
const put = (path, text) => (writeFileSync(path, text), chmodSync(path, 0o755));
put(
  join(bin, "gp"),
  `#!/bin/sh
case "$*" in
  hosted*) exit 0 ;;
  "stop watch") exec "${process.execPath}" "${join(dir, "stop.mjs")}" ;;
  *" watch") exec sleep 600 ;;
  "claude signin-buzz") exec "${process.execPath}" "${join(dir, "signin.mjs")}" ;;
esac
exec "${process.execPath}" "${join(gp, "gp.mjs")}" "$@"
`,
);
writeFileSync(
  join(dir, "signin.mjs"),
  `import { buzzTools, settings, signinBuzz } from "${join(gp, "signin.mjs")}";
import { RelayClient } from "${join(ADAPTER, "src", "client.mjs")}";
const s = await settings();
const tools = buzzTools({ url: s.relay, signer: s.signer, authTag: s.authTag, owner: s.owner, dm: async () => process.env.TEST_DM, Client: RelayClient });
await signinBuzz({ header() {}, kv() {}, log() {} }, { tools });
`,
);
writeFileSync(
  join(dir, "stop.mjs"),
  `import { stop } from "${join(gp, "stop.mjs")}";
await stop(["watch"], { header() {}, kv() {}, log() {} }, { openDm: async () => process.env.TEST_DM, orderStop: async () => false, timing: { pollMs: 300 } });
`,
);
// With a word in `takes`, the sign-in reads the owner's code. Claude Code drops the sign-in it had as soon as Claude has taken the code, and then asks for the key, which a role may refuse (seen with 2.1.356).
const takes = join(dir, "takes");
put(
  join(bin, "claude"),
  `#!/bin/sh
case "$*" in
  "auth login"*)
    echo "Open ${LINK}"
    [ -e "${takes}" ] || exec sleep 600
    read -r code
    echo '{}' >"\${CLAUDE_CONFIG_DIR:-$HOME/.claude}/.credentials.json"
    if [ "$(cat "${takes}")" = no-key ]; then echo "Couldn't log in: Request failed with status code 403"; exit 1; fi
    echo '{"primaryApiKey":"a-made-up-key"}' >"\${CLAUDE_CONFIG_DIR:-$HOME}/.claude.json"
    exit 0 ;;
  "auth status"*) echo '{"loggedIn":false}'; exit 1 ;;
  "-p "*)
    if [ -e "${takes}" ]; then echo '{"type":"result","is_error":false}'; exit 0; fi
    echo '{"type":"result","is_error":true,"api_error_status":401,"error":"authentication_failed"}'; exit 1 ;;
esac
`,
);
put(join(bin, "tmux"), `#!/bin/sh\ncase "$*" in *kill-server) kill "$(tail -n 1 "${log}")" ;; esac\n`);
symlinkSync(process.execPath, join(bin, "node"));
put(join(dir, "start"), `#!/bin/sh\necho $$ >>"${log}"\nexec sleep 600\n`);
put(
  join(dir, "entrypoint.sh"),
  readFileSync(join(REPO, "docker", "entrypoint.sh"), "utf8")
    .replace('"$GP_ROOT/install/service/start" --root', `"${join(dir, "start")}" --root`)
    .replace('if [ "$(id -u)" = 0 ]', "if false")
    .replaceAll("/data/", `${data}/`)
    .replaceAll("/opt/gp/", `${gp}/`)
    .replace(/sleep [35]\b/g, "sleep 0.1"),
);

let relay;
let container;
const stop = async () => {
  if (!container) return;
  const over = new Promise((r) => container.once("exit", r));
  process.kill(-container.pid, "SIGKILL");
  await over;
  container = undefined;
};
before(async () => {
  relay = await startFakeRelay();
});
after(async () => {
  await stop();
  await relay.close();
  rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

/** A hosted agent's box, with its owner's Claude sign-in saved as Claude Code's own sign-in leaves it, or with none. */
async function box({ signedIn }) {
  // The box of the test before still writes in this folder: it is stopped first, and what it started may take a moment to go.
  await stop();
  rmSync(data, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  rmSync(log, { force: true });
  rmSync(takes, { force: true });
  const agent = identity();
  const owner = identity();
  const dm = randomUUID();
  relay.metadata(dm, { type: "dm", members: [agent.pubkey, owner.pubkey] });
  relay.roster(dm, [agent.pubkey, owner.pubkey]);
  mkdirSync(dirname(L.key), { recursive: true });
  writeFileSync(L.key, `${agent.hex}\n`, { mode: 0o600 });
  writeFileSync(L.config, JSON.stringify({ name: "Helper", slug: "helper", relay_url: relay.url, owner: owner.pubkey }));
  writeFileSync(L.hosted, JSON.stringify({ order_url: "https://orders.example.com", agent_pubkey: agent.pubkey, booted_at: new Date(Date.now() - 30 * 24 * 3_600_000).toISOString() }));
  if (signedIn) {
    mkdirSync(dirname(L.claudeCredentials), { recursive: true });
    writeFileSync(L.claudeCredentials, JSON.stringify({ claudeAiOauth: { accessToken: "made-up-access", refreshToken: "made-up-refresh", expiresAt: Date.now() + 3_600_000 } }), { mode: 0o600 });
  }
  const env = { PATH: `${bin}:/usr/bin:/bin`, HOME: data, GP_DATA: data, GP_ROOT: REPO, TEST_DM: dm };
  const launches = () => (existsSync(log) ? readFileSync(log, "utf8").trim().split("\n").length : 0);
  const state = () => (existsSync(L.agentState) ? readFileSync(L.agentState, "utf8").split(" ")[0] : "");
  const told = () => relay.stats.events.filter((e) => e.kind === 9 && e.pubkey === agent.pubkey).map((e) => e.content);
  return {
    told,
    launches,
    says: (content) => relay.publish(message(owner.secret, { channel: dm, content })),
    /** The container starts: until claude is launched, or the agent waits for a sign-in and has asked its owner for it. */
    async start() {
      await stop();
      const before = launches();
      container = spawn("bash", [join(dir, "entrypoint.sh"), "agent"], { env, stdio: "ignore", detached: true });
      await waitFor(() => launches() > before || (state() === "needs-claude" && told().length > 0), { ...WAIT, what: "the agent to start or to ask for a sign-in" });
    },
    /**
     * A turn that ends because Claude refuses the sign-in and does not renew it: Claude Code empties it in its file, and each StopFailure hook is run as Claude Code runs it, by the agent's
     * own claude (its pid is in pane-pid).
     */
    turnRefused() {
      writeFileSync(L.claudeCredentials, JSON.stringify({ claudeAiOauth: { accessToken: "", refreshToken: "", expiresAt: 0 } }), { mode: 0o600 });
      const session = randomUUID();
      mkdirSync(L.startState, { recursive: true });
      writeFileSync(join(L.startState, "session-id"), `${session}\n`);
      const input = {
        session_id: session,
        prompt_id: randomUUID(),
        transcript_path: join(data, "transcript.jsonl"),
        cwd: L.home,
        hook_event_name: "StopFailure",
        error: "authentication_failed",
        last_assistant_message: "Login expired · Please run /login",
      };
      const hooks = JSON.parse(readFileSync(join(REPO, "hooks", "hooks.json"), "utf8")).hooks.StopFailure;
      const commands = hooks.filter((h) => !h.matcher || new RegExp(`^(?:${h.matcher})$`).test(input.error)).flatMap((h) => h.hooks.map((x) => x.command));
      assert.ok(commands.length > 0);
      execFileSync("sh", ["-c", [`echo $$ >"${join(L.startState, "pane-pid")}"`, ...commands.map((c) => `printf '%s' "$INPUT" | ${c}`)].join("\n")], {
        env: { ...env, CLAUDE_PLUGIN_ROOT: REPO, GP_INSTANCE_NAME: "agent", INPUT: JSON.stringify(input) },
      });
    },
  };
}

test("with no Claude sign-in saved, a start asks the owner for one in their direct message", async () => {
  const b = await box({ signedIn: false });
  await b.start();
  assert.ok(b.told()[0].includes(LINK));
});

test("when Claude no longer takes the saved sign-in, the next start of the box asks the owner for a new one", async () => {
  const b = await box({ signedIn: true });
  await b.start();
  b.turnRefused();
  await b.start();
  assert.ok(b.told().some((words) => words.includes(LINK)));
});

test("when Claude no longer takes the saved sign-in, the owner is asked for a new one while the box runs too", async () => {
  const b = await box({ signedIn: true });
  await b.start();
  assert.deepEqual(b.told(), [], "a box whose sign-in is good asks for nothing");
  // Each message of the owner's is a turn, and each turn ends the same way.
  for (const words of ["Can you plan our launch week?", "Are you there?", "sign in to Claude"]) {
    b.says(words);
    b.turnRefused();
  }
  const asked = await waitFor(() => b.told().some((words) => words.includes(LINK)), { timeout: 20_000 }).catch(() => false);
  assert.ok(asked, "the agent's Claude sign-in has ended and it answers nothing: its owner was told nothing, and got no new sign-in link, not even after writing 'sign in to Claude'");
});

/** The owner of a running agent asks for their Console account, and pastes the code of the link they get; until claude is launched again. `what` is what Claude does with it. */
async function changes(what) {
  const b = await box({ signedIn: true });
  writeFileSync(takes, what);
  const saved = readFileSync(L.claudeCredentials, "utf8");
  await b.start();
  const before = b.launches();
  // The watch for the owner's words is up once it has kept where it reads from.
  await waitFor(() => existsSync(L.stop), { timeout: 20_000, what: "the watch" });
  b.says("/login console");
  await waitFor(() => b.told().some((words) => words.includes(LINK)), { timeout: 20_000, what: "the link" });
  assert.equal(b.launches(), before, "the agent waits");
  assert.equal(readFileSync(L.claudeCredentials, "utf8"), saved);
  b.says(`${"C0DE".repeat(8)}#ST1`);
  await waitFor(() => b.launches() > before, { timeout: 30_000, what: "the agent to be back at work" });
  assert.ok(!existsSync(L.signinChange), "it is asked once");
  return { told: b.told(), saved };
}

test("an owner changes a running agent to their Console account: the link says what it costs, and the agent starts again with the new sign-in alone", async () => {
  const { told } = await changes("yes");
  assert.equal(told.length, 2);
  assert.match(told[0], /it costs by use, billed to you by Claude, and Claude's own connectors .* don't load with it/);
  assert.match(told[1], /^Signed in with your own Claude Console account/);
  assert.equal(JSON.parse(readFileSync(L.claudeJson, "utf8")).primaryApiKey, "a-made-up-key");
  assert.equal(JSON.parse(readFileSync(L.claudeCredentials, "utf8")).claudeAiOauth, undefined);
});

test("an owner whose role in the Console account may make no key is told so, and the agent goes back to work with the sign-in it had", async () => {
  const { told, saved } = await changes("no-key");
  assert.equal(told.length, 2);
  assert.match(told[1], /your role in that Console account may not make an API key.*I keep the Claude sign-in I had, and I am back at work with it/s);
  assert.equal(readFileSync(L.claudeCredentials, "utf8"), saved, "byte for byte");
});
