// gp claude: the agent's Claude sign-in, with no terminal.
//
//   gp claude status   GP_CLAUDE=active or GP_CLAUDE=not-active
//   gp claude login    Claude Code's own sign-in, way A: prints
//                      GP_CLAUDE_LOGIN_URL=<address>, then reads the code the
//                      user got there from stdin (one line; an empty line
//                      is no code, and fails), and ends with
//                      GP_CLAUDE=active, or GP_ERROR=claude-login-failed.
//                      Keep stdin open until the address is shown: the code
//                      goes to the same sign-in that printed it. With stdin
//                      closed before a code, or no code in 15 minutes, it fails.
//                      It is the owner's Claude plan. With --console it is
//                      their own Claude Console account instead, which costs
//                      by use and loads no claude.ai connectors: Claude Code
//                      makes an API key there and keeps it in its own file
//                      (~/.claude.json, 0600). Each takes the other's place,
//                      and only once it has worked: Claude Code drops the
//                      sign-in it had before it has the new one, so this
//                      signs in beside it, in a folder of its own, asks
//                      Claude one short question with it, and then puts it in
//                      place. Until then, and when it fails, the agent works
//                      on with the sign-in it had. GP_ERROR says why it
//                      failed: claude-login-failed (the code),
//                      claude-key-refused (the owner's role in the Console
//                      account may not make an API key), claude-no-credit,
//                      claude-login-unchecked (Claude was not reached; exit
//                      75) or claude-login-refused.
//   gp claude logout   signs the agent out, whichever way it signed in, the
//                      setup token too: GP_CLAUDE=not-active, and the agent
//                      waits for a new sign-in. GP_ERROR=claude-logout-failed
//                      when Claude Code did not sign out or a sign-in that is
//                      not its own is left (a federation's, another tool's).
//   gp claude token    a setup token (claude setup-token) on stdin, way B. It
//                      is tried once (one short claude -p) before it is kept
//                      in the volume (0600); GP_CLAUDE=active, or
//                      GP_ERROR=claude-token-invalid. A token whose account is
//                      at its usage limit signed in, so it is kept, with
//                      GP_CLAUDE=limited and GP_ERROR=claude-usage-limit
//                      (exit 75: try later, the token is good). When Claude is
//                      down, slow or not reached the token was not checked: it
//                      is not kept, and GP_ERROR=claude-token-unchecked (exit
//                      75: try the same token again). Never printed.
//   gp claude signin-buzz  the owner's sign-in over Buzz, for a hosted agent: it opens the owner's DM, posts the sign-in link there and gives Claude's sign-in the code the owner pastes back
//                      (signin.mjs). It ends when the agent is signed in, in any way.
//   gp claude model    the model and effort the agent's claude runs at:
//                      GP_CLAUDE_MODEL=<model> and GP_CLAUDE_EFFORT=<level>
//                      ("default" for Claude Code's own default). The image
//                      sets claude-opus-5-5 at medium once (setup.mjs).
//   gp claude model <model> [--effort <level>]
//   gp claude model --effort <level>
//                      picks others, in Claude Code's own settings
//                      (~/.claude/settings.json: model, and the effort per
//                      model, modelSettings.<model>.effortLevel), which the
//                      image then never changes. <model> is a full model id
//                      such as claude-sonnet-5-5 (or claude-opus-5-5[1m]); an
//                      alias such as opus is refused, since Claude Code reads
//                      the effort under the full id and a full-id entry beats
//                      an alias's. <level> is low, medium, high, xhigh or max;
//                      "default" for either takes the key out. An effort alone
//                      is for the model set now, which must be a full id. A
//                      settings file that is not a JSON object is refused, and
//                      nothing is written.
//                      On a box with the managed baseline (GP_MANAGED_BASELINE=1)
//                      whose managed settings set the model, the user's settings
//                      are not read for it: the pick is staged as the client
//                      drop-in's candidate (managed.mjs) instead, and takes effect
//                      once the root helper installs it. "default" stages an empty
//                      drop-in, which leaves the managed settings' own model.
//                      On a box whose managed settings lock both (managed.mjs,
//                      managedLock) the choice is not the owner's: with no
//                      argument it shows the locked values and
//                      GP_CLAUDE_MODEL_LOCKED=yes, and any pick fails with
//                      model-locked, writes nothing and restarts nothing.
// After a new sign-in or model the agent's claude restarts to use it, and
// resumes its conversation.
import { spawn, execFile, execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, unlinkSync } from "node:fs";
import { dirname, join } from "node:path";
import { StringDecoder } from "node:string_decoder";
import { GpError } from "./out.mjs";
import { L, PLUGIN_ID } from "./layout.mjs";
import { CLAUDE_DEFAULTS, dropEffort, effortOf, readJson, setEffort, writeFileAtomic, writeJson } from "./setup.mjs";
import { CLIENT_EFFORTS, flagged as managedBaseline, managedLock, managedModel, managedSetsModel, stageClient } from "./managed.mjs";
import { claudeActive } from "./status.mjs";
import { firstLine, readStdin, restartAgent } from "./agentctl.mjs";
import { signedInFast } from "./signedin.mjs";

