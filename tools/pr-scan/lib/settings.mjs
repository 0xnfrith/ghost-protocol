// settings.json, the one file of the scan that differs between repositories: which files are tests, which files agents read, which files are the scan's own, and which rules block. A rule that is not named there reports; one under `never` reports whatever the reviewers' marks say, and
// one under `dropped` says nothing.
import { existsSync, readFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { ScanError } from './run.mjs';

const CHECKS = ['keys', 'keys-in-tests', 'workflows', 'hidden', 'holes', 'packages', 'scan'];
const strings = (v) => Array.isArray(v) && v.every((x) => typeof x === 'string' && x !== '');
const parsed = (text, name) => {
  try {
    return JSON.parse(text);
  } catch {
    throw new ScanError(`${name} is missing or is no JSON`);
  }
};
const json = (path) => parsed(existsSync(path) ? readFileSync(path, 'utf8') : '', basename(path));

// `allowed` is the text of the branch's own allowed.json, where there is one: its lines count in the pull request that brings them.
export function settingsOf(home, allowedText) {
  const s = json(join(home, 'settings.json'));
  if (![s.testFiles, s.agentFiles, s.scanFiles, s.scanStart].every(strings)) throw new ScanError('settings.json: testFiles, agentFiles, scanFiles and scanStart are lists of expressions');
  for (const part of ['blocks', 'never', 'dropped']) for (const [check, rules] of Object.entries(s[part] ?? {})) if (!CHECKS.includes(check) || !strings(rules)) throw new ScanError(`settings.json: ${part}.${check} is no list of rules of a check`);
  const any = (list) => (list.length === 0 ? /(?!)/ : new RegExp(list.map((x) => `(?:${x})`).join('|')));
  const has = (part) => (check, rule) => (s[part]?.[check] ?? []).includes(rule);
  const allowed = allowedText === undefined ? json(join(home, 'allowed.json')) : parsed(allowedText, 'allowed.json');
  if (!Array.isArray(allowed) || !allowed.every((a) => CHECKS.includes(a?.check) && strings([a.rule, a.file, a.why]))) throw new ScanError('allowed.json: each line has a check, a rule, a file and a why');
  return { testFiles: any(s.testFiles), agentFiles: any(s.agentFiles), scanFiles: any([...s.scanStart, ...s.scanFiles]), scanStart: any(s.scanStart), blocks: has('blocks'), never: has('never'), dropped: has('dropped'), allowed };
}

const order = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
// What becomes of each thing found: it blocks, it is reported, or its rule is dropped. A key in a test file is reported and never blocks, whatever its kind, and under a name of its own: such a value is mostly made up,
// and what reviewers say of it is no word on the same kind of key elsewhere. What allowed.json names is reported too, with its reason. A file that starts the scan stands before everything else, and what the scan could not read before the other reports.
export function judge(found, settings) {
  return found.filter((f) => !settings.dropped(f.check, f.rule)).map((f) => {
    if (f.check === 'keys' && settings.testFiles.test(f.file)) return { ...f, check: 'keys-in-tests', blocks: false };
    const pass = settings.allowed.find((a) => a.check === f.check && a.rule === f.rule && a.file === f.file);
    return { ...f, blocks: settings.blocks(f.check, f.rule) && !pass, ...(pass ? { why: pass.why } : {}) };
  }).filter((f) => !settings.dropped(f.check, f.rule)).sort((a, b) => Number(b.first ?? false) - Number(a.first ?? false) || Number(b.blocks) - Number(a.blocks) || Number(b.rule.startsWith('unread-')) - Number(a.rule.startsWith('unread-')) || order(`${a.check}/${a.rule}/${a.file}`, `${b.check}/${b.rule}/${b.file}`) || (a.line ?? 0) - (b.line ?? 0));
}
