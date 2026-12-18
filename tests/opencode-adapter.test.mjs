import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { install, upgrade } from '../bin/lib/commands.mjs';
import { translate } from '../core/.claude/hooks/opencode-adapter.mjs';

const entry = '.opencode/plugins/agent-scaffold/index.ts';
async function fixture(t, enabled = true) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'scaffold v2 '));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const target = path.join(tmp, 'my project');
  const configPath = path.join(tmp, 'fixture.json');
  fs.writeFileSync(configPath, JSON.stringify({
    projectName: 'demo', opencode: { enabled, offline: true },
    delegation: { warnAfterReads: 1, denyAfterReads: 1 },
    repos: [{ name: 'demo', path: '.', editCheck: [{ glob: '*.js', command: 'node --check {file}' }] }],
  }));
  const opts = { target, check: false, log() {} };
  assert.equal(install({ ...opts, wire: false, configPath }), 0);
  const source = fs.readFileSync(path.join(target, entry), 'utf8');
  const { default: plugin } = await import(new URL(source.match(/from '([^']+)'/)[1], pathToFileURL(path.join(target, entry))));
  assert.equal(plugin.id, 'agent-scaffold');
  const hooks = {};
  const domain = { async hook(name, cb) {
    hooks[name] = cb;
    return { dispose() { delete hooks[name]; } };
  } };
  const cleanup = await plugin.setup({ location: { directory: target }, tool: domain, session: domain });
  const fire = (name, fields = {}) => hooks[name]({ sessionID: 'ses_one', ...fields });
  const before = (tool, input) => fire('execute.before', { tool, input });
  return { hooks, cleanup, fire, before, target, opts };
}

test('V2 native tools, multi-file patch including moves and malformed input', () => {
  const cwd = process.cwd();
  const calls = translate({ tool: 'patch', input: { patchText: '*** Begin Patch\r\n*** Update File: old\r\n*** Move to: new\r\n+hello\r\n*** Delete File: gone\r\n*** Add File: added\r\n*** End Patch' } }, cwd);
  assert.deepEqual(calls.map(([, i]) => path.basename(i.file_path)), ['old', 'new', 'gone', 'added']);
  assert.equal(calls[1][1].content, 'hello\n');
  assert.throws(() => translate({ tool: 'patch', input: {} }, cwd));
  assert.equal(translate({ tool: 'edit', input: { path: 'a', newString: 'abc' } }, cwd)[0][1].new_string, 'abc');
  assert.equal(translate({ tool: 'grep', input: { include: '.env' } }, cwd)[0][1].glob, '.env');
  assert.deepEqual(translate({ tool: 'unknown' }, cwd), []);
});

test('installed V2 plugin uses shared guards and fails closed on hook errors', async t => {
  const { before, cleanup, hooks, target } = await fixture(t);
  await assert.rejects(before('shell', { command: 'git reset --hard' }), /git-shield/);
  await assert.rejects(before('read', { path: '.env' }), /secret-shield/);
  await assert.rejects(before('patch', { patchText: '*** Update File: safe\n*** Move to: .env' }), /secret-shield/);
  await before('shell', { command: 'git status' });
  const guard = path.join(target, '.claude/hooks/git-shield.mjs');
  fs.writeFileSync(guard, 'console.log(JSON.stringify({hookSpecificOutput:{permissionDecision:"ask",permissionDecisionReason:"confirm"}}))');
  await assert.rejects(before('shell', { command: 'git status' }), /ask.*confirm/);
  fs.writeFileSync(guard, 'console.log("oops")');
  await assert.rejects(before('shell', { command: 'git status' }), /invalid hook output/);
  fs.unlinkSync(guard);
  await assert.rejects(before('shell', { command: 'git push' }), /git-shield/);
  await cleanup();
  assert.deepEqual(hooks, {});
});

test('offline prompt, isolated one-shot notes, read counters, post-edit errors', async t => {
  const { fire, before, target } = await fixture(t);
  const prompt = () => fire('prompt', { prompt: { text: 'hello' } });
  const context = async (sessionID = 'ses_one') => {
    const system = [];
    await fire('context', { system, sessionID });
    return system.map(p => p.text).join('\n');
  };
  await prompt();
  assert.equal(await context('other'), '');
  assert.match(await context(), /Offline/);
  assert.equal(await context(), '');
  const input = { path: 'a.js' };
  await before('read', input);
  await fire('execute.after', { tool: 'read', input, status: 'completed' });
  assert.match(await context(), /read-guard/);
  await assert.rejects(before('read', input), /read-guard/);
  await prompt();
  await before('read', input);
  fs.writeFileSync(path.join(target, 'a.js'), 'const =');
  await fire('execute.after', { tool: 'write', input, status: 'error' });
  assert.equal(await context(), '');
  await fire('execute.after', { tool: 'write', input, status: 'completed' });
  assert.match(await context(), /edit-check FAILED/);
});

test('opt-out, upgrade of pre-V2 install, local plugin changes preserved', async t => {
  const { hooks, target, opts } = await fixture(t, false);
  assert.deepEqual(hooks, {});
  const file = path.join(target, entry);
  const manifest = path.join(target, '.agent-scaffold/manifest.json');
  const data = JSON.parse(fs.readFileSync(manifest));
  delete data.files[entry];
  fs.writeFileSync(manifest, JSON.stringify(data));
  fs.unlinkSync(file);
  assert.equal(upgrade(opts), 0);
  assert.ok(fs.existsSync(file));
  fs.writeFileSync(file, '// local');
  upgrade(opts);
  assert.equal(fs.readFileSync(file, 'utf8'), '// local');
});
