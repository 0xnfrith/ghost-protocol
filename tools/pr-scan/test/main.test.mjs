import assert from 'node:assert/strict';
import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { countMarks, deadJobsOf, dueOf, reviewsOf } from '../lib/marks.mjs';
import { DEAD } from '../lib/report.mjs';
import { settingsOf } from '../lib/settings.mjs';
import { scanMain } from '../scan.mjs';
import { HOME, repo } from './kit.mjs';

const hole = (name, ...ids) => ({ ecosystem: 'npm', name, version: '1.0.0', file: 'package-lock.json', ids, severity: '7.5', fixed: ['1.0.1'] });
const homeOf = (r, holes) => {
  const home = join(r.root, 'home');
  mkdirSync(home);
  for (const f of ['settings.json', 'allowed.json']) copyFileSync(join(HOME, f), join(home, f));
  writeFileSync(join(home, 'known-holes.json'), JSON.stringify({ holes }));
  return home;
};
const run = async (r, home, holes, over = {}) => {
  const lines = [];
  const summary = join(r.root, 'summary.md');
  writeFileSync(summary, '');
  const code = await scanMain({ root: r.root, home, log: (l) => lines.push(l), read: async () => holes, env: { GITHUB_STEP_SUMMARY: summary }, now: new Date('2026-12-23T07:00:00Z'), ...over });
  return { code, lines, summary: readFileSync(summary, 'utf8') };
};

