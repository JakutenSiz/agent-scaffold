// Three-way merge support for `upgrade`: find the package version a project file was installed
// from (its sha256 is in the manifest) and merge the user's edits onto the new package version.
// The base comes from the package's own git history (engine and hybrid files are copied verbatim
// from core/), so it works only when the package is a git checkout; otherwise callers fall back to
// a plain <file>.new.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PKG_ROOT, sha256 } from './util.mjs';
import { scrubGitEnv } from '../../core/scripts/lib/worktree-check.mjs';

const git = (cwd, args, encoding = 'buffer') =>
  spawnSync('git', ['-C', cwd, ...args], { encoding, env: scrubGitEnv(), maxBuffer: 64 * 1024 * 1024 });

/**
 * Returns (rel, wantSha) => Buffer | null: the content of core/<rel> in the package history whose
 * sha256 (LF-normalised, as in the manifest) is wantSha.
 */
export function makeBaseFinder(pkgRoot = PKG_ROOT) {
  const top = git(pkgRoot, ['rev-parse', '--show-toplevel'], 'utf8');
  if (top.status !== 0) return () => null;
  // core/ may sit below the repo root (e.g. a vendored package): address paths from the repo root.
  const prefix = path.relative(top.stdout.trim(), path.join(fs.realpathSync(pkgRoot), 'core')).split(path.sep).join('/');
  const cache = new Map();
  return (rel, wantSha) => {
    const key = `${rel}\0${wantSha}`;
    if (cache.has(key)) return cache.get(key);
    let found = null;
    const spec = `${prefix}/${rel}`;
    const log = git(pkgRoot, ['log', '--format=%H', '--', spec], 'utf8');
    const seenBlobs = new Set();
    for (const commit of log.status === 0 ? log.stdout.split('\n').filter(Boolean) : []) {
      const blob = git(pkgRoot, ['rev-parse', `${commit}:${spec}`], 'utf8');
      if (blob.status !== 0 || seenBlobs.has(blob.stdout)) continue;
      seenBlobs.add(blob.stdout);
      const show = git(pkgRoot, ['cat-file', 'blob', blob.stdout.trim()]);
      if (show.status === 0 && sha256(show.stdout) === wantSha) { found = show.stdout; break; }
    }
    cache.set(key, found);
    return found;
  };
}

/**
 * git merge-file of (yours, base, package). Returns { text: Buffer, conflicts: number } or null
 * when git is unavailable. Conflicts are marked with <<<<<<< yours / >>>>>>> package.
 */
export function merge3({ ours, base, theirs }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-scaffold-merge-'));
  try {
    const files = { ours, base, theirs };
    for (const [name, buf] of Object.entries(files)) fs.writeFileSync(path.join(dir, name), buf);
    const r = spawnSync('git', ['merge-file', '-p', '-L', 'yours', '-L', 'base', '-L', 'package', 'ours', 'base', 'theirs'],
      { cwd: dir, env: scrubGitEnv(), maxBuffer: 64 * 1024 * 1024 });
    if (r.error || r.status === null || r.status < 0 || r.status > 127) return null;
    return { text: r.stdout, conflicts: r.status };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}
