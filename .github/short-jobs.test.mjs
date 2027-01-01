// Which jobs read GP_CI_FAST_RUNS_ON, the variable that names the runners kept for short jobs (tests.yml, "The short jobs"): exactly the five below, each
// only in its runs-on and only as the whole expression, whose fallback is where the job runs without it. A long job on those runners would hold up every
// short one, so a job is added here by hand, after a look at how long it takes. The `changes` job of tests.yml runs this test.
// Run by hand: node --test .github/short-jobs.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const workflows = join(dirname(fileURLToPath(import.meta.url)), "workflows");
const runsOn = (last) =>
  `\${{ vars.GP_CI_FAST_RUNS_ON != '' && fromJSON(vars.GP_CI_FAST_RUNS_ON) || vars.GP_CI_RUNS_ON != '' && fromJSON(vars.GP_CI_RUNS_ON) || vars.GP_CI_HOSTED_RUNS_ON != '' && fromJSON(vars.GP_CI_HOSTED_RUNS_ON) || '${last}' }}`;
const SHORT = {
  "tests.yml/changes": runsOn("ubuntu-latest"),
  "tests.yml/all-tests": runsOn("ubuntu-latest"),
  "evals.yml/mark": runsOn("ubuntu-latest"),
  "gates.yml/pr-scan": runsOn("ubuntu-latest"),
  "merge-by-policy-wake.yml/wake": runsOn("ubuntu-24.04"),
};

// Every line of code that names the variable, by the job it is in: a job's name is the last line indented by two spaces, and a comment is no code.
const askers = (file, text) => {
  const found = [];
  let job = "(no job)";
  for (const line of text.split("\n")) {
    if (/^\s*#/.test(line)) continue;
    job = line.match(/^ {2}([\w-]+):\s*(#.*)?$/)?.[1] ?? job;
    if (line.includes("GP_CI_FAST_RUNS_ON")) found.push([`${file}/${job}`, line.replace(/\s+#.*$/, "")]);
  }
  return found;
};

test("only the short jobs ask for the short jobs' runners, each with where it runs without them", () => {
  const found = readdirSync(workflows).filter((f) => /\.ya?ml$/.test(f)).sort()
    .flatMap((f) => askers(f, readFileSync(join(workflows, f), "utf8")));
  const want = Object.entries(SHORT).map(([job, expression]) => [job, `    runs-on: ${expression}`]);
  assert.deepEqual(found.sort(), want.sort());
});

test("a job that asks elsewhere, or a job that is not on the list, is seen", () => {
  const text = "jobs:\n  long:\n    # GP_CI_FAST_RUNS_ON\n    runs-on: ${{ vars.GP_CI_FAST_RUNS_ON }}\n    env:\n      X: ${{ vars.GP_CI_FAST_RUNS_ON }}\n";
  assert.deepEqual(askers("x.yml", text), [
    ["x.yml/long", "    runs-on: ${{ vars.GP_CI_FAST_RUNS_ON }}"],
    ["x.yml/long", "      X: ${{ vars.GP_CI_FAST_RUNS_ON }}"],
  ]);
});
