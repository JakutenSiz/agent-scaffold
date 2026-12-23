#!/usr/bin/env node
// Enforces: R-02
/**
 * instruction-drift -- red when instruction files disagree with the rule or the calendar:
 * a canonical rule changes and one of its copies is left behind.
 *
 *   node scripts/instruction-drift.mjs --check     exit 1 + one `file:line text` per finding
 *
 * Scanned (a missing file is skipped): CLAUDE.md, AGENTS.md, GEMINI.md, config.docs.workingRules,
 * .claude/agents/**\/*.md, .claude/skills/**\/*.md.
 *
 * Rules:
 *   (a) `EXPERIMENTAL (<YYYY-MM-DD> - <YYYY-MM-DD>)` (hyphen, en dash or "..") whose end date is
 *       past. The end day is still valid; a label with a single date is ignored.
 *   (b) only with delegation.managerTier true: a line in an agent/delegation context that still
 *       calls the tree "single-level". Lines saying "by default" / "unless" / "managerTier", or
 *       telling history, are fine.
 *
 * instructionDrift.mode: block (default) | warn (print, exit 0) | off.
 * Commit-time escape: INSTRUCTION_DRIFT=skip.
 */
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { loadConfig } from './lib/config.mjs';
import { isMainModule } from './lib/main-module.mjs';

const EXPERIMENT_RE = /EXPERIMENTAL\s*\(\s*(\d{4}-\d{2}-\d{2})\s*(?:-|–|\.\.)\s*(\d{4}-\d{2}-\d{2})[^)]*\)/g;
const SINGLE_LEVEL_RE = /\bsingle[\s-]?level/i;
const CONTEXT_RE = /agent|deleg|read-guard/i;
const EXEMPT_RE = /by default|\bunless\b|managerTier|before that|used to|previously|formerly|no longer/i;

const isoDay = (d) => [d.getFullYear(), d.getMonth() + 1, d.getDate()].map((n) => String(n).padStart(2, '0')).join('-');

/** Rule (a): labels whose end date is before `today` (local calendar day). */
export function expiredExperiments(text, today = new Date()) {
  const now = isoDay(today);
  return [...text.matchAll(EXPERIMENT_RE)]
    .filter((m) => m[2] < now)
    .map((m) => ({ line: text.slice(0, m.index).split('\n').length, text: m[0] }));
}

/** Rule (b): "single-level" said about agents, also when the two words wrap over a line end. */
export function singleLevelClaims(text) {
  const lines = text.split(/\r?\n/);
  return lines.flatMap((line, i) => {
    const next = lines[i + 1] ?? '';
    const wrapped = /\bsingle-?\s*$/i.test(line) && /^\s*level/i.test(next);
    if (!wrapped && !SINGLE_LEVEL_RE.test(line)) return [];
    if (!CONTEXT_RE.test(`${lines[i - 1] ?? ''} ${line}`)) return [];
    // A phrase at the very end of a line continues on the next one ("... single-level\nby default").
    const sentence = wrapped || /single[\s-]?level\s*$/i.test(line) ? `${line} ${next}` : line;
    return EXEMPT_RE.test(sentence) ? [] : [{ line: i + 1, text: line.trim() }];
  });
}

function markdownUnder(dir) {
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) return markdownUnder(p);
    return e.name.endsWith('.md') ? [p] : [];
  });
}

/** All findings for a config root: ["file:line text", ...]. */
export function findDrift(root, config, today = new Date()) {
  const files = [
    ...['CLAUDE.md', 'AGENTS.md', 'GEMINI.md', config.docs?.workingRules].filter(Boolean).map((f) => path.join(root, f)),
    ...markdownUnder(path.join(root, '.claude', 'agents')),
    ...markdownUnder(path.join(root, '.claude', 'skills')),
  ];
  return files.filter((f) => existsSync(f)).flatMap((file) => {
    const text = readFileSync(file, 'utf8');
    const found = [
      ...expiredExperiments(text, today),
      ...(config.delegation?.managerTier === true ? singleLevelClaims(text) : []),
    ];
    const rel = path.relative(root, file).replaceAll('\\', '/');
    return found.sort((a, b) => a.line - b.line).map((f) => `${rel}:${f.line} ${f.text}`);
  });
}

function main() {
  if (process.argv[2] !== '--check') {
    console.error('usage: node scripts/instruction-drift.mjs --check');
    process.exit(1);
  }
  const { root, config } = loadConfig(process.cwd());
  const mode = config.instructionDrift?.mode ?? 'block';
  if (mode === 'off') process.exit(0);
  const drift = findDrift(root, config);
  if (!drift.length) process.exit(0);
  console.error(`instruction-drift: ${drift.length} stale instruction line(s):`);
  for (const d of drift) console.error(`  ${d}`);
  process.exit(mode === 'warn' ? 0 : 1);
}

if (isMainModule(import.meta.url)) main();
