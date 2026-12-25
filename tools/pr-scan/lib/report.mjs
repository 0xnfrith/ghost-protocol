// What the scan says, in the log, on the pull request's lines and in the job's summary. Never a found value: a finding has a rule, a file, a line and words of ours.
import { appendFileSync } from 'node:fs';

const DO = {
  'keys-in-tests': 'Look whether the value is made up. If it is a real key, have it replaced where it was made.',
  keys: 'If it is a real key, it counts as known to others from the moment it is pushed: have it replaced where it was made, and then take it out. A made-up value belongs in a test file.',
  'workflows/unpinned-uses': 'Name the action by the full id of a commit, with its version in a comment: a tag can be set to other code later.',
  'workflows/unpinned-image': 'Name the image by its digest, with its version before it: a tag can be set to another image later.',
  'workflows/template-injection': 'Give the value to the step as an environment variable, and read that in the command.',
  'workflows/template-injection-unclear': 'Check who can set this value. If it is somebody outside, give it to the step as an environment variable.',
  'workflows/unread-action': 'Write the file the plain way, so that the scan can read it, or take it out.',
  'workflows/no-action': 'Look at the file by hand, and whether a workflow uses it.',
  'hidden/unread-file': 'Look at the file by hand: it is no text, or too long for the scan.',
  hidden: 'Take the character out, or write it as its code.',
  'holes/called-hole': 'Take the version without the hole, or do without the call.',
  'holes/new-call': 'Main uses this version already, so another change moves it. Do without the call until then if you can.',
  'holes/unread-go': 'Leave our Go code as one module in the root that builds without a go.work, or look by hand whether it calls a known hole.',
  'holes/new-hole': 'Take the version without the hole if there is one.',
  'scan/changed': 'Read this part of the change first: main\'s copy of the scan has judged this pull request, and this one judges the next.',
  'packages/young-version': 'Take the version before it, and this one later: a stolen package is mostly found on its first day.',
};
const NAMES = { 'hidden/agent-file': 'a hidden character in a file that agents read', 'hidden/other-file': 'a hidden character', 'hidden/unread-file': 'a file that agents read and the scan cannot', 'scan/changed': 'a file of this scan', 'workflows/unpinned-uses': 'an action that is not pinned to an exact commit', 'workflows/unpinned-image': 'an image that is not pinned to an exact build', 'workflows/template-injection': 'text from outside inside a command', 'workflows/template-injection-unclear': 'a value inside a command that somebody outside may set', 'workflows/unread-action': 'an action that the scan cannot read', 'workflows/no-action': 'a file with an action\'s name that the scan does not know as one', 'holes/called-hole': 'a known hole that this change brings in and our code calls', 'holes/new-call': 'a known hole in a version that main uses, which our code calls from this change on', 'holes/unread-go': 'with this change the check of known holes cannot read all of our Go code', 'holes/new-hole': 'a known hole that this change brings in', 'packages/young-version': 'a version that is less than a day old' };

// A file that starts the scan: a change there can end the scan, and then nothing would say so.
const START = { what: 'a file that starts this scan', todo: 'Read it before anything else: nobody but you can see whether the scan still runs, and whether it is main\'s copy that runs.' };
// GitHub takes a summary of 1 MB, and nobody reads so many lines: the rest is counted.
const MOST = 500;

