import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync, readFileSync, statSync, existsSync, chmodSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { schnorr } from "@noble/curves/secp256k1.js";

const data = mkdtempSync(join(tmpdir(), "gp-signin-"));
process.env.GP_DATA = data;
const { L } = await import("../layout.mjs");
const { writeJson, writeFileAtomic } = await import("../setup.mjs");
const { signAuthTag } = await import("../nipoa.mjs");
const { authTag } = await import("../authtag.mjs");
const { claude, token, login, logout, tokenTrialArgs, stripEscapes, trialVerdict, tryToken, LIMITED_EXIT } = await import("../claude.mjs");
test.after(() => rmSync(data, { recursive: true, force: true }));

const hex = (b) => Buffer.from(b).toString("hex");
const OWNER_SK = new Uint8Array(32).fill(5);
const OWNER = hex(schnorr.getPublicKey(OWNER_SK));
const AGENT_SK = new Uint8Array(32).fill(6);
const AGENT = hex(schnorr.getPublicKey(AGENT_SK));
writeFileAtomic(L.key, hex(AGENT_SK) + "\n");
writeJson(L.config, { name: "A", relay_url: "ws://127.0.0.1:9", owner: OWNER });

function capture() {
  const c = { out: "", err: "" };
  c.o = { header: () => { if (!c.out) c.out = "GP_INTERFACE=1\n"; }, kv: (k, v) => (c.out += `GP_${k}=${v}\n`), log: (l) => (c.err += l + "\n"), raw: (x) => (c.out += x), error: () => {} };
  return c;
}

test("auth-tag set keeps a tag the owner signed for this agent", async () => {
  const tag = signAuthTag(OWNER_SK, AGENT, "created_at<1900000000");
  const c = capture();
  let seen;
  const rc = await authTag(["set"], c.o, { stdin: () => JSON.stringify(tag) + "\n", check: async (o) => ((seen = o), { relay: "connected" }) });
  assert.equal(rc, 0);
  assert.equal(c.out, "GP_INTERFACE=1\nGP_AUTH_TAG=accepted\nGP_RELAY=connected\n");
  assert.deepEqual(JSON.parse(readFileSync(L.tag, "utf8")), tag);
  assert.deepEqual(seen.tag, tag);
});

test("auth-tag set keeps a tag the relay refuses, and says what the relay needs, never the agent as a relay member", async () => {
  const tag = signAuthTag(OWNER_SK, AGENT, "created_at<1900000000");
  const c = capture();
  const rc = await authTag(["set"], c.o, { stdin: () => JSON.stringify(tag) + "\n", check: async () => ({ relay: "refused-not-member" }) });
  assert.equal(rc, 0);
  assert.equal(c.out, "GP_INTERFACE=1\nGP_AUTH_TAG=accepted\nGP_RELAY=refused-not-member\n");
  assert.match(c.err, /the relay must have owner attestations on \(BUZZ_ALLOW_NIP_OA_AUTH=true\), and the owner must be a relay member there/);
  assert.doesNotMatch(c.err, /\badd\b|agent as a (relay )?member|does not accept owner attestations, or/i);
});

test("auth-tag set refuses a bad tag, one for another key, and one from another owner", async () => {
  const other = new Uint8Array(32).fill(8);
  for (const input of [
    "",
    "\n" + JSON.stringify(signAuthTag(OWNER_SK, AGENT)),
    "not json",
    '["auth","x",""]',
    '["auth","x","",5]',
    '["nope","x","","y"]',
    '["auth","x","","y"]',
    JSON.stringify(signAuthTag(OWNER_SK, hex(schnorr.getPublicKey(other)))),
    JSON.stringify(signAuthTag(other, AGENT)),
  ]) {
    await assert.rejects(authTag(["set"], capture().o, { stdin: () => input, check: async () => ({ relay: "connected" }) }), (e) => e.code === "bad-auth-tag", input);
  }
});

