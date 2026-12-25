import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { scanKeys } from '../lib/keys.mjs';
import { ScanError } from '../lib/run.mjs';
import { tool } from '../lib/tools.mjs';
import { BECH, buzzKey, cli, HEX, HOME, keyBlock, LOWER, made, MIXED, program, repo, scanned } from './kit.mjs';

const UPPER = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ';
const DIGITS = '0123456789';
// One made-up value of each kind that blocks: the start that its maker gives it, and random characters.
const SAMPLES = {
  'buzz-private-key': buzzKey(3),
  'claude-sign-in-token': `sk-ant-${'oat'}01-${made(MIXED, 90)}`,
  'private-key': keyBlock(5),
  'stripe-live-key': `sk_${'live'}_${made(MIXED, 40)}`,
  'age-secret-key': `AGE-SECRET-${'KEY'}-1${made(BECH.toUpperCase(), 58)}`,
  'anthropic-api-key': `sk-ant-${'api'}03-${made(MIXED, 93)}AA`,
  'anthropic-admin-api-key': `sk-ant-${'admin'}01-${made(MIXED, 93)}AA`,
  'openai-api-key': `sk-${made(MIXED, 20)}T3Blbk${'FJ'}${made(MIXED, 20, 9)}`,
  'aws-access-token': `AK${'IA'}${made(`${UPPER}234567`, 16)}`,
  'gcp-api-key': `AI${'za'}${made(MIXED, 35)}`,
  'digitalocean-pat': `dop_${'v1'}_${made(HEX, 64)}`,
  'digitalocean-access-token': `doo_${'v1'}_${made(HEX, 64)}`,
  'cloudflare-origin-ca-key': `v1${'.0-'}${made(HEX, 24)}-${made(HEX, 146)}`,
  'github-pat': `gh${'p_'}${made(MIXED, 36)}`,
  'github-fine-grained-pat': `github_${'pat'}_${made(MIXED, 82)}`,
  'github-app-token': `gh${'s_'}${made(MIXED, 36)}`,
  'github-oauth': `gh${'o_'}${made(MIXED, 36)}`,
  'github-refresh-token': `gh${'r_'}${made(MIXED, 36)}`,
  'gitlab-pat': `gl${'pat-'}${made(MIXED, 20)}`,
  'npm-access-token': `np${'m_'}${made(LOWER, 36)}`,
  'pypi-upload-token': `pypi-AgEIcHlwaS5${'vcmc'}${made(MIXED, 70)}`,
  'slack-bot-token': `xo${'xb'}-${made(DIGITS, 12)}-${made(DIGITS, 12, 9)}-${made(MIXED, 24)}`,
  'slack-user-token': `xo${'xp'}-${made(DIGITS, 12)}-${made(DIGITS, 12, 9)}-${made(DIGITS, 12, 11)}-${made(HEX, 32)}`,
  'slack-app-token': `xa${'pp'}-1-${made(`${UPPER}${DIGITS}`, 11)}-${made(DIGITS, 13)}-${made(HEX, 64)}`,
  'slack-webhook-url': `https://hooks.slack${'.com'}/services/${made(MIXED, 44)}`,
  '1password-service-account-token': `ops_${'eyJ'}${made(MIXED, 300)}`,
  'linear-api-key': `lin_${'api'}_${made(MIXED, 40)}`,
  'sendgrid-api-token': `S${'G.'}${made(MIXED, 66)}`,
  'flyio-access-token': `fo${'1_'}${made(MIXED, 43)}`,
  'vault-service-token': `hv${'s.'}${made(MIXED, 95)}`,
};
const parts = (value) => value.split('\n').filter((l) => !l.startsWith('-----')).flatMap((l) => [l, l.slice(-24)]);
const showsNo = (value, text) => {
  for (const p of parts(value)) assert.equal(text.includes(p), false, 'a part of the value is in what the scan wrote');
};