export const idOf = (f) => `${f.check}/${f.rule}`;
// No file name can end a line, start a workflow command or open a link in the summary.
const plain = (s) => String(s).replace(/[\p{C}\p{Zl}\p{Zp}]/gu, '?').slice(0, 300);
const place = (f) => plain(`${f.file}${f.line ? `:${f.line}` : ''}`);
const what = (f) => plain(f.first ? START.what : NAMES[idOf(f)] ?? `a key (${f.rule})${f.check === 'keys' ? '' : ' in a test file'}`);
const todo = (f) => (f.first ? START.todo : (DO[idOf(f)] ?? DO[f.check]));
const inCommand = (s) => s.replace(/%/g, '%25').replace(/\r/g, '%0D').replace(/\n/g, '%0A');
const inProperty = (s) => inCommand(s).replace(/:/g, '%3A').replace(/,/g, '%2C');
const inTable = (s) => plain(s).replace(/[\\|`<>[\]*_]/g, (c) => `\\${c}`);

export function lineOf(f) {
  return `${f.blocks ? 'BLOCKS' : 'REPORT'} ${idOf(f)} ${place(f)}${f.commit ? ` (commit ${f.commit})` : ''}: ${what(f)}${f.note ? `, ${plain(f.note)}` : ''}${f.why ? `; allowed: ${plain(f.why)}` : ''}`;
}

const ageOf = (days) => (days === null ? 'age unknown' : days < 1 ? 'published today' : `published ${Math.floor(days)} day${Math.floor(days) === 1 ? '' : 's'} ago`);
export const newsLine = (p) => `NEW PACKAGE ${plain(p.name)} ${plain(p.version)} (${p.ecosystem}, ${plain(p.file)}): Scorecard ${p.mark === null ? 'has no mark for it' : `${p.mark} of 10`}, ${ageOf(p.days)}`;

// What could not be checked: the pull request is stopped, and this says why.
// A scanner that the machine ended is named with a title of its own, which the daily read counts over the last 100 merges.
export const DEAD = 'pr-scan: a scanner did not finish';
const REPEAT = 'The cause was the machine or the network and not this change: a repeat of the job is enough.';
export const deadLine = (d) => `${d.scanner} did not run to its end, also at the second try: ${d.reason}. ${REPEAT}`;
export function couldNot(reasons, { log = console.log, env = process.env, dead = [] } = {}) {
  for (const d of dead) log(`DID NOT FINISH ${plain(deadLine(d))}`);
  if (env.GITHUB_ACTIONS === 'true') for (const d of dead) log(`::error title=${inProperty(DEAD)}::${inCommand(plain(deadLine(d)))}`);
  for (const r of reasons) log(`pr-scan could not check this: ${plain(r)}`);
  if (env.GITHUB_ACTIONS === 'true') for (const r of reasons) log(`::error title=pr-scan::could not check this pull request: ${inCommand(plain(r))}`);
}

export function say({ judged: all, news = [], left = 0, unread = [], broken = [], dead = [], retried = [], passed }, { log = console.log, env = process.env } = {}) {
  // what blocks stands first, so none of it is left out before the last report is
  const judged = all.slice(0, MOST);
  const more = all.length - judged.length;
  const blocks = all.filter((f) => f.blocks);
  const reports = all.filter((f) => !f.blocks);
  for (const f of judged) log(lineOf(f));
  if (more > 0) log(`${more} more lines are not shown: ${MOST} are the most`);
  for (const f of judged.filter((x) => x.blocks || x.first)) log(`  ${idOf(f)}: ${todo(f)}`);
  for (const p of news) log(newsLine(p));
  if (left > 0) log(`${left} more new versions were not looked up`);
  for (const u of unread) log(`NOT CHECKED ${plain(u)}`);
  for (const r of retried) log(`SECOND TRY ${plain(r)}`);
  couldNot(broken, { log, env, dead });
  if (dead.length + retried.length > 0) log(`scanners that did not finish in this run: ${dead.length}; that were started a second time: ${retried.length}`);
  const missing = broken.length + dead.length > 0;
  const end = `${missing ? 'not everything could be checked, ' : ''}${blocks.length > 0 ? `${blocks.length} to fix before this can merge, ${reports.length} reported` : `nothing${missing ? ' of the rest' : ''} blocks, ${reports.length} reported`}`;
  log(`pr-scan: ${end}${passed ? ` (${passed})` : ''}`);
  if (env.GITHUB_ACTIONS === 'true') {
    // GitHub shows ten of each kind of a step on the pull request's lines; the log and the summary have all
    for (const f of judged.slice(0, 20)) log(`::${f.blocks ? 'error' : 'warning'} file=${inProperty(plain(f.file))}${f.line ? `,line=${f.line}` : ''},title=${inProperty(idOf(f))}::${inCommand(`${what(f)}${f.note ? `, ${plain(f.note)}` : ''}. ${todo(f)}`)}`);
  }
  if (env.GITHUB_STEP_SUMMARY) {
    const rows = judged.map((f) => `| ${f.blocks ? '**blocks**' : 'report'} | ${inTable(idOf(f))} | ${inTable(place(f))} | ${inTable(`${what(f)}${f.note ? `, ${f.note}` : ''}${f.why ? `; allowed: ${f.why}` : ''}`)} |`);
    const cards = news.map((p) => `| ${inTable(p.name)} ${inTable(p.version)} | ${p.mark ?? 'none'} | ${ageOf(p.days)} | ${inTable(p.file)} |`);
    appendFileSync(env.GITHUB_STEP_SUMMARY, ['### The scan of this pull request', '', `${end[0].toUpperCase()}${end.slice(1)}.`, '', ...dead.map((d) => `**Did not finish:** ${inTable(deadLine(d))}\n`), ...broken.map((r) => `**Could not check:** ${inTable(r)}\n`),
      ...(dead.length + retried.length > 0 ? [`Scanners that did not finish in this run: ${dead.length}. Started a second time: ${retried.length}${retried.length > 0 ? ` (${inTable(retried.join('; '))})` : ''}.`, ''] : []),
      ...(rows.length ? ['| | Rule | Where | What |', '|---|---|---|---|', ...rows, ''] : []),
      ...(more > 0 ? [`${more} more lines are not shown.`, ''] : []),
      ...(reports.length ? ['The reviewer marks each reported line right or wrong, in the review: `Scan right: <rule> <where>` or `Scan wrong: <rule> <where>`.', ''] : []),
      ...(cards.length ? ['New packages, with their OpenSSF Scorecard mark (of 10):', '', '| Package | Mark | Age | In |', '|---|---|---|---|', ...cards, ''] : []),
      ...(left > 0 ? [`${left} more new versions were not looked up.`, ''] : []), ...unread.map((u) => `Not checked: ${inTable(u)}\n`)].join('\n'));
  }
  return blocks.length;
}
