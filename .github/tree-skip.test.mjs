// The script that decides whether a push to main may leave out the evals because its tree has already passed them
// (.github/tree-skip.sh), run with a stand-in `gh` that answers from a table of made-up API answers. The `changes` job of tests.yml runs
// this test before it runs the script. Run by hand: node --test .github/tree-skip.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const script = join(dirname(fileURLToPath(import.meta.url)), "tree-skip.sh");
const REPO = "o/r";
const SHA = "d".repeat(40); // the pushed commit
const TREE = "7".repeat(40); // its tree
const HEAD = "a".repeat(40); // the pull request's last head
const MERGE = "e".repeat(40); // the merge commit the pull request's run tested
const PR = 7;

const PULLS = `repos/${REPO}/commits/${SHA}/pulls`;
const RUNS = `repos/${REPO}/actions/runs?head_sha=${HEAD}&event=pull_request&per_page=100`;
const JOBS = (run) => `repos/${REPO}/actions/runs/${run}/jobs?per_page=100`;
const NOTES = (job) => `repos/${REPO}/check-runs/${job}/annotations?per_page=100`;

const pull = (over = {}) => ({
  number: PR, state: "closed", merged_at: "2026-12-14T05:11:37Z", merge_commit_sha: SHA, base: { ref: "main" }, head: { sha: HEAD, repo: { full_name: REPO } }, ...over,
});
const wrun = (id, over = {}) => ({
  id, path: ".github/workflows/tests.yml", event: "pull_request", head_sha: HEAD, head_repository: { full_name: REPO }, status: "completed", conclusion: "success",
  html_url: `https://github.com/${REPO}/actions/runs/${id}`, ...over,
});
const runs = (...list) => ({ total_count: list.length, workflow_runs: list });
const job = (id, name, over = {}) => ({ id, name, status: "completed", conclusion: "success", head_sha: HEAD, ...over });
const jobs = (...list) => ({ total_count: list.length, jobs: list });
const ranEvals = (changesJob) => jobs(job(changesJob, "Which tests apply"), job(changesJob + 1, "evals / evals"), job(changesJob + 2, "gates / clean-tree"), job(changesJob + 3, "all-tests"));
const skippedEvals = (changesJob) => jobs(job(changesJob, "Which tests apply"), job(changesJob + 1, "evals", { conclusion: "skipped" }), job(changesJob + 3, "all-tests"));
const noted = (tree = TREE, commit = MERGE, over = {}) => ({ path: ".github", start_line: 1, annotation_level: "notice", title: "tested tree", message: `tree=${tree} commit=${commit}`, ...over });

// One run (900) that ran the evals on TREE, from the pull request's last head.
const world = (over = {}) => ({
  [PULLS]: [pull()],
  [RUNS]: runs(wrun(900)),
  [JOBS(900)]: ranEvals(901),
  [NOTES(901)]: [noted()],
  [NOTES(902)]: [],
  ...over,
});

// A `gh` that answers `gh api <path>` from the table, and fails on a path that is not in it.
const stub = (dir, table) => {
  writeFileSync(join(dir, "table.json"), JSON.stringify(table));
  writeFileSync(join(dir, "gh"), `#!/usr/bin/env bash
[ "$1" = api ] || exit 2
echo "$2" >>"$GH_CALLS"
if ! jq -e --arg k "$2" 'has($k)' "$GH_TABLE" >/dev/null; then echo "gh: no answer for $2" >&2; exit 1; fi
jq -c --arg k "$2" '.[$k]' "$GH_TABLE"
`);
  chmodSync(join(dir, "gh"), 0o755);
};

const run = (table, env = {}) => {
  const dir = mkdtempSync(join(tmpdir(), "tree-skip-"));
  try {
    stub(dir, table);
    const out = join(dir, "output");
    const sum = join(dir, "summary");
    const calls = join(dir, "calls");
    writeFileSync(out, "");
    writeFileSync(sum, "");
    writeFileSync(calls, "");
    const result = spawnSync("bash", [script], {
      encoding: "utf8",
      env: {
        PATH: `${dir}:${process.env.PATH}`, HOME: process.env.HOME, GH_TABLE: join(dir, "table.json"), GH_CALLS: calls, GITHUB_OUTPUT: out, GITHUB_STEP_SUMMARY: sum,
        GITHUB_REPOSITORY: REPO, EVENT: "push", REF: "refs/heads/main", SHA, TREE, ...env,
      },
    });
    const lines = readFileSync(out, "utf8").split("\n").filter(Boolean);
    const outputs = Object.fromEntries(lines.map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1)]));
    return { status: result.status, log: result.stdout + result.stderr, outputs, lines, summary: readFileSync(sum, "utf8"), calls: readFileSync(calls, "utf8").split("\n").filter(Boolean) };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
};
// No skip, and nothing but skip=false and an empty borrowed written, once.
const refused = (r, why) => {
  assert.equal(r.status, 0, r.log);
  assert.deepEqual(r.lines, ["skip=false", "borrowed="], r.log);
  if (why) assert.match(r.summary + r.log, why, r.log);
};

