#!/usr/bin/env node
// Enforces: R-01
// Design mode: `node scripts/design-mode.mjs open "<topic>"`.
//
// Design work needs the main session to read a few key files in depth, which the normal read
// threshold of read-guard cuts short. This script only checks the arguments and logs the topic;
// the mode itself is opened by .claude/hooks/read-guard.mjs when it sees this command (the
// script does not know the session id). Only the main session can open it: the hook ignores the
// command when a subagent runs it. Duration and threshold: delegation.designMinutes and
// delegation.designDenyAfterReads.
//
// Log: <root>/.claude/.read-guard/design-mode.jsonl (override: DESIGN_MODE_LOG), one JSON line
// per call, so how often the mode is used can be checked later.
import { appendFileSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import { loadConfig } from './lib/config.mjs';

const [action, topic] = process.argv.slice(2);
if (action !== 'open' || !String(topic ?? '').trim()) {
  console.error('Usage: node scripts/design-mode.mjs open "<topic>"');
  process.exit(1);
}

const { root, config, found } = loadConfig(process.cwd());
if (!found) {
  console.log('[design-mode] no agent-scaffold config found: there is no read threshold to change.');
  process.exit(0);
}

const log = process.env.DESIGN_MODE_LOG
  || path.join(process.env.READ_GUARD_STATE_DIR || path.join(root, '.claude', '.read-guard'), 'design-mode.jsonl');
try {
  mkdirSync(path.dirname(log), { recursive: true });
  appendFileSync(log, JSON.stringify({ ts: new Date().toISOString(), topic: topic.trim() }) + '\n');
} catch (e) {
  console.error(`[design-mode] could not write the log (${e.message})`);
}

const { denyAfterReads, designDenyAfterReads, designMinutes } = config.delegation;
console.log(
  denyAfterReads > 0
    ? `Design mode requested: main-session reads are denied past ${Math.max(denyAfterReads, designDenyAfterReads)} for ${designMinutes} min.`
    : 'Design mode requested: reads are not denied under this config, so nothing changes.',
);