const CLAUDE = () => process.env.GP_CLAUDE || "claude";
const TOKEN_SHAPE = /^[A-Za-z0-9_\-.]{20,400}$/;

/**
 * The trial's claude arguments. It runs without the plugin and with no MCP
 * server: the plugin's channel would otherwise log in to the relay from the
 * trial, without the owner's tag (which only the agent's own start passes
 * on), and be refused, or hear messages meant for the agent.
 */
export const tokenTrialArgs = () => [
  "-p",
  "Reply with the single word OK.",
  "--max-turns",
  "1",
  "--output-format",
  "json",
  "--strict-mcp-config",
  "--settings",
  JSON.stringify({ enabledPlugins: { [PLUGIN_ID]: false } }),
];

/** The exit code of a token that signed in while its account is at its usage limit, and of one that could not be checked: EX_TEMPFAIL, try later. */
export const LIMITED_EXIT = 75;

/**
 * What the trial's JSON answer says of the token: "ok" when it was accepted, "limited" when Claude
 * answered that the account is at its usage limit (HTTP 429, or the error rate_limit: the token signed
 * in), "unchecked" when nobody judged the token (a server error, HTTP 5xx, or an error with no HTTP
 * status: Claude was not reached), and "invalid" for anything else (401, authentication_failed, no
 * answer). is_error is true for all of these, so it decides only that the answer was not "ok".
 */
export function trialVerdict(stdout) {
  let j;
  try {
    j = JSON.parse(stdout);
  } catch {
    return "invalid";
  }
  if (j === null || typeof j !== "object" || Array.isArray(j) || j.type !== "result") return "invalid";
  if (j.api_error_status === 429 || j.error === "rate_limit") return "limited";
  if (j.api_error_status === 401 || j.error === "authentication_failed") return "invalid";
  if (j.is_error !== true) return "ok";
  return (j.api_error_status ?? null) === null || j.api_error_status >= 500 ? "unchecked" : "invalid";
}

/** One short request with the token; resolves "ok", "limited", "unchecked" or "invalid" (trialVerdict); "unchecked" too when the time was up. A claude that exits non-zero still has its answer read: it does so on any API error. */
export async function tryToken(token, timeoutMs = 120_000) {
  return new Promise((resolve) => {
    execFile(
      CLAUDE(),
      tokenTrialArgs(),
      { env: { ...process.env, CLAUDE_CODE_OAUTH_TOKEN: token }, timeout: timeoutMs, cwd: L.home },
      (err, stdout) => {
        if (err?.killed) return resolve("unchecked");
        if (err && (typeof stdout !== "string" || stdout === "")) return resolve("invalid");
        resolve(trialVerdict(stdout));
      },
    );
  });
}

