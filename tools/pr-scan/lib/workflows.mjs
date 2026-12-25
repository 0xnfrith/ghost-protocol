// Workflow files: zizmor reads them as the pull request leaves them and as main has them, and only what is new counts. Three of its rules are taken: an action that is not pinned to an exact commit, an image that is not
// pinned to an exact build, and text from outside (a title, a branch's name) that is put inside a command. An action file is read in every folder, a test's too: a workflow can use it wherever it is.
import { join } from 'node:path';
import { blob, failed, jsonOf, run, ScanError, treeOf, twice, withTemp, writeFiles } from './run.mjs';

// zizmor's own wish for strictness ("persona") for each rule: the strict one names every image without a digest, and for a command it also names values that are fixed.
const RULES = { regular: ['unpinned-uses', 'template-injection'], pedantic: ['unpinned-images'] };
const isFlow = (p) => /^\.github\/workflows\/[^/]+\.ya?ml$/.test(p);
const isAction = (p) => /(^|\/)action\.ya?ml$/.test(p);
// A file that is empty but for comments runs nothing.
const runs = (text) => /^\s*[^#\s]/m.test(text);
// What zizmor ends with when it takes none of the files for a workflow or an action.
const NOTHING_READ = 3;

const ended = (r) => {
  // 101: it broke off by itself, and said nothing of the files
  if (r.code === -1 || r.code === 101) throw Object.assign(failed('zizmor could not read the workflow files', r), { again: true });
  return r;
};

// What zizmor finds in some files. `unread(r)` is called when it could not read them, and gives what counts then.
function read(program, root, tree, paths, dir, unread, strict = false) {
  if (paths.length === 0) return [];
  writeFiles(root, tree, paths, dir);
  const found = [];
  for (const [persona, rules] of Object.entries(RULES)) {
    // no settings file and no "ignore" comment of the pull request counts
    const r = twice('zizmor', () => ended(run(program, [`--persona=${persona}`, '--offline', '--no-config', '--no-ignores', ...(strict ? ['--strict-collection'] : []), '--no-progress', '--format=json', '--no-exit-codes', dir], { cwd: dir })));
    if (r.code !== 0) return [...found, ...unread(r)];
    found.push(...jsonOf(r.stdout.toString('utf8'), 'zizmor').filter((x) => rules.includes(x.ident)).map((x) => {
      const at = x.locations.find((l) => l.symbolic.kind === 'Primary') ?? x.locations[0];
      const text = at.concrete.feature.trim();
      const local = at.symbolic.key.Local;
      const file = [local.verbatim_path, local.given_path].find((p) => typeof p === 'string' && p.startsWith(`${dir}/`));
      if (!file) throw new ScanError('zizmor named no file for something it found');
      return { rule: ruleOf(x, text), file: file.slice(dir.length + 1), line: at.concrete.location.start_point.row + 1, text };
    }));
  }
  return found;
}
function ruleOf({ ident, determinations }, text) {
  // a step that uses an image is an action like any other
  if (ident === 'unpinned-images') return text.startsWith('docker://') ? 'unpinned-uses' : 'unpinned-image';
  return ident === 'template-injection' && determinations.severity !== 'High' ? 'template-injection-unclear' : ident;
}

export function scanWorkflows({ root, base, head, program }) {
  const before = treeOf(root, base, { links: true });
  const after = treeOf(root, head, { links: true });
  const differ = (one, other) => [...one.keys()].filter((p) => (isFlow(p) || isAction(p)) && one.get(p) !== other.get(p) && runs(blob(root, one.get(p)).toString('utf8')));
  const changed = differ(after, before);
  if (changed.length === 0) return [];
  return withTemp((dir) => {
    // What main has in the files that change or go, counted by its text and not by its file: a workflow that is renamed or split brings nothing new.
    const known = new Map();
    const key = (x) => `${x.rule}\0${x.text ?? x.file}`;
    // Each action file is read alone, so that one which is no action hinders no other. The workflows are read together, and one of them that can't be read is an error. Main's are not the pull request's doing: a pull
    // request that repairs one must pass.
    let n = 0;
    const all = (tree, paths, { flows, strict }) => [
      ...read(program, root, tree, paths.filter(isFlow), join(dir, String(n++)), flows, strict),
      ...paths.filter((p) => !isFlow(p)).flatMap((p) => read(program, root, tree, [p], join(dir, String(n++)), (r) => [{ rule: r.code === NOTHING_READ ? 'no-action' : 'unread-action', file: p }])),
    ];
    // An action file that can't be read is said each time it changes: nobody can say what of it is new.
    for (const x of all(before, differ(before, after), { flows: () => [] })) if (x.rule !== 'unread-action') known.set(key(x), (known.get(key(x)) ?? 0) + 1);
    const found = [];
    const stop = (r) => { throw failed('zizmor could not read the workflow files, and one of them may be no valid workflow', r); };
    for (const x of all(after, changed, { flows: stop, strict: true })) {
      const left = known.get(key(x)) ?? 0;
      if (left > 0) known.set(key(x), left - 1);
      else if (!found.some((f) => f.rule === x.rule && f.file === x.file && f.line === x.line)) found.push({ check: 'workflows', rule: x.rule, file: x.file, line: x.line });
    }
    return found;
  });
}
