#!/usr/bin/env node
// The scan of a pull request: keys, workflow files, hidden characters, known holes and new packages. It is the same program in each of our repositories; settings.json, allowed.json and known-holes.json are the
// repository's own. The README beside it says what each part does. It holds no key and prints no found value.
//
//   scan.mjs [--base <ref>] [--head <commit>]   what this branch brings, against main (origin/main and HEAD when nothing is given). Exit 1: something to fix. Exit 2: it could not check everything, and
//                                               has said what it did find. Main's copy of the scan judges: the job starts that one, and a branch's own copy hands over to it; --own: it does not
//   scan.mjs needs-go [--base ...] [--head ...] prints go=true when the branch can bring in a call of a known hole, so that the job gets Go only then
//   scan.mjs main [--record]                    the known holes of the commit that is checked out, against known-holes.json, and with GitHub's token the reviewers' marks of the last 100 merges. Exit 1: a hole that
//                                               is not in the file, or a rule that the marks say must change. --record writes the file. For a repository that is checked out elsewhere, with its list here:
//                                               main --root <folder> --repository <owner/name> --list <file>
//   scan.mjs tools --to <folder>                puts gitleaks and zizmor there, from the artifact that an earlier job kept, else from their makers. Prints keep=<name> when the job is to keep them, and is never an error:
//                                               the scan itself says what it could not get
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, posix, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { scanHidden } from './lib/hidden.mjs';
import { scanKeys } from './lib/keys.mjs';
import { countMarks, deadJobsOf, dueOf, reviewsOf } from './lib/marks.mjs';
import { calledHoles, goMatters, readLocks, sameHole, sayHole, scanPackages } from './lib/packages.mjs';
import { couldNot, say } from './lib/report.mjs';
import { blob, failed, git, gitText, reasonOf, retried, run, ScanError, treeOf, withTemp, writeFiles } from './lib/run.mjs';
import { judge, settingsOf } from './lib/settings.mjs';
import { artifactOf, bringTools, govulncheck, tool } from './lib/tools.mjs';
import { scanWorkflows } from './lib/workflows.mjs';

export const HOME = dirname(fileURLToPath(import.meta.url));

const commitOf = (root, ref) => gitText(root, ['rev-parse', '--verify', '--end-of-options', `${ref}^{commit}`]);
// The whole name of main: git takes a tag called origin/main before the branch, and a checkout brings all tags along.
export function range(root, { base = 'refs/remotes/origin/main', head = 'HEAD' }) {
  const to = commitOf(root, head);
  const main = commitOf(root, base);
  const from = git(root, ['merge-base', main, to], { allowFail: true });
  if (from.code !== 0) throw new ScanError(`${base} and ${head} have no commit in common here: the checkout needs the whole history`);
  return { root, main, base: from.stdout.toString('utf8').trim(), head: to };
}

// The folder of the scan in a commit: main says where it is, and the branch only when main has none yet.
const folderOf = (...trees) => trees.map((tree) => [...tree.keys()].filter((p) => /(^|\/)pr-scan\/scan\.mjs$/.test(p)).map((p) => posix.dirname(p)).sort((a, b) => a.length - b.length)[0]).find(Boolean);

// The files of the scan itself, and of what starts it, that this branch changes: nobody else would say that a pull request changes its own judge. The files that start it come first: no program can say whether the scan
// still runs as it should when one of them is another one.
function scanChanged({ root, main, base, head, scanFiles, scanStart }) {
  if (!folderOf(treeOf(root, main))) return [];
  const before = treeOf(root, base);
  const after = treeOf(root, head);
  return [...new Set([...before.keys(), ...after.keys()])].filter((p) => scanFiles.test(p) && before.get(p) !== after.get(p)).map((file) => ({ check: 'scan', rule: 'changed', file, ...(scanStart.test(file) ? { first: true } : {}) }));
}

