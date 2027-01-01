// No job names one of GitHub's standard runners without the repository variable GP_CI_HOSTED_RUNS_ON in front of it (install-test.yml says what it is for): a
// repository that may not use the standard runners sets it, and a job that forgot it would wait there for ever. A runner's name stands nowhere else in a
// workflow, so no file names a runner or a group of anybody's own: the variables alone do. The `changes` job of tests.yml runs this test.
// Run by hand: node --test .github/hosted-jobs.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const workflows = join(dirname(fileURLToPath(import.meta.url)), "workflows");
const named = (variable) => `vars.${variable} != '' && fromJSON(vars.${variable})`;
const FAST = named("GP_CI_FAST_RUNS_ON"), TESTS = named("GP_CI_RUNS_ON"), HOSTED = named("GP_CI_HOSTED_RUNS_ON");
const LINUX = "matrix.os == 'ubuntu-latest'";
// Every way a job may say where it runs, each the whole expression.
const ALLOWED = [
  ...["ubuntu-latest", "ubuntu-24.04"].flatMap((last) => [
    `${HOSTED} || '${last}'`,
    `${TESTS} || ${HOSTED} || '${last}'`,
    `${FAST} || ${TESTS} || ${HOSTED} || '${last}'`,
  ]),
  `${LINUX} && ${TESTS} || ${LINUX} && ${HOSTED} || matrix.os`,
];
const LINES = new Set(ALLOWED.map((expression) => `    runs-on: \${{ ${expression} }}`));
const STANDARD = /\b(ubuntu|macos|windows)-(latest|slim|\d)/i;

// Every line of code that is wrong, with its number. A comment is no code. The one other place for a standard runner's name is a matrix of the Linux one
// alone, which the last of the expressions above reads: a leg on a Mac or on Windows would have no variable.
const faults = (file, text) => text.split("\n").flatMap((raw, i) => {
  const line = /^\s*#/.test(raw) ? "" : raw.replace(/\s+#.*$/, "");
  const wrong = /runs-on/i.test(line) ? !LINES.has(line) : STANDARD.test(line) && line !== "        os: [ubuntu-latest]";
  return wrong ? [`${file}:${i + 1}: ${line.trim()}`] : [];
});

const files = readdirSync(workflows).filter((f) => /\.ya?ml$/.test(f)).sort().map((f) => [f, readFileSync(join(workflows, f), "utf8")]);

test("every job of every workflow can be moved off GitHub's standard runners by the variable", () => {
  assert.ok(files.length > 0);
  assert.deepEqual(files.flatMap(([f, text]) => faults(f, text)), []);
});

// A job that reads this variable alone holds a key or a token that writes, and the line above says what the variable must never name.
const WARNING = "    # This job holds a key or a token that writes: GP_CI_HOSTED_RUNS_ON never names a machine that also runs a pull request's code.";
test("beside each job with a key or a token that writes stands what the variable never names", () => {
  const bare = files.flatMap(([f, text]) => text.split("\n").flatMap((line, i, all) =>
    line.startsWith(`    runs-on: \${{ ${HOSTED} `) && all[i - 1] !== WARNING ? [`${f}:${i + 1}`] : []));
  assert.deepEqual(bare, []);
});

// The expressions, worked out: of what they use, JavaScript gives the same answer as GitHub (an unset variable is the empty text).
const where = (expression, set = {}) =>
  new Function("vars", "matrix", "fromJSON", `return ${expression}`)(
    { GP_CI_FAST_RUNS_ON: "", GP_CI_RUNS_ON: "", GP_CI_HOSTED_RUNS_ON: "", ...set }, { os: "ubuntu-latest" }, JSON.parse);

test("unset, a job runs on the standard runner; set, on what the variable names, and the tests' own variables still come first", () => {
  const group = { group: "made-up" };
  for (const expression of ALLOWED) {
    const hosted = { GP_CI_HOSTED_RUNS_ON: JSON.stringify(group) };
    assert.match(where(expression), /^ubuntu-(latest|24\.04)$/, expression);
    assert.deepEqual(where(expression, hosted), group, expression);
    const both = where(expression, { ...hosted, GP_CI_RUNS_ON: '["self-hosted"]' });
    assert.deepEqual(both, expression.includes("vars.GP_CI_RUNS_ON") ? ["self-hosted"] : group, expression);
  }
});

test("a job that names a standard runner without the variable, or a runner of somebody's own, is seen", () => {
  const good = `    runs-on: \${{ ${ALLOWED[0]} }}`;
  assert.deepEqual(faults("x.yml", `jobs:\n  a:\n    # runs-on: ubuntu-latest\n${good} # why\n`), []);
  for (const line of [
    "    runs-on: ubuntu-latest",
    "    runs-on: ubuntu-24.04 # why",
    "    runs-on: 'macos-15'",
    "    runs-on: [self-hosted, made-up]",
    "    runs-on:",
    "      - ubuntu-22.04",
    "        os: [ubuntu-latest, macos-latest]",
    "  a: { runs-on: windows-latest }",
    "    runs-on: ${{ matrix.os }}",
    `    runs-on: \${{ ${TESTS} || 'ubuntu-latest' }}`,
    `    runs-on: \${{ ${HOSTED} || 'made-up' }}`,
  ]) assert.equal(faults("x.yml", `jobs:\n${line}\n`).length, 1, line);
});
