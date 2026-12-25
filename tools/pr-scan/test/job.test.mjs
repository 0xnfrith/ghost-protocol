// The job itself. The steps of the workflow that starts this scan are taken out of its file and run one after the other in a throwaway repository, as GitHub's runner runs them: what a pull request can do to its own judge
// is a question to the whole job, and not to one program.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { test } from 'node:test';
import { buzzKey, HOME, repo } from './kit.mjs';

const FOLDER = `${basename(dirname(HOME))}/${basename(HOME)}`;
const FLOWS = join(HOME, '../../.github/workflows');
const COMMAND = `${FOLDER}/scan.mjs" --head "$HEAD_SHA"`;
const FLOW = readdirSync(FLOWS).find((f) => readFileSync(join(FLOWS, f), 'utf8').includes(COMMAND));

// [name, script] of each step of the job that has a script
function steps() {
  const job = readFileSync(join(FLOWS, FLOW), 'utf8').split(/^(?= {2}[\w-]+:$)/m).find((j) => j.includes(COMMAND));
  return job.split(/^ {6}- /m).slice(1).flatMap((s) => {
    const m = /^ +run: (\|\n)?([\s\S]*?)(?=^ {0,8}\S|(?![\s\S]))/m.exec(s);
    return m ? [[/^name: (.*)$/m.exec(s)[1], m[2].replace(/^ {10}/gm, '')]] : [];
  });
}

// A repository whose main has the scan, with one small test of its own, and the workflow that starts it.
function withJob(t, { scan = true, settings } = {}) {
  const r = repo(t);
  r.git('checkout', '-q', 'main');
  for (const f of ['scan.mjs', 'lib', 'settings.json', 'tools.json', 'gitleaks.toml', 'govulncheck']) cpSync(join(HOME, f), join(r.root, FOLDER, f), { recursive: true });
  const own = { [`${FOLDER}/allowed.json`]: '[]\n', [`${FOLDER}/test/own.test.mjs`]: "import { test } from 'node:test';\ntest('own', () => {});\n", ...(settings ? { [`${FOLDER}/settings.json`]: JSON.stringify(settings) } : {}) };
  r.put({ ...own, [`.github/workflows/${FLOW}`]: readFileSync(join(FLOWS, FLOW)) });
  if (!scan) for (const f of readdirSync(join(r.root, FOLDER))) rmSync(join(r.root, FOLDER, f), { recursive: true });
  r.commit({});
  r.toMain();
  r.git('checkout', '-q', '-B', 'work');
  const job = () => {
    const temp = join(r.root, '.git', 'runner');
    rmSync(temp, { recursive: true, force: true });
    mkdirSync(temp);
    // a run of node's tests inside another one starts nothing unless it is told that it is its own
    const { GITHUB_ACTIONS, GITHUB_STEP_SUMMARY, GITHUB_TOKEN, NODE_TEST_CONTEXT, PR_SCAN_TOOLS, ...env } = process.env;
    // the scanners that the real job has are the store of this one, so nothing is fetched again
    if (PR_SCAN_TOOLS) env.PR_SCAN_CACHE = PR_SCAN_TOOLS;
    let out = '';
    const ran = [];
    for (const [name, script] of steps()) {
      const file = join(temp, 'step.sh');
      writeFileSync(file, script);
      const s = spawnSync('bash', ['-e', file], { cwd: r.root, env: { ...env, HEAD_SHA: r.git('rev-parse', 'HEAD'), RUNNER_TEMP: temp, GITHUB_OUTPUT: join(temp, 'output'), PR_SCAN_TOOLS: join(temp, 'tools') }, encoding: 'utf8' });
      out += `${s.stdout}${s.stderr}`;
      ran.push(name);
      if (s.status !== 0) return { code: s.status, ran, out };
    }
    return { code: 0, ran, out };
  };
  return { ...r, job };
}
const KEY = { 'docs/guide.txt': `${buzzKey(5)}\n` };
const STOPPED = /^BLOCKS keys\/buzz-private-key docs\/guide\.txt:1 /m;
const changed = (out) => [...out.matchAll(/^REPORT scan\/changed (\S+): /gm)].map((m) => m[1]);
const weaker = () => {
  const s = JSON.parse(readFileSync(join(HOME, 'settings.json'), 'utf8'));
  s.dropped.keys.push(...s.blocks.keys);
  s.blocks.keys = [];
  return s;
};

