// A setup token pasted while Claude is slow, down or not reached: the real `gp claude token`, with a stand-in for Claude Code whose answers have the shape Claude Code 2.1.357 gives for a server error, a refused
// connection and a refused token.
//
// What the customer sees when this is wrong: they paste a good token and read "Claude did not accept the token; make a new one". They make one, paste it, and read the same, until Claude is back.
//
// The promise: "It is checked once" (docs/quick-start.md:78), and GP_ERROR=claude-token-invalid is the answer for "a rejected Claude token" (docs/plans/p2-buildout-plan.md:561). Nobody has rejected this one, and
// Claude Code says so itself: "This is a server-side issue, usually temporary".
//
// The sequence: the check runs Claude Code once with the token. Every error that is no 401 and no 429 is "invalid" (docker/gp/claude.mjs:102), and so is a run that the time limit ended (:113); all of them are told in the
// words of a refused token (:125).
// Made-up values only.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const data = mkdtempSync(join(tmpdir(), "gp-token-"));
process.env.GP_DATA = data;
process.env.GP_CLAUDE = join(data, "stand-in-claude");
const { L } = await import("../layout.mjs");
const { token, tryToken } = await import("../claude.mjs");
const GP = new URL("../gp.mjs", import.meta.url).pathname;
mkdirSync(L.home, { recursive: true });
test.after(() => rmSync(data, { recursive: true, force: true }));

const TOKEN = `made-up-token-${"x".repeat(40)}`;
const answers = (script) => (writeFileSync(process.env.GP_CLAUDE, `#!/bin/sh\n${script}\n`), chmodSync(process.env.GP_CLAUDE, 0o755), rmSync(L.token, { force: true }));
/** Claude Code's answer to a request that failed, and its exit code. */
const failed = (api_error_status, result) => `cat <<'EOF'\n${JSON.stringify({ type: "result", subtype: "success", is_error: true, api_error_status, result, terminal_reason: "api_error" })}\nEOF\nexit 1`;
/** What the person reads after they gave the token to `gp claude token`. */
const paste = () => spawnSync(process.execPath, [GP, "claude", "token"], { input: `${TOKEN}\n`, encoding: "utf8" }).stdout;
const CALLED_BAD = /claude-token-invalid|did not accept|make a new one/;

test("a token that Claude takes is kept, and one that Claude refuses is called bad", () => {
  answers(`echo '${JSON.stringify({ type: "result", subtype: "success", is_error: false, result: "OK" })}'`);
  assert.equal(paste(), "GP_INTERFACE=1\nGP_CLAUDE=active\n");
  assert.equal(readFileSync(L.token, "utf8"), `${TOKEN}\n`);
  answers(failed(401, "Failed to authenticate. API Error: 401 OAuth access token is invalid."));
  assert.match(paste(), CALLED_BAD);
  assert.equal(existsSync(L.token), false);
});

for (const [when, status, words] of [
  ["Claude is overloaded", 529, "API Error: 529 Overloaded. This is a server-side issue, usually temporary — try again in a moment."],
  ["Claude has a fault", 500, "API Error: 500 Internal server error. This is a server-side issue, usually temporary — try again in a moment."],
  ["Claude is not reached", null, "API Error: Connection refused — a firewall or proxy may be blocking it (ECONNREFUSED)"],
]) {
  test(`a good token pasted while ${when} is not called bad`, () => {
    answers(failed(status, words));
    const read = paste();
    assert.match(read, /^GP_ERROR=/m, "the person is told that it did not work");
    assert.doesNotMatch(read, CALLED_BAD, `the token is good and ${when}, and the person reads: ${/^GP_ERROR_MESSAGE=(.*)$/m.exec(read)?.[1]}`);
  });
}

test("a good token whose check gets no answer within its time is not called bad", async () => {
  answers("exec sleep 60");
  const err = await token({ header() {}, kv() {}, log() {} }, { stdin: () => `${TOKEN}\n`, tryIt: (t) => tryToken(t, 300) }).then(() => null, (e) => e);
  assert.ok(err, "the person is told that it did not work");
  assert.doesNotMatch(`${err.code} ${err.message}`, CALLED_BAD, `the token is good and Claude did not answer in time, and the person reads: ${err.message}`);
});
