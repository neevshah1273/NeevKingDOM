// Finds the Claude CLI and runs single turns with it.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, execFile } = require('child_process');

function isFile(p) { try { return fs.statSync(p).isFile(); } catch { return false; } }

function bundledWithDesktopApp() {
  const root = path.join(os.homedir(), 'Library/Application Support/Claude/claude-code');
  const ls = d => { try { return fs.readdirSync(d); } catch { return []; } };
  const versions = ls(root).filter(v => /^\d+\.\d+\.\d+$/.test(v))
    .sort((a, b) => b.localeCompare(a, undefined, { numeric: true }));
  for (const v of versions) {
    for (const sub of ['.', ...ls(path.join(root, v))]) {
      const p = path.join(root, v, sub, 'claude.app/Contents/MacOS/claude');
      if (isFile(p)) return p;
    }
  }
  return null;
}

// Looked up on every run, because updates move the desktop app's copy.
function findClaude() {
  if (process.env.CLAUDE_BIN) return process.env.CLAUDE_BIN;
  const dirs = [
    ...(process.env.PATH || '').split(path.delimiter).filter(Boolean),
    path.join(os.homedir(), '.local/bin'), '/opt/homebrew/bin', '/usr/local/bin',
  ];
  return dirs.map(d => path.join(d, 'claude')).find(isFile) || bundledWithDesktopApp();
}

function checkClaude() {
  return new Promise(resolve => {
    const bin = findClaude();
    if (!bin) return resolve({ found: false, loggedIn: false });
    execFile(bin, ['auth', 'status'], { timeout: 15000 }, (_err, out) => {
      let loggedIn = false;
      try { loggedIn = JSON.parse(out).loggedIn === true; } catch { /* treated as signed out */ }
      resolve({ found: true, loggedIn, bin });
    });
  });
}

/**
 * Run one turn. Returns { child, steer, done }; done resolves (never rejects) to
 * { ok, text, structured, cost, error }. steer(text) reaches the agent at its next
 * step, and returns false once the turn is too far gone to take it.
 */
function runTurn({ cwd, prompt, mode, model, sessionId, system, tools, schema, addDirs, env, onSession, onMessage }) {
  const bin = findClaude();
  if (!bin) return { child: null, done: Promise.resolve({ ok: false, error: 'Claude CLI not found.' }) };

  const args = ['-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose', '--permission-mode', mode];
  if (model) args.push('--model', model);
  if (sessionId) args.push('--resume', sessionId);
  if (system) args.push('--append-system-prompt', system);
  if (addDirs && addDirs.length) args.push('--add-dir', ...addDirs);
  // A limited tool list means a read-only manager, so leave out MCP servers (such as a browser) too
  if (tools) args.push('--tools', tools, '--strict-mcp-config');
  if (schema) args.push('--json-schema', JSON.stringify(schema));

  // detached = own process group, so Stop also ends anything the agent started
  // The server's Full access switch is not passed on, so agents never see or inherit it
  const base = { ...process.env };
  delete base.KIROOM_ALLOW_FULL_ACCESS;
  const child = spawn(bin, args, { cwd, env: { ...base, ...env }, detached: true, stdio: ['pipe', 'pipe', 'pipe'] });
  child.stdin.on('error', () => {});
  // stdin stays open for steering until the first result. The CLI still answers
  // anything already written before it exits, so there can be more than one result.
  const steer = text => {
    if (!child.stdin.writable) return false;
    child.stdin.write(JSON.stringify({ type: 'user', message: { role: 'user', content: [{ type: 'text', text }] } }) + '\n');
    return true;
  };
  steer(prompt);

  const done = new Promise(resolve => {
    let buf = '', stderr = '', result = null;
    const texts = [];

    const handle = line => {
      let e;
      try { e = JSON.parse(line); } catch { return; }
      if (e.type === 'assistant' && !e.parent_tool_use_id) {
        // "<synthetic>" replies are CLI errors, not a conversation worth resuming
        if (e.message.model !== '<synthetic>' && e.session_id) onSession(e.session_id);
        for (const b of e.message.content || []) {
          if (b.type === 'text' && b.text.trim() && e.message.model !== '<synthetic>') {
            onMessage({ role: 'assistant', text: b.text });
          } else if (b.type === 'tool_use' && b.name !== 'StructuredOutput') {
            onMessage({ role: 'tool', name: b.name, text: describeTool(b.input) });
          }
        }
      } else if (e.type === 'result') {
        result = e;
        if (e.result) texts.push(e.result);
        child.stdin.end();
      }
    };

    child.stdout.setEncoding('utf8');
    child.stdout.on('data', d => {
      buf += d;
      const lines = buf.split('\n');
      buf = lines.pop();
      lines.forEach(l => l.trim() && handle(l));
    });
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', d => { stderr = (stderr + d).slice(-4000); });
    child.on('error', err => resolve({ ok: false, error: err.message }));
    child.on('close', code => {
      if (buf.trim()) handle(buf);
      if (!result) return resolve({ ok: false, error: stderr.trim() || `Claude exited with code ${code}.` });
      const ok = !result.is_error && result.subtype === 'success';
      resolve({
        ok,
        text: texts.join('\n\n'),
        structured: result.structured_output,
        cost: result.total_cost_usd || 0,
        denied: (result.permission_denials || []).map(d => d.tool_name),
        error: ok ? null : result.result || (result.errors || []).join('\n') || result.subtype,
      });
    });
  });
  return { child, steer, done };
}

function describeTool(input = {}) {
  const s = input.command || input.file_path || input.pattern || input.url || input.query
    || input.description || JSON.stringify(input);
  return String(s).slice(0, 400);
}

module.exports = { findClaude, checkClaude, runTurn };