test("claude token: tried once, kept 0600, never printed; a refused one is claude-token-invalid", async () => {
  const t = "sk-ant-oat01-" + "x".repeat(40);
  let c = capture();
  assert.equal(await token(c.o, { stdin: () => t + "\n", tryIt: async (x) => (x === t ? "ok" : "invalid") }), 0);
  assert.equal(c.out, "GP_CLAUDE=active\n");
  assert.equal(statSync(L.token).mode & 0o777, 0o600);
  assert.ok(!c.out.includes(t) && !c.err.includes(t));
  c = capture();
  await assert.rejects(token(c.o, { stdin: () => "sk-ant-oat01-" + "y".repeat(40), tryIt: async () => "invalid" }), (e) => e.code === "claude-token-invalid");
  await assert.rejects(token(c.o, { stdin: () => "has spaces in it, not a token", tryIt: async () => "ok" }), (e) => e.code === "claude-token-invalid");
  await assert.rejects(token(c.o, { stdin: () => "\n", tryIt: async () => "ok" }), (e) => e.code === "claude-token-invalid");
  assert.equal(readFileSync(L.token, "utf8").trim(), t, "a refused token leaves the kept one");
  // One line is read: what follows the first line is not part of the token.
  c = capture();
  assert.equal(await token(c.o, { stdin: () => t + "\nmore\n", tryIt: async (x) => (x === t ? "ok" : "invalid") }), 0);
});

test("claude token: a usage limit keeps the token, says limited, and is claude-usage-limit with exit 75, never claude-token-invalid", async () => {
  const t = "sk-ant-oat01-" + "z".repeat(40);
  const c = capture();
  await assert.rejects(token(c.o, { stdin: () => t + "\n", tryIt: async () => "limited" }), (e) => e.code === "claude-usage-limit" && e.exitCode === LIMITED_EXIT && LIMITED_EXIT === 75);
  assert.equal(c.out, "GP_CLAUDE=limited\n");
  assert.equal(readFileSync(L.token, "utf8").trim(), t, "the limited token signed in, so it is kept");
  assert.equal(statSync(L.token).mode & 0o777, 0o600);
  assert.ok(!c.out.includes(t) && !c.err.includes(t));
});

test("the trial's verdict: a 429 or rate_limit is limited, a 401 or authentication_failed is invalid, and is_error alone decides neither", () => {
  const j = (o) => JSON.stringify({ type: "result", ...o });
  assert.equal(trialVerdict(j({ subtype: "success", is_error: false, result: "OK" })), "ok");
  assert.equal(trialVerdict(j({ is_error: true, api_error_status: 429, result: "x".repeat(10) })), "limited");
  assert.equal(trialVerdict(j({ is_error: true, error: "rate_limit" })), "limited");
  assert.equal(trialVerdict(j({ is_error: true, api_error_status: 401 })), "invalid");
  assert.equal(trialVerdict(j({ is_error: true, error: "authentication_failed" })), "invalid");
  assert.equal(trialVerdict(j({ is_error: true, api_error_status: 429, error: "authentication_failed" })), "limited", "the status decides first");
  for (const o of [{}, { api_error_status: null }, { api_error_status: 500 }, { api_error_status: 529 }]) assert.equal(trialVerdict(j({ is_error: true, ...o })), "unchecked", "a server's error, or one with no status, judged no token");
  for (const s of [400, 403]) assert.equal(trialVerdict(j({ is_error: true, api_error_status: s })), "invalid", "another answer of Claude's");
  assert.equal(trialVerdict(j({ is_error: true, api_error_status: "429" })), "invalid", "only the number 429");
  assert.equal(trialVerdict(JSON.stringify({ is_error: false })), "invalid", "only claude's result answer");
  for (const bad of ["", "not json", "null", "[]", "42"]) assert.equal(trialVerdict(bad), "invalid", bad);
});

test("tryToken reads the answer of a claude that exits non-zero, as claude -p does on any API error", async () => {
  const was = process.env.GP_CLAUDE;
  const fakeTrial = join(data, "fake-claude-trial");
  const run = async (body, code) => {
    writeFileSync(fakeTrial, `#!/bin/sh\ncat <<'EOF'\n${body}\nEOF\nexit ${code}\n`);
    chmodSync(fakeTrial, 0o755);
    return tryToken("x".repeat(40), 10_000);
  };
  process.env.GP_CLAUDE = fakeTrial;
  mkdirSync(L.home, { recursive: true });
  try {
    assert.equal(await run(JSON.stringify({ type: "result", is_error: true, api_error_status: 429 }), 1), "limited");
    assert.equal(await run(JSON.stringify({ type: "result", is_error: true, api_error_status: 401 }), 1), "invalid");
    assert.equal(await run(JSON.stringify({ type: "result", subtype: "success", is_error: false }), 0), "ok");
    assert.equal(await run("", 1), "invalid");
  } finally {
    if (was === undefined) delete process.env.GP_CLAUDE;
    else process.env.GP_CLAUDE = was;
  }
});

