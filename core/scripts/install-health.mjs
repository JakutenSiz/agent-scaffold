#!/usr/bin/env node
// Install health line for the SessionStart note. REPORT ONLY: it fixes and changes nothing.
// Checks: (1) core.hooksPath is set and resolves to a directory with a pre-push hook,
// (2) the secret scanner (config.secretScan.tool) is on PATH, (3) every hook file that
// .claude/settings.json points to exists on disk. A healthy install prints nothing; any
// error or timeout prints nothing and exits 0 (a session start is never broken by this).
// `node scripts/install-health.mjs --line [--root <dir>]`; wired as a session.lines entry.
import { existsSync, readFileSync } from 'node:fs';
import { isAbsolute, join, delimiter } from 'node:path';
import { spawnSync } from 'node:child_process';
import { loadConfig } from './lib/config.mjs';
import { isMainModule } from './lib/main-module.mjs';
import { scrubGitEnv } from './lib/worktree-check.mjs';

const GIT_TIMEOUT_MS = 2000;

function gitOut(dir, args) {
  const r = spawnSync('git', ['-C', dir, ...args], { encoding: 'utf8', env: scrubGitEnv(), timeout: GIT_TIMEOUT_MS, stdio: ['ignore', 'pipe', 'ignore'] });
  return r.status === 0 ? r.stdout.trim() : '';
}

function onPath(tool, pathEnv) {
  const exts = process.platform === 'win32' ? ['', '.exe', '.cmd', '.bat'] : [''];
  return pathEnv.split(delimiter).some((d) => d && exts.some((e) => existsSync(join(d, tool + e))));
}

/** @returns {{ hooksPath: string|null, scanner: string|null, missingHooks: string[] }} null/[] = healthy */
export function checkInstall({ root, pathEnv = process.env.PATH || '', config } = {}) {
  const cfg = config || loadConfig(root).config;
  const out = { hooksPath: null, scanner: null, missingHooks: [] };

  if (existsSync(join(root, '.git'))) {
    const v = gitOut(root, ['config', '--get', 'core.hooksPath']);
    if (!v) out.hooksPath = 'core.hooksPath is empty: the git hooks do not run';
    else if (!existsSync(join(isAbsolute(v) ? v : join(root, v), 'pre-push'))) out.hooksPath = `core.hooksPath "${v}" has no pre-push hook`;
  }

  const tool = cfg.secretScan?.tool;
  if (tool && !onPath(tool, pathEnv)) out.scanner = tool;

  try {
    const text = readFileSync(join(root, '.claude', 'settings.json'), 'utf8');
    const seen = new Set([...text.matchAll(/\.claude\/hooks\/([A-Za-z0-9_.-]+\.(?:mjs|cjs|js|sh))/g)].map((m) => m[1]));
    for (const name of seen) if (!existsSync(join(root, '.claude', 'hooks', name))) out.missingHooks.push(name);
  } catch {}
  return out;
}

export function healthLine(r) {
  const parts = [];
  const fixes = [];
  if (r.hooksPath) { parts.push(r.hooksPath); fixes.push('git config core.hooksPath .githooks'); }
  if (r.scanner) parts.push(`${r.scanner} is not installed (pushes are refused while secretScan.failClosed is on)`);
  if (r.missingHooks.length) { parts.push(`hook file(s) missing: ${r.missingHooks.join(', ')}`); fixes.push('agent-scaffold upgrade (or doctor)'); }
  if (!parts.length) return '';
  return `install health: ${parts.join(' · ')}${fixes.length ? ` -> ${fixes.join(' ; ')}` : ''}`;
}

if (isMainModule(import.meta.url)) {
  try {
    const argv = process.argv.slice(2);
    const i = argv.indexOf('--root');
    const start = i >= 0 ? argv[i + 1] : process.cwd();
    const { root, found } = loadConfig(start);
    if (found) {
      const line = healthLine(checkInstall({ root }));
      if (line) process.stdout.write(`${line}\n`);
    }
  } catch {}
  process.exit(0);
}
