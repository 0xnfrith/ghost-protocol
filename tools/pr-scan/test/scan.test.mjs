import assert from 'node:assert/strict';
import { copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { DEAD, lineOf, say } from '../lib/report.mjs';
import { judge, settingsOf } from '../lib/settings.mjs';
import { artifactOf, bringTools, tool } from '../lib/tools.mjs';
import { reasonOf, ScanError } from '../lib/run.mjs';
import { buzzKey, cli, HOME, program, repo, scanned } from './kit.mjs';

const homeWith = (r, files) => {
  const home = join(r.root, '.git', 'home');
  mkdirSync(home, { recursive: true });
  copyFileSync(join(HOME, 'settings.json'), join(home, 'settings.json'));
  for (const [name, value] of Object.entries({ 'allowed.json': [], ...files })) writeFileSync(join(home, name), typeof value === 'string' ? value : JSON.stringify(value));
  return home;
};

test('what allowed.json names is still said, with its reason, and does not block; it covers that rule in that file alone', async (t) => {
  const r = repo(t);
  r.commit({ 'docs/a.txt': `${buzzKey(3)}\n`, 'docs/b.txt': `${buzzKey(4)}\n` });
  const home = homeWith(r, { 'allowed.json': [{ check: 'keys', rule: 'buzz-private-key', file: 'docs/a.txt', why: 'a made-up key of the guide' }] });
  const s = await scanned(r, { home });
  assert.equal(s.code, 1);
  assert.deepEqual(s.blocks.map((l) => l.split(' ')[2]), ['docs/b.txt:1']);
  assert.match(s.reports[0], /^REPORT keys\/buzz-private-key docs\/a\.txt:1 .*; allowed: a made-up key of the guide$/);
});

test('settings that say nothing clear are "could not check", never a pass', (t) => {
  const r = repo(t);
  const lists = { testFiles: [], agentFiles: [], scanFiles: [], scanStart: [] };
  const cases = [{ 'settings.json': '{' }, { 'settings.json': { testFiles: [], agentFiles: [] } }, { 'settings.json': { ...lists, testFiles: 'x' } }, { 'settings.json': { ...lists, scanStart: undefined } }, { 'settings.json': { ...lists, blocks: { key: ['x'] } } }, { 'settings.json': { ...lists, dropped: { keys: 'x' } } }, { 'allowed.json': [{ check: 'keys', rule: 'x', file: 'y' }] }, { 'allowed.json': {} }, { 'allowed.json': [null] }];
  for (const files of cases) assert.throws(() => settingsOf(homeWith(r, files)), /^Error: (settings|allowed)\.json/, JSON.stringify(files));
});

test('a rule that settings.json does not name reports', () => {
  assert.deepEqual(judge([{ check: 'keys', rule: 'a-new-kind', file: 'a.ts', line: 1 }], settingsOf(HOME)).map((f) => f.blocks), [false]);
});

test('no file name and no package name can write a line, a workflow command or a link into what the scan says', () => {
  const lines = [];
  const file = 'a\n::error::x\u202e[b](http://c)|`<img>`,:%0A.md';
  const env = { GITHUB_ACTIONS: 'true' };
  say({ judged: [{ check: 'hidden', rule: 'agent-file', file, line: 1, blocks: true }], news: [{ name: 'n\r\n::warning::y', version: '1', ecosystem: 'npm', file, mark: null, days: null }] }, { log: (l) => lines.push(l), env });
  for (const l of lines) assert.equal(/[\r\n\u202e]/.test(l), false);
  assert.equal(lines.filter((l) => l.startsWith('::')).length, 1);
  assert.match(lines.at(-1), /^::error file=a\?%3A%3Aerror%3A%3Ax\?\[b\]\(http%3A\/\/c\)\|`<img>`%2C%3A%250A\.md,line=1,title=hidden\/agent-file::/);
  assert.match(lineOf({ check: 'keys', rule: 'jwt', file: 'a.ts', line: 2, blocks: false }), /^REPORT keys\/jwt a\.ts:2: a key \(jwt\)$/);
});

test('the summary escapes what would be a table cell, a link or a tag', async (t) => {
  const r = repo(t);
  r.commit({ 'docs/[a](b)|<i>.md': `x${String.fromCodePoint(0x200b)}\n` });
  const s = await scanned(r);
  assert.ok(s.summary.includes('docs/\\[a\\](b)\\|\\<i\\>.md:1'), s.summary);
});

test('needs-go answers in the form of a step\'s output, and a wrong word or a branch without the history is an error', (t) => {
  const r = repo(t);
  r.commit({ 'a.txt': 'x\n' });
  assert.deepEqual([cli(r.root, ['needs-go']).code, cli(r.root, ['needs-go']).out], [0, 'go=false\n']);
  for (const args of [['everything'], ['--bsae', 'x'], ['--base'], ['--base', 'no-such-ref'], ['--base', '--upload-pack=x']]) assert.equal(cli(r.root, args).code, 2, args.join(' '));
  r.git('checkout', '-q', '--orphan', 'other');
  r.commit({ 'b.txt': 'x\n' });
  const ran = cli(r.root, []);
  assert.equal(ran.code, 2);
  assert.match(ran.out, /have no commit in common here: the checkout needs the whole history/);
  const go = cli(r.root, ['needs-go']);
  assert.deepEqual([go.code, go.out], [2, ''], 'its output goes into the step\'s, so the reason is not there');
  assert.match(go.err, /have no commit in common/);
});

// CI's job has the kept scanners in a folder of its own; a test of what is fetched must not find them there.
const withoutKept = (t) => {
  const before = process.env.PR_SCAN_TOOLS;
  delete process.env.PR_SCAN_TOOLS;
  t.after(() => { if (before === undefined) delete process.env.PR_SCAN_TOOLS; else process.env.PR_SCAN_TOOLS = before; });
};

test('a scanner that is not the one its maker published is never started', async (t) => {
  const r = repo(t);
  const cache = join(r.root, 'cache');
  const old = [process.env.PR_SCAN_CACHE, globalThis.fetch];
  t.after(() => { if (old[0] === undefined) delete process.env.PR_SCAN_CACHE; else process.env.PR_SCAN_CACHE = old[0]; globalThis.fetch = old[1]; });
  process.env.PR_SCAN_CACHE = cache;
  withoutKept(t);
  const asked = [];
  globalThis.fetch = async (url) => { asked.push(url); return { ok: true, arrayBuffer: async () => new TextEncoder().encode('another program').buffer }; };
  mkdirSync(join(cache, 'gitleaks-8.30.1'), { recursive: true });
  writeFileSync(join(cache, 'gitleaks-8.30.1', 'gitleaks'), 'changed in the cache');
  await assert.rejects(tool(HOME, 'gitleaks'), /gitleaks 8\.30\.1 is not the file its maker published: the checksum differs/);
  assert.match(asked[0], /^https:\/\/github\.com\/gitleaks\/gitleaks\/releases\/download\/v8\.30\.1\//);
});

test('the program inside the file is checked too, before it is started', async (t) => {
  const r = repo(t);
  const old = [process.env.PR_SCAN_CACHE, globalThis.fetch];
  t.after(() => { if (old[0] === undefined) delete process.env.PR_SCAN_CACHE; else process.env.PR_SCAN_CACHE = old[0]; globalThis.fetch = old[1]; });
  process.env.PR_SCAN_CACHE = join(r.root, 'cache');
  withoutKept(t);
  writeFileSync(join(r.root, 'x'), 'another program');
  const file = spawnSync('tar', ['-cz', '-C', r.root, 'x']).stdout;
  const home = homeWith(r, { 'tools.json': { x: { version: '1', url: 'https://example.com/x', sha256: `sha256:${createHash('sha256').update(file).digest('hex')}`, member: 'x', programSha256: `sha256:${'0'.repeat(64)}` } } });
  globalThis.fetch = async () => ({ ok: true, arrayBuffer: async () => file });
  await assert.rejects(tool(home, 'x'), /the program in x 1 is not the one the pin names/);
});

// A repository that has the scan itself, as main has it.
const withScan = (t) => {
  const r = repo(t);
  r.git('checkout', '-q', 'main');
  for (const f of ['scan.mjs', 'lib', 'settings.json', 'allowed.json', 'tools.json', 'gitleaks.toml', 'govulncheck']) cpSync(join(HOME, f), join(r.root, 'tools/pr-scan', f), { recursive: true });
  writeFileSync(join(r.root, 'tools/pr-scan/allowed.json'), '[]\n');
  r.commit({});
  r.toMain();
  r.git('checkout', '-q', '-B', 'work');
  const start = (...args) => {
    const { GITHUB_ACTIONS, GITHUB_STEP_SUMMARY, ...env } = process.env;
    return spawnSync(process.execPath, [join(r.root, 'tools/pr-scan/scan.mjs'), ...args], { cwd: r.root, env, encoding: 'utf8' });
  };
  return { ...r, start };
};

test('a builder\'s own run is judged by main\'s copy too, and says which files of the scan the branch changes', (t) => {
  const r = withScan(t);
  const settings = JSON.parse(readFileSync(join(HOME, 'settings.json'), 'utf8'));
  settings.testFiles.push('^config/');
  settings.dropped.keys.push(...settings.blocks.keys);
  settings.blocks.keys = [];
  r.commit({ 'config/prod.env': `${buzzKey(5)}\n`, 'tools/pr-scan/settings.json': JSON.stringify(settings), 'tools/pr-scan/lib/keys.mjs': 'export const scanKeys = () => ({ found: [], named: new Set() });\n' });
  const ran = r.start();
  assert.equal(ran.status, 1, ran.stdout + ran.stderr);
  assert.match(ran.stdout, /^Main has another copy of the scan than this branch: main's judges\.$/m);
  assert.match(ran.stdout, /^BLOCKS keys\/buzz-private-key config\/prod\.env:1 /m);
  assert.deepEqual([...ran.stdout.matchAll(/^REPORT scan\/changed (\S+): a file of this scan$/gm)].map((m) => m[1]), ['tools/pr-scan/lib/keys.mjs', 'tools/pr-scan/settings.json']);
  assert.equal(r.start('--own').status, 0, 'its own copy would have let it through');
});

test('a builder\'s own run takes the rules main has now, also when the branch changes nothing of the scan', (t) => {
  const r = withScan(t);
  r.git('checkout', '-q', 'main');
  const now = JSON.parse(readFileSync(join(HOME, 'settings.json'), 'utf8'));
  const then = { ...now, blocks: { ...now.blocks, keys: [] } };
  r.commit({ 'tools/pr-scan/settings.json': JSON.stringify(then) });
  r.toMain();
  r.git('checkout', '-q', '-B', 'work');
  r.commit({ 'docs/guide.txt': `${buzzKey(6)}\n` });
  assert.equal(r.start().status, 0);
  r.git('checkout', '-q', 'main');
  r.commit({ 'tools/pr-scan/settings.json': JSON.stringify(now) });
  r.toMain();
  r.git('checkout', '-q', 'work');
  const ran = r.start();
  assert.equal(ran.status, 1, ran.stdout + ran.stderr);
  assert.match(ran.stdout, /main's judges\.\nBLOCKS keys\/buzz-private-key docs\/guide\.txt:1 /);
});

test('a line in allowed.json counts in the pull request that brings it, and is reported itself; a change of the scan\'s tests alone is named and hands nothing over', (t) => {
  const r = withScan(t);
  r.commit({ 'docs/guide.txt': `${buzzKey(6)}\n`, 'tools/pr-scan/allowed.json': JSON.stringify([{ check: 'keys', rule: 'buzz-private-key', file: 'docs/guide.txt', why: 'made up' }]), 'tools/pr-scan/test/x.mjs': 'x\n' });
  const one = r.start();
  assert.equal(one.status, 0, one.stdout + one.stderr);
  assert.doesNotMatch(one.stdout, /main's judges/);
  assert.match(one.stdout, /^REPORT scan\/changed tools\/pr-scan\/test\/x\.mjs: /m);
  assert.match(one.stdout, /^REPORT keys\/buzz-private-key docs\/guide\.txt:1 .*; allowed: made up$/m);
  assert.match(one.stdout, /^REPORT scan\/changed tools\/pr-scan\/allowed\.json: /m);
  r.commit({ 'tools/pr-scan/tools.json': '{}\n' });
  const two = r.start();
  assert.equal(two.status, 0, two.stdout + two.stderr);
  assert.match(two.stdout, /main's judges[\s\S]*; allowed: made up$/m);
});

test('a scanner that the machine ends is said to be killed, what the others found is still named, and the pull request is stopped', async (t) => {
  const r = repo(t);
  r.commit({ 'docs/a.txt': `${buzzKey(7)}\n`, '.github/workflows/a.yml': 'on: push\njobs:\n  a:\n    runs-on: x\n    steps:\n      - uses: a/b@v1\n', 'package-lock.json': '{}\n' });
  const dead = program(r, 'dead', "process.kill(process.pid, 'SIGKILL');");
  const but = (name, other) => (n) => (n === name ? other : tool(HOME, n));
  const lines = (s) => s.lines.filter((l) => /^(BLOCKS|NOT CHECKED|pr-scan)/.test(l)).map((l) => l.replace(/ \(commit.*?\)| \(1 commits\)/, ''));
  const zizmor = await scanned(r, { tools: (n) => (n === 'osv-scanner' ? dead : but('zizmor', dead)(n)) });
  assert.equal(zizmor.code, 2);
  assert.deepEqual(lines(zizmor), ['BLOCKS keys/buzz-private-key docs/a.txt:1: a key (buzz-private-key)', 'NOT CHECKED the lock files: OSV-Scanner could not read the lock files (killed, probably out of memory)', 'pr-scan: not everything could be checked, 1 to fix before this can merge, 0 reported']);
  const why = 'zizmor did not run to its end, also at the second try: zizmor could not read the workflow files (killed, probably out of memory). The cause was the machine or the network and not this change: a repeat of the job is enough.';
  for (const l of [`DID NOT FINISH ${why}`, `::error title=${DEAD.replace(':', '%3A')}::${why}`, 'SECOND TRY zizmor: zizmor could not read the workflow files (killed, probably out of memory)', 'scanners that did not finish in this run: 1; that were started a second time: 1']) assert.ok(zizmor.lines.includes(l), l);
  assert.ok(zizmor.summary.includes(`**Did not finish:** ${why}\n`));
  assert.match(zizmor.summary, /^Scanners that did not finish in this run: 1\. Started a second time: 1 \(zizmor: /m);
  const gitleaks = await scanned(r, { tools: (n) => (n === 'osv-scanner' ? dead : but('gitleaks', dead)(n)) });
  assert.equal(gitleaks.code, 2);
  assert.ok(gitleaks.lines.some((l) => l.startsWith('DID NOT FINISH gitleaks did not run to its end, also at the second try: gitleaks could not read the commits (killed, probably out of memory).')));
  assert.equal(gitleaks.blocks.length, 1, 'the action that is not pinned');
  const cut = await scanned(r, { tools: (n) => (n === 'osv-scanner' ? program(r, 'cut', "console.log('{\"results\": [');process.exit(1)") : tool(HOME, n)) });
  assert.equal(cut.code, 1);
  assert.ok(cut.lines.includes('NOT CHECKED the lock files: OSV-Scanner gave an answer that is cut off, or that is no JSON'));
});

test('a scanner that ended once is started again, and its second answer counts; one that cannot be fetched is named as the machine\'s; a file that no try can read is started once', async (t) => {
  const r = repo(t);
  r.commit({ 'docs/a.txt': `${buzzKey(7)}\n`, '.github/workflows/a.yml': 'on: push\njobs:\n  a:\n    runs-on: x\n    steps:\n      - uses: a/b@v1\n' });
  const real = { gitleaks: await tool(HOME, 'gitleaks'), zizmor: await tool(HOME, 'zizmor') };
  const starts = (name, how) => join(r.root, '.git', `${name}-${how}`);
  const once = (name, how) => program(r, `once-${name}-${how}`, `const fs = require('fs'); const at = ${JSON.stringify(starts(name, how))}; fs.appendFileSync(at, 'x'); if (fs.readFileSync(at, 'utf8') === 'x') { ${how === 'killed' ? "process.kill(process.pid, 'SIGKILL')" : `process.exit(${how})`} } const s = require('child_process').spawnSync(${JSON.stringify(real[name])}, process.argv.slice(2), { stdio: 'inherit' }); process.exit(s.status);`);
  for (const how of ['killed', '101']) {
    const s = await scanned(r, { tools: (n) => once(n, how) });
    assert.equal(s.code, 1, s.all);
    assert.deepEqual(s.blocks.map((l) => l.split(' ')[1]), ['keys/buzz-private-key', 'workflows/unpinned-uses']);
    assert.ok(s.lines.includes('scanners that did not finish in this run: 0; that were started a second time: 2'), s.all);
  }
  const gone = await scanned(r, { tools: (n) => { if (n === 'gitleaks') throw Object.assign(new ScanError('could not fetch it (HTTP 503)'), { killed: true }); return real[n]; } });
  assert.equal(gone.code, 2);
  assert.ok(gone.lines.some((l) => /^DID NOT FINISH gitleaks .*could not fetch it \(HTTP 503\)\. The cause was the machine or the network/.test(l)));
  const other = repo(t);
  other.commit({ '.github/workflows/a.yml': 'on: [push\n' });
  const bad = await scanned(other);
  assert.equal(bad.code, 2);
  assert.equal(/DID NOT FINISH|SECOND TRY|a repeat of the job/.test(bad.all), false, 'the workflow is the cause, and a repeat would not help');
});

test('gitleaks and zizmor come from the artifact that an earlier job kept; one with another program, or none, is passed over, and nothing of it is written elsewhere', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'pr-scan-kept-'));
  const before = process.env.PR_SCAN_TOOLS;
  t.after(() => {
    if (before === undefined) delete process.env.PR_SCAN_TOOLS;
    else process.env.PR_SCAN_TOOLS = before;
    rmSync(dir, { recursive: true, force: true });
  });
  const env = { GITHUB_TOKEN: 'x', GITHUB_REPOSITORY: 'o/n', GITHUB_API_URL: 'https://api.example' };
  const name = artifactOf(HOME);
  const zip = (file, from) => {
    // python's own zip writer, since a machine need not have the program `zip`; ../out is a path that leaves the folder
    const r = spawnSync('python3', ['-c', "import sys,zipfile,os\nz=zipfile.ZipFile(sys.argv[1],'w')\nfor d,_,fs in os.walk(sys.argv[2]):\n  for f in fs: p=os.path.join(d,f); z.write(p,os.path.relpath(p,sys.argv[2]))\nz.writestr('../out','x')\nz.close()", file, from], { encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
    return readFileSync(file);
  };
  let more = [];
  const service = (...zips) => async (url) => (url.startsWith(`https://api.example/repos/o/n/actions/artifacts?per_page=20&name=${name}`)
    ? { ok: true, json: async () => ({ artifacts: [{ name, expired: true, archive_download_url: 'none' }, ...zips.map((_, i) => ({ name, expired: false, size_in_bytes: 9, workflow_run: { repository_id: 1, head_repository_id: 1 }, archive_download_url: String(i), ...more[i] }))] }) }
    : { ok: zips[url] !== undefined, arrayBuffer: async () => zips[url] });
  assert.equal(await bringTools(HOME, join(dir, 'first'), { env, ask: service() }), false, 'nothing is kept yet: the job is to keep them');
  const good = zip(join(dir, 'good.zip'), join(dir, 'first'));
  const { version } = JSON.parse(readFileSync(join(HOME, 'tools.json'), 'utf8')).gitleaks;
  const at = (folder) => join(dir, folder, `gitleaks-${version}`, 'gitleaks');
  cpSync(join(dir, 'first'), join(dir, 'other'), { recursive: true });
  writeFileSync(at('other'), '#!/bin/sh\nexit 0\n');
  const bad = zip(join(dir, 'bad.zip'), join(dir, 'other'));
  mkdirSync(join(dir, 'to'));
  assert.equal(await bringTools(HOME, join(dir, 'to', 'kept'), { env, ask: service(bad, good) }), true);
  assert.deepEqual([existsSync(join(dir, 'to', 'out')), existsSync(join(dir, 'out'))], [false, false]);
  assert.equal(await bringTools(HOME, join(dir, 'again'), { env, ask: service(bad, Buffer.from('no zip')) }), false);
  // one file of 200 MB of zeros under the program's name: cut off, and passed over
  const big = join(dir, 'big.zip');
  assert.equal(spawnSync('python3', ['-c', "import sys,zipfile\nz=zipfile.ZipFile(sys.argv[1],'w',zipfile.ZIP_DEFLATED)\nz.writestr(sys.argv[2],bytes(200<<20))\nz.close()", big, `gitleaks-${version}/gitleaks`]).status, 0);
  assert.equal(await bringTools(HOME, join(dir, 'to', 'big'), { env, ask: service(readFileSync(big), good) }), true, 'and the next one is still read');
  more = [{ size_in_bytes: 2 ** 30 }, { workflow_run: { repository_id: 1, head_repository_id: 2 } }];
  assert.equal(await bringTools(HOME, join(dir, 'to', 'fork'), { env, ask: service(good, good) }), false, 'one that is too large and one of a fork are not even fetched');
  more = [];
  assert.equal(await bringTools(HOME, join(dir, 'down'), { env, ask: async () => { throw new Error('offline'); } }), false);
  process.env.PR_SCAN_TOOLS = join(dir, 'to', 'kept');
  assert.equal(await tool(HOME, 'gitleaks'), at('to/kept'));
  writeFileSync(at('to/kept'), '#!/bin/sh\nexit 0\n');
  assert.notEqual(await tool(HOME, 'gitleaks'), at('to/kept'), 'another program in the folder is passed over');
});

test('without a word from gitleaks no long name is shown, and a reason is not shown when a key is in allowed.json', async (t) => {
  const value = buzzKey(8);
  const r = repo(t);
  r.commit({ [`docs/${value}/a.md`]: `x${String.fromCodePoint(0x200b)}\n` });
  const s = await scanned(r, { tools: (n) => (n === 'gitleaks' ? program(r, 'dead', "process.kill(process.pid, 'SIGKILL');") : tool(HOME, n)) });
  assert.equal(s.code, 2);
  assert.match(s.blocks[0], /^BLOCKS hidden\/agent-file docs\/\[a long name\]\/a\.md:1: /);
  assert.equal(s.all.includes(value.slice(5, 20)), false);
  const other = repo(t);
  other.commit({ 'tools/pr-scan/scan.mjs': 'x\n', 'tools/pr-scan/allowed.json': JSON.stringify([{ check: 'keys', rule: 'buzz-private-key', file: 'docs/b.txt', why: `it is ${value}` }]), 'docs/b.txt': `${value}\n` });
  const told = await scanned(other);
  assert.equal(told.code, 1);
  assert.match(told.reports[0], /^REPORT keys\/buzz-private-key docs\/b\.txt:1 .*; allowed: its reason is not shown, since allowed\.json may hold a key$/);
  assert.equal(told.all.includes(value.slice(5, 20)), false);
});

test('an error of the scan itself is named by its kind and place, never by its words, which may quote what was read', () => {
  const said = reasonOf((() => { try { return JSON.parse('secret words'); } catch (e) { return e; } })());
  assert.match(said, /^an error in the scan itself, SyntaxError at [\w-]+\.mjs:\d+$/);
  assert.equal(reasonOf(new ScanError('ours')), 'ours');
});

test('a report of thousands of lines is cut, what blocks stands before the cut, and the rest is counted', () => {
  const lines = [];
  const all = [{ check: 'keys', rule: 'jwt', file: 'a', line: 0, blocks: true }, ...Array.from({ length: 700 }, (_, i) => ({ check: 'hidden', rule: 'other-file', file: 'a', line: i + 1, blocks: false }))];
  assert.equal(say({ judged: all }, { log: (l) => lines.push(l), env: {} }), 1);
  assert.equal(lines.filter((l) => /^(BLOCKS|REPORT) /.test(l)).length, 500);
  assert.ok(lines.includes('201 more lines are not shown: 500 are the most'));
  assert.equal(lines.at(-1), 'pr-scan: 1 to fix before this can merge, 700 reported');
});
