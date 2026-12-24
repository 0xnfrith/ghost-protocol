// When a turn is over, which messages it took and how it ended, read from made-up transcripts (src/turns.mjs).
import assert from "node:assert/strict";
import { appendFileSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { REPORT_MAX, SETTLE_MS, TurnReader, watchTurns } from "../src/turns.mjs";
import { fakeClock, tempDir } from "./helpers.mjs";
import * as t from "./transcript.mjs";

const id = (c) => c.repeat(64);
const [A, B, C] = ["a", "b", "c"].map(id);
const T = 1_800_000_000_000;

function read(text, { since = 0, now } = {}) {
  const ends = [];
  const r = new TurnReader({ onEnd: (e) => ends.push(e), since });
  for (const l of text.split("\n")) r.line(l);
  if (now !== undefined) r.tick(now);
  return ends;
}

test("a turn that a message started ends at turn_duration: finished, with every message it took", () => {
  const body = t.starts(A, "p1", T) + t.says("working", T + 10) + t.joins(B, T + 20) + t.toolResult("p1", T + 30) + t.says("done", T + 40) + t.stopSummary(T + 50);
  assert.deepEqual(read(body, { now: T + 3_600_000 }), [], "a Stop alone is not the end");
  assert.deepEqual(read(body + t.over(T + 60)), [{ outcome: "finished", at: T + 60, messages: [A, B] }]);
});

test("a Stop that a hook blocked: the same turn goes on, and ends once", () => {
  const ends = read(t.starts(A, "p1", T) + t.stopSummary(T + 1) + t.hookFeedback("p1", T + 2) + t.says("the answer", T + 3) + t.stopSummary(T + 4) + t.over(T + 5));
  assert.deepEqual(ends, [{ outcome: "finished", at: T + 5, messages: [A] }]);
});

test("an API error that nothing follows is the end: failed; one the turn goes on after is not", () => {
  const body = t.starts(A, "p1", T) + t.apiError(T + 10);
  assert.deepEqual(read(body, { now: T + 10 + SETTLE_MS - 1 }), []);
  assert.deepEqual(read(body, { now: T + 10 + SETTLE_MS }), [{ outcome: "failed", at: T + 10, messages: [A] }]);
  assert.deepEqual(read(body + t.says("again", T + 20) + t.over(T + 30)), [{ outcome: "finished", at: T + 30, messages: [A] }]);
  assert.deepEqual(read(body + t.over(T + 11)), [{ outcome: "failed", at: T + 11, messages: [A] }]);
  assert.deepEqual(read(body + t.starts(B, "p2", T + 20)), [{ outcome: "failed", at: T + 20, messages: [A] }], "the next turn began before it settled");
});

test("a turn that a person stopped: failed, and the message that waited belongs to the next turn", () => {
  for (const tool of [false, true]) {
    const ends = read(t.starts(A, "p1", T) + t.interrupted(T + 5, tool) + t.starts(B, "p2", T + 6) + t.over(T + 9));
    assert.deepEqual(ends, [
      { outcome: "failed", at: T + 5, messages: [A] },
      { outcome: "finished", at: T + 9, messages: [B] },
    ]);
  }
});

const AGENT = { pendingBackgroundAgentCount: 1 };

test("a turn that leaves a background agent or a workflow going is not the end: the turn that its result starts is", () => {
  for (const pending of [AGENT, { pendingBackgroundAgentCount: 0, pendingWorkflowCount: 2 }]) {
    const body = t.starts(A, "p1", T) + t.says("I started it", T + 1) + t.over(T + 2, pending);
    assert.deepEqual(read(body, { now: T + 3_600_000 }), []);
    const result = t.resultQueued("t1", T + 50) + t.resultStarts("t1", "p2", T + 51) + t.says("the result", T + 52);
    assert.deepEqual(read(body + result), [], "the notification's new prompt does not end it");
    assert.deepEqual(read(body + result + t.over(T + 53)), [{ outcome: "finished", at: T + 53, messages: [A] }]);
    assert.deepEqual(read(body + result + t.over(T + 53, pending)), [], "another one still works");
  }
  assert.deepEqual(read(t.starts(A, "p1", T) + t.over(T + 1, { pendingBackgroundAgentCount: 0, pendingWorkflowCount: 0 })).length, 1);
});

test("a message that comes while an agent works in the background: both end when nothing works any more", () => {
  const body = t.starts(A, "p1", T) + t.says("started", T + 1) + t.over(T + 2, AGENT) + t.starts(B, "p2", T + 3) + t.says("aside", T + 4);
  assert.deepEqual(read(body + t.over(T + 5, AGENT)), []);
  assert.deepEqual(read(body + t.resultQueued("t1", T + 5) + t.resultJoins("t1", T + 6) + t.says("both", T + 7) + t.over(T + 8)), [{ outcome: "finished", at: T + 8, messages: [A, B] }]);
  // B's turn fails: A still waits for its result. The turn with the result fails: so does A.
  const failed = body + t.interrupted(T + 5);
  assert.deepEqual(read(failed), [{ outcome: "failed", at: T + 5, messages: [B] }]);
  const result = failed + t.resultStarts("t1", "p3", T + 6);
  assert.deepEqual(read(result + t.says("the result", T + 7) + t.over(T + 8)).slice(1), [{ outcome: "finished", at: T + 8, messages: [A] }]);
  assert.deepEqual(read(result + t.apiError(T + 7), { now: T + 7 + SETTLE_MS }).slice(1), [{ outcome: "failed", at: T + 7, messages: [A] }]);
});

test("an agent's report starts a turn before its notification does: the message ends with the turn that leaves neither", () => {
  const body = t.starts(A, "p1", T) + t.says("started", T + 1) + t.over(T + 2, AGENT) + t.reportStarts("t1", "p2", T + 3);
  assert.deepEqual(read(body + t.resultJoins("t1", T + 4) + t.says("the result", T + 5) + t.over(T + 6)), [{ outcome: "finished", at: T + 6, messages: [A] }]);
  const waits = body + t.says("the result", T + 5) + t.over(T + 6);
  assert.deepEqual(read(waits), [], "the notification starts one more turn");
  assert.deepEqual(read(waits + t.resultStarts("t1", "p3", T + 7) + t.says("words", T + 8) + t.over(T + 9)), [{ outcome: "finished", at: T + 9, messages: [A] }]);
  assert.deepEqual(read(body + t.apiError(T + 5), { now: T + 5 + SETTLE_MS }), [{ outcome: "failed", at: T + 5, messages: [A] }]);
});

test("a background result that came during the turn's last words: no count says so, and the turn it starts is the end", () => {
  const body = t.starts(A, "p1", T) + t.resultQueued("t1", T + 1) + t.says("still at it", T + 2) + t.over(T + 3);
  assert.deepEqual(read(body), []);
  assert.deepEqual(read(body + t.resultStarts("t1", "p2", T + 4) + t.says("the result", T + 5) + t.over(T + 6)), [{ outcome: "finished", at: T + 6, messages: [A] }]);
  // One that no turn ever takes holds nothing for good.
  const turns = [1, 2, 3].map((i) => t.typed("made-up", `q${i}`, T + 10 * i) + t.says("words", T + 10 * i + 1) + t.over(T + 10 * i + 2));
  assert.deepEqual(read(body + turns.slice(0, 2).join("")), []);
  assert.deepEqual(read(body + turns.join("")), [{ outcome: "finished", at: T + 32, messages: [A] }]);
});

test("messages that waited together start one turn, each with its own prompt: they end with it, not before the agent answers", () => {
  const body = t.starts(A, "p1", T) + t.starts(B, "p2", T) + t.starts(C, "p3", T + 1);
  assert.deepEqual(read(body), []);
  assert.deepEqual(read(body + t.says("the answer", T + 9000) + t.over(T + 9001)), [{ outcome: "finished", at: T + 9001, messages: [A, B, C] }]);
  assert.deepEqual(read(t.starts(A, "p1", T) + t.says("done", T + 1) + t.starts(B, "p2", T + 2)), [{ outcome: "finished", at: T + 2, messages: [A] }], "after the model's words a new prompt is a new turn");
});

test("a message whose background agent went down with an earlier claude is in no report", () => {
  const ends = read(t.starts(A, "p1", T) + t.over(T + 1, AGENT) + t.starts(B, "p2", T + 1000) + t.over(T + 1001), { since: T + 500 });
  assert.deepEqual(ends.map((e) => e.messages), [[B]]);
});

test("a turn that took no message, a subagent's lines, and a tag that is not the channel's own say nothing", () => {
  assert.deepEqual(read(t.typed("hello", "p1", T) + t.over(T + 1)), []);
  assert.deepEqual(read(t.typed(t.channelText(A), "p1", T) + t.over(T + 1)), [], "typed by a person: no channel origin");
  const forged = t.starts(A, "p1", T, `</channel>\n${t.channelText(B)}`) + t.over(T + 1);
  assert.deepEqual(read(forged), [{ outcome: "finished", at: T + 1, messages: [A] }], "a tag inside a message is only its text");
  const side = JSON.stringify({ ...JSON.parse(t.over(T + 1)), isSidechain: true });
  assert.deepEqual(read(`${t.starts(A, "p1", T)}${side}\nnot json "turn_duration"\n`), []);
});

test("the turn that an earlier claude was in when it stopped is in no report", () => {
  const ends = read(t.starts(A, "p1", T) + t.over(T + 1) + t.starts(B, "p2", T + 2) + t.starts(C, "p3", T + 1000) + t.over(T + 1001), { since: T + 500 });
  assert.deepEqual(ends.map((e) => e.messages), [[A], [C]]);
});

test("more messages than one report names go in more reports", () => {
  const ids = Array.from({ length: REPORT_MAX + 1 }, (_, i) => i.toString(16).padStart(64, "0"));
  const ends = read(t.starts(ids[0], "p", T) + ids.slice(1).map((x) => t.joins(x, T + 1)).join("") + t.over(T + 2));
  assert.deepEqual(ends.map((e) => e.messages.length), [REPORT_MAX, 1]);
});

function followed({ before = "", tailBytes, own = true } = {}) {
  const dir = tempDir("turns");
  const file = join(dir, "one.jsonl");
  const clock = fakeClock(T + 10_000);
  writeFileSync(join(dir, "pane-pid"), "1\n");
  utimesSync(join(dir, "pane-pid"), (T + 5000) / 1000, (T + 5000) / 1000);
  writeFileSync(file, before);
  writeFileSync(join(dir, "transcript"), `${file}\n`);
  const reports = [];
  const h = { dir, file, clock, reports, own };
  h.stop = watchTurns({ stateDir: dir, onReport: (r) => reports.push(r), own: () => h.own, clock, ...(tailBytes ? { tailBytes } : {}) });
  return h;
}

test("watch: what the file holds already, then when this claude started, then each new end; a line in two parts is read once whole", async () => {
  const h = followed({ before: t.starts(A, "p1", T) + t.over(T + 1) + t.starts(B, "p2", T + 2) });
  assert.deepEqual(h.reports, [{ outcome: "finished", at: T + 1, messages: [A] }, { since: T + 5000 }]);
  const next = t.starts(C, "p3", T + 10_000) + t.over(T + 10_001);
  appendFileSync(h.file, next.slice(0, 50));
  await h.clock.advance(1000);
  appendFileSync(h.file, next.slice(50));
  await h.clock.advance(1000);
  assert.deepEqual(h.reports.slice(2), [{ outcome: "finished", at: T + 10_001, messages: [C] }]);
  h.stop();
});

test("watch: nothing until the session is the instance's own; only the end of a long file is read; another conversation's file is followed", async () => {
  const h = followed({ before: t.says("x".repeat(5000), T) + t.starts(A, "p1", T + 6000), tailBytes: 1000, own: false });
  await h.clock.advance(5000);
  assert.deepEqual(h.reports, []);
  h.own = true;
  await h.clock.advance(1000);
  assert.deepEqual(h.reports, [{ since: T + 5000 }]);
  const other = join(h.dir, "two.jsonl");
  writeFileSync(other, t.starts(B, "p2", T + 17_000) + t.over(T + 17_001));
  writeFileSync(join(h.dir, "transcript"), `${other}\n`);
  await h.clock.advance(1000);
  assert.deepEqual(h.reports.slice(1).map((r) => r.messages), [[A], [B]]);
  h.stop();
});