export async function token(out, { stdin = readStdin, tryIt = tryToken } = {}) {
  const t = firstLine(stdin()).trim();
  if (!TOKEN_SHAPE.test(t)) throw new GpError("claude-token-invalid", "that is not a Claude setup token (make one with: claude setup-token)");
  out.log("trying the token once");
  const verdict = await tryIt(t);
  if (verdict === "unchecked") throw new GpError("claude-token-unchecked", "Claude could not be reached or did not answer, so the token was not checked and is not kept; try the same token again in a few minutes", LIMITED_EXIT);
  if (verdict !== "ok" && verdict !== "limited") throw new GpError("claude-token-invalid", "Claude did not accept the token; make a new one with: claude setup-token");
  writeFileAtomic(L.token, t + "\n", 0o600);
  if (verdict === "limited") {
    out.kv("CLAUDE", "limited");
    if (restartAgent()) out.log("the agent restarts to use the new sign-in");
    throw new GpError("claude-usage-limit", "the token is good and is kept, but its Claude account is at its usage limit: the agent answers once the limit resets; do not make a new token", LIMITED_EXIT);
  }
  out.kv("CLAUDE", "active");
  if (restartAgent()) out.log("the agent restarts to use the new sign-in");
  return 0;
}

const URL_RE = /(https:\/\/\S+\/oauth\/authorize\?\S+)/;

// Claude Code writes its link as a terminal hyperlink (OSC 8: ESC ] 8 ; params ; URL BEL, the text, ESC ] 8 ; ; BEL) when its environment says the terminal can show one (TERM_PROGRAM=tmux from tmux 3.4,
// iTerm.app, LC_TERMINAL, WT_SESSION, a JetBrains terminal, FORCE_HYPERLINK), and with colour codes besides. Read as it is, the link is the address, a BEL, the address again and the closing escape, and its
// `state` is not the one the owner's code ends with. The escapes are taken out before the link is looked for. A sequence is one of these (ECMA-48), with the 7-bit introducer or the C1 character:
const COMPLETE = new RegExp(
  [
    "(?:\\x1b\\[|\\x9b)[0-?]*[ -/]*[@-~]", // CSI: colours, cursor moves
    "(?:\\x1b\\]|\\x9d)[^\\x07\\x1b\\x9c]*(?:\\x07|\\x1b\\\\|\\x9c)", // OSC: ends with BEL or ST (ESC \)
    "(?:\\x1b[PX^_]|[\\x90\\x98\\x9e\\x9f])[^\\x1b\\x9c]*(?:\\x1b\\\\|\\x9c)", // DCS, SOS, PM, APC: end with ST
    "\\x1b[ -/]*[0-OQ-WYZ\\\\`-~]", // any other: ESC 7, ESC ( B, a lone ST
  ].join("|"),
  "y",
);
// The start of one of them that has not ended yet: a chunk of output can stop anywhere, in the middle of an escape.
const CUT = [/^(?:\x1b\[|\x9b)[0-?]*[ -/]*$/, /^(?:\x1b\]|\x9d)[^\x07\x1b\x9c]*\x1b?$/, /^(?:\x1b[PX^_]|[\x90\x98\x9e\x9f])[^\x1b\x9c]*\x1b?$/, /^\x1b[ -/]*$/];
const INTRODUCER = /[\x1b\x90\x98\x9b\x9d\x9e\x9f]/;
const CUT_MAX = 4096;

/**
 * The text of some output of a program, with its terminal escapes taken out and every control character but the line ends and the tab. Returns { text, rest }: `rest` is an escape that the
 * input stopped inside of, to be put in front of the next chunk, and is never part of `text`.
 */
export function stripEscapes(input) {
  let text = "";
  let i = 0;
  while (i < input.length) {
    const c = input[i];
    if (!INTRODUCER.test(c)) {
      if (c === "\n" || c === "\r" || c === "\t" || (c >= " " && c !== "\x7f" && !(c >= "\x80" && c <= "\x9f"))) text += c;
      i++;
      continue;
    }
    COMPLETE.lastIndex = i;
    const m = COMPLETE.exec(input);
    if (m) {
      i += m[0].length;
      continue;
    }
    const tail = input.slice(i);
    if (tail.length <= CUT_MAX && CUT.some((re) => re.test(tail))) return { text, rest: tail };
    i++; // not an escape that can still end: the introducer alone is dropped
  }
  return { text, rest: "" };
}

