// Tests for core/scripts/repomap-split.mjs: a temp project is built and the script runs as a real process.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SCRIPT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'core', 'scripts', 'repomap-split.mjs');

function setup(index, areas = {}, config = '{}') {
  const dir = mkdtempSync(path.join(tmpdir(), 'repomap-split-'));
  writeFileSync(path.join(dir, 'agent-scaffold.config.json'), config);
  mkdirSync(path.join(dir, 'memory-bank', 'repoMap'), { recursive: true });
  writeFileSync(path.join(dir, 'memory-bank', 'repoMap.md'), index);
  for (const [name, text] of Object.entries(areas)) writeFileSync(path.join(dir, 'memory-bank', 'repoMap', `${name}.md`), text);
  return dir;
}
const run = (dir, ...a) => spawnSync(process.execPath, [SCRIPT, dir, ...a], { encoding: 'utf8' });
const read = (dir, ...p) => readFileSync(path.join(dir, 'memory-bank', ...p), 'utf8');
const rm = (dir) => rmSync(dir, { recursive: true, force: true });
const marker = (name) => `- [\`repoMap/${name}.md\`](repoMap/${name}.md)`;
const count = (text, part) => text.split('\n').filter((l) => l.startsWith(part)).length;

test('dry run writes nothing and prints lines + bytes per area and the index\'s new size', () => {
  const text = ['# Map', '<!-- area: web | Web area -->', 'line one', 'line two', '<!-- /area -->', 'end', ''].join('\n');
  const dir = setup(text);
  try {
    const r = run(dir);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /web: \+2 lines, \d+ bytes \(new file\)/);
    assert.match(r.stdout, /repoMap\.md: \d+ -> \d+ bytes/);
    assert.equal(read(dir, 'repoMap.md'), text);
    assert.equal(existsSync(path.join(dir, 'memory-bank', 'repoMap', 'web.md')), false);
  } finally { rm(dir); }
});

test('--write: the block moves to the area file, one index line stays', () => {
  const dir = setup(['# Map', '', '<!-- area: api-routes | Route list -->', '- a.ts', '- b.ts', '<!-- /area -->', 'end', ''].join('\n'));
  try {
    assert.equal(run(dir, '--write').status, 0);
    assert.equal(read(dir, 'repoMap.md'), ['# Map', '', `${marker('api-routes')} - Route list`, 'end', ''].join('\n'));
    assert.equal(read(dir, 'repoMap', 'api-routes.md'), '# repoMap - api-routes\n\nRoute list\n\n- a.ts\n- b.ts\n');
  } finally { rm(dir); }
});

test('a block in the middle of a table: the upper header + separator is written once to the area', () => {
  const dir = setup(['## Table', '', '| File | Role |', '|---|---|', '| a.ts | first |', '<!-- area: second | Second half -->', '| b.ts | second |', '| c.ts | third |', '<!-- /area -->', ''].join('\n'));
  try {
    assert.equal(run(dir, '--write').status, 0);
    const area = read(dir, 'repoMap', 'second.md');
    assert.equal(area, '# repoMap - second\n\nSecond half\n\n| File | Role |\n|---|---|\n| b.ts | second |\n| c.ts | third |\n');
    assert.match(read(dir, 'repoMap.md'), /\| a\.ts \| first \|\n- \[`repoMap\/second\.md`\]/);
  } finally { rm(dir); }
});

test('a block carrying its own table header does not get the header twice', () => {
  const dir = setup(['<!-- area: t | Table -->', '| X | Y |', '|---|---|', '| 1 | 2 |', '<!-- /area -->', ''].join('\n'));
  try {
    assert.equal(run(dir, '--write').status, 0);
    assert.equal((read(dir, 'repoMap', 't.md').match(/\|---\|---\|/g) || []).length, 1);
  } finally { rm(dir); }
});

test('an existing area file is appended to at the END; the table header is not repeated', () => {
  const dir = setup(
    ['| File | Role |', '|---|---|', '| a.ts | one |', '<!-- area: existing | Existing area -->', '| b.ts | two |', '<!-- /area -->', ''].join('\n'),
    { existing: '# repoMap - existing\n\nExisting area\n\n| File | Role |\n|---|---|\n| z.ts | old |\n' },
  );
  try {
    const r = run(dir, '--write');
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /existing: \+1 lines, \d+ bytes \(appended\)/);
    assert.equal(read(dir, 'repoMap', 'existing.md'), '# repoMap - existing\n\nExisting area\n\n| File | Role |\n|---|---|\n| z.ts | old |\n| b.ts | two |\n');
  } finally { rm(dir); }
});

test('idempotent: with no markers left a second run changes nothing', () => {
  const dir = setup(['# H', '<!-- area: one | One -->', 'x', '<!-- /area -->', ''].join('\n'));
  try {
    assert.equal(run(dir, '--write').status, 0);
    const index = read(dir, 'repoMap.md');
    const area = read(dir, 'repoMap', 'one.md');
    const r = run(dir, '--write');
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /no marked blocks/);
    assert.equal(read(dir, 'repoMap.md'), index);
    assert.equal(read(dir, 'repoMap', 'one.md'), area);
  } finally { rm(dir); }
});

test('unclosed marker: error, nothing is written', () => {
  const text = ['<!-- area: a | A -->', 'x', '<!-- /area -->', '<!-- area: b | B -->', 'y', ''].join('\n');
  const dir = setup(text);
  try {
    const r = run(dir, '--write');
    assert.equal(r.status, 1);
    assert.match(r.stderr, /unclosed marker/);
    assert.equal(read(dir, 'repoMap.md'), text);
    assert.equal(existsSync(path.join(dir, 'memory-bank', 'repoMap', 'a.md')), false);
  } finally { rm(dir); }
});

