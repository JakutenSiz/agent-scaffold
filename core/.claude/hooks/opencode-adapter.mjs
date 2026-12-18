// Enforces: R-46
// OpenCode V2 server plugin. Only dispatch package hooks, never arbitrary settings commands.
import { execFile } from 'node:child_process';
import path from 'node:path';
import { loadConfig } from '../../scripts/lib/config.mjs';

function fileInput(cwd, file, fields = {}) {
  if (typeof file !== 'string' || !file.trim()) throw new Error('Missing OpenCode file path');
  return { ...fields, file_path: path.resolve(cwd, file) };
}

function patchCalls(cwd, text) {
  const calls = [];
  let current;
  for (const line of String(text).split(/\r?\n/)) {
    const header = /^\*\*\* (Add File|Update File|Delete File|Move to):\s*(.*)$/.exec(line.trim());
    if (header) {
      current = fileInput(cwd, header[2].trim(), { content: '' });
      calls.push([header[1] === 'Add File' ? 'Write' : 'Edit', current]);
    } else if (current && line.startsWith('+')) current.content += line.slice(1) + '\n';
    else if (/^\*\*\* /.test(line.trim()) && !/^\*\*\* (Begin Patch|End Patch|End of File)$/.test(line.trim())) {
      throw new Error('Unsupported OpenCode patch header');
    }
  }
  if (!calls.length) throw new Error('No paths in OpenCode patch');
  return calls;
}

export function translate({ tool, input: i = {} }, cwd) {
  const file = i.path ?? i.filePath;
  switch (tool) {
    case 'read': return [['Read', fileInput(cwd, file, i)]];
    case 'edit': return [['Edit', fileInput(cwd, file, { old_string: i.oldString, new_string: i.newString, replace_all: i.replaceAll })]];
    case 'write': return [['Write', fileInput(cwd, file, { content: i.content })]];
    case 'patch': case 'apply_patch': return patchCalls(cwd, i.patchText);
    case 'glob': return [['Glob', i]];
    case 'grep': return [['Grep', { ...i, glob: i.include }]];
    case 'subagent': case 'task': return [['Task', { ...i, subagent_type: i.agent ?? i.agentID ?? i.subagent_type }]];
    case 'shell': case 'bash': case 'powershell':
      if (typeof i.command !== 'string') throw new Error('Missing OpenCode shell command');
      return [[tool === 'powershell' ? 'PowerShell' : 'Bash', { command: i.command }]];
    default: return [];
  }
}

function handlers(tool, post, command) {
  const edit = tool === 'Write' || tool === 'Edit';
  if (post) return edit ? ['edit-check'] : tool === 'Task' ? [] : ['read-guard post'];
  if (edit) return ['secret-shield', 'map-guardian', 'read-guard edit'];
  if (tool === 'Task') return ['read-guard pre'];
  if (tool === 'Bash' || tool === 'PowerShell') {
    const hooks = ['git-shield', 'secret-shield', 'test-runner-guard'];
    if (/\bgit\b/.test(command)) hooks.push('push-guard');
    return [...hooks, 'read-guard pre'];
  }
  return ['secret-shield', 'read-guard pre'];
}

const seconds = { 'edit-check': 180, 'session-context': 60, 'push-guard': 30, 'git-shield': 15, 'test-runner-guard': 15, 'ensure-agent-compat': 15 };
function run(root, handler, payload) {
  const [name, ...args] = handler.split(' ');
  const script = path.join(root, '.claude', 'hooks', name + '.mjs');
  // The host can be Bun or a packaged OpenCode executable. Use Node on PATH.
  return new Promise((resolve, reject) => {
    const child = execFile('node', [script, ...args], {
      cwd: root, windowsHide: true, timeout: (seconds[name] ?? 10) * 1000,
      env: { ...process.env, CLAUDE_PROJECT_DIR: root, GIT_TERMINAL_PROMPT: '0' },
    }, (error, stdout, stderr) => {
      if (error) return reject(new Error(name + ': ' + (error.code === 2 ? stderr.trim() : error.signal || error.code)));
      if (name === 'ensure-agent-compat' || !stdout.trim()) return resolve(stdout.trim());
      let out;
      try { out = JSON.parse(stdout).hookSpecificOutput; } catch {}
      if (!out || typeof out !== 'object' || Array.isArray(out)) return reject(new Error(name + ': invalid hook output'));
      if (out.permissionDecision && out.permissionDecision !== 'allow') {
        return reject(new Error(name + ' (' + out.permissionDecision + '): ' + (out.permissionDecisionReason || 'blocked')));
      }
      resolve(out.additionalContext);
    });
    child.stdin.on('error', reject);
    child.stdin.end(JSON.stringify(payload));
  });
}