/** What a stream of the program's output gives to `onLine`: each of its lines, with the escapes out, and with a character or an escape that a chunk cut in two put back together. */
function lineReader(onLine) {
  const decoder = new StringDecoder("utf8");
  let rest = "";
  let buf = "";
  return (chunk) => {
    const clean = stripEscapes(rest + decoder.write(chunk));
    rest = clean.rest;
    buf += clean.text;
    let i;
    while ((i = buf.search(/[\r\n]/)) >= 0) {
      const line = buf.slice(0, i);
      buf = buf.slice(i + 1);
      onLine(line);
    }
  };
}

// What Claude Code 2.1.356 prints when the owner's role may not make the key ("Couldn't log in: Request failed with status code 403"); a code that is wrong has words of its own.
const NO_KEY = /status code 403\b/;

/** Claude Code's sign-in program, from its link to its end: resolves { code, signal, noKey }; noKey says that it took the owner's code and Claude then made no API key for it (HTTP 403: the role). */
function runLogin(out, { claude, stdin, timeoutMs, byUse, env = {} }) {
  return new Promise((resolve, reject) => {
    // FORCE_HYPERLINK=0 asks Claude Code for a plain address; the reader above does not depend on it. CLAUDE_CODE_FULL_SIGN_IN_LINK=1 asks 2.1.337 for the full address, with its `state`, and not the compact one
    // that it prints otherwise (a version that has no such switch ignores it, and signin.mjs reads the compact one too).
    const child = spawn(claude, ["auth", "login", byUse ? "--console" : "--claudeai"], { stdio: ["pipe", "pipe", "pipe"], env: { ...process.env, CLAUDE_CODE_OAUTH_TOKEN: "", BROWSER: "true", FORCE_HYPERLINK: "0", CLAUDE_CODE_FULL_SIGN_IN_LINK: "1", ...env } });
    let shown = false;
    let noKey = false;
    // Each stream has its own reader: a line of one is never joined to a half line of the other. The address counts when its line has ended, never from a chunk that stops inside it.
    const onLine = (line) => {
      if (byUse && NO_KEY.test(line)) noKey = true;
      const m = line.match(URL_RE);
      if (m && !shown) {
        shown = true;
        out.kv("CLAUDE_LOGIN_URL", m[1]);
      } else if (line.trim() && !m) out.log(`claude: ${line.trim().replace(/Paste code here if prompted >\s*/, "")}`);
    };
    child.stdout.on("data", lineReader(onLine));
    child.stderr.on("data", lineReader(onLine));
    // The code: the first line on our stdin goes to claude's, once the address is out.
    let sent = false;
    let pending = "";
    stdin.on("data", (d) => {
      if (sent) return;
      pending += d.toString("utf8");
      const nl = pending.indexOf("\n");
      if (nl < 0) return;
      const code = pending.slice(0, nl).trim();
      pending = "";
      // An empty line is no code: the sign-in ends, failed, at once.
      if (!code) {
        sent = true;
        return end();
      }
      const send = () => {
        if (sent) return;
        sent = true;
        child.stdin.write(code + "\n");
      };
      if (shown) send();
      else {
        const wait = setInterval(() => {
          if (shown || child.exitCode !== null) {
            clearInterval(wait);
            send();
          }
        }, 100);
      }
    });
    // No code (stdin closed first), or none in time: the sign-in ends, failed.
    const end = () => {
      child.stdin.end();
      child.kill("SIGTERM");
      setTimeout(() => child.exitCode === null && child.kill("SIGKILL"), 3000).unref();
    };
    stdin.on("end", () => {
      if (!sent) end();
    });
    const limit = setTimeout(end, timeoutMs);
    child.on("error", (err) => {
      clearTimeout(limit);
      out.log(`claude did not start: ${err?.code ?? "error"}`);
      reject(new GpError("claude-login-failed", "could not run claude auth login"));
    });
    // Its last words may still be on their way when it has ended: `close` comes after them, and is not waited for long.
    child.on("exit", (code, signal) => {
      clearTimeout(limit);
      stdin.pause?.();
      const finish = () => (clearTimeout(late), resolve({ code, signal, noKey }));
      const late = setTimeout(finish, 1000);
      child.once("close", finish);
    });
  });
}