test('each kind of key that blocks stops the pull request, is named by its rule, file and line, and its value is written nowhere', async (t) => {
  const { blocks } = JSON.parse(readFileSync(join(HOME, 'settings.json'), 'utf8'));
  assert.deepEqual(Object.keys(SAMPLES).sort(), [...blocks.keys].sort(), 'one sample for each kind that settings.json lets block');
  const r = repo(t);
  r.commit(Object.fromEntries(Object.entries(SAMPLES).map(([rule, value]) => [`src/${rule}.txt`, `first line\nvalue = "${value}"\n`])));
  const s = await scanned(r);
  assert.equal(s.code, 1);
  for (const [rule, value] of Object.entries(SAMPLES)) {
    assert.ok(s.blocks.some((l) => l.startsWith(`BLOCKS keys/${rule} src/${rule}.txt:2 (commit `)), `${rule} was not stopped:\n${s.blocks.filter((l) => l.includes(`src/${rule}.`)).join('\n')}`);
    showsNo(value, s.all);
  }
  assert.match(s.all, /::error file=src\/buzz-private-key\.txt,line=2,title=keys\/buzz-private-key::a key \(buzz-private-key\)\. If it is a real key, it counts as known to others/);
  assert.match(s.summary, /\| \*\*blocks\*\* \| keys\/buzz-private-key \| src\/buzz-private-key\.txt:2 \| a key/);
});

test('the program itself ends with 1, and prints the value on neither of its two outputs', (t) => {
  const r = repo(t);
  const value = buzzKey(21);
  r.commit({ 'notes.txt': `${value}\n` });
  const ran = cli(r.root, [], { GITHUB_ACTIONS: 'true' });
  assert.equal(ran.code, 1, ran.err);
  assert.match(ran.out, /^BLOCKS keys\/buzz-private-key notes\.txt:1 \(commit [0-9a-f]{9}\): a key \(buzz-private-key\)$/m);
  assert.match(ran.out, /^pr-scan: 1 to fix before this can merge, 0 reported \(1 commits\)$/m);
  showsNo(value, `${ran.out}${ran.err}`);
});

test('a key that a later commit took out again is found: it was pushed', async (t) => {
  const r = repo(t);
  const value = keyBlock(31);
  r.commit({ 'src/a.txt': `${value}\n` });
  r.commit({ 'src/a.txt': 'nothing\n' });
  const s = await scanned(r);
  assert.equal(s.code, 1);
  assert.match(s.blocks[0], /^BLOCKS keys\/private-key src\/a\.txt:1 /);
  showsNo(value, s.all);
});

test('a key that somebody wrote into a merge is found, with a conflict or without one, and what main brought is not', async (t) => {
  for (const conflict of [true, false]) {
    const r = repo(t, { 'a.txt': 'one\n', 'b.txt': 'one\n' });
    const theirs = buzzKey(41);
    r.git('checkout', '-q', 'main');
    r.commit({ 'a.txt': 'main says two\n', 'from-main.txt': `${theirs}\n` });
    r.toMain();
    r.git('checkout', '-q', 'work');
    r.commit(conflict ? { 'a.txt': 'the branch says three\n' } : { 'b.txt': 'two\n' });
    const value = buzzKey(43);
    try {
      r.git('merge', '-q', '--no-commit', '--no-ff', 'origin/main');
    } catch {
      assert.ok(conflict);
    }
    r.commit({ 'a.txt': `main says two\n${value}\n` }, 'Merge main');
    const s = await scanned(r);
    assert.equal(s.code, 1);
    assert.equal(s.blocks.length, 1, s.blocks.join('\n'));
    assert.match(s.blocks[0], /^BLOCKS keys\/buzz-private-key a\.txt:2 /);
    showsNo(value, s.all);
  }
});

test('nothing that a pull request can write hides a key: no attribute, no ignore file, no comment, no settings file', async (t) => {
  const r = repo(t);
  const value = buzzKey(51);
  r.commit({ '.gitattributes': '* -diff binary\n', '.gitleaksignore': 'src/a.txt:buzz-private-key:1\n', '.gitleaks.toml': '[allowlist]\npaths = [".*"]\n' });
  const id = r.commit({ 'src/a.txt': `${value} # gitleaks:allow\n` });
  r.commit({ '.gitleaksignore': `${id}:src/a.txt:buzz-private-key:1\n` });
  const s = await scanned(r);
  assert.equal(s.code, 1);
  assert.match(s.blocks[0], /^BLOCKS keys\/buzz-private-key src\/a\.txt:1 /);
});