test('the daily read of main is red for a hole that is not on the list, and green for one that is, whatever name it has today', async (t) => {
  const r = repo(t);
  const home = homeOf(r, [{ name: 'a', ids: ['GHSA-1'], since: '2026-12-01' }, { name: 'gone', ids: ['GHSA-9'], since: '2026-12-01' }]);
  const same = await run(r, home, [hole('a', 'GO-1', 'GHSA-1')]);
  assert.equal(same.code, 0);
  assert.ok(same.lines.includes('OVER gone GHSA-9: main does not have it any more, so its line in known-holes.json can go'));
  const other = await run(r, home, [hole('a', 'GO-1', 'GHSA-1'), hole('b', 'GHSA-2'), { ...hole('c', 'GO-3'), called: true }]);
  assert.equal(other.code, 1);
  assert.equal(other.lines[0], 'NEW HOLE b 1.0.0: GHSA-2, severity 7.5 of 10, fixed in 1.0.1 (package-lock.json)');
  assert.match(other.lines[1], /^NEW HOLE c 1\.0\.0: GO-3, .*; our Go code calls it \(package-lock\.json\)$/);
  assert.match(other.summary, /### Known holes published since the list was written\n\n- NEW HOLE b 1\.0\.0: GHSA-2/);
});

test('a hole on the list that our Go code did not call then and calls now is red', async (t) => {
  const r = repo(t);
  const home = homeOf(r, [{ name: 'a', ids: ['GO-1'], since: '2026-12-01' }]);
  const called = { ...hole('a', 'GO-1'), called: true };
  const now = await run(r, home, [called]);
  assert.equal(now.code, 1);
  assert.match(now.lines[0], /^NOW CALLED a 1\.0\.0: GO-1, .*; our Go code calls it/);
  assert.equal((await run(r, home, [called], { record: true })).code, 0);
  assert.equal(JSON.parse(readFileSync(join(home, 'known-holes.json'), 'utf8')).holes[0].called, true);
  assert.equal((await run(r, home, [called])).code, 0);
});

test('--record writes the list again: it keeps the day and the reason of what was there, and drops what is over', async (t) => {
  const r = repo(t);
  const home = homeOf(r, [{ name: 'a', ids: ['GHSA-1'], since: '2026-12-01', why: 'no fixed version' }, { name: 'gone', ids: ['GHSA-9'], since: '2026-12-01' }]);
  assert.equal((await run(r, home, [hole('b', 'GHSA-2'), hole('a', 'GO-1', 'GHSA-1')], { record: true })).code, 0);
  assert.deepEqual(JSON.parse(readFileSync(join(home, 'known-holes.json'), 'utf8')), { holes: [{ name: 'a', ids: ['GO-1'], since: '2026-12-01', why: 'no fixed version' }, { name: 'b', ids: ['GHSA-2'], since: '2026-12-23' }] });
  assert.equal((await run(r, home, [hole('b', 'GHSA-2'), hole('a', 'GO-1', 'GHSA-1')])).code, 0);
});

test('another repository, checked out elsewhere, is read against its own list, and its marks are its own', async (t) => {
  const r = repo(t);
  const home = homeOf(r, [{ name: 'a', ids: ['GHSA-1'], since: '2026-12-01' }]);
  const list = join(r.root, 'known-holes.other.json');
  const asked = [];
  const other = (holes, over) => run(r, home, holes, { list, repository: 'o/other', reviews: async (env) => { asked.push(env.GITHUB_REPOSITORY); return []; }, env: { GITHUB_TOKEN: 'x', GITHUB_REPOSITORY: 'o/n', GITHUB_STEP_SUMMARY: join(r.root, 'summary.md') }, ...over });
  const none = await other([hole('a', 'GHSA-1')]);
  assert.equal(none.code, 1, 'with no list every hole is new: a hole on the list beside the program is not on this one');
  assert.match(none.summary, /### Known holes published since the list was written, in o\/other\n/);
  assert.equal((await other([hole('a', 'GHSA-1')], { record: true })).code, 0);
  const same = await other([hole('a', 'GHSA-1')]);
  assert.equal(same.code, 0);
  assert.match(same.lines.at(-1), /^pr-scan main of o\/other: 0 known holes/);
  assert.deepEqual(asked, ['o/other', 'o/other']);
});

const pull = (merged, ...texts) => ({ merged: Date.parse(merged), texts });
test('the reviewers\' marks are counted by rule and pull request, and nothing but a line of its own is a mark', () => {
  const marks = countMarks([
    pull('2027-01-02', 'Fine.\n- Scan right: packages/young-version web/package-lock.json\n', 'Again.\n- Scan right: packages/young-version web/package-lock.json\n'),
    pull('2027-01-02', '`Scan right: packages/young-version web/package-lock.json`\nScan wrong: hidden/other-file a.js:1', '> Scan wrong: hidden/other-file a.js:2'),
    pull('2027-01-02', 'I mean Scan wrong: keys/jwt x', 'Scan right:  keys/jwt'),
    pull('2027-01-02'),
  ]);
  assert.deepEqual(Object.fromEntries(marks), { 'hidden/other-file': { right: 0, wrong: 2 }, 'packages/young-version': { right: 2, wrong: 0 } });
});

test('a rule right every time over 100 merges may block, one wrong more than once is dropped, and one that blocks may not be wrong at all', () => {
  const settings = settingsOf(HOME);
  const say = (rule, right, wrong, whole = true) => dueOf(new Map([[rule, { right, wrong }]]), settings, whole)[0] ?? 'nothing';
  assert.equal(say('packages/young-version', 2, 0), 'packages/young-version was right each of 2 times in the last 100 merges: it may block');
  assert.equal(say('packages/young-version', 2, 0, false), 'nothing', 'before 100 merges were scanned nothing is known');
  assert.equal(say('holes/new-hole', 9, 0), 'nothing', 'a hole that our code does not call never blocks');
  assert.equal(say('packages/young-version', 9, 1), 'nothing', 'wrong once: it goes on as a report');
  assert.equal(say('packages/young-version', 9, 2, false), 'packages/young-version was wrong 2 times in the last 100 merges: it is to be dropped');
  assert.equal(say('workflows/unpinned-uses', 9, 1, false), 'workflows/unpinned-uses was wrong once and blocks: it is to report only');
  assert.equal(say('workflows/unpinned-uses', 9, 0), 'nothing');
  assert.equal(say('keys/generic-api-key', 0, 9), 'nothing', 'dropped already');
  assert.equal(say('keys-in-tests/jwt', 9, 0), 'nothing', 'a key in a test file never blocks');
  assert.equal(say('scan/changed', 9, 0), 'nothing');
});

test('a rule that must change makes the daily read red; before 100 scanned merges only a wrong one does, and GitHub not answering does not', async (t) => {
  const r = repo(t);
  r.git('checkout', '-q', 'main');
  r.commit({ 'tooling/pr-scan/scan.mjs': 'x\n' });
  const home = homeOf(r, []);
  const env = { GITHUB_TOKEN: 'x', GITHUB_REPOSITORY: 'o/n' };
  const daily = (pulls) => run(r, home, [], { env, reviews: async () => pulls });
  const later = '2099-01-01';
  const wrong = await daily([pull(later, 'Scan wrong: packages/young-version a'), pull(later, 'Scan wrong: packages/young-version a')]);
  assert.equal(wrong.code, 1);
  assert.ok(wrong.lines.includes('RULE packages/young-version was wrong 2 times in the last 100 merges: it is to be dropped'));
  const right = (first) => [pull(first), pull(later, 'Scan right: packages/young-version a'), ...Array.from({ length: 98 }, () => pull(later))];
  assert.equal((await daily(right(later))).code, 1);
  assert.equal((await daily(right('2001-01-01'))).code, 0, 'one of the 100 was merged before main had the scan');
  assert.equal((await daily(right(later).slice(1))).code, 0, 'only 99');
  const silent = await daily(null);
  assert.equal(silent.code, 0);
  assert.ok(silent.lines.includes("NOT CHECKED the reviewers' marks: GitHub did not give the reviews"));
});

test('the last 100 merges are one request, and anything but an answer is null', async () => {
  const env = { GITHUB_REPOSITORY: 'o/n', GITHUB_TOKEN: 'made-up' };
  const asked = [];
  const answer = (body, ok = true) => async (url, o) => { asked.push([url, JSON.parse(o.body).variables, o.headers.authorization]); return { ok, json: async () => body }; };
  const nodes = [{ mergedAt: '2026-12-23T07:00:00Z', reviews: { nodes: [{ body: 'a' }, { body: 'b' }] } }, { mergedAt: '2026-12-23T08:00:00Z', reviews: { nodes: [] } }];
  assert.deepEqual(await reviewsOf(env, answer({ data: { repository: { pullRequests: { nodes } } } })), [pull('2026-12-23T07:00:00Z', 'a', 'b'), pull('2026-12-23T08:00:00Z')]);
  assert.deepEqual(asked, [['https://api.github.com/graphql', { owner: 'o', name: 'n' }, 'Bearer made-up']]);
  assert.equal(await reviewsOf(env, answer({}, false)), null);
  assert.equal(await reviewsOf(env, answer({ errors: [{}] })), null);
  assert.equal(await reviewsOf(env, async () => { throw new Error('offline'); }), null);
});

test('the daily read counts the jobs that a scanner did not finish: once is said, more than once is red with the cause to repair', async (t) => {
  const r = repo(t, { 'tools/pr-scan/scan.mjs': '', 'tools/pr-scan/settings.json': '{ "checkName": "all / scan" }' });
  const home = homeOf(r, []);
  const env = { GITHUB_TOKEN: 'x', GITHUB_REPOSITORY: 'o/n', GITHUB_STEP_SUMMARY: join(r.root, '.git', 'summary.md') };
  const asked = [];
  const daily = (jobs) => run(r, home, [], { env, reviews: async () => [], deadJobs: async (_, check) => { asked.push(check); return jobs; } });
  const one = await daily([7]);
  assert.equal(one.code, 0);
  assert.ok(one.lines.includes('DID NOT FINISH 1 jobs of the scan were red in the last 100 merges because a scanner did not finish (pull requests 7)'));
  const two = await daily([7, 7]);
  assert.equal(two.code, 1);
  assert.ok(two.lines.includes('REPAIR a scanner did not finish in 2 jobs of the last 100 merges: its cause is to be repaired, not the rule'));
  assert.equal((await daily(null)).code, 0);
  assert.deepEqual([...new Set(asked)], ['all / scan']);

  const job = (id, ...titles) => ({ databaseId: id, annotations: { nodes: titles.map((title) => ({ title })) } });
  const pull = (number, ...jobs) => ({ number, commits: { nodes: [{ commit: { checkSuites: { nodes: [{ checkRuns: { nodes: jobs } }] } } }] } });
  const befores = [];
  // the newest twenty come first, and the ones before them are asked for from where those begin
  const pages = [[pull(2), pull(3, job(12, 'pr-scan', DEAD))], [pull(1, job(10, DEAD, DEAD), job(11, 'keys/x'))]];
  const answer = async (_, { body }) => {
    befores.push(JSON.parse(body).variables.before);
    return { ok: true, json: async () => ({ data: { repository: { pullRequests: { pageInfo: { startCursor: 'c', hasPreviousPage: befores.length < 2 }, nodes: pages[befores.length - 1] } } } }) };
  };
  assert.deepEqual(await deadJobsOf(env, 'x', answer), [3, 1]);
  assert.deepEqual(befores, [null, 'c']);
  assert.equal(await deadJobsOf(env, 'x', async () => ({ ok: false })), null);
});