export default {
  id: 'agent-scaffold',
  async setup(ctx) {
    const cwd = ctx.location.directory;
    const { root, config, found } = loadConfig(cwd);
    if (!found) throw new Error('agent-scaffold.config.json missing or invalid');
    if (config.opencode?.enabled === false) return;
    const offline = config.opencode?.offline === true;
    const sessions = new Map();
    // Serialize counter updates per session, including parallel tool calls.
    function enqueue(event, action) {
      const id = event.sessionID;
      if (!id) throw new Error('Missing OpenCode sessionID');
      let state = sessions.get(id);
      if (!state) {
        for (const [key, value] of sessions) {
          if (sessions.size < 256) break;
          if (!value.busy) sessions.delete(key);
        }
        state = { tail: Promise.resolve(), busy: 0, notes: new Set() };
        sessions.set(id, state);
      }
      state.busy++;
      const job = state.tail.then(async () => {
        const base = { cwd, session_id: id, offline };
        async function dispatch(list, hook_event_name, fields = {}) {
          for (const handler of list) {
            let note;
            try {
              note = await run(root, handler, { ...base, hook_event_name, ...fields });
            } catch (error) {
              if (hook_event_name === 'PreToolUse') throw error;
              note = '[agent-scaffold] ' + error.message;
              console.warn(note);
            }
            if (note && state.notes.size < 64) state.notes.add(note);
          }
        }
        await action(state, dispatch);
      }).finally(() => { state.busy--; });
      state.tail = job.catch(() => {});
      return job;
    }

    const toolHook = post => event => {
      if (post && event.status !== 'completed') return;
      const calls = translate(event, cwd);
      if (!calls.length) return;
      return enqueue(event, async (_, dispatch) => {
        for (const [tool_name, tool_input] of calls) {
          const dir = ['Bash', 'PowerShell'].includes(tool_name) ? path.resolve(cwd, event.input.workdir || '.') : cwd;
          if (!post) {
            const active = loadConfig(dir);
            if (!active.found || active.root !== root) throw new Error('Missing scaffold config or workdir outside scaffold');
          }
          await dispatch(handlers(tool_name, post, tool_input.command), post ? 'PostToolUse' : 'PreToolUse',
            { cwd: dir, tool_name, tool_input });
        }
      });
    };
    const registrations = [];
    const cleanup = async () => {
      sessions.clear();
      await Promise.all(registrations.map(r => r?.dispose()));
    };
    try {
      registrations.push(await ctx.tool.hook('execute.before', toolHook(false)));
      registrations.push(await ctx.tool.hook('execute.after', toolHook(true)));
      registrations.push(await ctx.session.hook('prompt', event => enqueue(event, async (state, dispatch) => {
        if (!state.started) {
          await dispatch(['ensure-agent-compat', 'session-context'], 'SessionStart', { source: 'startup' });
          state.started = true;
        }
        await dispatch(['read-guard reset', 'context-watch'], 'UserPromptSubmit', { prompt: event.prompt.text });
      })));
      registrations.push(await ctx.session.hook('compaction', event => enqueue(event, state => { state.compact = true; })));
      registrations.push(await ctx.session.hook('context', event => enqueue(event, async (state, dispatch) => {
        if (state.compact) {
          await dispatch(['context-watch'], 'SessionStart', { source: 'compact' });
          state.compact = false;
        }
        for (const text of state.notes) event.system.push({ type: 'text', text });
        state.notes.clear();
      })));
    } catch (error) {
      await cleanup();
      throw error;
    }
    return cleanup;
  },
};
