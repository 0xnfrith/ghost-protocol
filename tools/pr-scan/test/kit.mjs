// What the tests share: a throwaway repository with a main and a branch, and made-up values. Each value is put together here when a test runs, so none of these files holds the shape of a key.
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { scan } from '../scan.mjs';

export const HOME = join(dirname(fileURLToPath(import.meta.url)), '..');

// n characters of an alphabet, the same ones in each run
export function made(alphabet, n, seed = 7) {
  let x = seed;
  let out = '';
  while (out.length < n) {
    x = (x * 1103515245 + 12345) % 2147483648;
    out += alphabet[Math.floor((x / 2147483648) * alphabet.length)];
  }
  return out;
}
export const LOWER = 'abcdefghijklmnopqrstuvwxyz0123456789';
export const MIXED = `${LOWER}ABCDEFGHIJKLMNOPQRSTUVWXYZ`;
export const HEX = '0123456789abcdef';
export const BECH = '02345679acdefghjklmnpqrstuvwxyz';
export const buzzKey = (seed) => `${'nsec'}1${made(BECH, 58, seed)}`;
export const keyBlock = (seed) => [`-----BEGIN ${'PRIVATE'} KEY-----`, made(MIXED, 64, seed), made(MIXED, 64, seed + 1), `-----END ${'PRIVATE'} KEY-----`].join('\n');
export const SHA = made(HEX, 40);

export function repo(t, files = { 'README.md': 'A repository.\n' }) {
  const root = mkdtempSync(join(tmpdir(), 'pr-scan-test-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const env = { PATH: process.env.PATH, HOME: root, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@localhost', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@localhost' };
  const git = (...args) => {
    const r = spawnSync('git', ['-C', root, ...args], { env, encoding: 'utf8' });
    if (r.status !== 0) throw new Error(`git ${args.join(' ')}: ${r.stderr}`);
    return r.stdout.trim();
  };
  const put = (all) => {
    for (const [name, text] of Object.entries(all)) {
      if (text === null) rmSync(join(root, name));
      else {
        mkdirSync(dirname(join(root, name)), { recursive: true });
        writeFileSync(join(root, name), text);
      }
    }
  };
  const commit = (all, message = 'a change') => {
    put(all);
    git('add', '-A', '-f');
    git('commit', '-q', '--allow-empty', '-m', message);
    return git('rev-parse', 'HEAD');
  };
  git('init', '-q', '-b', 'main');
  commit(files, 'the first commit');
  // what the branch is compared with is origin/main, as in a checkout
  const toMain = () => git('update-ref', 'refs/remotes/origin/main', 'HEAD');
  toMain();
  git('checkout', '-q', '-b', 'work');
  return { root, git, put, commit, toMain };
}

// The scan of a repository's branch: its exit code, its log's lines, and everything it wrote anywhere.
export async function scanned(r, { env = {}, ...rest } = {}) {
  const lines = [];
  const summary = join(r.root, '.git', 'summary.md');
  writeFileSync(summary, '');
  const code = await scan({ root: r.root, log: (l) => lines.push(l), env: { GITHUB_ACTIONS: 'true', GITHUB_STEP_SUMMARY: summary, ...env }, ...rest });
  const md = readFileSync(summary, 'utf8');
  return { code, lines, summary: md, all: `${lines.join('\n')}\n${md}`, blocks: lines.filter((l) => l.startsWith('BLOCKS ')), reports: lines.filter((l) => l.startsWith('REPORT ')) };
}

// A stand-in for a scanner.
export function program(r, name, code) {
  const path = join(r.root, '.git', name);
  writeFileSync(path, `#!${process.execPath}\n${code}`);
  chmodSync(path, 0o755);
  return path;
}

// The program itself, as the job and a builder start it.
export function cli(root, args, env = {}) {
  const { GITHUB_ACTIONS, GITHUB_STEP_SUMMARY, GITHUB_TOKEN, ...own } = process.env;
  const r = spawnSync(process.execPath, [join(HOME, 'scan.mjs'), ...args], { cwd: root, env: { ...own, ...env }, encoding: 'utf8' });
  return { code: r.status, out: r.stdout, err: r.stderr };
}