// On a builder's machine the branch's own copy is started. When main has another one, main's judges, as in the job. null when there is nothing to hand over.
export function judgedByMain({ root, main, head }, home = HOME) {
  const own = relative(root, home);
  const theirs = treeOf(root, main);
  if (!theirs.has(`${own}/scan.mjs`)) return null;
  const after = treeOf(root, head);
  const counts = (p) => p.startsWith(`${own}/`) && !/^test\/|^README\.md$|^allowed\.json$|^known-holes[^/]*\.json$/.test(p.slice(own.length + 1));
  if (![...theirs.keys(), ...after.keys()].some((p) => counts(p) && theirs.get(p) !== after.get(p))) return null;
  return withTemp((dir) => {
    writeFiles(root, theirs, [...theirs.keys()].filter((p) => p.startsWith(`${own}/`)), dir);
    console.log("Main has another copy of the scan than this branch: main's judges.");
    const r = run(process.execPath, [join(dir, own, 'scan.mjs'), '--own', '--root', root, '--base', main, '--head', head], { cwd: root, stdio: 'inherit' });
    if (r.code === -1) throw failed("main's copy of the scan did not end", r);
    return r.code;
  });
}

// `home` holds the settings and the rules, and is this program's own folder but in a test. Its allowed.json is the branch's, whose lines are in the diff and in the report. Each part is on its own: what one could not check
// is said, and what the others found too.
export async function scan({ root, home = HOME, base, head, tools = (name) => tool(HOME, name), ...out }) {
  const at = range(root, { base, head });
  const after = treeOf(root, at.head);
  const folder = folderOf(treeOf(root, at.main), after);
  const allowed = folder && `${folder}/allowed.json`;
  const settings = settingsOf(home, folder && (after.has(allowed) ? blob(root, after.get(allowed)).toString('utf8') : '[]'));
  const found = [];
  const broken = [];
  // the scanners that the machine or the network kept from their work
  const dead = [];
  retried.length = 0;
  const part = async (fn, scanner) => {
    try {
      for (const f of await fn()) found.push(f);
    } catch (e) {
      if (scanner && e.killed) dead.push({ scanner, reason: reasonOf(e) });
      else broken.push(reasonOf(e));
    }
  };
  let named = null;
  await part(async () => {
    const keys = scanKeys({ ...at, home: HOME, program: await tools('gitleaks') });
    named = keys.named;
    return keys.found;
  }, 'gitleaks');
  await part(async () => scanWorkflows({ ...at, ...settings, program: await tools('zizmor') }), 'zizmor');
  await part(() => scanHidden({ ...at, ...settings }));
  await part(() => scanChanged({ ...at, ...settings }));
  let packages = { news: [], left: 0, unread: [], broken: [] };
  await part(async () => {
    packages = await scanPackages({ ...at, osv: () => tools('osv-scanner'), vulncheck: () => govulncheck(HOME) });
    return packages.found;
  });
  // A file whose own name holds a key is not named. When the keys could not be read, no long run of letters and digits in a name is shown.
  const sayable = (f) => (!named ? { ...f, file: f.file.replace(/[A-Za-z0-9_]{30,}/g, '[a long name]') } : named.has(f.file) ? { ...f, file: f.file.replace(/[^/]{12,}/g, '[a name that holds a key]') } : f);
  // and a reason in allowed.json is not shown when a key is in that file
  const quiet = (f) => (f.why && (!named || found.some((k) => k.check === 'keys' && k.file === allowed)) ? { ...f, why: 'its reason is not shown, since allowed.json may hold a key' } : f);
  const judged = judge(found, settings).map(sayable).map(quiet);
  const blocks = say({ judged, news: packages.news.map(sayable), left: packages.left, unread: packages.unread, broken: [...broken, ...packages.broken], dead, retried, passed: `${gitText(root, ['rev-list', '--count', at.head, `^${at.main}`])} commits` }, out);
  return dead.length + broken.length + packages.broken.length > 0 ? 2 : blocks > 0 ? 1 : 0;
}