test('nested marker, invalid name and missing summary are errors; no argument is a usage error', () => {
  const nested = setup(['<!-- area: a | A -->', '<!-- area: b | B -->', '<!-- /area -->', '<!-- /area -->', ''].join('\n'));
  const bad = setup(['<!-- area: Bad_Name | A -->', 'x', '<!-- /area -->', ''].join('\n'));
  const nosum = setup(['<!-- area: ok -->', 'x', '<!-- /area -->', ''].join('\n'));
  try {
    assert.match(run(nested, '--write').stderr, /nested marker/);
    assert.match(run(bad, '--write').stderr, /invalid area name/);
    assert.match(run(nosum, '--write').stderr, /no summary/);
    assert.equal(spawnSync(process.execPath, [SCRIPT], { encoding: 'utf8' }).status, 2);
  } finally { rm(nested); rm(bad); rm(nosum); }
});

test('two blocks of the same area: exactly one index marker; the second block leaves no trace', () => {
  const dir = setup(['# H', '<!-- area: web | Web -->', 'a', '<!-- /area -->', 'between', '<!-- area: web | Web -->', 'b', '<!-- /area -->', 'end', ''].join('\n'));
  try {
    assert.equal(run(dir, '--write').status, 0);
    assert.equal(read(dir, 'repoMap.md'), ['# H', `${marker('web')} - Web`, 'between', 'end', ''].join('\n'));
    assert.equal(read(dir, 'repoMap', 'web.md'), '# repoMap - web\n\nWeb\n\na\nb\n');
  } finally { rm(dir); }
});

test('a table moved entirely leaves no orphaned header + separator; the marker takes their place', () => {
  const dir = setup(['## T', '', '| File | Role |', '|---|---|', '<!-- area: x | X -->', '| a.ts | one |', '| b.ts | two |', '<!-- /area -->', '', 'end', ''].join('\n'));
  try {
    assert.equal(run(dir, '--write').status, 0);
    const d = read(dir, 'repoMap.md');
    assert.doesNotMatch(d, /\|---\|/);
    assert.equal(d, ['## T', '', `${marker('x')} - X`, '', 'end', ''].join('\n'));
    assert.equal((read(dir, 'repoMap', 'x.md').match(/\|---\|---\|/g) || []).length, 1);
  } finally { rm(dir); }
});

test('only the middle of a table moved, or another table row stays above: the header stays in place', () => {
  const mid = setup(['| File | Role |', '|---|---|', '| a.ts | one |', '<!-- area: mid | Mid -->', '| b.ts | two |', '<!-- /area -->', '| c.ts | three |', ''].join('\n'));
  const tail = setup(['| File | Role |', '|---|---|', '| a.ts | one |', '<!-- area: tail | Tail -->', '| b.ts | two |', '<!-- /area -->', 'text', ''].join('\n'));
  try {
    assert.equal(run(mid, '--write').status, 0);
    assert.equal(read(mid, 'repoMap.md'), ['| File | Role |', '|---|---|', '| a.ts | one |', `${marker('mid')} - Mid`, '| c.ts | three |', ''].join('\n'));
    assert.equal(run(tail, '--write').status, 0);
    assert.match(read(tail, 'repoMap.md'), /\| File \| Role \|\n\|---\|---\|\n\| a\.ts \| one \|\n- \[`repoMap\/tail\.md`\]/);
  } finally { rm(mid); rm(tail); }
});

test('an index marker already present (earlier run): a new block does not write a second one', () => {
  const dir = setup(['# H', `${marker('web')} - Web`, '<!-- area: web | Web -->', 'new', '<!-- /area -->', 'end', ''].join('\n'), { web: '# repoMap - web\n\nWeb\n\nold\n' });
  try {
    assert.equal(run(dir, '--write').status, 0);
    const d = read(dir, 'repoMap.md');
    assert.equal(count(d, '- [`repoMap/web.md`]'), 1);
    assert.equal(read(dir, 'repoMap', 'web.md'), '# repoMap - web\n\nWeb\n\nold\nnew\n');
  } finally { rm(dir); }
});

test('blank lines are untouched: 3+ consecutive blank lines survive', () => {
  const dir = setup(['# H', '', '', '', '<!-- area: b | B -->', 'x', '<!-- /area -->', '', '', '', 'end', ''].join('\n'));
  try {
    assert.equal(run(dir, '--write').status, 0);
    assert.equal(read(dir, 'repoMap.md'), ['# H', '', '', '', `${marker('b')} - B`, '', '', '', 'end', ''].join('\n'));
  } finally { rm(dir); }
});

test('memory-bank directory name comes from config.memoryBank.dir', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'repomap-split-cfg-'));
  try {
    writeFileSync(path.join(dir, 'agent-scaffold.config.json'), JSON.stringify({ memoryBank: { dir: 'mb' } }));
    mkdirSync(path.join(dir, 'mb'));
    writeFileSync(path.join(dir, 'mb', 'repoMap.md'), ['# H', '<!-- area: a | A -->', 'x', '<!-- /area -->', ''].join('\n'));
    assert.equal(run(dir, '--write').status, 0);
    assert.equal(existsSync(path.join(dir, 'mb', 'repoMap', 'a.md')), true);
  } finally { rm(dir); }
});
