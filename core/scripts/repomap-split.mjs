#!/usr/bin/env node
// Enforces: R-21
// repoMap splitter - moves MARKED blocks of <memoryBank.dir>/repoMap.md into
// <memoryBank.dir>/repoMap/<area>.md files and leaves a one-line index entry in their place.
//
//   node scripts/repomap-split.mjs <repo-dir>          # dry run: lines + bytes per area, the index's new size
//   node scripts/repomap-split.mjs <repo-dir> --write  # writes
//
// MARKER SYNTAX (inside repoMap.md, each on its own line):
//   <!-- area: <name> | <one-line summary> -->
//   ...lines to move...
//   <!-- /area -->
// <name> is [a-z0-9-]+ only. The index line left behind is:
//   - [`repoMap/<name>.md`](repoMap/<name>.md) - <summary>
// A missing area file is created with a "# repoMap - <name>" heading + the summary; an existing one gets
// the block appended at the END.
// A block in the MIDDLE of a markdown table (its first line starts with `|` and it carries no header or
// separator row of its own) gets the nearest upper `| ... |` + `|---|` pair written once to a NEW area file
// (never repeated when appending to an existing one).
// ONE index marker per area: in a run only the FIRST block of a name is replaced by the index line, later
// blocks of the same name leave without a trace; if the index already has the marker (an earlier run),
// none is written. When every row of a table is moved, the orphaned header + separator pair left in the
// index is removed too (the marker takes its place); if another table row remains above or the table
// continues below, nothing is touched.
// Idempotent: once no markers are left, a second run changes nothing. An unclosed / nested / stray closing
// marker is an error (exit 1) and NOTHING is written.
// The map consumers read the split form: scripts/repomap-check.mjs searches the index plus the areas, the
// map guardian hook searches all of them and ranks matches by specificity.
//
// Exit code: 0 = done (or nothing to do), 1 = marker error, 2 = usage error.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { loadConfig } from './lib/config.mjs';
import { isMainModule } from './lib/main-module.mjs';

const OPEN = /^\s*<!--\s*area:\s*(.*?)\s*-->\s*$/;
const CLOSE = /^\s*<!--\s*\/area\s*-->\s*$/;
const SEPARATOR = /^\s*\|[\s:|-]*-[\s:|-]*\|\s*$/;
const NAME_RE = /^[a-z0-9-]+$/;

export class MarkerError extends Error {}

/** Scan markers -> blocks [{ name, summary, start, end, body }] (start/end: marker line indexes). */
export function scanBlocks(lines) {
  const blocks = [];
  let open = null;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const o = OPEN.exec(line);
    if (o) {
      if (open) throw new MarkerError(`nested marker: line ${open.start + 1} ('${open.name}') is not closed before line ${i + 1} opens a new area`);
      const parts = o[1].split('|');
      const name = parts[0].trim();
      const summary = parts.slice(1).join('|').trim();
      if (!NAME_RE.test(name)) throw new MarkerError(`line ${i + 1}: invalid area name '${name}' (only [a-z0-9-]+)`);
      if (!summary) throw new MarkerError(`line ${i + 1}: area '${name}' has no summary (<!-- area: name | summary -->)`);
      open = { name, summary, start: i, body: [] };
      continue;
    }
    if (CLOSE.test(line)) {
      if (!open) throw new MarkerError(`line ${i + 1}: closing marker without an opening one`);
      blocks.push({ ...open, end: i });
      open = null;
      continue;
    }
    if (open) open.body.push(line);
  }
  if (open) throw new MarkerError(`unclosed marker: line ${open.start + 1} ('${open.name}')`);
  return blocks;
}

// Block in the middle of a table: the nearest upper header + separator pair from the source.
function tableHeader(block, lines) {
  if (!block.body.length || !block.body[0].trimStart().startsWith('|')) return null;
  if (block.body.some((l) => SEPARATOR.test(l))) return null; // the block carries its own header
  for (let i = block.start - 1; i >= 1; i--) {
    const l = lines[i];
    if (!l.trimStart().startsWith('|')) return null; // left the table
    if (SEPARATOR.test(l) && lines[i - 1].trimStart().startsWith('|')) return [lines[i - 1], l];
  }
  return null;
}

const indexPrefix = (name) => `- [\`repoMap/${name}.md\`](repoMap/${name}.md)`;
const byteLen = (s) => Buffer.byteLength(s, 'utf8');

