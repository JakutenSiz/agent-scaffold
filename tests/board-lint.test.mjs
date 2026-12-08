import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { boardFormat } from '../core/scripts/lib/board-format.mjs';
import { lintBoard, lintOptions, resolveMode, doneTransitions } from '../core/scripts/board-lint.mjs';
import { scrubGitEnv } from '../core/scripts/lib/worktree-check.mjs';

const fmt = boardFormat({});
const SCRIPT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../core/scripts/board-lint.mjs');

const board = (...items) => ['# Board', '', '## Open items', '', ...items.map((i) => i + '\n')].join('\n');
const open = [
  '### 0101-a 🔴 [DEV] Item a',
  '**Remaining:** build it',
  '**Last evidence:** 2026-01-01 abc1234',
].join('\n');
const rules = (text) => lintBoard(open ? board(open) : '', text, fmt).map((f) => f.rule);

test('unchanged item: no findings', () => {
  assert.deepEqual(lintBoard(board(open), board(open), fmt), []);
});

test('L1: completion line added, heading and Remaining unchanged', () => {
  const next = open + '\n**Note:** deployed and live now';
  assert.ok(rules(board(next)).includes('L1'));
});

test('L1 exemptions: side note and struck-through done mark', () => {
  assert.ok(!rules(board(open + '\n**Note:** the other repo is live (side note)')).includes('L1'));
  assert.ok(!rules(board(open + '\n**Note:** ~~step one ✅~~ closed')).includes('L1'));
});

test('L1 clears when heading and Remaining change in the same edit', () => {
  const next = [
    '### 0101-a ✅ [DEV] Item a',
    '**Remaining:** none',
    '**Last evidence:** 2026-01-02 deadbee deployed',
  ].join('\n');
  assert.ok(!rules(board(next)).includes('L1'));
});

test('L2: dated paragraph appended to an open item; edited field is fine', () => {
  assert.ok(rules(board(open + '\n**2026-01-05** extra era')).includes('L2'));
  const edited = open.replace('2026-01-01 abc1234', '2026-01-09 beadfed');
  assert.ok(!rules(board(edited)).includes('L2'));
});

test('L3: duplicate code is an error, the DUPLICATE marker is exempt', () => {
  const twin = open.replace('Item a', 'twin');
  const found = lintBoard('', board(open, twin), fmt);
  assert.ok(found.some((f) => f.rule === 'L3' && f.severity === 'error'));
  const marked = open.replace('🔴 [DEV] Item a', '🔴 ↪ DUPLICATE see 0101-a');
  assert.ok(!lintBoard('', board(open, marked), fmt).some((f) => f.rule === 'L3'));
});

test('L4: done heading with an owner tag in Remaining; open heading with empty Remaining', () => {
  const done = '### 0101-a ✅ [DEV] x\n**Remaining:** [OWNER] approve\n**Last evidence:** 2026-01-01 abc1234';
  assert.ok(lintBoard('', board(done), fmt).some((f) => f.rule === 'L4'));
  const empty = '### 0101-a 🔴 [DEV] x\n**Remaining:** none\n**Last evidence:** x';
  assert.ok(lintBoard('', board(empty), fmt).some((f) => f.rule === 'L4'));
});

test('L5: body longer than 35 lines', () => {
  const long = open + '\n' + Array.from({ length: 40 }, (_, i) => `- line ${i}`).join('\n');
  assert.ok(lintBoard('', board(long), fmt).some((f) => f.rule === 'L5'));
});

test('L6 and L7: done item without evidence, with a leftover warning mark', () => {
  const done = '### 0101-a ✅ [DEV] x\n**Remaining:** none\n**Last evidence:** soon\n**Trap:** ⚠️ do not touch';
  const r = lintBoard('', board(done), fmt).map((f) => f.rule);
  assert.ok(r.includes('L6') && r.includes('L7'));
});

test('L8: Human step without a tag, and Remaining starting with a tag without a field', () => {
  const untagged = open + '\n**Human step:** approve the thing';
  assert.ok(lintBoard('', board(untagged), fmt).some((f) => f.rule === 'L8'));
  const inRemaining = '### 0101-a 🔴 [DEV] x\n**Remaining:** [OWNER] approve\n**Last evidence:** x';
  assert.ok(lintBoard('', board(inRemaining), fmt).some((f) => f.rule === 'L8'));
});

test('resolveMode precedence: flag > env > config > warn', () => {
  const cfg = { board: { lint: { mode: 'block', escapeEnv: 'MY_LINT' } } };
  assert.equal(resolveMode(cfg, 'off', { MY_LINT: 'warn' }), 'off');
  assert.equal(resolveMode(cfg, undefined, { MY_LINT: 'warn' }), 'warn');
  assert.equal(resolveMode(cfg, undefined, {}), 'block');
  assert.equal(resolveMode({}, undefined, {}), 'warn');
});