test("claude token: one that could not be checked is not kept, leaves the one there is, and says to try the same token again, with exit 75", async () => {
  const kept = readFileSync(L.token, "utf8");
  await assert.rejects(token(capture().o, { stdin: () => "sk-ant-oat01-" + "u".repeat(40), tryIt: async () => "unchecked" }), (e) => e.code === "claude-token-unchecked" && e.exitCode === 75 && /try the same token again in a few minutes/.test(e.message));
  assert.equal(readFileSync(L.token, "utf8"), kept);
});

// A stand-in for `claude auth login`: prints the address, reads the code, accepts "good-code".
const fake = join(data, "fake-claude");
writeFileSync(fake, `#!/bin/sh
echo "Opening browser to sign in…"
echo "If the browser didn't open, visit: https://claude.example.com/oauth/authorize?code=true&state=abc"
printf "Paste code here if prompted > "
read code
[ "$code" = good-code ] && { echo "Login successful."; exit 0; }
echo "Login failed: That code wasn't accepted."; exit 1
`);
chmodSync(fake, 0o755);

async function runLogin(code, { early = false } = {}) {
  const c = capture();
  const stdin = new PassThrough();
  if (early) stdin.write(code + "\n");
  const p = login(c.o, { claude: fake, stdin, active: () => true, had: () => false });
  if (!early) setTimeout(() => stdin.write(code + "\n"), 300);
  try {
    return { rc: await p, c };
  } catch (e) {
    return { e, c };
  }
}

test("claude login prints the address, sends the code, and ends active", async () => {
  const { rc, c } = await runLogin("good-code");
  assert.equal(rc, 0);
  assert.match(c.out, /^GP_CLAUDE_LOGIN_URL=https:\/\/claude\.example\.com\/oauth\/authorize\?code=true&state=abc\nGP_CLAUDE=active\n$/);
  assert.ok(!c.err.includes("good-code"));
  assert.ok(!existsSync(L.token), "a new sign-in replaces the setup token");
});

test("claude login: a code written before the address still goes through; a wrong code fails", async () => {
  assert.equal((await runLogin("good-code", { early: true })).rc, 0);
  const { e, c } = await runLogin("bad-code");
  assert.equal(e.code, "claude-login-failed");
  assert.match(c.out, /^GP_CLAUDE_LOGIN_URL=/);
  const c2 = capture();
  const stdin = new PassThrough();
  setTimeout(() => stdin.end(), 300);
  await assert.rejects(login(c2.o, { claude: fake, stdin, active: () => true, had: () => false }), (e) => e.code === "claude-login-failed");
});

test("claude login: an empty line is no code, and fails at once", async () => {
  const t0 = Date.now();
  const { e, c } = await runLogin("");
  assert.equal(e.code, "claude-login-failed");
  assert.match(c.out, /^GP_CLAUDE_LOGIN_URL=/);
  assert.ok(Date.now() - t0 < 5000);
});

test("the token's trial runs without the plugin and with no MCP server, so its channel never logs in", () => {
  const a = tokenTrialArgs();
  assert.equal(a[0], "-p");
  assert.ok(a.includes("--strict-mcp-config"));
  const i = a.indexOf("--settings");
  assert.ok(i > 0);
  assert.deepEqual(JSON.parse(a[i + 1]), { enabledPlugins: { "ghost-protocol@ghost-protocol": false } });
});