/** One short request with the sign-in that Claude Code keeps in `dir`; resolves what trialVerdict says, or "no-credit". */
export function trySignIn(dir, { claude = CLAUDE(), timeoutMs = 90_000 } = {}) {
  return new Promise((resolve) => {
    execFile(claude, tokenTrialArgs(), { env: { ...process.env, CLAUDE_CODE_OAUTH_TOKEN: "", CLAUDE_CONFIG_DIR: dir }, timeout: timeoutMs, cwd: dir }, (err, stdout) => {
      if (err?.killed) return resolve("unchecked");
      const verdict = trialVerdict(stdout);
      resolve(verdict !== "ok" && /credit balance/i.test(stdout ?? "") ? "no-credit" : verdict);
    });
  });
}

/**
 * Puts the sign-in that Claude Code keeps in `dir` in the agent's own files, and then takes the other kind out of them: at no moment is there none. Everything else in the two files stays (the MCP servers and
 * their sign-ins, the projects). False, and nothing written, when there is no sign-in of the kind in `dir`.
 */
export function putInPlace(dir, { byUse }) {
  const made = readJson(join(dir, ".claude.json"));
  const plan = readJson(join(dir, ".credentials.json")).claudeAiOauth;
  if (byUse ? !made.primaryApiKey : !plan?.accessToken) return false;
  const config = () => {
    const c = readJson(L.claudeJson);
    // The key, and whose sign-in it is.
    for (const k of ["primaryApiKey", "savedApiKeyAccount", "oauthAccount"]) {
      if (made[k] === undefined) delete c[k];
      else c[k] = made[k];
    }
    // Claude Code asks a person before it uses a key it has not seen; its sign-in has said yes to the one it made.
    const yes = made.customApiKeyResponses?.approved ?? [];
    if (yes.length) {
      const had = c.customApiKeyResponses ?? {};
      c.customApiKeyResponses = { ...had, approved: [...new Set([...(had.approved ?? []), ...yes])] };
    }
    writeJson(L.claudeJson, c);
  };
  const credentials = () => {
    const c = readJson(L.claudeCredentials);
    if (byUse) delete c.claudeAiOauth;
    else c.claudeAiOauth = plan;
    writeJson(L.claudeCredentials, c);
  };
  for (const step of byUse ? [config, credentials] : [credentials, config]) step();
  rmSync(L.token, { force: true }); // Claude Code would use a setup token before either
  return true;
}

