// Packages: what the lock files bring in. OSV-Scanner reads the lock files as main has them and as the pull request leaves them, and only what is new is said. For Go, govulncheck says whether our code really
// calls the part with the hole. Of each package that no lock file had before, the report gives its OpenSSF Scorecard mark.
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { blob, failed, jsonOf, reasonOf, run, ScanError, treeOf, withTemp, writeCommit } from './run.mjs';

const isLock = (p) => /(^|\/)(pnpm-lock\.yaml|package-lock\.json|npm-shrinkwrap\.json|yarn\.lock|bun\.lock|go\.mod|requirements[^/]*\.txt|uv\.lock|poetry\.lock|Cargo\.lock)$/.test(p) && !/(^|\/)(node_modules|testdata)\//.test(p);

// --- names and versions that may be shown, and sent to a service

// A lock file can name a package by an address, and an address can hold a password or a token. OSV-Scanner sends each version it reads to osv.dev, so it gets the lock files with every address taken out but the ones of a
// public registry and of a commit at GitHub, which it knows holes by. The number in its place is the same each time in one run, so that a new address is still a new version. An
// address ends before the marks that YAML and JSON may put after it.
const ADDRESS = /[a-z][a-z0-9+.-]{0,30}:(?:\\?\/){2}[^\s"'`<>()]*[^\s"'`<>(),:;}\]\\]/gi;
const PUBLIC = /^(?:(?:registry\+)?https:\/\/(?:registry\.npmjs\.org|registry\.yarnpkg\.com|pypi\.org|files\.pythonhosted\.org|static\.crates\.io|index\.crates\.io|github\.com\/rust-lang\/crates\.io-index)(?:\/[\w@.+/-]*)?|(?:git\+)?(?:https|ssh|git):\/\/(?:git@)?github\.com\/[\w.-]+\/[\w.-]+(?:#[0-9a-f]{40})?|https:\/\/codeload\.github\.com\/[\w.-]+\/[\w.-]+\/tar\.gz\/[0-9a-f]{40})$/;
const numbers = new Map();
export const withoutAddresses = (text) => text.replace(ADDRESS, (a) => {
  if (PUBLIC.test(a) && !LONG.test(a.replace(/[0-9a-f]{40}$/, ''))) return a;
  if (!numbers.has(a)) numbers.set(a, numbers.size + 1);
  return `https://address.invalid/${numbers.get(a)}`;
});
// Only what looks like a version, or like a package's name, is shown or asked about. A long run of letters and digits is in neither, and may be a key.
const LONG = /[A-Za-z0-9_]{30,}/;
const isVersion = (v) => /^v?\d[\w.+!~-]{0,99}$/.test(v) && !/[A-Za-z0-9_]{20,}/.test(v);
const isName = (n) => (/^@?[\w.~-]+(?:\/[\w.~!+-]+)*$/.test(n) || /^https:\/\/github\.com\/[\w.-]+\/[\w.-]+$/.test(n)) && !LONG.test(n);
const sayVersion = (v) => (isVersion(v) ? v : !v ? '(no exact version)' : /[/:@]/.test(v) ? '(a version that is an address)' : '(a version that is no number)');
const sayName = (n) => (isName(n) ? n : '(a package without a plain name)');
const sayable = (p) => ({ ...p, name: sayName(p.name), version: sayVersion(p.version) });

// --- the lock files

// Every package of a commit's lock files, and every known hole of them.
export function readLocks({ root, commit, program }) {
  const tree = treeOf(root, commit, { links: true });
  const locks = [...tree.keys()].filter(isLock);
  const packages = new Map();
  const holes = [];
  if (locks.length === 0) return { packages, holes };
  return withTemp((dir) => {
    for (const p of locks) {
      mkdirSync(dirname(join(dir, p)), { recursive: true });
      writeFileSync(join(dir, p), withoutAddresses(blob(root, tree.get(p)).toString('utf8')));
    }
    const r = run(program, ['scan', 'source', '--recursive', '--no-ignore', '--no-call-analysis=all', '--all-packages', '--format=json', dir], { cwd: dir });
    // 0: nothing found; 1: holes found; 128: no package in any file
    if (r.code !== 0 && r.code !== 1 && r.code !== 128) throw failed('OSV-Scanner could not read the lock files', r);
    if (r.code === 128) return { packages, holes };
    for (const { source, packages: list } of jsonOf(r.stdout.toString('utf8'), 'OSV-Scanner').results ?? []) {
      const file = source.path.startsWith(`${dir}/`) ? source.path.slice(dir.length + 1) : source.path;
      for (const p of list) {
        const { ecosystem, name, version } = p.package;
        packages.set(`${ecosystem}\0${name}\0${version}`, { ecosystem, name, version, file });
        for (const g of p.groups ?? []) {
          const fixed = new Set((p.vulnerabilities ?? []).filter((v) => g.ids.includes(v.id)).flatMap((v) => v.affected ?? []).filter((a) => a.package?.name === name).flatMap((a) => a.ranges ?? []).flatMap((x) => x.events ?? []).map((e) => e.fixed).filter((x) => typeof x === 'string' && !/^[0-9a-f]{40}$/.test(x)));
          holes.push({ ecosystem, name, version, file, ids: [...new Set([...g.ids, ...(g.aliases ?? [])])], severity: g.max_severity || null, fixed: [...fixed] });
        }
      }
    }
    return { packages, holes };
  });
}

// One hole has several names (GO-…, GHSA-…, CVE-…), and a database may learn another one later: two are the same when they share one.
export const sameHole = (a, b) => a.name === b.name && a.ids.some((id) => b.ids.includes(id));

const nameOf = (h) => h.ids.find((id) => id.startsWith('GO-')) ?? h.ids.find((id) => id.startsWith('GHSA-')) ?? h.ids[0];
export const sayHole = (h) => `${sayName(h.name)} ${sayVersion(h.version)}: ${nameOf(h)}${h.severity ? `, severity ${h.severity} of 10` : ''}${h.fixed?.length ? `, fixed in ${h.fixed.join(' and ')}` : ', no fixed version yet'}`;

// --- Go: which holes our code calls

const importsOf = (text) => new Set([...text.matchAll(/^\s*(?:import\s+)?(?:[\w.]+\s+)?"([^"\s]+)"\s*(?:\/\/.*)?$/gm)].map((m) => m[1]).filter((p) => p.split('/')[0].includes('.')));

// Whether a go.mod takes the very version that has the hole: a `require` of it, and no `replace` or `exclude` of that module, which could make it another one. Then main has the hole already, and a pull request that calls it brings in the call alone: the version is moved by a change of its own.
const names = (mod, h) => {
  // each line with the word of its block in front: `require example.com/mod v1.0.0`
  let block = null;
  const lines = [];
  for (const l of mod.split('\n').map((x) => x.replace(/\/\/.*/, '').trim())) {
    if (block === null && /^\w+\s*\($/.test(l)) block = /^\w+/.exec(l)[0];
    else if (l === ')') block = null;
    else if (l !== '') lines.push((block ? `${block} ${l}` : l).replaceAll('"', '').replace(/\s+/g, ' '));
  }
  if (h.name !== 'stdlib') return lines.includes(`require ${h.name} ${h.version}`) && !lines.some((l) => /^(replace|exclude) /.test(l) && l.split(' ').includes(h.name));
  // the toolchain line says which Go builds it, and without one the go line does
  const go = lines.find((l) => l.startsWith('toolchain '))?.replace('toolchain go', '') ?? lines.find((l) => l.startsWith('go '))?.slice(3);
  return go?.trim() === String(h.version).replace(/^v/, '');
};

// Whether a pull request can bring in a call of a hole: it changes go.mod or go.sum, or a Go file of ours that is no test imports a package of somebody else that it did not import before.
export function goMatters({ root, base, head }) {
  const before = treeOf(root, base, { links: true });
  const after = treeOf(root, head, { links: true });
  if (!after.has('go.mod')) return false;
  if (['go.mod', 'go.sum'].some((p) => before.get(p) !== after.get(p))) return true;
  const own = /^module\s+(\S+)/m.exec(blob(root, after.get('go.mod')).toString('utf8'))?.[1] ?? '';
  for (const [p, id] of after) {
    if (!p.endsWith('.go') || p.endsWith('_test.go') || before.get(p) === id) continue;
    const old = before.has(p) ? importsOf(blob(root, before.get(p)).toString('utf8')) : new Set();
    for (const i of importsOf(blob(root, id).toString('utf8'))) if (!old.has(i) && i !== own && !i.startsWith(`${own}/`)) return true;
  }
  return false;
}

// The known holes that our Go code calls at a commit.
export function calledHoles({ root, commit, program }) {
  return withTemp((dir) => {
    const src = join(dir, 'src');
    mkdirSync(src);
    writeCommit(root, commit, src);
    // the memory limit is for the small machines of the fast lane, which have less than 2 GB: without it govulncheck takes all of that
    const r = run(program, ['-format=json', './...'], { cwd: src, env: { GOFLAGS: '-mod=readonly -buildvcs=false', GOWORK: 'off', GOGC: '50', GOMEMLIMIT: '1100MiB' } });
    if (r.code !== 0) throw failed('govulncheck could not read our Go code', r);
    const called = new Map();
    const aliases = new Map();
    for (const m of objects(r.stdout.toString('utf8'))) {
      if (m.osv) aliases.set(m.osv.id, m.osv.aliases ?? []);
      const at = m.finding?.trace?.[0];
      if (at?.function) called.set(`${m.finding.osv}\0${at.module}`, { ecosystem: 'Go', name: at.module, version: at.version, file: 'go.mod', ids: [m.finding.osv], severity: null, fixed: m.finding.fixed_version ? [m.finding.fixed_version] : [] });
    }
    for (const h of called.values()) h.ids = [...new Set([...h.ids, ...(aliases.get(h.ids[0]) ?? [])])];
    return [...called.values()];
  });
}

// govulncheck writes one JSON object after the other, and the last brace of each stands alone in the first column.
const objects = (text) => text.split(/^\}$/m).filter((t) => t.trim() !== '').map((t) => jsonOf(`${t}}`, 'govulncheck'));

// --- what is said of a new package

const SYSTEMS = { npm: 'npm', PyPI: 'pypi', Go: 'go', 'crates.io': 'cargo' };
const DAY = 86_400_000;
// null when deps.dev does not know it, or does not answer. Nothing but a plain name and a plain version is asked about.
async function ask(path) {
  try {
    const r = await fetch(`https://api.deps.dev/v3/${path}`, { signal: AbortSignal.timeout(10_000) });
    return r.ok ? await r.json() : null;
  } catch {
    return null;
  }
}
async function about(p, now) {
  const system = isName(p.name) && isVersion(p.version) ? SYSTEMS[p.ecosystem] : undefined;
  const version = system === 'go' && !p.version.startsWith('v') ? `v${p.version}` : p.version;
  const v = system ? await ask(`systems/${system}/packages/${encodeURIComponent(p.name)}/versions/${encodeURIComponent(version)}`) : null;
  const project = v?.relatedProjects?.find((x) => x.relationType === 'SOURCE_REPO')?.projectKey?.id;
  const card = project ? (await ask(`projects/${encodeURIComponent(project)}`))?.scorecard?.overallScore : undefined;
  const published = Date.parse(v?.publishedAt ?? '');
  return { ...p, mark: typeof card === 'number' ? card : null, days: Number.isNaN(published) ? null : (now - published) / DAY };
}
export async function aboutAll(list, now) {
  const out = new Array(list.length);
  let next = 0;
  await Promise.all(Array.from({ length: 12 }, async () => {
    for (let i = next++; i < list.length; i = next++) out[i] = await about(list[i], now);
  }));
  return out;
}

const MOST = 150;

// What a pull request brings in: the new holes, the versions that are less than a day old, and the packages no lock file had before. What a program or a service could not say is in `unread`: the daily read of main
// sees it, and no pull request waits for somebody else's service. What this change itself keeps from being read is a finding, for the reviewer.
export async function scanPackages({ root, base, head, osv, vulncheck, look = aboutAll, now = Date.now() }) {
  const before = treeOf(root, base, { links: true });
  const after = treeOf(root, head, { links: true });
  const found = [];
  const unread = [];
  const broken = [];
  const attempt = async (what, fn) => {
    try {
      await fn();
    } catch (e) {
      // an error of our own is no pass: only somebody else's service hinders nobody
      (e instanceof ScanError ? unread : broken).push(`${what}: ${reasonOf(e)}`);
    }
  };
  let called = [];
  // The check reads the module in the root. With a go.work our builds may take other code than that, and with no go.mod in the root it reads nothing.
  if (before.has('go.mod') || after.has('go.mod')) {
    for (const [file, id] of after) if (/(^|\/)go\.work$/.test(file) && before.get(file) !== id) found.push({ check: 'holes', rule: 'unread-go', file });
    if (!after.has('go.mod')) found.push({ check: 'holes', rule: 'unread-go', file: 'go.mod' });
  }
  if (goMatters({ root, base, head })) {
    await attempt('which known holes our Go code calls', async () => {
      const program = await vulncheck();
      const at = (commit) => calledHoles({ root, commit, program });
      const main = () => (before.has('go.mod') ? at(base) : []);
      let holes;
      let old;
      try {
        holes = at(head);
      } catch (e) {
        if (e.killed || !before.has('go.mod')) throw e;
        // Whose doing is it? When main's code can't be read either, it is the service or the machine, and that error goes on. When main's can be read, and this branch's can't a second time, it is this change.
        old = main();
        try {
          holes = at(head);
        } catch (again) {
          if (again.killed) throw again;
          found.push({ check: 'holes', rule: 'unread-go', file: 'go.mod', note: again.message });
          return;
        }
      }
      old ??= holes.length > 0 ? main() : [];
      called = holes.filter((h) => !old.some((o) => sameHole(o, h)));
      const had = before.has('go.mod') ? blob(root, before.get('go.mod')).toString('utf8') : '';
      for (const h of called) found.push({ check: 'holes', rule: names(had, h) ? 'new-call' : 'called-hole', file: h.file, note: sayHole(h) });
    });
  }
  let news = [];
  let left = 0;
  if ([...new Set([...before.keys(), ...after.keys()])].some((p) => isLock(p) && before.get(p) !== after.get(p))) {
    await attempt('the lock files', async () => {
      const program = await osv();
      const then = readLocks({ root, commit: base, program });
      const here = readLocks({ root, commit: head, program });
      const said = [...then.holes, ...called];
      for (const h of here.holes) {
        if (said.some((o) => sameHole(o, h))) continue;
        said.push(h);
        found.push({ check: 'holes', rule: 'new-hole', file: h.file, note: sayHole(h) });
      }
      const nameOfPackage = (p) => `${p.ecosystem}\0${p.name}`;
      const names = new Set([...then.packages.values()].map(nameOfPackage));
      const fresh = [...here.packages].filter(([k]) => !then.packages.has(k)).map(([, p]) => ({ ...p, isNew: !names.has(nameOfPackage(p)) }));
      fresh.sort((a, b) => Number(b.isNew) - Number(a.isNew) || (a.name < b.name ? -1 : 1));
      left = Math.max(0, fresh.length - MOST);
      const looked = await look(fresh.slice(0, MOST), now);
      for (const p of looked) if (p.days !== null && p.days < 1) found.push({ check: 'packages', rule: 'young-version', file: p.file, note: `${sayName(p.name)} ${sayVersion(p.version)}` });
      // a version of today may be one that deps.dev does not know yet
      const ageless = looked.filter((p) => p.days === null && SYSTEMS[p.ecosystem] && p.name !== 'stdlib').map((p) => `${sayName(p.name)} ${sayVersion(p.version)}`);
      if (ageless.length > 0) unread.push(`the age of ${ageless.length} new version${ageless.length === 1 ? '' : 's'}, which deps.dev did not give: ${ageless.slice(0, 5).join(', ')}${ageless.length > 5 ? ' and others' : ''}`);
      news = [...new Map(looked.filter((p) => p.isNew).map((p) => [nameOfPackage(p), p])).values()].map(sayable);
    });
  }
  return { found, news, left, unread, broken };
}
