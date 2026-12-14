// The script that decides whether an edit of a pull request's title or description may copy the head's earlier all-tests verdict
// (.github/carry-verdict.sh), run with a stand-in `gh` that answers from a table of made-up API answers. The `changes` job of tests.yml
// runs this test before it runs the script. Run by hand: node --test .github/carry-verdict.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const script = join(dirname(fileURLToPath(import.meta.url)), "carry-verdict.sh");
const REPO = "o/r";
const HEAD = "a".repeat(40);
const OLDBASE = "b".repeat(40);
const NEWBASE = "c".repeat(40);
const PR = 7;
const CHECKS = `repos/${REPO}/commits/${HEAD}/check-runs?check_name=all-tests&app_id=15368&filter=all&per_page=100`;
const RUNS = (suite) => `repos/${REPO}/actions/runs?check_suite_id=${suite}&per_page=100`;
const BRANCH = `repos/${REPO}/branches/main`;

const check = (over = {}) => ({ id: 100, name: "all-tests", head_sha: HEAD, status: "completed", conclusion: "success", app: { id: 15368 }, check_suite: { id: 55 }, ...over });
const checks = (...runs) => ({ total_count: runs.length, check_runs: runs });
const wrun = (over = {}) => ({
  path: ".github/workflows/tests.yml", event: "pull_request", head_sha: HEAD,
  pull_requests: [{ number: PR, base: { ref: "main", sha: OLDBASE } }], ...over,
});
const world = (over = {}) => ({
  [CHECKS]: checks(check()),
  [RUNS(55)]: { workflow_runs: [wrun()] },
  [BRANCH]: { commit: { sha: OLDBASE } },
  ...over,
});

// A `gh` that answers `gh api <path>` (and `gh api <path> --jq <expr>`) from the table, and fails on a path that is not in it.
const stub = (dir, table) => {
  writeFileSync(join(dir, "table.json"), JSON.stringify(table));
  writeFileSync(join(dir, "gh"), `#!/usr/bin/env bash
[ "$1" = api ] || exit 2
if ! jq -e --arg k "$2" 'has($k)' "$GH_TABLE" >/dev/null; then echo "gh: no answer for $2" >&2; exit 1; fi
if [ "\${3:-}" = --jq ]; then jq -r --arg k "$2" ".[\\$k] | $4" "$GH_TABLE"; else jq -c --arg k "$2" '.[$k]' "$GH_TABLE"; fi
`);
  chmodSync(join(dir, "gh"), 0o755);
};

const run = (table, env = {}) => {
  const dir = mkdtempSync(join(tmpdir(), "carry-verdict-"));
  try {
    stub(dir, table);
    const out = join(dir, "output");
    const sum = join(dir, "summary");
    writeFileSync(out, "");
    writeFileSync(sum, "");
    const result = spawnSync("bash", [script], {
      encoding: "utf8",
      env: {
        PATH: `${dir}:${process.env.PATH}`, HOME: process.env.HOME, GH_TABLE: join(dir, "table.json"), GITHUB_OUTPUT: out, GITHUB_STEP_SUMMARY: sum,
        GITHUB_REPOSITORY: REPO, EVENT: "pull_request", ACTION: "edited", BASE_CHANGED: "false", PR: String(PR), HEAD, BASE_REF: "main", ...env,
      },
    });
    const outputs = Object.fromEntries(readFileSync(out, "utf8").split("\n").filter(Boolean).map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1)]));
    return { status: result.status, log: result.stdout + result.stderr, outputs, summary: readFileSync(sum, "utf8") };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
};

test("an edit at the head's own green result copies it: the gates alone run", () => {
  const r = run(world());
  assert.equal(r.status, 0, r.log);
  assert.deepEqual(r.outputs, { edit: "true", carried: "success" });
  assert.match(r.summary, /passed/);
});

test("not an edit of the title or description, or a change of base: nothing is copied, everything is chosen as for any change", () => {
  for (const env of [{ EVENT: "push" }, { EVENT: "merge_group" }, { ACTION: "synchronize" }, { ACTION: "opened" }, { BASE_CHANGED: "true" }]) {
    const r = run({}, env); // the table is empty: any read would fail
    assert.equal(r.status, 0, r.log);
    assert.deepEqual(r.outputs, { edit: "false", carried: "" }, JSON.stringify(env));
  }
});

