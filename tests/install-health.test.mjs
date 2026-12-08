// Test: core/scripts/install-health.mjs - report-only install health line (hooksPath, scanner, hook files).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkInstall, healthLine } from '../core/scripts/install-health.mjs';
import { scrubGitEnv } from '../core/scripts/lib/worktree-check.mjs';

const SCRIPT = fileURLToPath(new URL('../core/scripts/install-health.mjs', import.meta.url));
const tmp = (p) => fs.mkdtempSync(path.join(os.tmpdir(), p));
const rm = (d) => fs.rmSync(d, { recursive: true, force: true });
const git = (dir, ...a) => spawnSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', ...a], { cwd: dir, env: scrubGitEnv(), encoding: 'utf8' });

function project({ hooksPath = '.githooks', prePush = true, hookFile = true, scanner = 'gitleaks' } = {}) {
  const dir = tmp('ih-');
  git(dir, 'init', '-q');
  fs.writeFileSync(path.join(dir, 'agent-scaffold.config.json'), JSON.stringify({ secretScan: { tool: scanner } }));
  fs.mkdirSync(path.join(dir, '.githooks'));
  if (prePush) fs.writeFileSync(path.join(dir, '.githooks', 'pre-push'), '#!/bin/sh\n');
  if (hooksPath) git(dir, 'config', 'core.hooksPath', hooksPath);
  fs.mkdirSync(path.join(dir, '.claude', 'hooks'), { recursive: true });
  fs.writeFileSync(
    path.join(dir, '.claude', 'settings.json'),
    JSON.stringify({ hooks: { SessionStart: [{ hooks: [{ type: 'command', command: 'node "$CLAUDE_PROJECT_DIR/.claude/hooks/alpha.mjs"' }] }] } }),
  );
  if (hookFile) fs.writeFileSync(path.join(dir, '.claude', 'hooks', 'alpha.mjs'), '');
  return dir;
}

test('healthy install: no line at all', () => {
  const dir = project({ scanner: process.execPath.split(path.sep).pop() });
  try {
    // the scanner "tool" is the node binary name, which is on PATH in the test run
    const r = checkInstall({ root: dir, pathEnv: path.dirname(process.execPath) });
    assert.deepEqual(r, { hooksPath: null, scanner: null, missingHooks: [] });
    assert.equal(healthLine(r), '');
  } finally {
    rm(dir);
  }
});

test('reports an empty core.hooksPath, a hooksPath without pre-push, a missing scanner and a missing hook file', () => {
  const a = project({ hooksPath: '', hookFile: false, scanner: 'no-such-scanner-xyz' });
  const b = project({ prePush: false });
  try {
    const ra = checkInstall({ root: a, pathEnv: '' });
    assert.match(ra.hooksPath, /empty/);
    assert.equal(ra.scanner, 'no-such-scanner-xyz');
    assert.deepEqual(ra.missingHooks, ['alpha.mjs']);
    const line = healthLine(ra);
    assert.match(line, /^install health: /);
    assert.match(line, /core\.hooksPath/);
    assert.match(line, /no-such-scanner-xyz/);
    assert.match(line, /alpha\.mjs/);
    assert.match(line, /git config core\.hooksPath \.githooks/);
    assert.match(checkInstall({ root: b, pathEnv: '' }).hooksPath, /pre-push/);
  } finally {
    rm(a);
    rm(b);
  }
});

test('--line CLI: prints one line for a broken install and nothing for a healthy one; always exits 0', () => {
  const bad = project({ hooksPath: '', scanner: 'no-such-scanner-xyz' });
  const good = project({ scanner: process.execPath.split(path.sep).pop() });
  try {
    const run = (dir) => spawnSync(process.execPath, [SCRIPT, '--line', '--root', dir], { encoding: 'utf8', env: { ...scrubGitEnv(), PATH: process.env.PATH } });
    const rb = run(bad);
    assert.equal(rb.status, 0);
    assert.equal(rb.stdout.trim().split('\n').length, 1);
    assert.match(rb.stdout, /install health: /);
    const rg = run(good);
    assert.equal(rg.status, 0);
    assert.equal(rg.stdout, '');
  } finally {
    rm(bad);
    rm(good);
  }
});