// The known holes of a commit of main. One is new when known-holes.json does not have it.
export async function scanMain({ root, home = HOME, list = join(home, 'known-holes.json'), repository, record = false, log = console.log, now = new Date(), read, reviews, deadJobs, env = process.env }) {
  const commit = commitOf(root, 'HEAD');
  const holes = read ? await read(commit) : await holesOf(root, commit);
  const known = existsSync(list) ? JSON.parse(readFileSync(list, 'utf8')).holes : [];
  // a hole on the list that our code did not call then, and calls now, is new again
  const news = holes.filter((h) => !known.some((k) => sameHole(k, h) && (k.called || !h.called)));
  const gone = known.filter((k) => !holes.some((h) => sameHole(k, h)));
  if (record) {
    const all = new Map();
    for (const h of holes) {
      const id = h.ids.find((x) => x.startsWith('GO-')) ?? h.ids.find((x) => x.startsWith('GHSA-')) ?? h.ids[0];
      const old = known.find((k) => sameHole(k, h));
      all.set(`${h.name} ${id}`, { name: h.name, ids: [id], since: old?.since ?? now.toISOString().slice(0, 10), ...(h.called ? { called: true } : {}), ...(old?.why ? { why: old.why } : {}) });
    }
    const lines = [...all.entries()].sort(([a], [b]) => (a < b ? -1 : 1)).map(([, v]) => v);
    writeFileSync(list, `{\n  "holes": [\n${lines.map((h) => `    ${JSON.stringify(h)}`).join(',\n')}\n  ]\n}\n`);
    log(`${basename(list)} has ${lines.length} holes now`);
    return 0;
  }
  const of = repository ? ` of ${repository}` : '';
  const lines = [...new Set(news.map((h) => `${known.some((k) => sameHole(k, h)) ? 'NOW CALLED' : 'NEW HOLE'} ${sayHole(h)}${h.called ? '; our Go code calls it' : ''} (${h.file})`))];
  for (const l of lines) log(l);
  for (const k of gone) log(`OVER ${k.name} ${k.ids[0]}: main does not have it any more, so its line in ${basename(list)} can go`);
  log(`pr-scan main${of}: ${lines.length} known holes were published since the list was written, ${known.length - gone.length} on the list are still there, ${gone.length} are over`);
  const due = await marksDue({ root, home, log, reviews, deadJobs, env: repository ? { ...env, GITHUB_REPOSITORY: repository } : env });
  if (env.GITHUB_STEP_SUMMARY) {
    const part = (title, all, end) => (all.length > 0 ? `### ${title}${repository ? `, in ${repository}` : ''}\n\n${all.map((l) => `- ${l.replace(/[\\|`<>[\]*_]/g, (c) => `\\${c}`)}`).join('\n')}\n\n${end}\n\n` : '');
    writeFileSync(env.GITHUB_STEP_SUMMARY, `${part('Known holes published since the list was written', lines, 'Take a version without the hole, or write it down with `scan.mjs main --record` and a reason.')}${part('What the last 100 merges say must change', due, 'A rule is one line of `settings.json`. A scanner that did not finish is a cause to repair, and no rule to change.')}`, { flag: 'a' });
  }
  return lines.length > 0 || due.length > 0 ? 1 : 0;
}
// When main got the scan: the pull requests that were merged before that day have no marks.
const startOf = (root) => Number(gitText(root, ['log', '--first-parent', '--diff-filter=A', '--format=%ct', 'HEAD', '--', `:(glob)**/${HOME.split('/').pop()}/scan.mjs`]).split('\n').pop() || Infinity) * 1000;
// The name of the scan's job at GitHub, in the repository that is read.
function checkNameOf(root) {
  const tree = treeOf(root, 'HEAD');
  const folder = folderOf(tree);
  return folder && tree.has(`${folder}/settings.json`) ? JSON.parse(blob(root, tree.get(`${folder}/settings.json`)).toString('utf8')).checkName : undefined;
}
async function deadDue({ root, log, deadJobs, env }) {
  const check = checkNameOf(root);
  if (!check) return [];
  const pulls = await (deadJobs ?? deadJobsOf)(env, check);
  if (pulls === null) {
    log('NOT CHECKED how often a scanner did not finish: GitHub did not give the jobs');
    return [];
  }
  log(`DID NOT FINISH ${pulls.length} jobs of the scan were red in the last 100 merges because a scanner did not finish${pulls.length > 0 ? ` (pull requests ${[...new Set(pulls)].join(', ')})` : ''}`);
  return pulls.length > 1 ? [`a scanner did not finish in ${pulls.length} jobs of the last 100 merges: its cause is to be repaired, not the rule`] : [];
}
async function marksDue({ root, home, log, reviews, deadJobs, env }) {
  if (!reviews && !(env.GITHUB_TOKEN && env.GITHUB_REPOSITORY)) return [];
  const unfinished = await deadDue({ root, log, deadJobs: deadJobs ?? (reviews ? async () => [] : undefined), env });
  const pulls = await (reviews ?? reviewsOf)(env);
  if (pulls === null) {
    log("NOT CHECKED the reviewers' marks: GitHub did not give the reviews");
    return unfinished;
  }
  const marks = countMarks(pulls);
  const start = startOf(root);
  for (const [rule, n] of marks) log(`MARKS ${rule}: ${n.right} right, ${n.wrong} wrong in the last 100 merges`);
  const due = dueOf(marks, settingsOf(home), pulls.length >= 100 && pulls.every((p) => p.merged > start));
  for (const d of due) log(`RULE ${d}`);
  for (const d of unfinished) log(`REPAIR ${d}`);
  return [...unfinished, ...due];
}
export async function holesOf(root, commit, { osv = () => tool(HOME, 'osv-scanner'), vulncheck = () => govulncheck(HOME) } = {}) {
  const { holes } = readLocks({ root, commit, program: await osv() });
  if (!treeOf(root, commit).has('go.mod')) return holes;
  const called = calledHoles({ root, commit, program: vulncheck() });
  return [...called.map((h) => ({ ...h, called: true })), ...holes.filter((h) => !called.some((c) => sameHole(c, h)))];
}

function options(args) {
  const o = {};
  for (let i = 0; i < args.length; i++) {
    const name = args[i].replace(/^--/, '');
    if (['record', 'own'].includes(name) && args[i].startsWith('--')) o[name] = true;
    else if (['base', 'head', 'root', 'list', 'repository', 'to'].includes(name) && args[i].startsWith('--') && args[i + 1]) o[name] = args[++i];
    else throw new ScanError(`unknown argument ${args[i].slice(0, 40)}`);
  }
  return o;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  try {
    const [word, ...rest] = process.argv.slice(2);
    const command = word && !word.startsWith('--') ? word : 'pr';
    const o = options(command === 'pr' && word ? [word, ...rest] : rest);
    const root = gitText(o.root ?? process.cwd(), ['rev-parse', '--show-toplevel']);
    if (command === 'pr') process.exitCode = (o.own ? null : judgedByMain(range(root, o))) ?? await scan({ root, base: o.base, head: o.head });
    else if (command === 'needs-go') console.log(`go=${goMatters(range(root, o))}`);
    else if (command === 'main') process.exitCode = await scanMain({ root, record: o.record, list: o.list, repository: o.repository });
    else if (command === 'tools' && o.to) console.log(await bringTools(HOME, o.to).then((kept) => `keep=${kept ? '' : artifactOf(HOME)}`, () => 'keep='));
    else throw new ScanError(`unknown command ${command.slice(0, 40)}`);
  } catch (e) {
    // what needs-go prints is a step's output, so its reason goes to the log beside it
    const log = process.argv[2] === 'needs-go' ? console.error : console.log;
    couldNot([reasonOf(e)], { log });
    process.exitCode = 2;
  }
  // nothing that still waits, as for a service that never answers, holds the job
  process.exit();
}