test("the base branch moved since the earlier run: everything runs, as for a retarget", () => {
  const r = run(world({ [BRANCH]: { commit: { sha: NEWBASE } } }));
  assert.equal(r.status, 0, r.log);
  assert.deepEqual(r.outputs, { edit: "false", carried: "" });
  assert.match(r.summary, /moved since/);
});

test("a failed earlier run is not copied, and says so, whatever the edit", () => {
  for (const conclusion of ["failure", "timed_out", "action_required", "neutral", "skipped", "stale", null]) {
    const r = run(world({ [CHECKS]: checks(check({ conclusion })) }));
    assert.equal(r.status, 0, r.log);
    assert.equal(r.outputs.edit, "true");
    assert.match(r.outputs.carried, /^failed: /, String(conclusion));
  }
});

test("a cancelled earlier run is refused as cancelled", () => {
  const r = run(world({ [CHECKS]: checks(check({ conclusion: "cancelled" })) }));
  assert.equal(r.outputs.edit, "true");
  assert.match(r.outputs.carried, /^cancelled: /);
});

test("an earlier run that has not finished is refused as pending", () => {
  for (const status of ["queued", "in_progress", "waiting", "pending", "requested"]) {
    const r = run(world({ [CHECKS]: checks(check({ status, conclusion: null })) }));
    assert.equal(r.outputs.edit, "true");
    assert.match(r.outputs.carried, /^pending: /, status);
  }
});

test("no earlier all-tests on the head is refused as missing", () => {
  const r = run(world({ [CHECKS]: checks() }));
  assert.equal(r.status, 0, r.log);
  assert.equal(r.outputs.edit, "true");
  assert.match(r.outputs.carried, /^missing: /);
});

test("the newest earlier run decides: an older green one does not beat a newer red one, and a newer green one beats an older red one", () => {
  let r = run(world({ [CHECKS]: checks(check({ id: 100 }), check({ id: 101, conclusion: "failure" })) }));
  assert.match(r.outputs.carried, /^failed: /);
  r = run(world({ [CHECKS]: checks(check({ id: 100, conclusion: "failure" }), check({ id: 101 })) }));
  assert.equal(r.outputs.carried, "success");
  r = run(world({ [CHECKS]: checks(check({ id: 101 }), check({ id: 100, conclusion: "failure" })) }), {});
  assert.equal(r.outputs.carried, "success", "the order of the list does not matter");
});

test("a check run of that name from another app, or on another head, or of another name, counts for nothing", () => {
  for (const over of [{ app: { id: 999 } }, { app: {} }, { app: null }, { head_sha: "d".repeat(40) }, { name: "all-tests (edit)" }, { name: "evals" }]) {
    const r = run(world({ [CHECKS]: checks(check(over)) }));
    assert.equal(r.status, 0, r.log);
    assert.equal(r.outputs.edit, "true");
    assert.match(r.outputs.carried, /^missing: /, JSON.stringify(over));
  }
});

test("a newer check run from another app does not hide an older one from Actions, and does not count itself", () => {
  const r = run(world({ [CHECKS]: checks(check({ id: 100 }), check({ id: 200, app: { id: 999 }, conclusion: "failure" })) }));
  assert.equal(r.outputs.carried, "success");
});

test("an all-tests that is not from this repository's tests.yml, on this pull request, is refused", () => {
  const bad = [
    { path: ".github/workflows/other.yml" }, { path: ".github/workflows/tests.yml.bak" }, { event: "push" }, { event: "workflow_dispatch" },
    { head_sha: "d".repeat(40) },
    { pull_requests: [] }, { pull_requests: [{ number: PR + 1, base: { ref: "main", sha: OLDBASE } }] },
    { pull_requests: [{ number: PR, base: { ref: "dev", sha: OLDBASE } }] },
    { pull_requests: [{ number: PR, base: { ref: "main", sha: OLDBASE } }, { number: PR + 1, base: { ref: "main", sha: OLDBASE } }] },
  ];
  for (const over of bad) {
    const r = run(world({ [RUNS(55)]: { workflow_runs: [wrun(over)] } }));
    assert.equal(r.status, 0, r.log);
    assert.equal(r.outputs.edit, "true", JSON.stringify(over));
    assert.match(r.outputs.carried, /^not from tests\.yml: /, JSON.stringify(over));
  }
});

test("a check suite with no workflow run, or with two, is refused", () => {
  for (const workflow_runs of [[], [wrun(), wrun()]]) {
    const r = run(world({ [RUNS(55)]: { workflow_runs } }));
    assert.equal(r.outputs.edit, "true");
    assert.match(r.outputs.carried, /^not from tests\.yml: /);
  }
});

