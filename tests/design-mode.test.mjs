// Design mode: core/scripts/design-mode.mjs plus its half in core/.claude/hooks/read-guard.mjs.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const hookPath = path.join(repoRoot, 'core', '.claude', 'hooks', 'read-guard.mjs');
const scriptPath = path.join(repoRoot, 'core', 'scripts', 'design-mode.mjs');
const OPEN = 'node scripts/design-mode.mjs open "x"';
const SID = 'sid-design';

function withEnv(config, fn) {
  const project = fs.mkdtempSync(path.join(os.tmpdir(), 'design-proj-'));
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'design-state-'));
  fs.writeFileSync(path.join(project, 'agent-scaffold.config.json'), JSON.stringify(config));
  fs.writeFileSync(path.join(stateDir, 'mains.txt'), SID + ' x\n');
  const run = (mode, { tool = 'Read', command, agentId } = {}) => {
    const r = spawnSync(process.execPath, [hookPath, mode], {
      input: JSON.stringify({
        cwd: project, session_id: SID, tool_name: tool,
        ...(agentId ? { agent_id: agentId } : {}),
        tool_input: command ? { command } : {},
      }),
      encoding: 'utf8',
      env: { ...process.env, READ_GUARD_STATE_DIR: stateDir },
    });
    assert.equal(r.status, 0, r.stderr);
    return r.stdout ? JSON.parse(r.stdout).hookSpecificOutput : null;
  };
  const open = (extra) => run('pre', { tool: 'Bash', command: OPEN, ...extra });
  const reads = (n, opts) => {
    let denied = 0;
    for (let i = 1; i <= n; i++) {
      if (run('pre', opts)?.permissionDecision === 'deny') { denied = i; break; }
    }
    return denied; // number of the first denied read, 0 = none
  };
  try {
    fn({ project, stateDir, run, open, reads, designFile: path.join(stateDir, SID + '.design') });
  } finally {
    fs.rmSync(project, { recursive: true, force: true });
    fs.rmSync(stateDir, { recursive: true, force: true });
  }
}

test('mode off: the 11th read is denied as before', () => {
  withEnv({}, ({ reads }) => assert.equal(reads(12), 11));
});

test('open: 25 reads allowed, the 26th denied; the open command itself is not counted', () => {
  withEnv({}, ({ open, reads, designFile }) => {
    assert.match(open().additionalContext, /past 25 for 45 min/);
    assert.ok(fs.existsSync(designFile));
    assert.equal(reads(30), 26);
  });
});

test('open: shell reads use the raised threshold too', () => {
  withEnv({}, ({ open, reads }) => {
    open();
    assert.equal(reads(30, { tool: 'Bash', command: 'cat foo.txt' }), 26);
  });
});

test('open: works with countShell=false', () => {
  withEnv({ delegation: { countShell: false } }, ({ open, reads }) => {
    open();
    assert.equal(reads(30), 26);
  });
});

test('config overrides threshold and duration', () => {
  withEnv({ delegation: { designDenyAfterReads: 14, designMinutes: 5 } }, ({ open, reads, designFile }) => {
    const before = Date.now();
    open();
    const expires = Number(fs.readFileSync(designFile, 'utf8'));
    assert.ok(expires >= before + 5 * 60_000 && expires <= Date.now() + 5 * 60_000);
    assert.equal(reads(30), 15);
  });
});

test('never tightens: denyAfterReads 0 (minimal profile) still denies nothing', () => {
  withEnv({ profile: 'minimal' }, ({ open, reads }) => {
    assert.match(open().additionalContext, /not denied/);
    assert.equal(reads(40), 0);
  });
});

test('never tightens: a denyAfterReads above the design threshold is kept', () => {
  withEnv({ delegation: { denyAfterReads: 30 } }, ({ open, reads }) => {
    assert.match(open().additionalContext, /past 30 /);
    assert.equal(reads(40), 31);
  });
});

test('expired mode: normal threshold again and the file is removed', () => {
  withEnv({}, ({ reads, designFile }) => {
    fs.writeFileSync(designFile, String(Date.now() - 60_000));
    assert.equal(reads(12), 11);
    assert.ok(!fs.existsSync(designFile));
  });
});

test('a subagent cannot open the mode', () => {
  withEnv({}, ({ open, designFile }) => {
    open({ agentId: 'worker-1' });
    assert.ok(!fs.existsSync(designFile));
  });
});

test('reset (new user prompt) keeps the mode and the log, even when the log is old', () => {
  withEnv({}, ({ open, run, reads, stateDir }) => {
    open();
    const log = path.join(stateDir, 'design-mode.jsonl');
    fs.writeFileSync(log, '{}\n');
    const old = new Date(Date.now() - 3 * 86_400_000);
    fs.utimesSync(log, old, old);
    run('reset');
    assert.ok(fs.existsSync(log));
    assert.equal(reads(30), 26);
  });
});

test('script: missing topic or wrong action exits 1 with usage', () => {
  for (const args of [['open', ''], ['open'], ['close', 'x']]) {
    const r = spawnSync(process.execPath, [scriptPath, ...args], { encoding: 'utf8' });
    assert.equal(r.status, 1, args.join(' '));
    assert.match(r.stderr, /Usage/);
  }
});

test('script: a valid topic appends one JSON line to the log', () => {
  withEnv({}, ({ project, stateDir }) => {
    const r = spawnSync(process.execPath, [scriptPath, 'open', 'specs/x.md'], {
      cwd: project, encoding: 'utf8', env: { ...process.env, READ_GUARD_STATE_DIR: stateDir, DESIGN_MODE_LOG: '' },
    });
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /past 25 for 45 min/);
    const lines = fs.readFileSync(path.join(stateDir, 'design-mode.jsonl'), 'utf8').trim().split('\n');
    assert.equal(lines.length, 1);
    const entry = JSON.parse(lines[0]);
    assert.equal(entry.topic, 'specs/x.md');
    assert.ok(!Number.isNaN(Date.parse(entry.ts)));
  });
});

test('only a real open command with a topic opens the mode', () => {
  const src = fs.readFileSync(hookPath, 'utf8');
  const re = new RegExp(src.match(/const DESIGN_OPEN_RE = \/(.+)\/;/)[1]);
  for (const c of [OPEN, "node scripts/design-mode.mjs open 'a b'", 'cd /x && node scripts/design-mode.mjs open "x"', 'node /r/scripts/design-mode.mjs open x']) assert.ok(re.test(c), c);
  for (const c of ['grep -rn "scripts/design-mode.mjs open" docs', 'cat a.md # node scripts/design-mode.mjs open "x"', 'node scripts/design-mode.mjs open', 'node scripts/design-mode.mjs open ""', 'node scripts/design-mode.mjs open " "']) assert.ok(!re.test(c), c);
});
