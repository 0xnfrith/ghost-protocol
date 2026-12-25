import assert from 'node:assert/strict';
import { mkdirSync, symlinkSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { cli, repo, scanned, SHA } from './kit.mjs';

const flow = (steps, on = 'pull_request') => `name: x\non:\n  ${on}:\npermissions:\n  contents: read\njobs:\n  a:\n    runs-on: ubuntu-latest\n    steps:\n${steps.map((s) => `      - ${s.replaceAll('\n', '\n        ')}\n`).join('')}`;
const PINNED = `uses: actions/checkout@${SHA} # v7.0.1`;
const MOVABLE = 'uses: actions/checkout@v7';
const TITLE = 'run: echo "${{ github.event.pull_request.title }}"';

test('an action named by a movable tag and text from outside in a command stop the pull request, with the file and the line', async (t) => {
  const r = repo(t);
  r.commit({ '.github/workflows/a.yml': flow([PINNED, MOVABLE, TITLE]) });
  const s = await scanned(r);
  assert.equal(s.code, 1);
  assert.deepEqual(s.blocks, ['BLOCKS workflows/template-injection .github/workflows/a.yml:12: text from outside inside a command', 'BLOCKS workflows/unpinned-uses .github/workflows/a.yml:11: an action that is not pinned to an exact commit']);
  assert.match(s.all, /Name the action by the full id of a commit/);
});

test('an action file of our own is read as a workflow is', async (t) => {
  const r = repo(t);
  r.commit({ '.github/actions/x/action.yml': `name: x\ndescription: x\nruns:\n  using: composite\n  steps:\n    - ${MOVABLE}\n` });
  assert.deepEqual((await scanned(r)).blocks.map((l) => l.split(' ')[2]), ['.github/actions/x/action.yml:6:']);
});

test('pinned actions, values that come as environment variables and values nobody outside can set pass', async (t) => {
  const r = repo(t);
  r.commit({ '.github/workflows/a.yml': flow([PINNED, 'run: echo "$T"\nenv:\n  T: ${{ github.event.pull_request.title }}', 'run: echo "${{ github.run_id }}"', 'uses: ./.github/actions/x']) });
  const s = await scanned(r);
  assert.deepEqual([s.code, s.blocks, s.reports], [0, [], []]);
});

test('what main has already does not stop a pull request, also when its file is renamed or split; the same line once more does', async (t) => {
  const r = repo(t, { '.github/workflows/old.yml': flow([MOVABLE, TITLE]) });
  r.commit({ '.github/workflows/old.yml': flow([PINNED, MOVABLE, TITLE]) });
  assert.deepEqual((await scanned(r)).blocks, [], 'the file changed around it');
  r.commit({ '.github/workflows/old.yml': null, '.github/workflows/new.yml': flow([MOVABLE]), '.github/workflows/other.yml': flow([TITLE]) });
  assert.deepEqual((await scanned(r)).blocks, [], 'renamed and split');
  r.commit({ '.github/workflows/new.yml': flow([MOVABLE, MOVABLE]) });
  assert.equal((await scanned(r)).blocks.length, 1, 'a second one is new');
});

test('no comment and no settings file of the pull request hides a finding', async (t) => {
  const r = repo(t);
  r.commit({ '.github/zizmor.yml': 'rules:\n  unpinned-uses:\n    disable: true\n', 'zizmor.yml': 'rules:\n  unpinned-uses:\n    disable: true\n', '.github/workflows/a.yml': flow([`${MOVABLE} # zizmor: ignore[unpinned-uses]`]) });
  assert.equal((await scanned(r)).blocks.length, 1);
});

test('a workflow that cannot be read is "could not check" and never a pass; one of main that could not be read hinders nobody', (t) => {
  const r = repo(t, { '.github/workflows/bad.yml': 'on: [\n' });
  r.commit({ '.github/workflows/bad.yml': flow([PINNED]) });
  assert.equal(cli(r.root, []).code, 0);
  r.commit({ '.github/workflows/worse.yml': 'jobs: [\n' });
  const ran = cli(r.root, [], { GITHUB_ACTIONS: 'true' });
  assert.equal(ran.code, 2, ran.out);
  assert.match(ran.out, /^pr-scan could not check this: zizmor could not read the workflow files/m);
  assert.match(ran.out, /^::error title=pr-scan::could not check this pull request/m);
});

test('a value that a step or an event hands on is reported, since nobody can say who sets it', async (t) => {
  const r = repo(t);
  r.commit({ '.github/workflows/a.yml': flow(['id: t\nrun: echo "x=$T" >> "$GITHUB_OUTPUT"\nenv:\n  T: ${{ github.event.pull_request.title }}', 'run: echo "${{ steps.t.outputs.x }}"', 'run: echo "${{ fromJSON(github.event.pull_request.body).x }}"']) });
  const s = await scanned(r);
  assert.deepEqual([s.code, s.reports.map((l) => l.split(' ').slice(1, 3).join(' '))], [0, ['workflows/template-injection-unclear .github/workflows/a.yml:14:', 'workflows/template-injection-unclear .github/workflows/a.yml:15:']]);
});

test('a step that uses an image without its digest stops the pull request, and an image that a job runs in or beside is reported', async (t) => {
  const r = repo(t);
  const image = `alpine:3.20@sha256:${'0f'.repeat(32)}`;
  r.commit({ '.github/workflows/a.yml': flow([PINNED, 'uses: docker://alpine:3.20', 'uses: docker://alpine', `uses: docker://${image}`]).replace('    steps:', `    container: node:latest\n    services:\n      db:\n        image: postgres:16\n      ok:\n        image: ${image}\n    steps:`) });
  const s = await scanned(r);
  assert.deepEqual(s.blocks.map((l) => l.split(' ').slice(1, 3).join(' ')), ['workflows/unpinned-uses .github/workflows/a.yml:17:', 'workflows/unpinned-uses .github/workflows/a.yml:18:']);
  assert.deepEqual(s.reports.map((l) => l.split(' ').slice(1, 3).join(' ')), ['workflows/unpinned-image .github/workflows/a.yml:9:', 'workflows/unpinned-image .github/workflows/a.yml:12:']);
});

test('an action file is read in every folder, a link to one is read as the action it is, and a file that runs nothing hinders nobody', async (t) => {
  const r = repo(t);
  const action = `name: x\ndescription: x\nruns:\n  using: composite\n  steps:\n    - ${MOVABLE}\n`;
  mkdirSync(join(r.root, '.github/actions/x'), { recursive: true });
  symlinkSync('../../../real.yml', join(r.root, '.github/actions/x/action.yml'));
  r.commit({ 'real.yml': action, 'testdata/x/action.yml': action, 'src/x/action.yml': 'kind: button\n', 'src/y/action.yaml': '# later\n', '.github/workflows/off.yml': '# later\n\n# more\n', '.github/workflows/empty.yml': '' });
  const s = await scanned(r);
  assert.deepEqual(s.blocks.map((l) => l.split(' ')[2]), ['.github/actions/x/action.yml:6:', 'testdata/x/action.yml:6:']);
  assert.deepEqual(s.reports, ["REPORT workflows/no-action src/x/action.yml: a file with an action's name that the scan does not know as one"]);
});

test('an action that is written so that the scanner cannot read it is reported, and hides no other file', async (t) => {
  const r = repo(t);
  const action = (runs, uses = 'uses') => `name: &k runs\ndescription: x\n${runs}:\n  using: composite\n  steps:\n    - ${uses}: actions/checkout@v7\n`;
  r.commit({ 'a/action.yml': action('"r\\u0075ns"'), 'b/action.yml': action('*k '), 'c/action.yml': action('runs', '"\\u0075ses"'), 'd/action.yml': action('runs'), 'e/action.yml': action('"ru\\\n  ns"') });
  const s = await scanned(r);
  assert.equal(s.code, 1);
  assert.deepEqual(s.blocks.map((l) => l.split(' ').slice(1, 3).join(' ')), ['workflows/unpinned-uses d/action.yml:6:']);
  assert.deepEqual(s.reports.map((l) => l.split(' ').slice(1, 3).join(' ')), ['workflows/unread-action a/action.yml:', 'workflows/unread-action b/action.yml:', 'workflows/unread-action c/action.yml:', 'workflows/no-action e/action.yml:']);
});
