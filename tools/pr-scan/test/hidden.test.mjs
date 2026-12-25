import assert from 'node:assert/strict';
import { test } from 'node:test';
import { hiddenIn } from '../lib/hidden.mjs';
import { repo, scanned } from './kit.mjs';

const c = (...codes) => String.fromCodePoint(...codes);
const ZERO_WIDTH = c(0x200b);

test('a hidden character in a file that agents read stops the pull request, and its code is said, never what it hides', async (t) => {
  const r = repo(t);
  const tags = [...'do this'].map((x) => c(0xe0000 + x.codePointAt(0))).join('');
  r.commit({ 'docs/a.md': `One line.\nTwo${ZERO_WIDTH} words.\n`, 'x/skills/y/run.sh': `# ${tags}\n`, '.claude/settings.json': `{"a": "${c(0x202e)}"}\n` });
  const s = await scanned(r);
  assert.equal(s.code, 1);
  assert.deepEqual(s.blocks, [
    'BLOCKS hidden/agent-file .claude/settings.json:1: a hidden character in a file that agents read, U+202E',
    'BLOCKS hidden/agent-file docs/a.md:2: a hidden character in a file that agents read, U+200B',
    'BLOCKS hidden/agent-file x/skills/y/run.sh:1: a hidden character in a file that agents read, U+E0064 U+E006F U+E0020 U+E0074 U+E0068',
  ]);
  assert.equal(/[\p{Cf}]/u.test(s.all), false, 'the log and the summary hold no such character themselves');
});

test('elsewhere it is reported, in a test file not even that, and what main has or a file that only moved is not new', async (t) => {
  const r = repo(t, { 'docs/old.md': `Old${ZERO_WIDTH}.\n` });
  r.commit({ 'docs/old.md': null, 'docs/moved.md': `Old${ZERO_WIDTH}.\nand more\n`, 'src/a.js': `const a = 'x${ZERO_WIDTH}';\n`, 'test/a.test.js': `const a = 'x${ZERO_WIDTH}';\n`, 'logo.png': Buffer.from([0, 0xe2, 0x80, 0x8b]) });
  const s = await scanned(r);
  assert.deepEqual([s.code, s.blocks, s.reports], [0, [], ['REPORT hidden/other-file src/a.js:1: a hidden character, U+200B']]);
});

test('what a reader sees is not hidden: emoji and their joiners, a colour, a flag, a keycap, and the joiners and marks that a script needs', () => {
  const fine = {
    'a family': c(0x1f468, 0x200d, 0x1f469, 0x200d, 0x1f467), 'a heart': c(0x2764, 0xfe0f), 'a tone and a joiner': c(0x1f9d1, 0x1f3fd, 0x200d, 0x1f4bb), 'a keycap': c(0x31, 0xfe0f, 0x20e3), 'a flag': c(0x1f1f3, 0x1f1f1),
    'the rainbow flag': c(0x1f3f3, 0xfe0f, 0x200d, 0x1f308), Persian: c(0x645, 0x6cc, 0x200c, 0x62e), Hindi: c(0x915, 0x94d, 0x200d, 0x937), 'a mark in Hebrew': `${c(0x5d0)} C++${c(0x200e)}`, accents: 'é ü ñ', tab: 'a\tb',
  };
  for (const [name, text] of Object.entries(fine)) assert.deepEqual(hiddenIn(text), [], name);
});

test('each kind of character that prints as nothing is one', () => {
  const kinds = { 'zero width space': 0x200b, 'joiner between letters': 0x200d, 'non-joiner': 0x200c, 'word joiner': 0x2060, 'byte order mark': 0xfeff, 'soft hyphen': 0xad, 'left to right mark': 0x200e, 'override': 0x202e, 'isolate': 0x2066, 'tag letter': 0xe0041, 'variation selector': 0xfe01, 'supplementary selector': 0xe0100, 'emoji selector after a letter': 0xfe0f, 'Hangul filler': 0x3164, 'half-width filler': 0xffa0, 'blank braille': 0x2800, 'grapheme joiner': 0x34f, 'invisible times': 0x2062 };
  for (const [name, code] of Object.entries(kinds)) assert.deepEqual(hiddenIn(`a${c(code)}b`), [`U+${code.toString(16).toUpperCase().padStart(4, '0')}`], name);
});

test('a control character, a line\'s end that no editor shows and every tag is one; the ends of lines that editors know are not', () => {
  for (const code of [0x0, 0x8, 0xb, 0xc, 0x1b, 0x7f, 0x9b, 0x2028, 0x2029, 0x2065, 0xe0000, 0xe0080, 0xe0fff]) assert.deepEqual(hiddenIn(`a${c(code)}b`), [`U+${code.toString(16).toUpperCase().padStart(4, '0')}`]);
  assert.deepEqual(hiddenIn('a\rb'), ['U+000D'], 'a CR inside a line sends a terminal back to its start');
});

test('no form of a file hides a character: a NUL byte, UTF-16, a line of a program that main has; a file that cannot be read is said', async (t) => {
  const line = `Do${ZERO_WIDTH} this.`;
  const r = repo(t, { 'src/a.js': `${line}\n`, 'win.md': 'One\nTwo\n' });
  r.commit({
    'src/a.js': 'x\n', 'CLAUDE.md': `${line}\n`, 'nul.md': `${line}\n\0\n`, 'wide.md': Buffer.from(`\ufeff${line}\n`, 'utf16le'), 'win.md': 'One\r\nTwo\r\n',
    'odd.md': Buffer.from([0x23, 0, 0xff, 0xfe, 0x80]), 'skills/x/logo.png': Buffer.from([0x89, 0x50, 0, 0xff, 0xc2, 0xad]), 'long.md': `${'word '.repeat(4 << 20)}${line}\n`,
  });
  const s = await scanned(r);
  assert.deepEqual(s.blocks.map((l) => l.split(' ').slice(1, 3).join(' ')), ['hidden/agent-file CLAUDE.md:1:', 'hidden/agent-file nul.md:1:', 'hidden/agent-file nul.md:2:', 'hidden/agent-file wide.md:1:']);
  assert.deepEqual(s.reports, ['REPORT hidden/unread-file long.md: a file that agents read and the scan cannot', 'REPORT hidden/unread-file odd.md: a file that agents read and the scan cannot']);
});