test("a full page of check runs, or an answer that is no list, fails closed: the script stops", () => {
  for (const answer of [{ total_count: 100, check_runs: [check()] }, { total_count: 2, check_runs: [check()] }, { total_count: "1", check_runs: [check()] }, { total_count: 1 }, "no"]) {
    const r = run(world({ [CHECKS]: answer }));
    assert.notEqual(r.status, 0, JSON.stringify(answer));
    assert.deepEqual(r.outputs, {});
  }
});

test("a full page of 100 check runs fails closed: the newest one may be on the next page", () => {
  const page = Array.from({ length: 100 }, (_, i) => check({ id: 100 + i }));
  const r = run(world({ [CHECKS]: { total_count: 100, check_runs: page } }));
  assert.notEqual(r.status, 0, r.log);
  assert.deepEqual(r.outputs, {});
  const ok = run(world({ [CHECKS]: { total_count: 99, check_runs: page.slice(0, 99) } }));
  assert.equal(ok.outputs.carried, "success", "99 runs are a whole page");
});

test("a read that fails stops the script, with no output: changes fails, and so does all-tests", () => {
  for (const key of [CHECKS, RUNS(55), BRANCH]) {
    const table = world();
    delete table[key];
    const r = run(table);
    assert.notEqual(r.status, 0, key);
    assert.deepEqual(r.outputs, {}, key);
  }
});

test("a base commit that is not a commit, or no check suite, stops the script", () => {
  let r = run(world({ [BRANCH]: { commit: { sha: "main" } } }));
  assert.notEqual(r.status, 0);
  r = run(world({ [CHECKS]: checks(check({ check_suite: null })) }));
  assert.notEqual(r.status, 0);
});

test("a pull request number, a head or a base branch that is not one stops the script", () => {
  for (const env of [{ PR: "x" }, { PR: "0" }, { HEAD: "abc" }, { HEAD: HEAD.toUpperCase() }, { BASE_REF: "ma in" }, { BASE_REF: "a;b" }]) {
    const r = run(world(), env);
    assert.notEqual(r.status, 0, JSON.stringify(env));
    assert.deepEqual(r.outputs, {});
  }
});

// The wiring in tests.yml, which no stand-in `gh` can see: CARRY=1 calls the gates alone, so a CARRY that were always 1 (or set anywhere else) would run
// only the gates on every push and leave all-tests green with no test run. It is set in one place, from the carry step's `edit` output and nothing else,
// as the env of the step that runs the picker.
test("tests.yml sets CARRY only from the carry step's edit output, on the step that runs the picker, and nowhere else", () => {
  const text = readFileSync(join(dirname(script), "workflows/tests.yml"), "utf8");
  const code = text.split("\n").filter((line) => !/^\s*#/.test(line));
  const mentions = code.filter((line) => /CARRY/.test(line));
  assert.deepEqual(mentions, ["          CARRY: ${{ steps.carry.outputs.edit == 'true' && '1' || '' }}"], "CARRY is set once, from `edit == 'true'` alone");
  // The line belongs to the step that runs .github/tests-to-run.sh (its env), and the step that makes `edit` runs the carry script.
  const at = code.indexOf(mentions[0]);
  const after = code.slice(at + 1);
  const stepEnd = after.findIndex((line) => /^      - /.test(line) || /^  [A-Za-z0-9_-]+:/.test(line));
  const runLine = after.slice(0, stepEnd === -1 ? after.length : stepEnd).find((line) => /^        run: /.test(line));
  assert.equal(runLine, "        run: .github/tests-to-run.sh", "CARRY is the env of the step that runs the picker");
  const carryStep = code.slice(code.findIndex((line) => line === "        id: carry"));
  assert.equal(carryStep.find((line) => /^        run: /.test(line)), "        run: .github/carry-verdict.sh", "the carry step runs the carry script");
  assert.ok(code.includes("      edit: ${{ steps.carry.outputs.edit }}"), "the job's `edit` output is the carry step's");
  assert.ok(code.includes("      carried: ${{ steps.carry.outputs.carried }}"), "the job's `carried` output is the carry step's");
  // No other workflow sets it.
  for (const name of ["evals.yml", "gates.yml", "tool-tests.yml", "install-test.yml"]) {
    assert.ok(!/CARRY/.test(readFileSync(join(dirname(script), "workflows", name), "utf8")), `${name} does not set CARRY`);
  }
});