test('a key in a test file is reported and does not block', async (t) => {
  const r = repo(t);
  const value = buzzKey(61);
  r.commit({ 'services/a/test/a.test.ts': `const k = '${value}';\n`, 'internal/b/b_test.go': `const k = "${buzzKey(62)}"\n` });
  const s = await scanned(r);
  assert.equal(s.code, 0);
  assert.deepEqual(s.reports.map((l) => l.split(' ').slice(1, 3).join(' ')), ['keys-in-tests/buzz-private-key internal/b/b_test.go:1', 'keys-in-tests/buzz-private-key services/a/test/a.test.ts:1'], 'under a name of its own, so that what reviewers say of it is no word on a key elsewhere');
  assert.match(s.all, /Look whether the value is made up/);
  assert.match(s.summary, /The reviewer marks each reported line right or wrong/);
  showsNo(value, s.all);
});

test('code that only names a key\'s first line, a test key of Stripe and a value of no known kind do not block', async (t) => {
  const r = repo(t);
  r.commit({
    'src/pem.ts': `if (text.startsWith('-----BEGIN ${'PRIVATE'} KEY-----')) return pem(text.replace('-----END ${'PRIVATE'} KEY-----', ''));\n`,
    'src/pay.ts': `const k = 'sk_${'test'}_${made(MIXED, 40)}';\n`,
    'src/other.ts': `const apiKey = '${made(MIXED, 40, 13)}';\n`,
  });
  const s = await scanned(r);
  assert.equal(s.code, 0);
  assert.deepEqual(s.reports.map((l) => l.split(' ')[1]), ['keys/stripe-test-key'], 'the rule for a value of no known kind is dropped: it was never right');
});

test('a key in one line, with \\n between its parts, is a private key too', async (t) => {
  const r = repo(t);
  r.commit({ 'src/a.json': `{"key": "${keyBlock(71).replaceAll('\n', '\\n')}"}\n` });
  assert.match((await scanned(r)).blocks[0], /^BLOCKS keys\/private-key src\/a\.json:1 /);
});

test('a branch with nothing of its own has nothing to read, and what main has already is not the branch\'s', async (t) => {
  const r = repo(t, { 'old.txt': `${buzzKey(81)}\n` });
  assert.equal((await scanned(r)).code, 0);
  r.commit({ 'old.txt': `${buzzKey(81)}\nand a new line\n` });
  const s = await scanned(r);
  assert.deepEqual([s.code, s.blocks, s.reports], [0, [], []]);
});

const wide = (text, order = 'le') => { const b = Buffer.from(text, 'utf16le'); return order === 'le' ? b : b.swap16(); };
test('no form of a file hides a key: a NUL byte, UTF-16 with its mark or without, a program, a name on the scanner\'s own list, the first bytes of an archive', async (t) => {
  const value = buzzKey(91);
  const forms = {
    'conf/nul.env': `KEY=${value}\n\0\n`, 'conf/le.txt': Buffer.concat([Buffer.from([0xff, 0xfe]), wide(`one\nkey ${value}\n`)]), 'conf/be.txt': Buffer.concat([Buffer.from([0xfe, 0xff]), wide(`one\nkey ${value}\n`, 'be')]),
    'conf/bare.txt': wide(`one\nkey ${value}\n`), 'conf/a.out': Buffer.concat([Buffer.from([0x7f, 0x45, 0x4c, 0x46, 0, 0xff, 0xfe]), Buffer.from(`\n${value}\n`)]), 'docs/gitleaks.toml': `${value}\n`, 'x/go.mod': `${value}\n`, 'x/data.bin': `${value}\n`,
    'x/node_modules/a/index.js': `${value}\n`, 'x/jquery.min.js': `${value}\n`, 'x/pnpm-lock.yaml': `${value}\n`, 'x/logo.png': `${value}\n`, 'x/a.txt': `PK\x03\x04 ${value}\n`,
  };
  const r = repo(t);
  r.commit(forms);
  const { found } = scanKeys({ root: r.root, home: HOME, base: r.git('rev-parse', 'origin/main'), head: 'HEAD', program: await tool(HOME, 'gitleaks') });
  assert.deepEqual(found.map((f) => `${f.file}:${f.line}`).sort(), Object.keys(forms).map((f) => `${f}:${/^conf\/(le|be|bare|a\.out)/.test(f) ? 2 : 1}`).sort());
});

