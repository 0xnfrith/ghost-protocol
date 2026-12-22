#!/usr/bin/env node
// covering-tests.mjs: which test files of a folder cover the changed files, for `check changed` (every test that is not Go's). The same file is in each of our repositories: change them together.
//
//   node covering-tests.mjs --folder <folder> [--tests '<regex of a test file>'] [--alias @/=src/] -- <changed file>...
//
// Run from the repository's root; every path is from there. A test covers a changed file when it is that file, when it imports it (type-only imports aside: they are
// the typecheck's), or when it, or a helper it imports, names it: by its path, or by its last name when no other file of the folder has that name. When no test does either, the nearest tests
// are those of the closest files that import it. A shell script has no import, so one that names another file in its code uses it. A file under a test folder that no test names counts for the folder it is in (a fixture that a test reads by listing). It prints, one a line:
//
//   test<TAB><test file>        run it
//   whole<TAB><changed file>    a file that every test depends on (the package file, the lockfile, the compiler's settings): the whole suite
//   uncovered<TAB><changed file>  no test names it: left to CI
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { posix as path } from 'node:path';

const WHOLE = /^(package\.json|pnpm-lock\.yaml|package-lock\.json|tsconfig[^/]*\.json|bunfig\.toml|astro\.config\.mjs)$/;
const CODE = /\.([cm]?[jt]sx?|astro|sh)$/;
const EXTS = ['', '.ts', '.tsx', '.mjs', '.js', '.astro', '/index.ts', '/index.js', '/index.astro'];
const TEST_DIR = /(^|\/)(tests?|ci|e2e|fixtures|testdata)\//;

const args = process.argv.slice(2);
const cut = args.indexOf('--');
const opt = (name, fallback) => {
  const i = args.indexOf(name);
  return i !== -1 && i < cut ? args[i + 1] : fallback;
};
if (cut === -1) {
  console.error('usage: covering-tests.mjs --folder <folder> [--tests <regex>] [--alias <from>=<to>] -- <changed file>...');
  process.exit(2);
}
const folder = opt('--folder', '.').replace(/\/$/, '');
const prefix = folder === '.' ? '' : `${folder}/`;
const isTest = new RegExp(opt('--tests', String.raw`\.(test|spec)\.[cm]?[jt]sx?$`));
const [aliasFrom, aliasTo] = opt('--alias', '=').split('=');
const changed = args.slice(cut + 1);

const tracked = execFileSync('git', ['ls-files', '-z', '--', folder], { encoding: 'utf8', maxBuffer: 1 << 28 })
  .split('\0')
  .filter(Boolean);
const known = new Set([...tracked, ...changed]);
const text = new Map();
for (const f of tracked) {
  // a file with no extension is a script when it starts as one
  if (!CODE.test(f) && path.basename(f).includes('.')) continue;
  let s;
  try {
    s = readFileSync(f, 'utf8');
  } catch {
    continue; // a link to nowhere, or a file removed since
  }
  if (CODE.test(f) || s.startsWith('#!')) text.set(f, s);
}
const isShell = (f) => f.endsWith('.sh') || /^#!.*\b(ba|z|da)?sh\b/.test(text.get(f) ?? '');

const importers = new Map(); // a file -> the files that import it
const edge = (from, to) => importers.set(to, (importers.get(to) ?? new Set()).add(from));
const IMPORT =
  /(?:\b(?:import|export)\s+(?!type\b)(?:[^'"`;]*?\bfrom\s*)?|\bimport\s*\(\s*|\brequire\s*\(\s*|\bnew\s+URL\s*\(\s*)['"`]([^'"`\n]+)['"`]/g;
for (const [f, s] of text) {
  if (isShell(f)) continue;
  for (const [, spec] of s.matchAll(IMPORT)) {
    let to;
    if (spec.startsWith('.')) to = path.join(path.dirname(f), spec);
    else if (aliasFrom && spec.startsWith(aliasFrom)) to = path.join(prefix, aliasTo, spec.slice(aliasFrom.length));
    else continue;
    const hit =
      EXTS.map((e) => to + e).find((p) => known.has(p)) ??
      (to.endsWith('.js') ? [`${to.slice(0, -3)}.ts`].find((p) => known.has(p)) : undefined);
    if (hit) edge(f, hit);
  }
}

const names = new Map(); // a last name -> how many files of the folder have it
for (const f of known) names.set(path.basename(f), (names.get(path.basename(f)) ?? 0) + 1);
const quote = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
// how a text names a file: its last two parts, written as a path or as two arguments of a join, or its last name alone when that says which file it is
function naming(f) {
  const parts = f.split('/');
  const last = parts.at(-1);
  const two = parts.slice(-2).map(quote).join(String.raw`(?:/|['"],\s*['"])`);
  const alone = names.get(last) === 1 && /[.\-_]/.test(last) ? `|${quote(last)}` : '';
  return new RegExp(`(?<![\\w-])(?:${two}${alone})(?![\\w-])`);
}
// a line that is a comment names nothing
const codes = new Map();
const codeOf = (f) => {
  if (!codes.has(f)) codes.set(f, text.get(f).replace(isShell(f) ? /^\s*#.*$/gm : /^\s*(?:\/\/|\/?\*).*$/gm, ''));
  return codes.get(f);
};
const namers = (f) => {
  const re = naming(f);
  return [...text.keys()].filter(
    (g) => g !== f && (isShell(g) || isTest.test(g) || TEST_DIR.test(g.slice(prefix.length))) && re.test(codeOf(g)),
  );
};

// The tests that name or import the file itself, helpers of the tests aside; when there is none, the tests nearest to it: those of the closest files that import it. A Worker's entry point imports
// every file and most tests import it, so "every test that reaches the file" would be most of a suite for any change: those are left to CI.
function covering(f) {
  const seen = new Set([f]);
  const found = new Set(isTest.test(f) && text.has(f) ? [f] : []);
  let level = [f];
  if (known.has(f)) level.push(...namers(f));
  while (level.length > 0) {
    const next = [];
    // the helpers of the tests are no distance: what imports one is as near as the helper
    for (const queue = [...level]; queue.length > 0; ) {
      const at = queue.shift();
      if (at !== f && seen.has(at)) continue;
      seen.add(at);
      if (isTest.test(at)) {
        if (text.has(at)) found.add(at);
        continue;
      }
      const users = [...(importers.get(at) ?? []), ...(at !== f && isShell(at) ? namers(at) : [])];
      for (const g of users) (isTest.test(g) || TEST_DIR.test(g.slice(prefix.length)) ? queue : next).push(g);
    }
    if (found.size > 0) break;
    level = next.filter((g) => !seen.has(g));
  }
  return [...found];
}

const tests = new Set();
const out = [];
for (const f of changed) {
  if (WHOLE.test(f.slice(prefix.length))) {
    out.push(`whole\t${f}`);
    continue;
  }
  let found = covering(f);
  // a fixture: the folder it is in, up to the test folder itself
  for (let d = path.dirname(f); found.length === 0 && TEST_DIR.test(`${path.dirname(d)}/`.slice(prefix.length)); d = path.dirname(d))
    found = covering(d);
  if (found.length === 0) out.push(`uncovered\t${f}`);
  for (const t of found) tests.add(t);
}
for (const t of [...tests].sort()) out.push(`test\t${t}`);
if (out.length > 0) console.log(out.join('\n'));
