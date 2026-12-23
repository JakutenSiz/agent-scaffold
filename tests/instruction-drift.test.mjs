import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { expiredExperiments, findDrift, singleLevelClaims } from '../core/scripts/instruction-drift.mjs';
import { planChecks } from '../core/scripts/pre-commit-check.mjs';
import { DEFAULTS } from '../core/scripts/lib/config.mjs';

const CORE = fileURLToPath(new URL('../core', import.meta.url));
const SCRIPT = path.join(CORE, 'scripts', 'instruction-drift.mjs');
const today = new Date(2026, 5, 15);

function project(t, config, files) {
  const root = mkdtempSync(path.join(os.tmpdir(), 'drift-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const all = config ? { 'agent-scaffold.config.json': JSON.stringify(config), ...files } : files;
  for (const [rel, body] of Object.entries(all)) {
    mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    writeFileSync(path.join(root, rel), body);
  }
  return root;
}
const run = (cwd, args = ['--check']) => spawnSync(process.execPath, [SCRIPT, ...args], { cwd, encoding: 'utf8' });

test('expired EXPERIMENTAL label: past end date is drift, the end day is still valid', () => {
  const n = (s) => expiredExperiments(s, today).length;
  for (const sep of [' - ', '–', '..']) assert.equal(n(`EXPERIMENTAL (2026-05-01${sep}2026-06-14)`), 1, sep);
  assert.equal(n('EXPERIMENTAL (2026-05-01 - 2026-06-15)'), 0);
  assert.equal(n('EXPERIMENTAL (2026-06-01 - 2027-01-05)'), 0);
  assert.equal(n('EXPERIMENTAL (2026-01-01) trial mode'), 0);
  assert.equal(expiredExperiments('a\n\n### EXPERIMENTAL (2026-01-01 - 2026-02-01)', today)[0].line, 3);
});

test('single-level claims: only in an agent context, history and opt-in wording exempt', () => {
  const n = (s) => singleLevelClaims(s).length;
  assert.equal(n('Never spawn an agent (single-level tree).'), 1);
  assert.equal(n('## Agents\nThe tree is single level.'), 1);
  assert.equal(n('The agent tree is single-\nlevel.'), 1);
  assert.equal(n('The agent tree is single-level by default.'), 0);
  assert.equal(n('The agent tree is single-level\nby default.'), 0);
  assert.equal(n('Agent tree: single-level unless the manager tier is on.'), 0);
  assert.equal(n('delegation.managerTier false means a single-level agent tree.'), 0);
  assert.equal(n('The agent tree used to be single-level.'), 0);
  assert.equal(n('Keep the menu single-level.'), 0);
});

test('--check lists file:line for every scanned location and exits 1', (t) => {
  const bad = 'EXPERIMENTAL (2000-01-01 - 2000-02-01)\n';
  const files = ['CLAUDE.md', 'AGENTS.md', 'GEMINI.md', 'docs/agent-working-rules.md', '.claude/agents/a.md', '.claude/skills/x/SKILL.md'];
  const root = project(t, {}, { ...Object.fromEntries(files.map((f) => [f, bad])), 'docs/other.md': bad });
  const r = run(root);
  assert.equal(r.status, 1);
  for (const f of files) assert.ok(r.stderr.includes(`${f}:1 EXPERIMENTAL`), f);
  assert.ok(!r.stderr.includes('docs/other.md'));
});

test('no instruction files, or nothing stale: exit 0', (t) => {
  assert.equal(run(project(t, {}, {})).status, 0);
  assert.equal(run(project(t, {}, { 'CLAUDE.md': 'EXPERIMENTAL (2000-01-01 - 2999-01-01)\n' })).status, 0);
});

test('single-level rule runs only with delegation.managerTier true', (t) => {
  const files = { 'CLAUDE.md': 'The agent tree is single-level.\n' };
  assert.equal(run(project(t, {}, files)).status, 0);
  const on = run(project(t, { delegation: { managerTier: true } }, files));
  assert.equal(on.status, 1);
  assert.match(on.stderr, /CLAUDE\.md:1 The agent tree is single-level\./);
});

test('mode: warn prints and passes, off is silent, the minimal profile warns', (t) => {
  const files = { 'CLAUDE.md': 'EXPERIMENTAL (2000-01-01 - 2000-02-01)\n' };
  for (const config of [{ instructionDrift: { mode: 'warn' } }, { profile: 'minimal' }]) {
    const r = run(project(t, config, files));
    assert.equal(r.status, 0);
    assert.match(r.stderr, /CLAUDE\.md:1/);
  }
  const off = run(project(t, { instructionDrift: { mode: 'off' } }, files));
  assert.equal(off.status, 0);
  assert.equal(off.stderr, '');
});

test('without --check: usage, exit 1', (t) => {
  const r = run(project(t, {}, {}), []);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /usage/);
});

test('pre-commit plans the check only when an instruction file is staged', () => {
  const plan = (staged, config = DEFAULTS) => planChecks(CORE, config, staged).find((c) => c.id === 'instruction-drift');
  const hits = ['CLAUDE.md', 'AGENTS.md', 'GEMINI.md', 'docs/agent-working-rules.md', '.claude/agents/a.md', '.claude/skills/x/SKILL.md'];
  for (const f of hits) assert.deepEqual(plan([f])?.files, [f], f);
  for (const f of ['README.md', 'src/CLAUDE.md', '.claude/hooks/x.mjs']) assert.equal(plan([f]), undefined, f);
  assert.equal(plan(['CLAUDE.md']).escapeEnv, 'INSTRUCTION_DRIFT');
  assert.equal(plan(['CLAUDE.md'], { ...DEFAULTS, instructionDrift: { mode: 'off' } }), undefined);
});

test('pre-commit also plans the check when the config is staged (managerTier may have changed)', () => {
  assert.ok(planChecks(CORE, DEFAULTS, ['agent-scaffold.config.json']).some((c) => c.id === 'instruction-drift'));
});

test('the packaged instruction files are clean with the manager tier on', () => {
  assert.deepEqual(findDrift(CORE, { ...DEFAULTS, delegation: { ...DEFAULTS.delegation, managerTier: true } }), []);
  for (const f of ['CLAUDE.md.tmpl', 'AGENTS.md.tmpl', 'GEMINI.md.tmpl']) {
    const text = readFileSync(path.join(CORE, 'templates', f), 'utf8');
    assert.deepEqual([...singleLevelClaims(text), ...expiredExperiments(text)], [], f);
  }
});