test('a key in a commit\'s message, in the name of a file and in a merge of three branches is found, and the name is not written', async (t) => {
  const r = repo(t);
  const [said, name, merged] = [buzzKey(93), buzzKey(94), buzzKey(95)];
  r.commit({ 'a.txt': 'x\n' }, `Try it\n\nwith ${said}`);
  r.commit({ [`k/${name}.txt`]: `${name}\n` });
  for (const b of ['one', 'two']) {
    r.git('checkout', '-q', '-b', b, 'origin/main');
    r.commit({ [`${b}.txt`]: 'x\n' });
  }
  r.git('checkout', '-q', 'work');
  r.git('merge', '-q', '--no-commit', 'one', 'two');
  r.commit({ 'late.txt': `${merged}\n` }, 'Merge both');
  const s = await scanned(r);
  assert.deepEqual(s.blocks.map((l) => l.replace(/ \(commit.*/, '')), ['BLOCKS keys/buzz-private-key k/[a name that holds a key]', 'BLOCKS keys/buzz-private-key k/[a name that holds a key]:1', 'BLOCKS keys/buzz-private-key late.txt:1', 'BLOCKS keys/buzz-private-key the message of a commit']);
  for (const v of [said, name, merged]) showsNo(v, s.all);
});

test('a private key in a comment, and one that takes the place of a made-up one of main, are found', async (t) => {
  const first = keyBlock(1).split('\n')[0];
  const r = repo(t, { 'src/key.txt': `${first}\nput yours here\n` });
  const comment = (mark) => keyBlock(97).split('\n').map((l) => `${mark}${l}`).join('\n');
  r.commit({ 'src/a.sh': `${comment('# ')}\n`, 'src/a.ts': `${comment('// ')}\n`, 'src/key.txt': `${keyBlock(98)}\n` });
  assert.deepEqual((await scanned(r)).blocks.map((l) => l.split(' ')[2]), ['src/a.sh:1', 'src/a.ts:1', 'src/key.txt:1']);
});

test('a key that the branch moves out of a test file blocks where it is then; a line of main that is moved, indented or gets another line\'s end does not', async (t) => {
  const r = repo(t, { 'src/old.txt': `${buzzKey(101)}\n`, 'src/same.txt': `${buzzKey(102)}\n` });
  r.commit({ 'test/a.txt': `${buzzKey(103)}\n` });
  r.commit({ 'test/a.txt': null, 'src/a.txt': `${buzzKey(103)}\n`, 'src/old.txt': null, 'src/new.txt': `more\n  ${buzzKey(101)}\n`, 'src/same.txt': `${buzzKey(102)}\r\n` });
  const s = await scanned(r);
  assert.deepEqual([...s.blocks, ...s.reports].map((l) => l.split(' ').slice(1, 3).join(' ')), ['keys/buzz-private-key src/a.txt:1', 'keys-in-tests/buzz-private-key test/a.txt:1']);
});

test('the line is right in a long file, and what main got after the branch began is main\'s', async (t) => {
  const r = repo(t);
  const long = Array.from({ length: 9000 }, (_, i) => (i % 7 === 0 ? '' : `line ${i} of a long file`));
  long[7999] = buzzKey(105);
  r.commit({ 'src/long.txt': long.join('\n') });
  r.git('checkout', '-q', 'main');
  r.commit({ 'main.txt': `${buzzKey(106)}\n` });
  r.git('checkout', '-q', 'work');
  r.git('merge', '-q', '--no-edit', 'main');
  r.git('update-ref', 'refs/remotes/origin/main', 'main');
  assert.deepEqual((await scanned(r)).blocks.map((l) => l.split(' ')[2]), ['src/long.txt:8000']);
});

test('gitleaks gets a report without values, no settings of the pull request and a key it must find: an end that says nothing is no pass', async (t) => {
  const r = repo(t);
  r.commit({ 'a.txt': 'x\n' });
  const at = { root: r.root, home: HOME, base: r.git('rev-parse', 'origin/main'), head: 'HEAD' };
  const real = await tool(HOME, 'gitleaks');
  const said = join(r.root, '.git', 'said');
  const through = program(r, 'through', `require('fs').writeFileSync(${JSON.stringify(said)}, process.argv.slice(2).join('\\n')); process.exit(require('child_process').spawnSync(${JSON.stringify(real)}, process.argv.slice(2)).status);`);
  assert.deepEqual(scanKeys({ ...at, program: through }).found, []);
  for (const word of ['dir', '--redact=100', '--ignore-gitleaks-allow', `--config=${join(HOME, 'gitleaks.toml')}`]) assert.ok(readFileSync(said, 'utf8').split('\n').includes(word), word);
  const wrote = (text) => `require('fs').writeFileSync(process.argv.find((a) => a.startsWith('--report-path=')).slice(14), ${JSON.stringify(text)});`;
  for (const [name, code] of Object.entries({ fails: `${wrote('[]')} process.exit(1);`, 'writes nothing': '', 'finds nothing': wrote('[]'), 'says an error': `${wrote('[{"File":"x/canary.txt"}]')} console.error('7:00AM ERR failed to read');` })) assert.throws(() => scanKeys({ ...at, program: program(r, 'stub', code) }), ScanError, name);
});

test('no text is taken for a packed file or a picture by what stands at a certain place in it', async (t) => {
  const value = buzzKey(101);
  const at = (n, mark) => `${'x'.repeat(n - 1)}\n${mark}\n${value}\n`;
  const r = repo(t);
  const marks = { 'a/tar.txt': at(257, 'ustar'), 'a/tar-one-line-on.txt': at(256, 'ustar'), 'a/dicm.txt': at(128, 'DICM'), 'a/dicm-one-line-on.txt': at(127, 'DICM'), 'a/gzip.txt': `\x1f\x8b\x08\n${value}\n` };
  r.commit(marks);
  const s = await scanned(r);
  assert.deepEqual(s.blocks.map((l) => l.split(' ')[2]), Object.keys(marks).map((f) => `${f}:${f === 'a/gzip.txt' ? 2 : 3}`).sort());
});

test('a key beside an underscore is a key, and a file with such a name is not named', async (t) => {
  const value = buzzKey(111);
  const r = repo(t);
  r.commit({ 'a.txt': `k_${value}\n`, 'b.txt': `${value}_old\n`, 'c.txt': `x_sk-ant-${'oat'}01-${made(MIXED, 90)}\n`, 'd.txt': `my_sk_${'live'}_${made(MIXED, 40)}\n`, [`docs/k_${value}.txt`]: 'x\n' });
  const s = await scanned(r);
  assert.deepEqual(s.blocks.map((l) => l.split(' ').slice(1, 3).join(' ')).sort(), ['keys/buzz-private-key a.txt:1', 'keys/buzz-private-key b.txt:1', 'keys/buzz-private-key docs/[a', 'keys/claude-sign-in-token c.txt:1', 'keys/stripe-live-key d.txt:1']);
  showsNo(value, s.all);
});

test('a text with thousands of doubtful values is cut into its lines once, and one with too many is said to be so', async (t) => {
  const r = repo(t);
  const value = buzzKey(121);
  r.commit({ 'data/list.txt': `${Array.from({ length: 6000 }, (_, i) => `api_key = "${made(MIXED, 40, i + 1)}" ${'x'.repeat(400)}`).join('\n')}\n${value}\n` });
  const program = await tool(HOME, 'gitleaks');
  const at = { root: r.root, home: HOME, base: r.git('rev-parse', 'origin/main'), head: 'HEAD', program };
  const real = String.prototype.split;
  let cuts = 0;
  t.after(() => { String.prototype.split = real; });
  String.prototype.split = function split(...a) { if (this.length > 1e6) cuts++; return real.apply(this, a); };
  const { found } = scanKeys(at);
  String.prototype.split = real;
  assert.ok(found.length > 5000, `${found.length} values`);
  assert.deepEqual(found.filter((f) => f.rule === 'buzz-private-key').map((f) => f.line), [6001]);
  assert.ok(cuts < 5, `the whole text was cut ${cuts} times: once for each value takes minutes`);
  assert.throws(() => scanKeys({ ...at, most: 1000 }), (e) => e instanceof ScanError && /^gitleaks named \d+ doubtful values, and 1000 are the most this scan compares/.test(e.message));
});
