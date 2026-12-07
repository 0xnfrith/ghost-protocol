#!/usr/bin/env node
// A stand-in for `claude auth login` for signin.test: it prints the address the way Claude Code does, as the test asks through its environment, reads the code from stdin and accepts "good-code".
//   FAKE_ADDRESS   the address
//   FAKE_STYLE     plain | bel (a terminal hyperlink, ended by BEL) | st (the same, ended by ESC \ and with parameters) | colour (colour codes around it)
//   FAKE_HONORS    1: a FORCE_HYPERLINK=0 in the environment gives the plain address, as Claude Code's does
//   FAKE_PIECE     the bytes written at a time (0: all at once), FAKE_STEP_MS the wait between pieces
//   FAKE_FD        stdout (default) or stderr: where the address line goes; the greeting is on stdout either way, with no line end until the address line is out
//   FAKE_SECOND    1: a second address line follows the first, with another state
const address = process.env.FAKE_ADDRESS ?? "";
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
const link = `If the browser didn't open, visit: ${shown}\n${second}`;
process.stderr.write(`hyperlinks=${process.env.FORCE_HYPERLINK}\n`);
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
  if (text.trim() === "good-code") {
    process.stdout.write("Login successful.\n");
    process.exit(0);
  }
  process.stdout.write("Login failed: That code wasn't accepted.\n");
  process.exit(1);
});
process.stdin.on("end", () => process.exit(1));
