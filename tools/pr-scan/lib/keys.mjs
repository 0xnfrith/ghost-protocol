// Keys: what each commit of the pull request writes is given to gitleaks, so a key that a later commit took out again is found too. This program takes the texts out of git itself: gitleaks alone would pass over a file
// with a NUL byte, a file in UTF-16, a commit's message and every file whose name is on its own list. A found value is never kept: gitleaks writes a report with every value taken out, and of that report only the rule,
// the file and the line are used.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { blobsOf, failed, git, isMedia, jsonOf, run, ScanError, textOf, treeOf, twice, withTemp } from './run.mjs';

export const MESSAGE = 'the message of a commit';
// gitleaks has rules that look at a file's name too: these names keep their ending, and every other text gets a name that is on no list
const NAMED = /\.(php|tf|hcl|ya?ml|p12|pfx)$|nuget\.config$/i;
// A made-up key that must be found each time: when it is not, gitleaks did not read what it was given.
const CANARY = `nsec${'1'}${'q2w3e4r5t6y7u8p9'.repeat(4).slice(0, 58)}`;
// Each text starts with so many empty lines: gitleaks looks at a file's first bytes, and would take a text with the mark of a packed file or a picture at the right place for one, and pass over it.
const EMPTY = 512;
// More doubtful values than this are not compared one by one with what main has: that is no text a person wrote, and the job would end without a reason.
export const MOST_HITS = 100_000;

const linesOf = (text) => text.split('\n').map((l) => l.trim());

// What each commit wrote: a file as it left it, with the blobs that its parents have there. Of a merge only the files that differ from every parent: what the person who merged wrote, and not what the other branch brought.
function writesOf(root, range) {
  const out = [];
  let commit = '';
  const words = git(root, ['log', '-z', '--reverse', '--format=%H', '--raw', '-c', '--no-renames', '--no-abbrev', ...range, '--']).stdout.toString('utf8').split('\0');
  for (let i = 0; i < words.length; i++) {
    const word = words[i].trim();
    if (!word.startsWith(':')) {
      if (word !== '') commit = word;
      continue;
    }
    const file = words[++i];
    const n = /^:+/.exec(word)[0].length;
    const f = word.slice(n).split(' ');
    // a deleted file and another repository's commit have no text
    if (f[n] !== '000000' && f[n] !== '160000') out.push({ commit, file, id: f[2 * n + 1], old: f.slice(n + 1, 2 * n + 1).filter((x) => !/^0+$/.test(x)) });
  }
  return out;
}

// `found` has the keys, `named` the files whose own name holds one: such a name is written nowhere.
export function scanKeys({ root, home, base, main = base, head, program, most = MOST_HITS }) {
  const range = [head, `^${main}`];
  const messages = git(root, ['log', '-z', '--reverse', '--format=%H%n%B', ...range, '--']).stdout.toString('utf8').split('\0').filter(Boolean);
  if (messages.length === 0) return { found: [], named: new Set() };
  const writes = [...new Map(writesOf(root, range).reverse().map((w) => [`${w.id} ${w.file}`, w])).values()].reverse();
  const blobs = blobsOf(root, writes.flatMap((w) => [w.id, ...w.old]));
  const text = (id) => textOf(blobs.get(id)).text;
  const files = [...new Map(writes.map((w) => [w.file, w])).values()];
  const items = [
    ...writes.filter((w) => !(isMedia(w.file) && textOf(blobs.get(w.id)).binary)).map((w) => ({ ...w, text: text(w.id) })),
    ...messages.map((m) => ({ file: MESSAGE, commit: m.slice(0, m.indexOf('\n')), old: [], text: m.slice(m.indexOf('\n') + 1) })),
    { names: true, old: [], text: files.map((w) => w.file.replace(/\s/g, ' ')).join('\n') },
  ];
  const hits = twice('gitleaks', () => read({ items, home, program }));
  if (hits.length > most) throw new ScanError(`gitleaks named ${hits.length} doubtful values, and ${most} are the most this scan compares with what main has: take the generated text out of the commits`);
  const known = hits.length > 0 ? linesOfMain(root, base, head) : new Set();
  const seen = new Map();
  const named = new Set();
  // each text is cut into its lines once, however many values it has
  const cut = new Map();
  const cutOnce = (item) => {
    if (!cut.has(item)) cut.set(item, { lines: linesOf(item.text), old: new Set(item.old.flatMap((id) => linesOf(text(id)))) });
    return cut.get(item);
  };
  for (const { item, rule, from, to } of hits) {
    if (item.names) {
      const w = files[from - 1];
      named.add(w.file);
      seen.set(`${rule}\0${w.file}`, { check: 'keys', rule, file: w.file, commit: w.commit.slice(0, 9) });
      continue;
    }
    // only what this commit wrote: one line at least that no parent has in this file, and that main does not have in a file that this pull request changes
    const { lines, old } = cutOnce(item);
    if (lines.slice(from - 1, to).every((l) => old.has(l) || known.has(l))) continue;
    const key = `${rule}\0${item.file}\0${from}`;
    if (!seen.has(key)) seen.set(key, { check: 'keys', rule, file: item.file, ...(item.file === MESSAGE ? {} : { line: from }), commit: item.commit.slice(0, 9) });
  }
  return { found: [...seen.values()], named };
}

// The lines that main has in the files that this branch changes, moves or takes away.
function linesOfMain(root, base, head) {
  const after = treeOf(root, head);
  const blobs = blobsOf(root, [...treeOf(root, base)].filter(([p, id]) => after.get(p) !== id).map(([, id]) => id));
  return new Set([...blobs.values()].flatMap((b) => linesOf(textOf(b).text)));
}

function read({ items, home, program }) {
  return withTemp((dir) => {
    const folder = join(dir, 'in');
    mkdirSync(folder);
    const empty = '\n'.repeat(EMPTY);
    items.forEach((item, i) => writeFileSync(join(folder, `${i}${item.file && NAMED.test(item.file) ? NAMED.exec(item.file)[0].toLowerCase() : '.txt'}`), `${empty}${item.text}`));
    writeFileSync(join(folder, 'canary.txt'), `${empty}${CANARY}\n`);
    const report = join(dir, 'report.json');
    // it reads an empty folder's settings and none of the pull request's: the ignore file is looked for in `dir`, where there is none
    const r = run(program, ['dir', '--redact=100', '--no-banner', '--no-color', '--log-level=info', '--exit-code=0', '--ignore-gitleaks-allow', `--gitleaks-ignore-path=${dir}`, `--config=${join(home, 'gitleaks.toml')}`, '--report-format=json', `--report-path=${report}`, folder], { cwd: dir });
    if (r.code !== 0 || /(^|\s)(ERR|FTL)(\s|$)/m.test(r.stderr.toString('utf8')) || !existsSync(report)) throw Object.assign(failed('gitleaks could not read the commits', r), { again: true });
    const all = jsonOf(readFileSync(report, 'utf8'), 'gitleaks') ?? [];
    if (!all.some((x) => basename(x.File) === 'canary.txt')) throw new ScanError('gitleaks did not find the made-up key that it is given each time');
    return all.filter((x) => basename(x.File) !== 'canary.txt').map((x) => ({ item: items[Number.parseInt(basename(x.File), 10)], rule: x.RuleID, from: x.StartLine - EMPTY, to: Math.max(x.StartLine, x.EndLine) - EMPTY }));
  });
}
