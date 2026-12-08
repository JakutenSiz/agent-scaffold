// Claude Code transcript roots - shared by scripts that read session transcripts.
// Sessions can run under a custom profile via CLAUDE_CONFIG_DIR (transcripts then live under
// `<profile>/projects/`); the default is `~/.claude/projects`. Reading only the default makes a
// measurement blind to such a profile's sessions.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/**
 * `projects` roots to scan when no --dir is given: CLAUDE_CONFIG_DIR/projects first (when set),
 * then ~/.claude/projects; existing directories only, deduplicated by resolved absolute path.
 * @param {Record<string, string | undefined>} env
 * @param {string} homedir
 * @returns {string[]}
 */
export function transcriptRoots(env = process.env, homedir = os.homedir()) {
  const candidates = [];
  if (env.CLAUDE_CONFIG_DIR) candidates.push(path.join(env.CLAUDE_CONFIG_DIR, 'projects'));
  candidates.push(path.join(homedir, '.claude', 'projects'));
  const seen = new Set();
  const out = [];
  for (const c of candidates) {
    const p = path.resolve(c);
    if (seen.has(p) || !fs.existsSync(p)) continue;
    seen.add(p);
    out.push(p);
  }
  return out;
}