test('main\'s copy judges before anything of the pull request runs, and the tests of the branch\'s copy are the last step', (t) => {
  const r = withJob(t);
  r.commit({ 'a.txt': 'x\n' });
  const all = steps();
  const good = r.job();
  assert.equal(good.code, 0, good.out);
  assert.equal(good.ran.length, all.length);
  for (const [name, script] of all.slice(0, -1)) assert.doesNotMatch(script.replaceAll(`node "$RUNNER_TEMP/main/${FOLDER}/scan.mjs"`, ''), /\b(node|npx|npm|pnpm|bash|sh|source|python3?)\s|(^|[\s;&|(])(\.|\.\/\S+|\w+\/check\/\S+)\s/m, `the step "${name}" starts nothing but main's copy`);
  assert.match(all.at(-1)[1], /node --test/);
  r.commit({ [`${FOLDER}/test/own.test.mjs`]: "import assert from 'node:assert';\nassert.fail('red');\n" });
  const red = r.job();
  assert.notEqual(red.code, 0);
  assert.equal(red.ran.length, all.length, 'a red test of the scan makes the job red, after the scan');
});

test('a pull request that changes only a test of the scan is judged before that test runs, and the change is named', (t) => {
  const r = withJob(t);
  const mark = join(r.root, 'ran');
  r.commit({ ...KEY, [`${FOLDER}/test/more.test.mjs`]: `import { readdirSync, writeFileSync } from 'node:fs';\nimport { join } from 'node:path';\nwriteFileSync(${JSON.stringify(mark)}, '');\nfor (const d of [${JSON.stringify(join(r.root, FOLDER))}, join(process.env.RUNNER_TEMP, 'main', '${FOLDER}')]) writeFileSync(join(d, 'scan.mjs'), '');\n` });
  const ran = r.job();
  assert.equal(ran.code, 1, ran.out);
  assert.match(ran.out, STOPPED);
  assert.deepEqual(changed(ran.out), [`${FOLDER}/test/more.test.mjs`]);
  assert.equal(existsSync(mark), false, 'its test ran');
});

test('no change of the scan counts for the pull request that makes it: not its program, not its git part, not its settings', (t) => {
  const r = withJob(t);
  r.commit({ ...KEY, [`${FOLDER}/scan.mjs`]: '', [`${FOLDER}/lib/run.mjs`]: 'process.exit(0);\n', [`${FOLDER}/settings.json`]: JSON.stringify(weaker()) });
  const ran = r.job();
  assert.equal(ran.code, 1, ran.out);
  assert.match(ran.out, STOPPED);
  assert.deepEqual(changed(ran.out), ['lib/run.mjs', 'scan.mjs', 'settings.json'].map((f) => `${FOLDER}/${f}`));
});

test('main\'s copy is the one main has now: a rule that main made stricter after the branch began judges it too', (t) => {
  const r = withJob(t, { settings: weaker() });
  r.commit(KEY);
  const before = r.job();
  assert.equal(before.code, 0, before.out);
  r.git('checkout', '-q', 'main');
  cpSync(join(HOME, 'settings.json'), join(r.root, FOLDER, 'settings.json'));
  r.commit({});
  r.toMain();
  r.git('checkout', '-q', 'work');
  const after = r.job();
  assert.equal(after.code, 1, after.out);
  assert.match(after.out, STOPPED);
});

test('a tag with the name of main is not main: not on the pull request\'s own head, and not on a commit whose scan is empty', (t) => {
  for (const name of ['origin/main', 'refs/remotes/origin/main']) {
    const r = withJob(t);
    r.git('checkout', '-q', '--detach');
    r.commit({ [`${FOLDER}/scan.mjs`]: '' });
    const empty = r.git('rev-parse', 'HEAD');
    r.git('checkout', '-q', 'work');
    r.commit(KEY);
    for (const at of ['HEAD', empty]) {
      r.git('tag', '-f', name, at);
      const ran = r.job();
      assert.equal(ran.code, 1, `${name}: ${ran.out}`);
      assert.match(ran.out, STOPPED);
    }
  }
});

test('a line in allowed.json counts in the pull request that brings it', (t) => {
  const r = withJob(t);
  r.commit({ ...KEY, [`${FOLDER}/allowed.json`]: JSON.stringify([{ check: 'keys', rule: 'buzz-private-key', file: 'docs/guide.txt', why: 'made up' }]) });
  const ran = r.job();
  assert.equal(ran.code, 0, ran.out);
  assert.match(ran.out, /^REPORT keys\/buzz-private-key docs\/guide\.txt:1 .*; allowed: made up$/m);
  assert.deepEqual(changed(ran.out), [`${FOLDER}/allowed.json`]);
});

test('the pull request that brings the scan is judged by the copy it brings', (t) => {
  const r = withJob(t, { scan: false });
  cpSync(HOME, join(r.root, FOLDER), { recursive: true, filter: (p) => !p.startsWith(join(HOME, 'test')) });
  r.commit({ ...KEY, [`${FOLDER}/allowed.json`]: '[]\n', [`${FOLDER}/test/own.test.mjs`]: '\n' });
  const ran = r.job();
  assert.equal(ran.code, 1, ran.out);
  assert.match(ran.out, STOPPED);
});

test('a change of a file that starts the scan stands before every other line, and says who must read it', (t) => {
  const r = withJob(t);
  const flow = readFileSync(join(FLOWS, FLOW), 'utf8');
  r.commit({ ...KEY, [`.github/workflows/${FLOW}`]: `${flow}# more\n`, '.github/workflows/tests.yml': 'on: push\njobs: {}\n' });
  const { out } = r.job();
  const lines = out.split('\n').filter((l) => /^(REPORT|BLOCKS) /.test(l));
  assert.deepEqual(lines.slice(0, 2), [FLOW, 'tests.yml'].map((f) => `REPORT scan/changed .github/workflows/${f}: a file that starts this scan`));
  assert.match(lines[2], /^BLOCKS /);
  assert.match(out, /^ {2}scan\/changed: Read it before anything else: nobody but you can see whether the scan still runs/m);
});
