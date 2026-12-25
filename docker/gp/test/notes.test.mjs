// gp notes (notes.mjs): the notes for the agent as Claude Code's own additional context, each given once, in order, and not typed into anything. A volume is made new for each test.
import { test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, rmSync, mkdirSync, readdirSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";

const data = mkdtempSync(join(tmpdir(), "gp-notes-"));
process.env.GP_DATA = data;
process.env.GP_IMAGE_VERSION = "1.0.0";
const { L, GPDIR } = await import("../layout.mjs");
const { writeJson } = await import("../files.mjs");
const { HELPER_GRACE_MS } = await import("../watch.mjs");
const { MAX_NOTES, START_PROMPT, confirm, hookOutput, notes, offer, pending, take } = await import("../notes.mjs");
const { makeOut } = await import("../out.mjs");
const GP = new URL("../gp.mjs", import.meta.url).pathname;
const { GP_ROOT } = await import("../paths.mjs");
const HOOK = join(GP_ROOT, "hooks", "notes");
test.after(() => rmSync(data, { recursive: true, force: true }));

const OWNER = "ab".repeat(32);
const NOW = Date.parse("2026-12-11T12:00:00Z");
const iso = (ms) => new Date(ms).toISOString();
function fresh({ handoff = null, offer = null, helper = true, runningFor = 10 * 60_000 } = {}) {
  readdirSync(data).forEach((f) => rmSync(join(data, f), { recursive: true, force: true }));
  mkdirSync(GPDIR, { recursive: true });
  writeJson(L.config, { name: "Ada", owner: OWNER });
  writeJson(L.owner, { schema: 1, updates: "ask" }); // this owner wants to be asked before an update (autoupdate.test.mjs has the default)
  writeJson(L.handoff, handoff);
  writeJson(L.updateAsked, { versions: [] });
  writeJson(L.updateAvailable, offer);
  writeFileSync(L.agentState, `running ${iso(NOW - runningFor)}\n`);
  if (helper) writeFileSync(L.updaterSeen, `${iso(NOW - 5_000)}\n`);
}
const HANDOFF = { action: "update", from: "0.9.0", to: "1.0.0", result: "done", told: false };
async function gp(argv) {
  const so = [];
  const code = await notes(argv, makeOut({ write: (t) => so.push(t) }, { write: () => {} }));
  return { code, stdout: so.join("") };
}

test("the notes that are due come in order, each marked as given as it is taken, and none twice", () => {
  fresh({ handoff: HANDOFF, offer: { version: "1.5.0" } });
  assert.equal(pending({ now: NOW }), true);
  const texts = take({ now: NOW });
  assert.equal(texts.length, 2);
  assert.match(texts[0], /^\[GHOST Protocol\] You were updated from version 0\.9\.0 to 1\.0\.0/, "the confirm of an update comes before an offer");
  assert.match(texts[1], /^\[GHOST Protocol\] Version 1\.5\.0 of GHOST Protocol is out/);
  assert.ok(texts.every((t) => !/\[note /.test(t)), "no token: nothing is typed or looked for in a transcript");
  assert.equal(pending({ now: NOW }), false);
  assert.deepEqual(take({ now: NOW }), []);
  assert.equal(JSON.parse(readFileSync(L.handoff, "utf8")).told, true);
  assert.deepEqual(JSON.parse(readFileSync(L.updateAsked, "utf8")).versions, ["1.5.0"]);
});

test("no more than the limit in one prompt (MAX_NOTES by default): the rest wait for the next", () => {
  fresh({ handoff: HANDOFF, offer: { version: "1.5.0" } });
  const first = take({ now: NOW, max: 1 });
  assert.equal(first.length, 1);
  assert.match(first[0], /updated from version/);
  assert.equal(pending({ now: NOW }), true, "the offer waits");
  const second = take({ now: NOW, max: 1 });
  assert.equal(second.length, 1);
  assert.match(second[0], /Version 1\.5\.0 of GHOST Protocol is out/);
  assert.equal(take({ now: NOW, max: 1 }).length, 0);
  assert.equal(MAX_NOTES, 4);
});

test("the offer of an update waits out the first stretch of a start while the update helper has not been seen, and the other notes do not", () => {
  const justStarted = HELPER_GRACE_MS - 1_000;
  fresh({ offer: { version: "1.5.0" }, helper: false, runningFor: justStarted });
  assert.equal(pending({ now: NOW }), false, "an ask now would say there is no helper");
  assert.deepEqual(take({ now: NOW }), []);
  assert.deepEqual(JSON.parse(readFileSync(L.updateAsked, "utf8")).versions, [], "and it is not marked as asked");
  fresh({ handoff: HANDOFF, offer: { version: "1.5.0" }, helper: false, runningFor: justStarted });
  const texts = take({ now: NOW });
  assert.equal(texts.length, 1);
  assert.match(texts[0], /updated from version 0\.9\.0/, "the confirm is not held");
  // the stretch over, with no helper seen: the ask says there is none
  fresh({ offer: { version: "1.5.0" }, helper: false, runningFor: HELPER_GRACE_MS + 1_000 });
  assert.match(take({ now: NOW })[0], /no update helper, so they update by hand/);
  // the helper seen in the first stretch: the ask goes at once
  fresh({ offer: { version: "1.5.0" }, helper: true, runningFor: 1_000 });
  assert.match(take({ now: NOW })[0], /Ask your operator|Ask your operator \(their Buzz key is/);
});

test("a state with no running start has no stretch to wait out", () => {
  fresh({ offer: { version: "1.5.0" }, helper: false });
  writeFileSync(L.agentState, "needs-claude 2026-12-11T11:59:59.000Z\n");
  assert.equal(take({ now: NOW }).length, 1);
  fresh({ offer: { version: "1.5.0" }, helper: false });
  rmSync(L.agentState);
  assert.equal(take({ now: NOW }).length, 1);
});

test("the hook's output is Claude Code's UserPromptSubmit JSON with the notes joined, and nothing when there are none", () => {
  assert.equal(hookOutput([]), "");
  const out = hookOutput(["[GHOST Protocol] one", "[GHOST Protocol] two"]);
  assert.ok(out.endsWith("\n") && out.split("\n").length === 2, "one line");
  assert.deepEqual(JSON.parse(out), { hookSpecificOutput: { hookEventName: "UserPromptSubmit", additionalContext: "[GHOST Protocol] one\n\n[GHOST Protocol] two" } });
  assert.ok(out.startsWith('{"hookSpecificOutput":{"hookEventName":"UserPromptSubmit","additionalContext":"'), "the shape hooks/notes lets through");
});

test("gp notes take prints the text, with --hook the JSON, and nothing printed at all when no note is due (no interface header either); the hook's notes are marked by confirm and not before", async () => {
  fresh({ handoff: HANDOFF });
  const hooked = await gp(["take", "--hook"]);
  assert.equal(hooked.code, 0);
  assert.match(hooked.stdout, /^\{"hookSpecificOutput":\{"hookEventName":"UserPromptSubmit","additionalContext":"\[GHOST Protocol\] You were updated/);
  assert.equal(JSON.parse(hooked.stdout).hookSpecificOutput.additionalContext.includes("GP_INTERFACE"), false);
  assert.equal(JSON.parse(readFileSync(L.handoff, "utf8")).told, false, "offered is not given");
  assert.equal((await gp(["take", "--hook"])).stdout, hooked.stdout, "and a hook that never confirmed offers it again, the same");
  assert.deepEqual(await gp(["confirm"]), { code: 0, stdout: "" });
  assert.equal(JSON.parse(readFileSync(L.handoff, "utf8")).told, true);
  assert.deepEqual(await gp(["take", "--hook"]), { code: 0, stdout: "" }, "given once");
  assert.deepEqual(await gp(["confirm"]), { code: 0, stdout: "" }, "a confirm with nothing offered marks nothing and says nothing");
  fresh({ handoff: HANDOFF });
  const plain = await gp(["take"]);
  assert.match(plain.stdout, /^\[GHOST Protocol\] You were updated from version 0\.9\.0 to 1\.0\.0.*\n$/s);
  assert.deepEqual(await gp(["take"]), { code: 0, stdout: "" });
});

test("confirm marks the notes that were offered and are still due, and no other", () => {
  fresh({ handoff: HANDOFF, offer: { version: "1.5.0" } });
  assert.equal(offer({ now: NOW, max: 1 }).length, 1, "the confirm of the update is the one offered");
  assert.equal(confirm({ now: NOW }), 1);
  assert.equal(JSON.parse(readFileSync(L.handoff, "utf8")).told, true);
  assert.deepEqual(JSON.parse(readFileSync(L.updateAsked, "utf8")).versions, [], "the offer of the update, not offered, is not marked");
  assert.equal(confirm({ now: NOW }), 0, "a second confirm finds nothing offered");
  assert.equal(pending({ now: NOW }), true);
  // offered two, one of them told meanwhile (by another run): only the one still due is marked, and the file of offers is gone either way
  fresh({ handoff: HANDOFF, offer: { version: "1.5.0" } });
  assert.equal(offer({ now: NOW }).length, 2);
  writeJson(L.handoff, { ...HANDOFF, told: true });
  assert.equal(confirm({ now: NOW }), 1);
  assert.deepEqual(JSON.parse(readFileSync(L.updateAsked, "utf8")).versions, ["1.5.0"]);
  assert.equal(existsSync(join(GPDIR, "notes-offered.json")), false);
  // nothing due: nothing is offered, and an earlier offer is forgotten
  fresh({});
  writeJson(join(GPDIR, "notes-offered.json"), { keys: ["ask 9.9.9"] });
  assert.deepEqual(offer({ now: NOW }), []);
  assert.equal(existsSync(join(GPDIR, "notes-offered.json")), false);
  // an offered key that is not due is never marked
  fresh({ offer: { version: "1.5.0" } });
  writeJson(join(GPDIR, "notes-offered.json"), { keys: ["handoff update 0.9.0 1.0.0 done"] });
  assert.equal(confirm({ now: NOW }), 0);
  assert.deepEqual(JSON.parse(readFileSync(L.updateAsked, "utf8")).versions, []);
  // a file of offers that is not one, or a key list that is not a list, marks nothing
  fresh({ handoff: HANDOFF });
  writeFileSync(join(GPDIR, "notes-offered.json"), "not json");
  assert.equal(confirm({ now: NOW }), 0);
  writeJson(join(GPDIR, "notes-offered.json"), { keys: "handoff" });
  assert.equal(confirm({ now: NOW }), 0);
  assert.equal(JSON.parse(readFileSync(L.handoff, "utf8")).told, false);
});

test("a note due makes pending say so, and take is how it stops being due", async () => {
  fresh({ handoff: HANDOFF });
  assert.equal((await gp(["pending"])).code, 0);
  assert.equal((await gp(["pending"])).code, 0, "asking does not mark");
  await gp(["take"]);
  assert.equal((await gp(["pending"])).code, 1);
});

test("a start with a note due and no first prompt of its own gets exactly one, written where it is told, and no file when there is none to write", async () => {
  fresh({});
  const file = join(data, "start-prompt.once");
  assert.equal((await gp(["start-prompt", file])).code, 1, "no note due: no prompt");
  assert.equal(existsSync(file), false);
  fresh({ handoff: HANDOFF });
  assert.equal((await gp(["start-prompt", file])).code, 0);
  assert.equal(readFileSync(file, "utf8"), `${START_PROMPT}\n`, "one prompt, one line");
  assert.doesNotMatch(readFileSync(file, "utf8"), /updated from version/, "it carries no note: the hook adds that, once, to this prompt");
  assert.equal((await gp(["pending"])).code, 0, "writing the prompt marked nothing");
  assert.equal(readdirSync(data).filter((f) => f.startsWith("start-prompt")).length, 1);
  assert.match(take({ now: NOW })[0], /updated from version/, "the note then comes with the prompt, by take");
});

test("usage: the commands and arguments there are, and the prompt's file is an absolute path", async () => {
  for (const argv of [[], ["nothing"], ["take", "--x"], ["take", "--hook", "x"], ["confirm", "x"], ["pending", "x"], ["start-prompt"], ["start-prompt", "relative/path"], ["start-prompt", "/a", "/b"]]) {
    await assert.rejects(gp(argv), (e) => e.code === "usage" && e.exitCode === 2, JSON.stringify(argv));
  }
});

test("gp notes through the command line: the hook's JSON alone on stdout, an error as GP_ERROR lines the hook never lets through", () => {
  fresh({ handoff: HANDOFF });
  const env = { ...process.env, GP_DATA: data, GP_IMAGE_VERSION: "1.0.0" };
  const r = spawnSync(process.execPath, [GP, "notes", "take", "--hook"], { env, encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  assert.ok(r.stdout.startsWith('{"hookSpecificOutput"'), r.stdout);
  const bad = spawnSync(process.execPath, [GP, "notes", "take", "--nope"], { env, encoding: "utf8" });
  assert.equal(bad.status, 2);
  assert.match(bad.stdout, /^GP_INTERFACE=1\nGP_ERROR=usage/, "the error comes with the interface lines: hooks/notes checks the start of the output");
});

test("taking a note takes away the typed notes' own record, which nothing reads any more", () => {
  fresh({ handoff: HANDOFF });
  writeJson(join(GPDIR, "note-pending.json"), { key: "ask 1.2.3", tries: 2 });
  take({ now: NOW });
  assert.equal(existsSync(join(GPDIR, "note-pending.json")), false);
});

// The hook itself, with the real `gp` (a wrapper that runs gp.mjs on this test's volume), killed right after the take: the note is not lost.
test("a hook that is killed after the take, before it confirms, loses no note: it is offered again at the next prompt, and marked given only once a hook has printed it", () => {
  fresh({ handoff: HANDOFF });
  const bin = join(data, "bin");
  mkdirSync(bin, { recursive: true });
  const real = `#!/bin/sh\nexec ${process.execPath} ${GP} "$@"\n`;
  // The first gp: its `confirm` kills the hook (the shell that runs it, which stands for claude's own) and is never answered, as a hook cut short at its time limit is.
  const killing = `#!/bin/sh\nif [ "$1 $2" = "notes confirm" ]; then kill -KILL "$PPID" 2>/dev/null; sleep 1; exit 0; fi\nexec ${process.execPath} ${GP} "$@"\n`;
  const state = join(data, "state");
  const dir = join(state, "ghost-protocol", "agent");
  mkdirSync(dir, { recursive: true });
  const hookRun = (gpBody) => {
    writeFileSync(join(bin, "gp"), gpBody);
    chmodSync(join(bin, "gp"), 0o755);
    // sh stands for claude: the hook is its child, and its pid is the pane's.
    const r = spawnSync("sh", ["-c", `echo $$ > "${dir}/pane-pid"; "${HOOK}"; echo "rc=$?"`], {
      env: { PATH: `${bin}:${process.env.PATH}`, HOME: data, GP_DATA: data, GP_IMAGE_VERSION: "1.0.0", XDG_STATE_HOME: state, GP_INSTANCE_NAME: "agent" },
      input: '{"prompt":"hello"}',
      encoding: "utf8",
    });
    return r;
  };
  const told = () => JSON.parse(readFileSync(L.handoff, "utf8")).told;
  const first = hookRun(killing);
  assert.match(first.stdout, /^\{"hookSpecificOutput":\{"hookEventName":"UserPromptSubmit","additionalContext":"\[GHOST Protocol\] You were updated/, "the note was printed");
  assert.match(first.stdout, /rc=137\n$/, "and the hook was killed before it ended");
  assert.equal(told(), false, "the hook was cut short: nothing is marked given");
  // The next prompt: the note is offered again, and this time the hook ends, and the note is marked.
  const second = hookRun(real);
  assert.match(second.stdout, /^\{"hookSpecificOutput":\{"hookEventName":"UserPromptSubmit","additionalContext":"\[GHOST Protocol\] You were updated from version 0\.9\.0 to 1\.0\.0/);
  assert.match(second.stdout, /rc=0\n$/);
  assert.equal(told(), true);
  // And not again.
  assert.equal(hookRun(real).stdout, "rc=0\n");
});