test('CLI --files: exit 0 in warn mode, 1 in block mode, usage error 2', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'board-lint-'));
  try {
    const oldFile = path.join(dir, 'old.md');
    const newFile = path.join(dir, 'new.md');
    fs.writeFileSync(oldFile, board(open));
    fs.writeFileSync(newFile, board(open + '\n**Note:** deployed and live now'));
    const run = (...args) => spawnSync(process.execPath, [SCRIPT, '--root', dir, ...args], { encoding: 'utf8', env: scrubGitEnv({ ...process.env, BOARD_LINT: '' }) });
    const warn = run('--files', oldFile, newFile, '--mode', 'warn');
    assert.equal(warn.status, 0);
    assert.match(warn.stdout, /L1/);
    assert.equal(run('--files', oldFile, newFile, '--mode', 'block').status, 1);
    assert.equal(run().status, 2);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('CLI --staged reads HEAD and the index of a temporary repository', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'board-lint-git-'));
  try {
    const env = scrubGitEnv({ ...process.env, BOARD_LINT: '' });
    const git = (...a) => spawnSync('git', ['-c', 'user.email=t@example.com', '-c', 'user.name=t', ...a], { cwd: dir, encoding: 'utf8', env });
    fs.writeFileSync(path.join(dir, 'agent-scaffold.config.json'), JSON.stringify({ board: { lint: { mode: 'block' } } }));
    fs.writeFileSync(path.join(dir, 'task-board.md'), board(open));
    git('init', '-q');
    git('add', '-A');
    git('commit', '-q', '-m', 'init');
    fs.writeFileSync(path.join(dir, 'task-board.md'), board(open + '\n**Note:** deployed and live now'));
    git('add', 'task-board.md');
    const r = spawnSync(process.execPath, [SCRIPT, '--root', dir, '--staged'], { cwd: dir, encoding: 'utf8', env });
    assert.equal(r.status, 1);
    assert.match(r.stdout, /L1/);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

// ---- doneTransitions (pure) ----
const itemAs = (status, code = '0101-a') => [`### ${code} ${status} [DEV] Item`, '**Remaining:** x', '**Last evidence:** abc1234'].join('\n');

test('doneTransitions: open item flipped to done', () => {
  assert.deepEqual(doneTransitions(board(itemAs('🔴')), board(itemAs('✅')), fmt), ['0101-a']);
});

test('doneTransitions: a new item added directly as done', () => {
  assert.deepEqual(doneTransitions(board(itemAs('🔴')), board(itemAs('🔴'), itemAs('✅', '0102-b')), fmt), ['0102-b']);
});

test('doneTransitions: done -> done is not a transition; live does not count', () => {
  assert.deepEqual(doneTransitions(board(itemAs('✅')), board(itemAs('✅') + '\n**Note:** more'), fmt), []);
  assert.deepEqual(doneTransitions(board(itemAs('🔴')), board(itemAs('🟢')), fmt), []);
});

test('doneTransitions: a done item moved out of the board (archived) is not a transition', () => {
  assert.deepEqual(doneTransitions(board(itemAs('✅'), itemAs('🔴', '0102-b')), board(itemAs('🔴', '0102-b')), fmt), []);
});

// ---- L11 / L12 (size ratchet) ----
const long = (n) => '**Note:** ' + 'x'.repeat(n);

test('L11: an added or changed line over the byte limit is an error; an untouched old long line is exempt', () => {
  const oldLong = open + '\n' + long(5000);
  const f = lintBoard('', board(oldLong), fmt, { lineBytes: 4096 });
  assert.ok(f.some((x) => x.rule === 'L11' && x.severity === 'error' && x.code === '0101-a'));
  // ratchet: the same long line in the old text is not flagged again
  assert.ok(!lintBoard(board(oldLong), board(oldLong + '\n**Trap:** small'), fmt, { lineBytes: 4096 }).some((x) => x.rule === 'L11'));
  // a changed long line is flagged
  assert.ok(lintBoard(board(oldLong), board(open + '\n' + long(5001)), fmt, { lineBytes: 4096 }).some((x) => x.rule === 'L11'));
});

test('L11 counts bytes, not characters; longLine=off disables, warn downgrades', () => {
  const wide = open + '\n**Note:** ' + 'ü'.repeat(2100); // 2100 chars, 4200 B
  assert.ok(lintBoard('', board(wide), fmt, { lineBytes: 4096 }).some((x) => x.rule === 'L11'));
  assert.ok(!lintBoard('', board(wide), fmt, { lineBytes: 4096, longLine: 'off' }).some((x) => x.rule === 'L11'));
  assert.equal(lintBoard('', board(wide), fmt, { lineBytes: 4096, longLine: 'warn' }).find((x) => x.rule === 'L11').severity, 'warn');
});

test('L12: board over the total ceiling is flagged only when the commit grows it', () => {
  const small = board(open);
  const grown = board(open, open.replace('0101-a', '0102-b'));
  const o = { totalBytes: Buffer.byteLength(small) + 10, totalCeiling: 'warn' };
  const g = lintBoard(small, grown, fmt, o).find((x) => x.rule === 'L12');
  assert.ok(g && g.severity === 'warn');
  assert.ok(!lintBoard(grown, small, fmt, o).some((x) => x.rule === 'L12')); // shrinking passes
  assert.ok(!lintBoard(grown, grown, fmt, o).some((x) => x.rule === 'L12')); // equal passes
  assert.ok(!lintBoard(small, grown, fmt, { ...o, totalCeiling: 'off' }).some((x) => x.rule === 'L12'));
  assert.equal(lintBoard(small, grown, fmt, { ...o, totalCeiling: 'error' }).find((x) => x.rule === 'L12').severity, 'error');
});

test('L12: warn turns into error from totalCeilingErrorFrom (inclusive)', () => {
  const small = board(open);
  const grown = board(open, open.replace('0101-a', '0102-b'));
  const o = { totalBytes: Buffer.byteLength(small) + 10, totalCeiling: 'warn', totalCeilingErrorFrom: '2026-12-22' };
  const sev = (today) => lintBoard(small, grown, fmt, { ...o, today }).find((x) => x.rule === 'L12').severity;
  assert.equal(sev('2026-12-21'), 'warn');
  assert.equal(sev('2026-12-22'), 'error');
  assert.match(lintBoard(small, grown, fmt, { ...o, today: '2026-12-21' }).find((x) => x.rule === 'L12').message, /2026-12-22/);
});

test('lintOptions reads ceilings and lint keys from the config', () => {
  const o = lintOptions({ board: { maxLineChars: 100, ceilingBytes: 200, lint: { longLine: 'warn', totalCeiling: 'error', totalCeilingErrorFrom: '2027-01-01', verifyEvidenceShas: false } } }, '/r', '2026-12-01');
  assert.deepEqual([o.lineBytes, o.totalBytes, o.longLine, o.totalCeiling, o.totalCeilingErrorFrom, o.today, o.repos], [100, 200, 'warn', 'error', '2027-01-01', '2026-12-01', []]);
  const d = lintOptions({ repos: [{ path: '.' }, { path: 'sub' }] }, '/r', '2026-12-01');
  assert.deepEqual(d.repos, ['/r', path.resolve('/r', 'sub')]);
});

// ---- L6: the sha in Last evidence must exist in a configured repo ----
function shaRepo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'board-sha-'));
  const env = scrubGitEnv({ ...process.env });
  const git = (...a) => spawnSync('git', ['-c', 'user.email=t@example.com', '-c', 'user.name=t', ...a], { cwd: dir, encoding: 'utf8', env });
  git('init', '-q');
  fs.writeFileSync(path.join(dir, 'f'), 'x');
  git('add', '-A'); git('commit', '-q', '-m', 'init');
  return { dir, sha: git('rev-parse', '--short=9', 'HEAD').stdout.trim() };
}
const doneWith = (ev) => `### 0101-a ✅ [DEV] x\n**Remaining:** none\n**Last evidence:** ${ev}`;

test('L6 sha check: unknown backticked sha warns, known sha and ranges pass, unreachable repos are skipped', () => {
  const { dir, sha } = shaRepo();
  try {
    const o = { repos: [dir] };
    const l6 = (ev, old = '', opts = o) => lintBoard(old, board(doneWith(ev)), fmt, opts).filter((x) => x.rule === 'L6' && /none of the configured/.test(x.message));
    assert.equal(l6('2026-01-01 `deadbee` shipped').length, 1);
    assert.equal(l6(`2026-01-01 \`${sha}\` shipped`).length, 0);
    assert.equal(l6('2026-01-01 `abc1234..deadbee` range').length, 0);
    assert.equal(l6('2026-01-01 `20260101` date').length, 0); // digits only: not a sha
    assert.equal(l6('2026-01-01 `deadbee` shipped', '', { repos: [path.join(dir, 'missing')] }).length, 0);
    assert.equal(l6('2026-01-01 `deadbee` shipped', '', { repos: [] }).length, 0);
    // unchanged evidence on an already-done item is not re-checked
    assert.equal(l6('2026-01-01 `deadbee` shipped', board(doneWith('2026-01-01 `deadbee` shipped'))).length, 0);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