/**
 * Pure planner. Input: the index text + a reader for existing area files (name -> text | null).
 * Returns { blocks, areas: Map(name -> { existed, content, added, summary }), newIndex } or
 * { blocks: [] } when there is nothing to do. Throws MarkerError on a bad marker.
 */
export function plan(source, readArea) {
  const lines = source.split('\n');
  const blocks = scanBlocks(lines);
  if (!blocks.length) return { blocks };

  const areas = new Map();
  for (const b of blocks) {
    if (!areas.has(b.name)) {
      const existing = readArea(b.name);
      areas.set(b.name, {
        existed: existing !== null,
        content: existing !== null ? existing : `# repoMap - ${b.name}\n\n${b.summary}\n\n`,
        added: 0,
        summary: b.summary,
      });
    }
    const area = areas.get(b.name);
    const header = area.existed ? null : tableHeader(b, lines);
    const add = [];
    if (header && !area.content.includes(header[1])) add.push(...header);
    add.push(...b.body);
    if (area.content.length && !area.content.endsWith('\n')) area.content += '\n';
    area.content += add.join('\n') + '\n';
    area.added += b.body.length;
  }

  // New index: every block leaves; ONE index line per area (first block of a run; none if the index
  // already has it). A table whose every row moved loses its orphaned header + separator pair.
  const written = new Set();
  for (const name of areas.keys()) if (lines.some((l) => l.startsWith(indexPrefix(name)))) written.add(name);
  const out = [];
  let k = 0;
  for (let i = 0; i < lines.length; i++) {
    if (k < blocks.length && i === blocks[k].start) {
      const b = blocks[k++];
      const below = lines[b.end + 1];
      const n = out.length;
      if (n >= 2 && SEPARATOR.test(out[n - 1]) && out[n - 2].trimStart().startsWith('|') && !(below !== undefined && below.trimStart().startsWith('|'))) {
        out.length = n - 2;
      }
      if (!written.has(b.name)) {
        written.add(b.name);
        out.push(`${indexPrefix(b.name)} - ${b.summary}`);
      }
      i = b.end;
      continue;
    }
    out.push(lines[i]);
  }
  return { blocks, areas, newIndex: out.join('\n') };
}

function main() {
  const args = process.argv.slice(2);
  const write = args.includes('--write');
  const repoArg = args.find((a) => !a.startsWith('--'));
  if (!repoArg) {
    console.error('usage: node scripts/repomap-split.mjs <repo-dir> [--write]');
    process.exit(2);
  }
  const repoDir = path.resolve(repoArg);
  const { config } = loadConfig(repoDir);
  const mb = config.memoryBank.dir;
  const indexPath = path.join(repoDir, mb, 'repoMap.md');
  const areaDir = path.join(repoDir, mb, 'repoMap');
  if (!existsSync(indexPath)) {
    console.error(`repoMap.md not found: ${indexPath}`);
    process.exit(2);
  }
  const source = readFileSync(indexPath, 'utf8');
  const areaPath = (name) => path.join(areaDir, `${name}.md`);
  let result;
  try {
    result = plan(source, (name) => (existsSync(areaPath(name)) ? readFileSync(areaPath(name), 'utf8') : null));
  } catch (e) {
    if (!(e instanceof MarkerError)) throw e;
    console.error(`ERROR: ${e.message}`);
    process.exit(1);
  }
  if (!result.blocks.length) {
    console.log('repomap-split: no marked blocks, nothing to change.');
    process.exit(0);
  }
  console.log(`repomap-split: ${path.basename(repoDir)} - ${result.blocks.length} block(s), ${result.areas.size} area(s)${write ? '' : ' (DRY RUN; pass --write to apply)'}`);
  for (const [name, area] of result.areas) {
    console.log(`  ${name}: +${area.added} lines, ${byteLen(area.content)} bytes (${area.existed ? 'appended' : 'new file'})`);
  }
  console.log(`  repoMap.md: ${byteLen(source)} -> ${byteLen(result.newIndex)} bytes`);
  if (write) {
    mkdirSync(areaDir, { recursive: true });
    for (const [name, area] of result.areas) writeFileSync(areaPath(name), area.content, 'utf8');
    writeFileSync(indexPath, result.newIndex, 'utf8');
  }
}

if (isMainModule(import.meta.url)) main();