// The address Claude Code prints (made-up values), and its stand-in that prints it the way a terminal that shows links makes it print it.
const STATE = "STATE-0123456789-abcdefghijklmnopqrstuvwxyz";
const ADDRESS = `https://claude.example/cai/oauth/authorize?code=true&client_id=00000000-0000-4000-8000-000000000000&response_type=code&scope=user%3Aprofile&code_challenge=CHALLENGE0&code_challenge_method=S256&state=${STATE}`;
const linkFake = join(data, "fake-claude-link");
writeFileSync(linkFake, readFileSync(new URL("./fake-claude-link.mjs", import.meta.url)));
chmodSync(linkFake, 0o755);
const CONTROL = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/;

/** One sign-in with the stand-in, which reads its settings from the environment that login() hands on. */
async function linkLogin(env, code = "good-code") {
  const keys = Object.keys(env);
  Object.assign(process.env, { FAKE_ADDRESS: ADDRESS, ...env });
  try {
    const c = capture();
    const stdin = new PassThrough();
    const p = login(c.o, { claude: linkFake, stdin, active: () => true, had: () => false });
    setTimeout(() => stdin.write(code + "\n"), 100);
    // the code is read when the address is out, so a slow output delays it: give it the time
    return { rc: await p, c };
  } finally {
    for (const k of ["FAKE_ADDRESS", ...keys]) delete process.env[k];
  }
}

test("claude login gives the address alone when Claude Code prints it as a terminal hyperlink (BEL or ST, with parameters) or in colour, whole or one byte at a time", async () => {
  for (const style of ["bel", "st", "colour", "plain"]) {
    for (const piece of [0, 1]) {
      // a pause between the pieces, so that each is a chunk of its own
      const { rc, c } = await linkLogin({ FAKE_STYLE: style, FAKE_PIECE: String(piece), FAKE_STEP_MS: piece ? "1" : "0" });
      assert.equal(rc, 0, `${style} ${piece}`);
      assert.equal(c.out, `GP_CLAUDE_LOGIN_URL=${ADDRESS}\nGP_CLAUDE=active\n`, `${style} in pieces of ${piece}`);
      assert.ok(!CONTROL.test(c.out + c.err), `${style} ${piece}: no escape or control byte is passed on`);
      assert.match(c.err, /claude: Opening browser to sign in…\n/, `${style} ${piece}: a character that a chunk cut in two is put together again`);
    }
  }
});

