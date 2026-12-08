#!/usr/bin/env node
// A stand-in for `claude auth login` for signin.test: it prints the address the way Claude Code does, as the test asks through its environment, reads the code from stdin and accepts "good-code".
//   FAKE_ADDRESS   the address
//   FAKE_STYLE     plain | bel (a terminal hyperlink, ended by BEL) | st (the same, ended by ESC \ and with parameters) | colour (colour codes around it)
//   FAKE_HONORS    1: a FORCE_HYPERLINK=0 in the environment gives the plain address, as Claude Code's does
//   FAKE_PIECE     the bytes written at a time (0: all at once), FAKE_STEP_MS the wait between pieces
//   FAKE_FD        stdout (default) or stderr: where the address line goes; the greeting is on stdout either way, with no line end until the address line is out
//   FAKE_LAYOUT    inline (default: "visit: <address>" on one line, as Claude Code 2.1.314 prints it) | nextline ("visit:" and the address on the next line, as 2.1.337 does)
//   FAKE_SECOND    1: a second address line follows the first, with another state
//   FAKE_LIFE_MS   a number of milliseconds after which it ends 1 whatever it is waiting for, so that a test that leaves one behind does not keep its own process alive
//   FAKE_COMPACT   honors | ignores: the address printed is FAKE_COMPACT_ADDRESS (the compact address of 2.1.337) instead of FAKE_ADDRESS, as 2.1.337 does unless it is asked for the full one with
//                  CLAUDE_CODE_FULL_SIGN_IN_LINK=1 ("honors" prints FAKE_ADDRESS then; "ignores" is a version with no such switch, and prints the compact one whatever it is asked)
//   FAKE_NONCE     1: the address ends with `&nonce=<its own process id>`, and the code it accepts is its own: GOODCODE0123456789012345678-<its process id>, with or without a `#` and a state after it, as Claude Code's
//                  own sign-in accepts a code that is bound to the verifier of the process that made the link, and refuses one of another process
//   FAKE_EXIT      a number: it says FAKE_SAY on stderr and ends with that code before it prints anything else, as a Claude Code that cannot start its sign-in does
if (process.env.FAKE_EXIT !== undefined && process.env.FAKE_EXIT !== "") {
  process.stderr.write(`${process.env.FAKE_SAY ?? ""}\n`);
  process.exit(Number(process.env.FAKE_EXIT));
}
if (process.env.FAKE_LIFE_MS) setTimeout(() => process.exit(1), Number(process.env.FAKE_LIFE_MS));
const nonce = process.env.FAKE_NONCE === "1";
const compact = process.env.FAKE_COMPACT === "ignores" || (process.env.FAKE_COMPACT === "honors" && process.env.CLAUDE_CODE_FULL_SIGN_IN_LINK !== "1");
const address = ((compact ? process.env.FAKE_COMPACT_ADDRESS : process.env.FAKE_ADDRESS) ?? "") + (nonce ? `&nonce=${process.pid}` : "");
const own = nonce ? `GOODCODE${"0123456789".repeat(2)}-${process.pid}` : "good-code";
const plain = process.env.FAKE_HONORS === "1" && process.env.FORCE_HYPERLINK === "0";
const style = plain ? "plain" : (process.env.FAKE_STYLE ?? "plain");
const shown = {
  plain: address,
  bel: `\x1b]8;;${address}\x07${address}\x1b]8;;\x07`,
  st: `\x1b]8;id=7;${address}\x1b\\${address}\x1b]8;;\x1b\\`,
  colour: `\x1b[38;5;75m\x1b[4m${address}\x1b[24m\x1b[39m`,
}[style];
const piece = Number(process.env.FAKE_PIECE ?? 0);
const step = Number(process.env.FAKE_STEP_MS ?? 0);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function write(stream, text) {
  const bytes = Buffer.from(text);
  for (let i = 0; i < bytes.length; i += piece || bytes.length) {
    stream.write(bytes.subarray(i, i + (piece || bytes.length)));
    if (step) await sleep(step);
  }
}
const second = process.env.FAKE_SECOND === "1" ? `Or visit: ${address.replace(/state=[^&]*/, "state=SECONDSTATE")}\n` : "";
const link = process.env.FAKE_LAYOUT === "nextline" ? `If the browser didn't open, visit:\n${shown}\n${second}` : `If the browser didn't open, visit: ${shown}\n${second}`;
process.stderr.write(`hyperlinks=${process.env.FORCE_HYPERLINK}\nfulllink=${process.env.CLAUDE_CODE_FULL_SIGN_IN_LINK}\n`);
if (process.env.FAKE_FD === "stderr") {
  await write(process.stdout, "Opening browser to sign in");
  await write(process.stderr, link);
  await write(process.stdout, "…\n");
} else {
  await write(process.stdout, `Opening browser to sign in…\n${link}`);
}
process.stdout.write("Paste code here if prompted > ");
let text = "";
process.stdin.on("data", (d) => {
  text += d;
  if (!text.includes("\n")) return;
  if (text.trim().split("#")[0] === own) {
    process.stdout.write("Login successful.\n");
    process.exit(0);
  }
  process.stdout.write("Login failed: That code wasn't accepted.\n");
  process.exit(1);
});
process.stdin.on("end", () => process.exit(1));
