// The scanners: each one program of one exact version, from its maker's own release, checked against the checksum published there. No version is ever "the latest".
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { failed, run, ScanError, withTemp } from './run.mjs';

const sha256 = (data) => createHash('sha256').update(data).digest('hex');
// a pin is written as `sha256:<the checksum>`, so that nobody takes it for a key
const pinned = (data) => `sha256:${sha256(data)}`;
const cacheDir = () => process.env.PR_SCAN_CACHE || join(process.env.XDG_CACHE_HOME || join(homedir(), '.cache'), 'pr-scan');

async function download(url) {
  let last = 'no answer';
  for (let i = 0; i < 3; i++) {
    if (i > 0) await new Promise((r) => setTimeout(r, 2000 * i));
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(60_000) });
      if (res.ok) return Buffer.from(await res.arrayBuffer());
      last = `HTTP ${res.status}`;
    } catch (e) {
      last = e.name;
    }
  }
  throw Object.assign(new ScanError(`could not fetch ${url} (${last})`), { killed: true });
}

export async function tool(home, name) {
  const pin = JSON.parse(readFileSync(join(home, 'tools.json'), 'utf8'))[name];
  if (process.platform !== 'linux' || process.arch !== 'x64') throw new ScanError(`${name} is pinned for Linux on x64 alone, and this machine is ${process.platform} on ${process.arch}`);
  // PR_SCAN_TOOLS is the folder that the job filled with bringTools. A program that is kept, there or on this machine, is checked against the pin each time it is used; one that is not there, or is another one, is
  // fetched from its maker.
  const place = `${name}-${pin.version}`;
  for (const kept of [process.env.PR_SCAN_TOOLS, cacheDir()].filter(Boolean)) {
    const program = join(kept, place, name);
    if (existsSync(program) && pinned(readFileSync(program)) === pin.programSha256) return program;
  }
  const dir = join(cacheDir(), place);
  const program = join(dir, name);
  const file = await download(pin.url);
  if (pinned(file) !== pin.sha256) throw new ScanError(`${name} ${pin.version} is not the file its maker published: the checksum differs`);
  mkdirSync(dir, { recursive: true });
  const work = mkdtempSync(join(dir, 'new-'));
  try {
    writeFileSync(join(work, 'download'), file);
    if (pin.member === null) renameSync(join(work, 'download'), join(work, name));
    else if (run('tar', ['-xzf', join(work, 'download'), '-C', work, pin.member]).code !== 0) throw new ScanError(`${name} ${pin.version} could not be unpacked`);
    if (pinned(readFileSync(join(work, name))) !== pin.programSha256) throw new ScanError(`the program in ${name} ${pin.version} is not the one the pin names`);
    chmodSync(join(work, name), 0o755);
    renameSync(join(work, name), program);
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
  return program;
}

// The two scanners that every pull request needs are kept as an artifact at GitHub, so that no run waits for their makers' pages or fails by them. Whoever wrote it does not matter: nothing of it is unpacked, one named file is
// read out of it for each scanner, and only the program that the pin names is taken.
const KEPT = ['gitleaks', 'zizmor'];
// More than either program has, and more than the two have packed.
const MOST_BYTES = 1 << 27;
const pinsOf = (home) => JSON.parse(readFileSync(join(home, 'tools.json'), 'utf8'));
export const artifactOf = (home) => `pr-scan-tools-${sha256(KEPT.map((n) => pinsOf(home)[n].programSha256).join()).slice(0, 12)}`;

// Puts them into the folder `to`: true when they came from an artifact, false when they had to be fetched from their makers, so that the job keeps them for the next one.
export async function bringTools(home, to, { env = process.env, ask = fetch } = {}) {
  const pins = pinsOf(home);
  const put = (name, bytes) => {
    const dir = join(to, `${name}-${pins[name].version}`);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, name), bytes, { mode: 0o755 });
  };
  const zips = env.GITHUB_TOKEN && env.GITHUB_REPOSITORY ? await artifacts(artifactOf(home), env, ask) : [];
  for await (const zip of zips) {
    let programs;
    try {
      programs = withTemp((dir) => {
        const file = join(dir, 'kept.zip');
        writeFileSync(file, zip);
        return KEPT.map((name) => {
          const r = run('unzip', ['-p', file, `${name}-${pins[name].version}/${name}`], { maxBuffer: MOST_BYTES, timeout: 60_000 });
          return r.code === 0 && pinned(r.stdout) === pins[name].programSha256 ? [name, r.stdout] : null;
        });
      });
    } catch {
      // one that is too large or never ends is passed over as one with another program is
      continue;
    }
    if (!programs.every(Boolean)) continue;
    for (const [name, bytes] of programs) put(name, bytes);
    return true;
  }
  for (const name of KEPT) put(name, readFileSync(await tool(home, name)));
  return false;
}

// The newest three artifacts of that name that a run of this repository's own branches made, not a fork's; none when GitHub does not answer.
async function* artifacts(name, env, ask) {
  const get = async (url) => {
    const r = await ask(url, { headers: { authorization: `Bearer ${env.GITHUB_TOKEN}` }, signal: AbortSignal.timeout(60_000) });
    if (!r.ok) throw new Error('no answer');
    return r;
  };
  try {
    const list = await (await get(`${env.GITHUB_API_URL ?? 'https://api.github.com'}/repos/${env.GITHUB_REPOSITORY}/actions/artifacts?per_page=20&name=${name}`)).json();
    for (const a of list.artifacts.filter((x) => !x.expired && x.name === name && x.size_in_bytes <= MOST_BYTES && x.workflow_run?.head_repository_id === x.workflow_run?.repository_id).slice(0, 3)) yield Buffer.from(await (await get(a.archive_download_url)).arrayBuffer());
  } catch {
    // their makers have them too
  }
}

// govulncheck has no release file: its maker publishes it as a Go module, so its pin is a module of its own (govulncheck/go.mod, with every checksum in go.sum), built here.
export function govulncheck(home) {
  const src = join(home, 'govulncheck');
  const go = run('go', ['env', 'GOVERSION'], { cwd: src, env: { GOWORK: 'off' } });
  if (go.code !== 0) throw new ScanError('Go is needed to see which known holes our Go code calls');
  const key = sha256(`${readFileSync(join(src, 'go.mod'))}${readFileSync(join(src, 'go.sum'))}${go.stdout}`).slice(0, 16);
  const program = join(cacheDir(), `govulncheck-${key}`, 'govulncheck');
  if (existsSync(program)) return program;
  const r = run('go', ['build', '-mod=readonly', '-o', program, 'golang.org/x/vuln/cmd/govulncheck'], { cwd: src, env: { GOFLAGS: '', GOENV: 'off', GOWORK: 'off' } });
  if (r.code !== 0) throw failed('govulncheck did not build', r);
  return program;
}