test("claude login gives the address when Claude Code prints it on the line after \"visit:\" (2.1.337's layout), in every wrapping, whole or one byte at a time", async () => {
  for (const layout of ["nextline", "inline"]) {
    for (const style of ["plain", "bel", "st", "colour"]) {
      for (const piece of [0, 1]) {
        const { rc, c } = await linkLogin({ FAKE_LAYOUT: layout, FAKE_STYLE: style, FAKE_PIECE: String(piece), FAKE_STEP_MS: piece ? "1" : "0" });
        assert.equal(rc, 0, `${layout} ${style} ${piece}`);
        assert.equal(c.out, `GP_CLAUDE_LOGIN_URL=${ADDRESS}\nGP_CLAUDE=active\n`, `${layout} ${style} in pieces of ${piece}`);
        // On its own line the address is the whole line and is not logged; the words before it are.
        if (layout === "nextline") assert.match(c.err, /claude: If the browser didn't open, visit:\n/, `${style} ${piece}: the words before the address are logged, and the address is not`);
        assert.ok(!c.err.includes("claude.example"), `${layout} ${style} ${piece}: the address is not logged`);
      }
    }
  }
});

test("claude login says why when Claude Code cannot be started at all (the word of the system, never a path)", async () => {
  const c = capture();
  await assert.rejects(login(c.o, { claude: join(data, "no-such-claude"), stdin: new PassThrough(), active: () => true }), (e) => e.code === "claude-login-failed");
  assert.match(c.err, /^claude did not start: ENOENT\n$/);
  assert.ok(!c.err.includes(data), "the path is not in the log");
  // The sign-in's 15-minute limit is cleared when it cannot start: a timer left running keeps the process, and the test run, alive for a quarter of an hour.
  const source = readFileSync(new URL("../claude.mjs", import.meta.url), "utf8");
  assert.match(source, /child\.on\("error", \(err\) => \{\n\s+clearTimeout\(limit\);/);
});

test("claude login asks Claude Code for a plain address (FORCE_HYPERLINK=0), and reads the address alone from one that does not heed it", async () => {
  const heeded = await linkLogin({ FAKE_STYLE: "bel", FAKE_HONORS: "1" });
  assert.match(heeded.c.err, /claude: hyperlinks=0\n/, "Claude Code is started with the setting that turns the escape off");
  assert.equal(heeded.c.out, `GP_CLAUDE_LOGIN_URL=${ADDRESS}\nGP_CLAUDE=active\n`);
  const ignored = await linkLogin({ FAKE_STYLE: "bel", FAKE_HONORS: "0" });
  assert.equal(ignored.c.out, `GP_CLAUDE_LOGIN_URL=${ADDRESS}\nGP_CLAUDE=active\n`, "the reader does not depend on it");
});

test("claude login asks Claude Code for the full address (CLAUDE_CODE_FULL_SIGN_IN_LINK=1): a version that heeds it gives the full address with its state, one that does not gives the compact address, and the reader gives either as it is", async () => {
  const COMPACT_ADDRESS = "https://claude.ai/oauth/authorize?Ab0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJ";
  const heeded = await linkLogin({ FAKE_COMPACT: "honors", FAKE_COMPACT_ADDRESS: COMPACT_ADDRESS, FAKE_LAYOUT: "nextline", FAKE_STYLE: "bel" });
  assert.match(heeded.c.err, /claude: fulllink=1\n/, "Claude Code is started with the switch for the full address");
  assert.equal(heeded.c.out, `GP_CLAUDE_LOGIN_URL=${ADDRESS}\nGP_CLAUDE=active\n`, "a version that heeds it prints the full address");
  const ignored = await linkLogin({ FAKE_COMPACT: "ignores", FAKE_COMPACT_ADDRESS: COMPACT_ADDRESS, FAKE_LAYOUT: "nextline", FAKE_STYLE: "bel" });
  assert.equal(ignored.c.out, `GP_CLAUDE_LOGIN_URL=${COMPACT_ADDRESS}\nGP_CLAUDE=active\n`, "a version that does not prints the compact address, and it is read whole, with its terminal link taken out");
  assert.ok(!CONTROL.test(ignored.c.out));
});

test("claude login: the address line of one stream is not joined to a half line of the other", async () => {
  const { c } = await linkLogin({ FAKE_STYLE: "bel", FAKE_FD: "stderr", FAKE_PIECE: "7", FAKE_STEP_MS: "1" });
  assert.equal(c.out, `GP_CLAUDE_LOGIN_URL=${ADDRESS}\nGP_CLAUDE=active\n`);
  assert.match(c.err, /claude: Opening browser to sign in…\n/, "the greeting, half of it written before the address line of the other stream, is one line");
});

test("claude login gives the first address only: a second address line of Claude Code's is not a second link", async () => {
  const { rc, c } = await linkLogin({ FAKE_STYLE: "bel", FAKE_SECOND: "1" });
  assert.equal(rc, 0);
  assert.equal(c.out, `GP_CLAUDE_LOGIN_URL=${ADDRESS}\nGP_CLAUDE=active\n`, "one address, the first");
  assert.ok(!c.err.includes("SECONDSTATE"), "and the second is not logged either");
});

test("escapes are stripped from every place a chunk can stop, and what an escape cut in two leaves is kept for the next chunk, never passed on", () => {
  const whole = [
    "plain ",
    `\x1b]8;;${ADDRESS}\x07link\x1b]8;;\x07`, // a hyperlink ended by BEL
    `\x1b]8;id=7;${ADDRESS}\x1b\\link\x1b]8;;\x1b\\`, // with parameters, ended by ESC \
    "\x1b[38;5;75m\x1b[4mcolour\x1b[24m\x1b[39m\x1b[2K\x1b[?25l", // CSI
    "\x1b7\x1b(B\x1b=", // other escapes
    "\x1bPdevice string\x1b\\\x1b_apc\x1b\\", // DCS and APC
    "\x9b31mc1 colour\x9d8;;x\x07\x9d8;;\x9c", // C1 forms
    "bell\x07 and bs\x08 and nul\x00 and del\x7f",
    "tab\tcr\r\nend\n",
  ].join("");
  const expected = "plain linklinkcolour" + "c1 colour" + "bell and bs and nul and deltab\tcr\r\nend\n";
  const all = stripEscapes(whole);
  assert.equal(all.text, expected);
  assert.equal(all.rest, "");
  // every cut in two
  for (let k = 0; k <= whole.length; k++) {
    const a = stripEscapes(whole.slice(0, k));
    const b = stripEscapes(a.rest + whole.slice(k));
    assert.equal(a.text + b.text, expected, `cut at ${k}`);
    assert.equal(b.rest, "", `cut at ${k}: nothing is left over at the end`);
    assert.ok(!CONTROL.test(a.text.replace(/[\t\r\n]/g, "")), `cut at ${k}: no control byte is passed on`);
  }
  // one character at a time
  let rest = "";
  let text = "";
  for (const ch of whole) {
    const r = stripEscapes(rest + ch);
    text += r.text;
    rest = r.rest;
  }
  assert.equal(text + rest, expected);
  // a sequence that never ends is dropped when it is longer than a sequence can be, and its text is not kept as an escape for ever
  const never = stripEscapes(`\x1b]8;;${"x".repeat(5000)}`);
  assert.equal(never.rest, "");
  assert.ok(never.text.length > 4000, "the introducer alone is dropped");
  // a broken sequence (an escape inside an OSC that is not the end of it) loses its introducer and no more
  assert.equal(stripEscapes("a\x1b]8;;u\x1b[31mb").text, "a]8;;ub");
  // an escape that is cut at the very end waits
  assert.deepEqual(stripEscapes("ab\x1b"), { text: "ab", rest: "\x1b" });
  assert.deepEqual(stripEscapes("ab\x1b[38;5"), { text: "ab", rest: "\x1b[38;5" });
  assert.deepEqual(stripEscapes("ab\x1b]8;;http"), { text: "ab", rest: "\x1b]8;;http" });
  assert.deepEqual(stripEscapes("ab\x1b]8;;http\x1b"), { text: "ab", rest: "\x1b]8;;http\x1b" });
});

// A stand-in for Claude Code 2.1.356's sign-in and sign-out with made-up values, as it was seen against a made-up server: it keeps a plan's credentials or a key in ~/.claude.json (in CLAUDE_CONFIG_DIR when that
// is set), and once Claude has taken the code it drops the sign-in there was before it asks for the key, so that a refused key leaves none.
const keeps = join(data, "fake-claude-keeps");
writeFileSync(keeps, `#!/usr/bin/env node
const fs = require("node:fs");
const dir = process.env.CLAUDE_CONFIG_DIR;
const [cred, conf] = dir ? [dir + "/.credentials.json", dir + "/.claude.json"] : ["${L.claudeCredentials}", "${L.claudeJson}"];
const read = (p) => { try { return JSON.parse(fs.readFileSync(p, "utf8")); } catch { return {}; } };
const a = process.argv.slice(2).join(" ");
fs.appendFileSync("${data}/args", a + "\\n");
const set = (key, plan) => {
  const c = read(conf); if (key) Object.assign(c, { primaryApiKey: key, customApiKeyResponses: { approved: ["TAIL"], rejected: [] } }); else delete c.primaryApiKey;
  if (key || plan) c.oauthAccount = { of: key ? "console" : "plan" }; fs.writeFileSync(conf, JSON.stringify(c));
  const k = read(cred); if (plan) k.claudeAiOauth = { accessToken: plan }; else delete k.claudeAiOauth; fs.writeFileSync(cred, JSON.stringify(k));
};
if (a === "auth status --json") console.log(JSON.stringify({ loggedIn: Boolean(read(conf).primaryApiKey || read(cred).claudeAiOauth) }));
else if (a === "auth logout") { if (process.env.FAKE_STUCK) process.exit(1); set(); }
else if (a.startsWith("-p ")) { console.log(process.env.FAKE_ANSWER || JSON.stringify({ type: "result", is_error: false })); process.exit(process.env.FAKE_ANSWER ? 1 : 0); }
else {
  console.log("visit:\\nhttps://claude.example/oauth/authorize?code=true&state=abc");
  process.stdin.once("data", (d) => {
    if (String(d).trim() === "bad-code") { console.log("Couldn't log in: That code wasn't accepted."); process.exit(1); }
    set();
    if (String(d).trim() === "no-role") { console.log("Couldn't log in: Request failed with status code 403"); process.exit(1); }
    a.endsWith("--console") ? set("MADE-UP-KEY") : set(null, "MADE-UP-TOKEN");
    process.exit(0);
  });
}
`);
chmodSync(keeps, 0o755);
const json = (p) => JSON.parse(readFileSync(p, "utf8"));
const signIn = async (byUse, code, extra = {}) => {
  const c = capture();
  const stdin = new PassThrough();
  stdin.write(`${code}\n`);
  const active = () => Boolean(json(L.claudeJson).primaryApiKey || json(L.claudeCredentials).claudeAiOauth);
  return { c, end: await login(c.o, { stdin, byUse, claude: keeps, active, ...extra }).catch((e) => e) };
};
/** An agent with nothing but its own things in Claude Code's two files, and then what `set` puts there. */
const agentWith = ({ conf = {}, cred = {}, token } = {}) => {
  mkdirSync(join(data, ".claude"), { recursive: true });
  writeJson(L.claudeJson, { hasCompletedOnboarding: true, mcpServers: { x: { command: "gp" } }, ...conf });
  writeJson(L.claudeCredentials, { mcpOAuth: { y: "kept" }, ...cred });
  rmSync(L.token, { force: true });
  if (token) writeFileAtomic(L.token, token);
  return () => [readFileSync(L.claudeJson, "utf8"), readFileSync(L.claudeCredentials, "utf8"), existsSync(L.token)];
};
const beside = () => readdirSync(join(data, ".gp")).filter((f) => f.startsWith("signin-beside."));
const PLAN = { conf: { oauthAccount: { of: "plan" } }, cred: { claudeAiOauth: { accessToken: "THE-OLD-ONE" } } };

test("a change that fails leaves the sign-in there was, byte for byte: a role that may make no key, no credit, a wrong code, Claude not reached, no answer, given up; and says which", async () => {
  const answer = (o) => ({ FAKE_ANSWER: JSON.stringify({ type: "result", is_error: true, ...o }) });
  const cases = [
    ["no-role", {}, {}, "claude-key-refused", /your role in that Console account may not make an API key/],
    ["bad-code", {}, {}, "claude-login-failed", /the code may be wrong/],
    ["good-code", answer({ api_error_status: 400, result: "Credit balance is too low" }), {}, "claude-no-credit", /no credit/],
    ["good-code", answer({ api_error_status: null, result: "Unable to connect" }), {}, "claude-login-unchecked", /could not be reached/],
    ["good-code", answer({ api_error_status: 401, error: "authentication_failed" }), {}, "claude-login-refused", /did not answer/],
    ["good-code", {}, { wanted: () => false }, "claude-login-failed", /given up/],
  ];
  for (const had of [PLAN, { token: "a-setup-token-of-the-test\n" }]) {
    for (const [code, env, extra, want, words] of cases) {
      const look = agentWith(had);
      const before = look();
      let restarts = 0;
      Object.assign(process.env, env);
      const { c, end } = await signIn(true, code, { ...extra, restart: () => (restarts++, true) }).finally(() => delete process.env.FAKE_ANSWER);
      assert.equal(end.code, want);
      assert.match(end.message, words);
      assert.match(end.message, /the agent keeps the sign-in it had$/);
      assert.deepEqual(look(), before, `${want}: nothing of the agent's was touched`);
      assert.equal(restarts, 0, "and it works on");
      assert.deepEqual(beside(), [], "the folder it was made in is gone, with the key");
      assert.ok(!/MADE-UP|good-code|no-role/.test(c.out + c.err + end.message), "no key, token or code is said");
    }
  }
});

test("a change that works puts the new sign-in in the old one's place, both ways, and leaves the rest of the two files", async () => {
  agentWith(PLAN);
  let restarts = 0;
  const restart = () => (restarts++, true);
  assert.equal((await signIn(true, "good-code", { restart })).end, 0);
  assert.deepEqual(json(L.claudeCredentials), { mcpOAuth: { y: "kept" } });
  assert.deepEqual(json(L.claudeJson), { hasCompletedOnboarding: true, mcpServers: { x: { command: "gp" } }, oauthAccount: { of: "console" }, primaryApiKey: "MADE-UP-KEY", customApiKeyResponses: { approved: ["TAIL"] } });
  assert.equal(statSync(L.claudeJson).mode & 0o777, 0o600);
  assert.equal((await signIn(false, "good-code", { restart })).end, 0);
  assert.deepEqual(json(L.claudeCredentials), { mcpOAuth: { y: "kept" }, claudeAiOauth: { accessToken: "MADE-UP-TOKEN" } });
  assert.equal(json(L.claudeJson).primaryApiKey, undefined, "Claude Code would use the key before the plan");
  assert.deepEqual(json(L.claudeJson).oauthAccount, { of: "plan" });
  assert.equal(restarts, 2);
  agentWith({ token: "a-setup-token-of-the-test\n" });
  process.env.FAKE_ANSWER = JSON.stringify({ type: "result", is_error: true, api_error_status: 429 });
  const limited = await signIn(false, "good-code").finally(() => delete process.env.FAKE_ANSWER);
  assert.equal(limited.end, 0, "an account at its limit has signed in");
  assert.ok(!existsSync(L.token), "a setup token would be used first");
  assert.deepEqual(beside(), []);
});

test("a first sign-in: a plan's is Claude Code's own, as ever, and a Console account's is tried before it is used", async () => {
  agentWith();
  rmSync(join(data, "args"), { force: true });
  assert.equal((await signIn(false, "good-code")).end, 0);
  assert.deepEqual(readFileSync(join(data, "args"), "utf8"), "auth login --claudeai\n");
  agentWith();
  const { end } = await signIn(true, "no-role");
  assert.equal(end.code, "claude-key-refused");
  assert.ok(!/keeps the sign-in/.test(end.message), "there was none");
  assert.equal((await signIn(true, "good-code")).end, 0);
  assert.equal(json(L.claudeJson).primaryApiKey, "MADE-UP-KEY");
});

test("gp claude status and logout know a Console account", async () => {
  const was = process.env.GP_CLAUDE;
  process.env.GP_CLAUDE = keeps;
  const run = async (...argv) => {
    const c = capture();
    await claude(argv, c.o);
    return c;
  };
  try {
    agentWith({ conf: { primaryApiKey: "MADE-UP-KEY" } });
    assert.match((await run("status")).out, /GP_CLAUDE=active/);
    const c = await run("logout");
    assert.match(c.out, /GP_CLAUDE=not-active/);
    assert.match(c.err, /stays in your Claude Console account until you delete it there/);
    assert.ok(!/MADE-UP/.test(c.out + c.err));
    assert.deepEqual(json(L.claudeJson).mcpServers, { x: { command: "gp" } });
  } finally {
    if (was === undefined) delete process.env.GP_CLAUDE;
    else process.env.GP_CLAUDE = was;
  }
});

test("claude logout takes the setup token too, and says so when Claude Code did not sign out or another sign-in is left", () => {
  const opts = { claude: keeps, restart: () => false };
  writeFileAtomic(L.token, "a-setup-token-of-the-test\n");
  process.env.FAKE_STUCK = "1";
  try {
    assert.throws(() => logout(capture().o, opts), (e) => e.code === "claude-logout-failed");
    assert.ok(existsSync(L.token), "nothing else was changed");
  } finally {
    delete process.env.FAKE_STUCK;
  }
  assert.throws(() => logout(capture().o, { ...opts, active: () => true }), (e) => e.code === "claude-logout-failed" && /another tool's/.test(e.message));
  let restarts = 0;
  assert.equal(logout(capture().o, { ...opts, active: () => false, restart: () => (restarts++, true) }), 0);
  assert.equal(restarts, 1, "the agent's session ends, and the entrypoint waits for the next sign-in");
  assert.ok(!existsSync(L.token));
});

test("gp claude login --console is the one option of the sign-in", async () => {
  for (const argv of [["login", "--claudeai"], ["login", "--console", "x"], ["status", "--console"], ["logout", "x"]]) await assert.rejects(claude(argv, capture().o), (e) => e.code === "usage", argv.join(" "));
});
