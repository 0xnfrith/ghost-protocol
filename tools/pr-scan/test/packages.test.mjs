import assert from 'node:assert/strict';
import { readFileSync, symlinkSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { aboutAll, calledHoles, goMatters, readLocks, scanPackages, withoutAddresses } from '../lib/packages.mjs';
import { judge, settingsOf } from '../lib/settings.mjs';
import { say } from '../lib/report.mjs';
import { ScanError } from '../lib/run.mjs';
import { holesOf } from '../scan.mjs';
import { HOME, made, MIXED, program, repo } from './kit.mjs';

// Stand-ins for the two scanners, which answer in the form the real ones have: what a service knows today is no ground for a test. Each reads its answer from the files of the commit it is given.
// A package-lock.json of the test says its packages and holes itself: {"packages": [["name", "1.0.0", ["GHSA-1", "CVE-1"], "1.0.1"]]}
const osvOf = (r) => program(r, 'osv', `const fs = require('fs'), path = require('path');
const dir = process.argv.at(-1), results = [];
const walk = (d) => fs.readdirSync(d, { withFileTypes: true }).forEach((e) => { const p = path.join(d, e.name); if (e.isDirectory()) return walk(p);
  if (e.name === 'package-lock.json') results.push({ source: { path: p }, packages: JSON.parse(fs.readFileSync(p)).packages.map(([name, version, ids, fixed]) => ({ package: { ecosystem: 'npm', name, version }, ...(ids ? { groups: [{ ids: [ids[0]], aliases: ids, max_severity: '7.5' }], vulnerabilities: [{ id: ids[0], affected: [{ package: { name }, ranges: [{ events: [{ introduced: '0' }, { fixed }] }] }] }] } : {}) })) }); });
walk(dir); console.log(JSON.stringify({ results })); process.exit(results.some((x) => x.packages.some((p) => p.groups)) ? 1 : 0);`);
// holes.txt of the test says what our code calls: a line "GO-1 GHSA-1 example.com/mod v1.0.0 v1.0.1" for each, and "only-required" at its end for one that is not called
const vulnOf = (r) => program(r, 'vuln', `const fs = require('fs'); console.log(JSON.stringify({ config: { scanner_name: 'govulncheck' } }, null, 2));
for (const l of fs.existsSync('holes.txt') ? fs.readFileSync('holes.txt', 'utf8').trim().split('\\n') : []) { const [osv, alias, module, version, fixed, only] = l.split(' ');
  console.log(JSON.stringify({ osv: { id: osv, aliases: [alias] } }, null, 2)); console.log(JSON.stringify({ finding: { osv, fixed_version: fixed, trace: [{ module, version, ...(only ? {} : { package: module, function: 'Read' }) }] } }, null, 2)); }`);
const NOW = Date.parse('2026-12-23T12:00:00Z');
const look = async (list) => list.map((p) => ({ ...p, mark: p.name === 'known' ? 7.5 : null, days: p.name === 'young' ? 0.4 : 400 }));
const lock = (...packages) => JSON.stringify({ packages });
const read = async (r, over = {}) => {
  const p = await scanPackages({ root: r.root, base: r.git('merge-base', 'origin/main', 'HEAD'), head: r.git('rev-parse', 'HEAD'), osv: () => osvOf(r), vulncheck: () => vulnOf(r), look, now: NOW, ...over });
  const lines = [];
  const blocks = say({ judged: judge(p.found, settingsOf(HOME)), ...p }, { log: (l) => lines.push(l), env: {} });
  return { ...p, lines, blocks };
};

test('a package with a known hole is reported with the version that closes it, and does not block', async (t) => {
  const r = repo(t, { 'web/package-lock.json': lock(['old', '1.0.0', ['GHSA-old', 'CVE-old'], '1.0.1']) });
  r.commit({ 'web/package-lock.json': lock(['old', '1.0.0', ['GHSA-old', 'CVE-old'], '1.0.1'], ['bad', '2.0.0', ['GHSA-new', 'CVE-new'], '2.0.1']) });
  const p = await read(r);
  assert.equal(p.blocks, 0);
  assert.equal(p.lines[0], 'REPORT holes/new-hole web/package-lock.json: a known hole that this change brings in, bad 2.0.0: GHSA-new, severity 7.5 of 10, fixed in 2.0.1');
  assert.equal(p.lines.some((l) => l.includes('GHSA-old')), false, 'main has that one');
});

test('a new package is said with its Scorecard mark and its age, a version of today is reported, and a newer version of a package we have is not "new"', async (t) => {
  const r = repo(t, { 'package-lock.json': lock(['here', '1.0.0']) });
  r.commit({ 'package-lock.json': lock(['here', '1.1.0'], ['known', '1.0.0'], ['young', '3.0.0']) });
  const p = await read(r);
  assert.deepEqual(p.lines, [
    'REPORT packages/young-version package-lock.json: a version that is less than a day old, young 3.0.0',
    'NEW PACKAGE known 1.0.0 (npm, package-lock.json): Scorecard 7.5 of 10, published 400 days ago',
    'NEW PACKAGE young 3.0.0 (npm, package-lock.json): Scorecard has no mark for it, published today',
    'pr-scan: nothing blocks, 1 reported',
  ]);
});

test('a change that touches no lock file asks no service', async (t) => {
  const r = repo(t, { 'package-lock.json': lock(['here', '1.0.0']) });
  r.commit({ 'README.md': 'Something else.\n' });
  const never = () => assert.fail('a scanner was started');
  assert.deepEqual((await read(r, { osv: never, vulncheck: never })).found, []);
});

const GO_MOD = 'module example.org/ours\n\ngo 1.22\n\nrequire example.com/mod v1.0.0\n';
test('Go is asked only when the change can bring in a call: go.mod, go.sum, or an import of somebody else\'s package that the file did not have', (t) => {
  const main = 'package a\n\nimport (\n\t"fmt"\n\n\t"example.com/mod"\n)\n';
  const cases = {
    'a changed go.mod': [{ 'go.mod': `${GO_MOD}\n// x\n` }, true],
    'a changed go.sum': [{ 'go.sum': 'x\n' }, true],
    'a new import': [{ 'a.go': main.replace('"example.com/mod"', '"example.com/mod"\n\tother "example.com/mod/other"') }, true],
    'a new file with an import': [{ 'b.go': 'package a\n\nimport "example.com/mod"\n' }, true],
    'other code': [{ 'a.go': `${main}\nfunc f() { fmt.Println("example.com/x") }\n` }, false],
    'the standard library and our own packages': [{ 'a.go': main.replace('"fmt"', '"fmt"\n\t"net/http"\n\t"example.org/ours/b"') }, false],
    'a test': [{ 'a_test.go': 'package a\n\nimport "example.com/new"\n' }, false],
    'no Go file': [{ 'x.md': 'import "example.com/new"\n' }, false],
  };
  for (const [name, [files, want]] of Object.entries(cases)) {
    const r = repo(t, { 'go.mod': GO_MOD, 'a.go': main });
    r.commit(files);
    assert.equal(goMatters({ root: r.root, base: r.git('rev-parse', 'origin/main'), head: r.git('rev-parse', 'HEAD') }), want, name);
  }
  const none = repo(t);
  none.commit({ 'a.go': main });
  assert.equal(goMatters({ root: none.root, base: none.git('rev-parse', 'origin/main'), head: none.git('rev-parse', 'HEAD') }), false, 'a repository without a Go module');
});

test('a hole that the pull request brings in and our code calls stops it; one that main calls already, or that nobody calls, does not', async (t) => {
  const r = repo(t, { 'go.mod': GO_MOD, 'holes.txt': 'GO-1 GHSA-1 example.com/mod v1.0.0 v1.0.1\n' });
  r.commit({ 'go.sum': 'x\n', 'holes.txt': 'GO-1 GHSA-1 example.com/mod v1.0.0 v1.0.1\nGO-3 GHSA-3 example.com/far v1.0.0 v1.0.1 only-required\n' });
  assert.deepEqual((await read(r)).found, []);
  r.commit({ 'holes.txt': 'GO-1 GHSA-1 example.com/mod v1.0.0 v1.0.1\nGO-2 GHSA-2 example.com/new v0.1.0 v0.2.0\n' });
  const p = await read(r);
  assert.equal(p.blocks, 1);
  assert.equal(p.lines[0], 'BLOCKS holes/called-hole go.mod: a known hole that this change brings in and our code calls, example.com/new v0.1.0: GO-2, fixed in v0.2.0');
});

test('a call that is new of a hole in a version that main uses is reported and stops nobody; with a version that the change brings in it stops', async (t) => {
  const mod = 'module example.org/ours\n\ngo 1.22\n\ntoolchain go1.26.3\n\nrequire (\n\texample.com/mod v1.0.0 // indirect\n)\n';
  const r = repo(t, { 'go.mod': mod });
  r.commit({ 'go.sum': 'x\n', 'holes.txt': 'GO-1 GHSA-1 example.com/mod v1.0.0 v1.0.1\nGO-2 GHSA-2 stdlib v1.26.3 v1.26.12\n' });
  const p = await read(r);
  assert.deepEqual([p.blocks, p.found.map((f) => f.rule)], [0, ['new-call', 'new-call']]);
  assert.ok(p.lines.includes('REPORT holes/new-call go.mod: a known hole in a version that main uses, which our code calls from this change on, stdlib v1.26.3: GO-2, fixed in v1.26.12'), p.lines.join('\n'));
  for (const [was, is] of [['v1.0.0 //', 'v1.0.2 //'], ['go1.26.3', 'go1.26.4']]) {
    const other = repo(t, { 'go.mod': mod.replace(was, is) });
    other.commit({ 'go.mod': mod, 'holes.txt': 'GO-1 GHSA-1 example.com/mod v1.0.0 v1.0.1\nGO-2 GHSA-2 stdlib v1.26.3 v1.26.12\n' });
    const q = await read(other);
    assert.deepEqual([q.blocks, q.found.map((f) => f.rule).sort()], [1, ['called-hole', 'new-call']], is);
  }
  // main names the version, and does not take it
  const required = 'require (\n\texample.com/mod v1.0.0 // indirect\n)\n';
  for (const main of [`${required}\nreplace example.com/mod v1.0.0 => example.com/mod v1.0.2\n`, `${required}\nreplace (\n\texample.com/mod => ../mod\n)\n`, 'exclude example.com/mod v1.0.0\n', 'exclude (\n\texample.com/mod v1.0.0\n)\n', 'retract (\n\texample.com/mod v1.0.0\n)\n']) {
    const other = repo(t, { 'go.mod': mod.replace(required, main) });
    other.commit({ 'go.mod': mod, 'holes.txt': 'GO-1 GHSA-1 example.com/mod v1.0.0 v1.0.1\n' });
    assert.deepEqual((await read(other)).found.map((f) => f.rule), ['called-hole'], main);
  }
  const one = repo(t, { 'go.mod': mod.replace(required, 'require example.com/mod v1.0.0\n') });
  one.commit({ 'go.sum': 'x\n', 'holes.txt': 'GO-1 GHSA-1 example.com/mod v1.0.0 v1.0.1\n' });
  assert.deepEqual((await read(one)).found.map((f) => f.rule), ['new-call'], 'a require on a line of its own');
});

test('a hole that our code calls is said once, though the lock files show it under another name', async (t) => {
  const r = repo(t, { 'go.mod': GO_MOD });
  r.commit({ 'go.sum': 'x\n', 'holes.txt': 'GO-2 GHSA-2 bad v0.1.0 v0.2.0\n', 'package-lock.json': lock(['bad', '0.1.0', ['GHSA-2'], '0.2.0']) });
  assert.deepEqual((await read(r)).found.map((f) => f.rule), ['called-hole']);
});

test('a service that does not answer stops nobody: what could not be read is said, and the other part is still read', async (t) => {
  const r = repo(t, { 'go.mod': GO_MOD, 'package-lock.json': lock(['here', '1.0.0']) });
  r.commit({ 'go.sum': 'x\n', 'package-lock.json': lock(['bad', '2.0.0', ['GHSA-new'], '2.0.1']) });
  const down = () => { throw new ScanError('it did not answer'); };
  const one = await read(r, { vulncheck: down });
  assert.deepEqual([one.blocks, one.found.map((f) => f.rule)], [0, ['new-hole']]);
  assert.ok(one.lines.includes('NOT CHECKED which known holes our Go code calls: it did not answer'));
  const two = await read(r, { osv: () => program(r, 'down', 'process.exit(127)') });
  assert.ok(two.lines.includes('NOT CHECKED the lock files: OSV-Scanner could not read the lock files (exit 127)'));
});

test('every kind of lock file is read but those of tests and of installed packages, and an unreadable answer is no pass', (t) => {
  const r = repo(t, { 'a/package-lock.json': lock(['one', '1.0.0']), 'a/testdata/package-lock.json': lock(['two', '1.0.0']), 'node_modules/x/package-lock.json': lock(['three', '1.0.0']) });
  const at = { root: r.root, commit: 'HEAD' };
  assert.deepEqual([...readLocks({ ...at, program: osvOf(r) }).packages.values()].map((p) => `${p.name} ${p.file}`), ['one a/package-lock.json']);
  assert.throws(() => calledHoles({ ...at, program: program(r, 'bad', 'process.exit(1)') }), /govulncheck could not read our Go code \(exit 1\)/);
});

test('the daily read has every hole of main, those of the lock files and those our Go code calls, each once', async (t) => {
  const r = repo(t, { 'go.mod': GO_MOD, 'holes.txt': 'GO-2 GHSA-2 bad v0.1.0 v0.2.0\n', 'package-lock.json': lock(['bad', '0.1.0', ['GHSA-2'], '0.2.0'], ['other', '1.0.0', ['GHSA-3'], '1.0.1']) });
  const holes = await holesOf(r.root, 'HEAD', { osv: () => osvOf(r), vulncheck: () => vulnOf(r) });
  assert.deepEqual(holes.map((h) => [h.name, h.called ?? false]), [['bad', true], ['other', false]]);
});

test('deps.dev is asked for each new version, and one whose age it does not give is said', async (t) => {
  const r = repo(t, { 'package-lock.json': lock(['here', '1.0.0']) });
  r.commit({ 'package-lock.json': lock(['here', '1.1.0'], ['@a/b', '2.0.0']) });
  const real = globalThis.fetch;
  t.after(() => { globalThis.fetch = real; });
  const asked = [];
  const answers = { 'systems/npm/packages/%40a%2Fb/versions/2.0.0': { publishedAt: '2026-12-23T06:00:00Z', relatedProjects: [{ relationType: 'SOURCE_REPO', projectKey: { id: 'github.com/a/b' } }] }, 'projects/github.com%2Fa%2Fb': { scorecard: { overallScore: 6.1 } } };
  globalThis.fetch = async (url) => {
    const path = url.replace('https://api.deps.dev/v3/', '');
    asked.push(path);
    return { ok: path in answers, json: async () => answers[path] };
  };
  const p = await read(r, { look: aboutAll });
  assert.deepEqual(asked.sort(), [...Object.keys(answers), 'systems/npm/packages/here/versions/1.1.0'].sort());
  assert.deepEqual(p.lines, [
    'REPORT packages/young-version package-lock.json: a version that is less than a day old, @a/b 2.0.0',
    'NEW PACKAGE @a/b 2.0.0 (npm, package-lock.json): Scorecard 6.1 of 10, published today',
    'NOT CHECKED the age of 1 new version, which deps.dev did not give: here 1.1.0',
    'pr-scan: nothing blocks, 1 reported',
  ]);
});

// An address with a made-up token in it, in the ways lock files have one.
const TOKEN = `gh${'p_'}${made(MIXED, 36)}`;
const ADDRESS = `https://bot:${TOKEN}@pkg.example.com/x/-/x-1.0.0.tgz`;
test('an address in a lock file is given to no scanner and no service and is written nowhere, not even in half; its package is still said', async (t) => {
  const r = repo(t, { 'package-lock.json': lock(['here', '1.0.0']) });
  const many = Array.from({ length: 9 }, (_, i) => [`p${'x'.repeat(i * 9)}${i}`, `${ADDRESS}?${i}`]);
  r.commit({ 'package-lock.json': lock(['here', ADDRESS], ['@a/b', ADDRESS, ['GHSA-1'], '1.0.1'], [`https://${TOKEN}@pkg.example.com/x`, '1.0.0'], [TOKEN, '1.0.0'], ['odd', `1.0.0-${TOKEN}`], ['open', '', ['GHSA-2'], '2.0.0'], ...many) });
  const real = globalThis.fetch;
  t.after(() => { globalThis.fetch = real; });
  const asked = [];
  globalThis.fetch = async (url) => { asked.push(url); return { ok: false }; };
  const given = join(r.root, '.git', 'given');
  const osv = program(r, 'osv-that-tells', `const fs = require('fs'), path = require('path'); const dir = process.argv.at(-1);
fs.appendFileSync(${JSON.stringify(given)}, fs.readFileSync(path.join(dir, 'package-lock.json'), 'utf8')); const r = require('child_process').spawnSync(${JSON.stringify(osvOf(r))}, process.argv.slice(2)); process.stdout.write(r.stdout); process.exit(r.status);`);
  const p = await read(r, { osv: () => osv, look: aboutAll });
  assert.ok(p.lines.some((l) => l.startsWith('NEW PACKAGE @a/b (a version that is an address) (npm, package-lock.json)')), p.lines.join('\n'));
  assert.ok(p.lines.some((l) => l.includes('a known hole that this change brings in, @a/b (a version that is an address): GHSA-1')));
  assert.ok(p.lines.some((l) => l.startsWith('NEW PACKAGE (a package without a plain name) 1.0.0 ')));
  assert.ok(p.lines.some((l) => l.startsWith('NEW PACKAGE odd (a version that is no number) ')));
  assert.ok(p.lines.some((l) => l.includes('open (no exact version): GHSA-2')));
  const everything = [...p.lines, ...asked].join('\n');
  for (const half of [TOKEN.slice(0, 12), TOKEN.slice(-12), 'pkg.example.com']) assert.equal(everything.includes(half), false, 'a part of an address was shown, or sent to deps.dev');
  assert.equal(readFileSync(given, 'utf8').includes('pkg.example.com'), false, 'OSV-Scanner got an address, and it sends what it reads to osv.dev');
  assert.deepEqual(asked, [], 'nothing without a plain name and a plain version is asked about');
});

test('the addresses of public registries and of a commit at GitHub stay, for OSV-Scanner knows holes by them; every other one goes, however it is written', () => {
  const id = '0123456789'.repeat(4);
  const stay = ['https://registry.npmjs.org/@a/b/-/b-1.0.0.tgz', `git+ssh://git@github.com/o/r.git#${id}`, `https://codeload.github.com/o/r/tar.gz/${id}`, 'registry+https://github.com/rust-lang/crates.io-index', 'https://pypi.org/simple'];
  for (const a of stay) assert.equal(withoutAddresses(`"${a}"`), `"${a}"`);
  const go = [ADDRESS, `https://codeload.github.com/o/r/tar.gz/${id}?token=x`, `git+https://bot:${TOKEN}@github.com/o/r.git#${id}`, `https://registry.npmjs.org/${TOKEN}/x`, 'HTTP://h.example/x', 'https:\\/\\/u:p@localhost\\/x', 'git+ssh://git@localhost:o/r', 'https://registry.npmjs.org.example.com/x', 'https://h.example/x?a=1,2;b={3}&c=[4]d'];
  for (const a of go) assert.match(withoutAddresses(`"${a}"`), /^"https:\/\/address\.invalid\/\d+"$/, a);
  const twice = withoutAddresses(`foo@${ADDRESS}(react@18.0.0):\n  resolution: {tarball: ${ADDRESS}}\n'b@${ADDRESS}2':\n`);
  const [n, , other] = [...twice.matchAll(/invalid\/(\d+)/g)].map((m) => m[1]);
  assert.notEqual(n, other);
  assert.equal(twice, `foo@https://address.invalid/${n}(react@18.0.0):\n  resolution: {tarball: https://address.invalid/${n}}\n'b@https://address.invalid/${other}':\n`, 'the same address has the same number, and what stands around it stays');
});

test('no attribute keeps a file from the check of our Go code, and a link is a link', async (t) => {
  const r = repo(t, { 'go.mod': GO_MOD });
  r.commit({ 'go.sum': 'x\n', '.gitattributes': 'holes.txt export-ignore\nreal.txt export-subst\n* text eol=crlf\n', 'real.txt': 'GO-2 GHSA-2 bad v0.1.0 v0.2.0\n' });
  symlinkSync('real.txt', join(r.root, 'holes.txt'));
  r.commit({});
  const p = await read(r);
  assert.deepEqual([p.blocks, p.found.map((f) => `${f.rule} ${f.note}`)], [1, ['called-hole bad v0.1.0: GO-2, fixed in v0.2.0']]);
});

test('a change that keeps the check of our Go code from reading all of it is reported; a go.work that main has already is not, and has no effect on the check', async (t) => {
  const said = async (r, over) => { const p = await read(r, over); return [p.blocks, p.found.map((f) => `${f.rule} ${f.file}`)]; };
  const r = repo(t, { 'go.mod': GO_MOD, 'a.go': 'package a\n' });
  r.commit({ 'go.work': 'go 1.22\n\nuse .\n' });
  assert.deepEqual(await said(r), [0, ['unread-go go.work']]);
  r.toMain();
  r.commit({ 'go.sum': 'x\n' });
  const env = join(r.root, '.git', 'env');
  assert.deepEqual(await said(r, { vulncheck: () => program(r, 'vuln-env', `require('fs').writeFileSync(${JSON.stringify(env)}, process.env.GOWORK); console.log('{\\n}');`) }), [0, []]);
  assert.equal(readFileSync(env, 'utf8'), 'off');
  r.commit({ 'go.mod': null, 'src/go.mod': GO_MOD });
  assert.deepEqual(await said(r), [0, ['unread-go go.mod']]);
});

test('Go code that cannot be read with the change, and can be read without it, is reported; when main\'s cannot be read either it is the service, and is not checked', async (t) => {
  const r = repo(t, { 'go.mod': GO_MOD });
  r.commit({ 'go.sum': 'x\n', 'bad.go': 'package\n' });
  const only = await read(r, { vulncheck: () => program(r, 'vuln-bad', "if (require('fs').existsSync('bad.go')) process.exit(1); console.log('{\\n}');") });
  assert.equal(only.blocks, 0);
  assert.equal(only.lines[0], 'REPORT holes/unread-go go.mod: with this change the check of known holes cannot read all of our Go code, govulncheck could not read our Go code (exit 1)');
  const both = await read(r, { vulncheck: () => program(r, 'vuln-down', 'process.exit(1);') });
  assert.deepEqual([both.blocks, both.unread], [0, ['which known holes our Go code calls: govulncheck could not read our Go code (exit 1)']]);
  const killed = await read(r, { vulncheck: () => program(r, 'vuln-killed', "if (require('fs').existsSync('bad.go')) process.kill(process.pid, 'SIGKILL'); console.log('{\\n}');") });
  assert.deepEqual([killed.blocks, killed.unread], [0, ['which known holes our Go code calls: govulncheck could not read our Go code (killed, probably out of memory)']]);
});