test("a push whose tree the pull request's last green run evaluated borrows that run's verdict, and says which", () => {
  const r = run(world());
  assert.equal(r.status, 0, r.log);
  assert.deepEqual(r.lines.map((l) => l.split("=")[0]), ["skip", "borrowed"]);
  assert.equal(r.outputs.skip, "true");
  assert.match(r.outputs.borrowed, /^run 900 \(https:\/\/github\.com\/o\/r\/actions\/runs\/900\), pull request #7 at aaaaaaaaaaaa, tree 777777777777$/);
  assert.match(r.summary, /The evals are not called/);
  assert.match(r.summary, new RegExp(`this push's tree ${TREE} is the tree`));
  assert.deepEqual(r.calls, [PULLS, RUNS, JOBS(900), NOTES(901), NOTES(902)], "it reads the pull request, the runs, the jobs of one run and the annotations of its changes and evals jobs, and nothing else");
});

test("not a push to main: nothing is read and the evals are chosen as for any change", () => {
  for (const env of [{ EVENT: "pull_request" }, { EVENT: "merge_group" }, { EVENT: "workflow_dispatch" }, { REF: "refs/heads/release/next" }, { REF: "refs/heads/maine" }, { REF: "" }]) {
    const r = run({}, env); // the table is empty: any read would fail, and a failed read would be said
    assert.equal(r.status, 0, r.log);
    assert.deepEqual(r.lines, ["skip=false", "borrowed="], JSON.stringify(env));
    assert.deepEqual(r.calls, [], JSON.stringify(env));
  }
});

test("a tree that is not the one the run tested never borrows, by one character or by all of them", () => {
  const near = TREE.slice(0, 39) + "8";
  const nearFront = "8" + TREE.slice(1);
  for (const tested of [near, nearFront, "0".repeat(40), "f".repeat(40)]) {
    const r = run(world({ [NOTES(901)]: [noted(tested)] }));
    refused(r, /a different tree never borrows/);
  }
  // The pushed commit's own tree has to be a whole tree: no empty, short, long or upper-case value gets near the comparison.
  for (const tree of ["", TREE.slice(0, 39), TREE + "7", TREE.toUpperCase().replace(/7/g, "A"), "not a tree", `${TREE} `]) {
    const r = run(world(), { TREE: tree });
    refused(r, /tree could not be read/);
    assert.deepEqual(r.calls, [], `[${tree}]`);
  }
});

test("a red, cancelled or unfinished newest run is never borrowed from, even with a green run before it on the same tree", () => {
  for (const conclusion of ["failure", "cancelled", "timed_out", "action_required", "neutral", "skipped", "stale", "startup_failure", null]) {
    const r = run(world({ [RUNS]: runs(wrun(900), wrun(950, { conclusion })), [JOBS(950)]: ranEvals(951), [NOTES(951)]: [noted()] }));
    refused(r, /a head that is not green is never borrowed from|has not finished/);
    assert.equal(r.calls.some((c) => c.includes("/runs/900/") || c.includes("check-runs/901")), false, `${conclusion}: the older run is not read`);
  }
  for (const status of ["queued", "in_progress", "waiting", "pending", "requested"]) {
    const r = run(world({ [RUNS]: runs(wrun(900), wrun(950, { status, conclusion: null })) }));
    refused(r, /has not finished/);
  }
  const alone = run(world({ [RUNS]: runs(wrun(900, { conclusion: "failure" })) }));
  refused(alone, /never borrowed from/);
  const unfinished = run(world({ [RUNS]: runs(wrun(900, { status: "in_progress", conclusion: null })) }));
  refused(unfinished, /has not finished/);
});

test("an edit's run (green, evals skipped) after the run that evaluated is passed over, and the older run's tree decides", () => {
  const table = world({ [RUNS]: runs(wrun(900), wrun(950)), [JOBS(950)]: skippedEvals(951), [NOTES(951)]: [noted()] });
  const r = run(table);
  assert.equal(r.outputs.skip, "true", r.log);
  assert.match(r.outputs.borrowed, /^run 900 /);
  assert.deepEqual(r.calls, [PULLS, RUNS, JOBS(950), JOBS(900), NOTES(901), NOTES(902)]);
  // The same, with the older run's tree not the push's: no skip, though the newer run recorded the push's own tree and skipped its evals.
  const other = run({ ...table, [NOTES(901)]: [noted("1".repeat(40))] });
  refused(other, /a different tree never borrows/);
  // A newer green run that did run the evals is the one that counts, not the older one.
  const newest = run({ ...table, [JOBS(950)]: ranEvals(951), [NOTES(951)]: [noted("2".repeat(40))] });
  refused(newest, /run 950, pull request #7\) tested tree 222222222222/);
});

test("no run that ran the evals, or one whose evals job did not pass, gives nothing to borrow", () => {
  refused(run(world({ [JOBS(900)]: skippedEvals(901) })), /none of the 1 newest runs/);
  for (const conclusion of ["failure", "cancelled", "skipped", null]) {
    refused(run(world({ [JOBS(900)]: jobs(job(901, "Which tests apply"), job(902, "evals / evals", { conclusion }), job(903, "all-tests")) })), /none of the 1 newest runs/);
  }
  refused(run(world({ [JOBS(900)]: jobs(job(901, "Which tests apply"), job(902, "evals / evals", { status: "in_progress", conclusion: null })) })), /none of the 1 newest runs/);
  refused(run(world({ [JOBS(900)]: jobs(job(901, "Which tests apply"), job(902, "evals"), job(903, "all-tests")) })), /none of the 1 newest runs/);
  refused(run(world({ [JOBS(900)]: jobs(job(901, "Which tests apply"), job(902, "evals / evals"), job(903, "evals / evals")) })), /none of the 1 newest runs/);
  refused(run(world({ [JOBS(900)]: jobs(job(902, "evals / evals"), job(903, "all-tests")) })), /no finished 'Which tests apply' job/);
  refused(run(world({ [JOBS(900)]: jobs(job(901, "Which tests apply", { conclusion: "failure" }), job(902, "evals / evals")) })), /no finished 'Which tests apply' job/);
  refused(run(world({ [JOBS(900)]: jobs(job(901, "Which tests apply", { head_sha: "b".repeat(40) }), job(902, "evals / evals")) })), /no finished 'Which tests apply' job/);
  refused(run(world({ [JOBS(900)]: jobs(job(901, "Which tests apply"), job(902, "evals / evals", { head_sha: "b".repeat(40) })) })), /none of the 1 newest runs/);
  const old = Array.from({ length: 25 }, (_, i) => wrun(1000 - i));
  const table = { [RUNS]: runs(...old) };
  for (const r of old) { table[JOBS(r.id)] = skippedEvals(r.id * 10); }
  refused(run(world(table)), /none of the 20 newest runs/);
});

test("a run that wrote no tree, or not one tree, or not a tree of the right form, gives nothing to borrow", () => {
  const bad = [
    [],
    [noted(), noted()],
    [noted(TREE, MERGE, { title: "tested trees" })],
    [noted(TREE, MERGE, { annotation_level: "warning" })],
    [noted(TREE, MERGE, { annotation_level: "failure" })],
    [{ ...noted(), message: undefined }],
    [{ ...noted(), message: `tree=${TREE}` }],
    [{ ...noted(), message: `tree=${TREE} commit=zzzz` }],
    [{ ...noted(), message: `tree=${TREE.toUpperCase().replace(/7/g, "A")} commit=${MERGE}` }],
    [{ ...noted(), message: `tree=${TREE.slice(0, 39)} commit=${MERGE}` }],
    [{ ...noted(), message: `${TREE}` }],
    [{ ...noted(), message: `tree=${TREE} commit=${MERGE}\ntree=${"1".repeat(40)} commit=${MERGE}` }],
    [{ ...noted(), message: `x tree=${TREE} commit=${MERGE}` }],
    [{ ...noted(), message: `tree=${TREE} commit=${MERGE} and more` }],
    [noted("1".repeat(40)), noted()],
  ];
  for (const notes of bad) {
    refused(run(world({ [NOTES(901)]: notes })), /recorded no single tested tree/);
  }
  refused(run(world({ [NOTES(901)]: { not: "a list" } })), /not readable|not a list|recorded no single tested tree/);
});

test("a pull request that this commit did not merge, or that is not from this repository, never lends its verdict", () => {
  for (const over of [
    { merge_commit_sha: "9".repeat(40) },
    { merge_commit_sha: null },
    { base: { ref: "release/next" } },
    { base: { ref: "main2" } },
    { state: "open" },
    { merged_at: null },
    { head: { sha: HEAD, repo: { full_name: "someone/fork" } } },
    { head: { sha: HEAD, repo: null } },
    { head: { sha: "short", repo: { full_name: REPO } } },
    { head: { repo: { full_name: REPO } } },
    { number: "7" },
  ]) {
    refused(run(world({ [PULLS]: [pull(over)] })), /not the merge of exactly one pull request|not a commit/);
  }
  refused(run(world({ [PULLS]: [] })), /not the merge of exactly one pull request/);
  refused(run(world({ [PULLS]: [pull(), pull({ number: 8 })] })), /not the merge of exactly one pull request/);
  refused(run(world({ [PULLS]: { message: "Not Found" } })), /was not a list/);
  // One of two listed pull requests is the merge: it is the one.
  const r = run(world({ [PULLS]: [pull({ number: 8, merge_commit_sha: "9".repeat(40) }), pull()] }));
  assert.equal(r.outputs.skip, "true", r.log);
});

test("runs that are not tests.yml on this pull request's head, from this repository, are not looked at", () => {
  for (const over of [
    { path: ".github/workflows/evals.yml" },
    { path: ".github/workflows/tests.yml@refs/heads/x" },
    { event: "push" },
    { event: "workflow_dispatch" },
    { head_sha: "b".repeat(40) },
    { head_repository: { full_name: "someone/fork" } },
    { head_repository: null },
  ]) {
    refused(run(world({ [RUNS]: runs(wrun(900, over)) })), /has no run of/);
  }
  // A foreign run does not stand in the way of the real one, and the real one is still the newest of its own.
  const mixed = run(world({ [RUNS]: runs(wrun(900), wrun(999, { path: ".github/workflows/other.yml", conclusion: "failure" })) }));
  assert.equal(mixed.outputs.skip, "true", mixed.log);
  refused(run(world({ [RUNS]: runs() })), /has no run of/);
});

test("a read that fails, or an answer that is not whole, leaves the evals to run: the script never fails the job", () => {
  const full = world();
  for (const missing of [PULLS, RUNS, JOBS(900), NOTES(901), NOTES(902)]) {
    const table = { ...full };
    delete table[missing];
    const r = run(table);
    refused(r, /could not be read/);
  }
  refused(run(world({ [RUNS]: { total_count: 101, workflow_runs: [wrun(900)] } })), /more than one page|not a list/);
  refused(run(world({ [RUNS]: { total_count: 2, workflow_runs: [wrun(900)] } })), /more than one page|not a list/);
  refused(run(world({ [RUNS]: { workflow_runs: "x" } })), /more than one page|not a list/);
  refused(run(world({ [JOBS(900)]: { total_count: 3, jobs: [job(901, "Which tests apply")] } })), /more than one page|not a list/);
  refused(run(world({ [JOBS(900)]: { jobs: null } })), /more than one page|not a list/);
  for (const repo of ["", "no-slash", "a/b/c", "a b/c", "o/r;rm"]) {
    refused(run({}, { GITHUB_REPOSITORY: repo }), /not a repository name/);
  }
  for (const sha of ["", "abc", "D".repeat(40), `${SHA}0`]) {
    refused(run({}, { SHA: sha }), /not a commit/);
  }
});

test("the output is two lines, one value each, whatever the answer, and the summary is a section of its own", () => {
  for (const r of [run(world()), run(world({ [NOTES(901)]: [] })), run({}, { EVENT: "pull_request" })]) {
    assert.equal(r.lines.length, 2, r.log);
    assert.match(r.lines[0], /^skip=(true|false)$/);
    assert.match(r.lines[1], /^borrowed=[^\n]*$/);
  }
  assert.match(run(world()).summary, /^### The evals of a push to main\n/);
});

test("a run whose evals job passed without an eval (the daily cap, GP_EVAL_CAP_SKIP) never lends its verdict", () => {
  const notRun = { path: ".github", start_line: 1, annotation_level: "warning", title: "Evals not run", message: "evals not run: daily cap reached ($15.03 of $15.00). No eval ran on this commit" };
  const r = run(world({ [NOTES(902)]: [notRun] }));
  refused(r, /run 900 \(pull request #7\) passed without an eval/);
  assert.deepEqual(r.calls, [PULLS, RUNS, JOBS(900), NOTES(901), NOTES(902)]);
  // Beside other annotations too.
  const second = { path: ".github", start_line: 1, annotation_level: "warning", title: "Eval passed on a second try", message: "x" };
  refused(run(world({ [NOTES(902)]: [second, notRun] })), /passed without an eval/);
  // Other annotations of an evals job that did evaluate do not stand in the way.
  const ok = run(world({ [NOTES(902)]: [second] }));
  assert.equal(ok.outputs.skip, "true", ok.log);
  // An answer that is not a list is no verdict either.
  refused(run(world({ [NOTES(902)]: { message: "Not Found" } })), /evals job were not a list|not readable/);
  // An evals job with no id gives nothing to read.
  refused(run(world({ [JOBS(900)]: jobs(job(901, "Which tests apply"), { ...job(902, "evals / evals"), id: "902" }) })), /more than one page, or not a list of jobs/);
});