/** gp claude login: the owner's plan, or with `byUse` their Console account. `had` says whether the agent has a sign-in now, which stays until the new one has worked; `wanted` whether the caller still waits for this one. */
export async function login(out, { claude = CLAUDE(), stdin = process.stdin, active = claudeActive, timeoutMs = 15 * 60 * 1000, byUse = false, had = signedInFast, tryIt = trySignIn, restart = restartAgent, wanted = () => true } = {}) {
  const keeps = had();
  const fail = (code, message, exit) => new GpError(code, `${message}${keeps ? "; the agent keeps the sign-in it had" : ""}`, exit);
  const notFinished = ({ code, signal }) => {
    out.log(`claude ended with ${code === null ? `signal ${signal}` : `code ${code}`}`);
    return fail("claude-login-failed", "the sign-in did not finish; the code may be wrong, incomplete or expired, so start again for a new address");
  };
  const done = () => {
    out.kv("CLAUDE", "active");
    if (restart()) out.log("the agent restarts to use the new sign-in");
    return 0;
  };
  // A first sign-in with a plan has nothing to take the place of: Claude Code keeps it where it belongs by itself.
  if (!byUse && !keeps) {
    const end = await runLogin(out, { claude, stdin, timeoutMs, byUse });
    if (end.code !== 0 || !active()) throw notFinished(end);
    try {
      unlinkSync(L.token);
    } catch {
      // none
    }
    return done();
  }
  mkdirSync(dirname(L.signinBeside), { recursive: true });
  const dir = mkdtempSync(L.signinBeside); // 0700
  try {
    const end = await runLogin(out, { claude, stdin, timeoutMs, byUse, env: { CLAUDE_CONFIG_DIR: dir } });
    if (end.noKey) throw fail("claude-key-refused", "Claude took the code, but your role in that Console account may not make an API key, which this sign-in needs: ask an admin of the account for the Developer or the Claude Code role, or use your Claude plan");
    if (end.code !== 0) throw notFinished(end);
    out.log("trying the new sign-in once");
    const verdict = await tryIt(dir, { claude });
    if (verdict === "no-credit") throw fail("claude-no-credit", "the sign-in worked, but that account has no credit, so Claude does not answer with it: add credit in the Claude Console, then sign in again");
    if (verdict === "unchecked") throw fail("claude-login-unchecked", "Claude could not be reached or did not answer, so the new sign-in was not checked and is not used; sign in again in a few minutes", LIMITED_EXIT);
    if (verdict !== "ok" && verdict !== "limited") throw fail("claude-login-refused", "the sign-in worked, but Claude did not answer with it, so it is not used");
    if (!wanted()) throw fail("claude-login-failed", "the sign-in was given up before it had worked");
    if (!putInPlace(dir, { byUse })) throw fail("claude-login-refused", "Claude Code kept the new sign-in in a way that this version does not know, so it is not used");
    if (verdict === "limited") out.log("that account is at its usage limit now: the agent answers once the limit resets");
    return done();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** gp claude logout: Claude Code's own sign-out, and the setup token's file; the agent's session then ends, and the entrypoint waits for a new sign-in. */
export function logout(out, { claude = CLAUDE(), active = claudeActive, restart = restartAgent } = {}) {
  const madeKey = Boolean(readJson(L.claudeJson).primaryApiKey);
  try {
    execFileSync(claude, ["auth", "logout"], { env: { ...process.env, CLAUDE_CODE_OAUTH_TOKEN: "" }, stdio: "ignore", timeout: 60_000 });
  } catch (err) {
    out.log(`claude ended with ${err?.signal ? `signal ${err.signal}` : `code ${err?.status ?? err?.code ?? "unknown"}`}`);
    throw new GpError("claude-logout-failed", "Claude Code did not sign out; nothing else was changed");
  }
  rmSync(L.token, { force: true });
  if (active()) throw new GpError("claude-logout-failed", "a Claude sign-in that Claude Code did not make is still there (a federation's, or another tool's profile): sign out where it was made");
  out.kv("CLAUDE", "not-active");
  if (madeKey) out.log("the API key that Claude Code made stays in your Claude Console account until you delete it there");
  if (restart()) out.log("the agent waits for a new sign-in");
  return 0;
}

// A full model id, with an optional date (-YYYYMMDD or @YYYYMMDD) and [1m].
// Claude Code reads the effort under the plain id (group 1): an entry under
// claude-opus-5-5[1m] loses to one under claude-opus-5-5, and so does an alias's.
const MODEL_ID = /^(claude-[a-z0-9]+(?:-[a-z0-9]+)*?)(?:-\d{8}|@\d{8})?(?:\[1m\])?$/;
export const EFFORTS = ["low", "medium", "high", "xhigh", "max"];

/** The modelSettings key Claude Code reads a model's effort from, or null for what is not a full model id. */
export function effortKey(m) {
  const r = typeof m === "string" && m.length <= 100 ? MODEL_ID.exec(m) : null;
  return r ? r[1] : null;
}

/** ~/.claude/settings.json, strictly: {} when there is none, else a JSON object, or a bad-settings refusal. */
function readSettingsStrict() {
  if (!existsSync(L.claudeSettings)) return {};
  let v;
  try {
    const text = readFileSync(L.claudeSettings, "utf8");
    v = text.trim() ? JSON.parse(text) : {};
  } catch {
    throw new GpError("bad-settings", `${L.claudeSettings} is not valid JSON; fix it by hand first (nothing was written)`);
  }
  if (!v || typeof v !== "object" || Array.isArray(v)) throw new GpError("bad-settings", `${L.claudeSettings} is not a JSON object; fix it by hand first (nothing was written)`);
  return v;
}

/** The client candidate the agent wrote last, or undefined. */
function clientCandidate() {
  try {
    const v = JSON.parse(readFileSync(L.managedClient, "utf8"));
    return v && typeof v === "object" && !Array.isArray(v) ? v : undefined;
  } catch {
    return undefined;
  }
}

/** gp claude model on a box whose managed settings set the model: the pick goes to the client candidate, and the owner's record is kept as everywhere else. */
function managedPick(want, effort, out, { env, now }) {
  const have = clientCandidate();
  if (want !== undefined || effort !== undefined) {
    const m = want !== undefined ? want : have?.model;
    if (effort !== undefined && (want === "default" || !effortKey(m)))
      throw new GpError("effort-needs-model", `Claude Code keeps an effort per model: name a full model id too, for example gp claude model ${CLAUDE_DEFAULTS.model} --effort ${effort}`);
    // The client drop-in takes fewer efforts than the user's settings do (no max).
    if (effort !== undefined && effort !== "default" && !CLIENT_EFFORTS.includes(effort)) throw new GpError("bad-effort", `on this box the effort is one of ${CLIENT_EFFORTS.join(", ")}, or default`);
    const obj = {};
    if (want !== "default" && m !== undefined) obj.model = m;
    if (effort !== undefined && effort !== "default") {
      obj.effortLevel = effort;
      obj.modelSettings = { [effortKey(m)]: { effortLevel: effort } };
    }
    const st = stageClient(obj, { env });
    const seen = readJson(L.claudeDefaults);
    if (want !== undefined) seen.model = { owner: want, at: now.toISOString() };
    if (effort !== undefined) seen.effort = { owner: effort, model: effortKey(m) ?? undefined, at: now.toISOString() };
    writeJson(L.claudeDefaults, seen);
    out.log(st.state === "unchanged" ? "that is the client drop-in already in place" : "staged for the root helper: it takes effect once the helper installs it, at the agent's next restart");
  }
  const eff = managedModel(env, { over: clientCandidate() });
  out.kv("CLAUDE_MODEL", eff.model ?? "default");
  const key = effortKey(eff.model);
  out.kv("CLAUDE_EFFORT", eff.model === undefined ? "default" : key ? eff.modelSettings[key]?.effortLevel ?? eff.effortLevel ?? "default" : "unknown");
  return 0;
}

/** gp claude model on a box that locks both: shows them and whose they are, and refuses every pick before anything is read, written or restarted. */
function lockedModel(lock, picking, out) {
  if (picking) throw new GpError("model-locked", "The model and effort of this agent are set by whoever runs this box, so its owner cannot change them here; nothing was changed.");
  out.kv("CLAUDE_MODEL", lock.model);
  // auto and unset both leave the effort to the model's own default.
  out.kv("CLAUDE_EFFORT", ["auto", "unset"].includes(lock.effort) ? "default" : lock.effort);
  out.kv("CLAUDE_MODEL_LOCKED", "yes");
  out.log("the model and effort are set by whoever runs this box, and cannot be changed here");
  return 0;
}

/** gp claude model [<model>] [--effort <level>]: shows, or picks, the model and effort. */
export function model(argv, out, { restart = restartAgent, now = new Date(), env = process.env } = {}) {
  let want;
  let effort;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--effort") {
      if (effort !== undefined || i + 1 >= argv.length) throw new GpError("usage", "usage: gp claude model [<model>] [--effort <level>]", 2);
      effort = argv[++i];
    } else if (want === undefined && !a.startsWith("-")) want = a;
    else throw new GpError("usage", "usage: gp claude model [<model>] [--effort <level>]", 2);
  }
  const lock = managedLock(env);
  if (lock) return lockedModel(lock, want !== undefined || effort !== undefined, out);
  if (want !== undefined && want !== "default" && !effortKey(want))
    throw new GpError("bad-model", `use a full model id such as claude-sonnet-5-5 or ${CLAUDE_DEFAULTS.model}, not ${want.slice(0, 100)} (an alias is not taken: Claude Code reads the effort under the full id)`);
  if (effort !== undefined && effort !== "default" && !EFFORTS.includes(effort)) throw new GpError("bad-effort", `the effort is one of ${EFFORTS.join(", ")}, or default`);
  if (managedBaseline(env) && managedSetsModel(env)) return managedPick(want, effort, out, { env, now });
  const s = readSettingsStrict();
  if (s.modelSettings !== undefined && (typeof s.modelSettings !== "object" || s.modelSettings === null || Array.isArray(s.modelSettings)))
    throw new GpError("bad-settings", `modelSettings in ${L.claudeSettings} is not an object; fix it by hand first`);
  // Claude Code keeps an effort per model, under its plain id: the model named,
  // else the one set now.
  const target = effortKey(want !== undefined && want !== "default" ? want : want === undefined ? s.model : undefined);
  if (effort !== undefined && !target)
    throw new GpError("effort-needs-model", `Claude Code keeps an effort per model: name a full model id too, for example gp claude model ${CLAUDE_DEFAULTS.model} --effort ${effort}`);
  if (want !== undefined || effort !== undefined) {
    const seen = readJson(L.claudeDefaults);
    if (want !== undefined) {
      if (want === "default") delete s.model;
      else s.model = want;
      // The owner's pick: the image's setup never sets this again.
      seen.model = { owner: want, at: now.toISOString() };
    }
    if (effort !== undefined) {
      if (effort === "default") dropEffort(s, target);
      else setEffort(s, target, effort);
      if (target === CLAUDE_DEFAULTS.model) seen.effort = { owner: effort, at: now.toISOString() };
    }
    writeJson(L.claudeSettings, s);
    writeJson(L.claudeDefaults, seen);
  }
  out.kv("CLAUDE_MODEL", s.model ?? "default");
  // For a model set by hand as an alias, the effort Claude Code uses cannot be told from here.
  const shown = s.model === undefined ? "default" : effortKey(s.model) ? effortOf(s, effortKey(s.model)) || "default" : "unknown";
  out.kv("CLAUDE_EFFORT", shown);
  if ((want !== undefined || effort !== undefined) && restart()) out.log("the agent restarts to use it, and resumes its conversation");
  return 0;
}

export async function claude(argv, out) {
  const [sub, ...rest] = argv;
  if (sub === "model") {
    out.header();
    return model(rest, out);
  }
  const byUse = sub === "login" && rest.length === 1 && rest[0] === "--console";
  if (!["status", "login", "logout", "token", "signin-buzz"].includes(sub) || (rest.length && !byUse)) throw new GpError("usage", "usage: gp claude status | login [--console] | logout | token | signin-buzz | model [<model>] [--effort <level>]", 2);
  if (sub === "signin-buzz") return await (await import("./signin.mjs")).signinBuzz(out);
  out.header();
  if (sub === "status") {
    out.kv("CLAUDE", claudeActive() ? "active" : "not-active");
    return 0;
  }
  if (sub === "token") return await token(out);
  if (sub === "logout") return logout(out);
  out.log(
    byUse
      ? "your own Claude Console account: it costs by use, billed to you by Claude, and claude.ai connectors (mail, calendar, files) do not load with it"
      : "your Claude plan (to pay by use with your own Claude Console account instead: gp claude login --console; claude.ai connectors do not load with it)",
  );
  return await login(out, { byUse });
}
