#!/usr/bin/env node
'use strict';

/**
 * Kage test suite.
 *
 * Runs the shared guards, the bridge wire protocol (against a fake VS Code
 * agent), and the real tool implementations with a minimal `vscode` stub.
 *
 *   node test/run.js
 */

const assert = require('node:assert');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const Module = require('node:module');
const WebSocket = require('../local-bridge/node_modules/ws');

const P = require('../shared/protocol');
const { resolveInside, PathError } = require('../shared/paths');
const { createBridge } = require('../local-bridge/server');

let passed = 0;
const failures = [];

async function test(name, fn) {
  try {
    await fn();
    passed += 1;
    process.stdout.write(`  \u001b[32m✓\u001b[0m ${name}\n`);
  } catch (err) {
    failures.push({ name, err });
    process.stdout.write(`  \u001b[31m✗\u001b[0m ${name}\n      ${err.message.split('\n')[0]}\n`);
  }
}

function group(title) {
  process.stdout.write(`\n\u001b[1m${title}\u001b[0m\n`);
}

/* ── vscode stub, injected before tools.js loads ───────────────── */

const vscodeStub = {
  workspace: {
    fs: {
      delete: async (uri, opts) => {
        await fsp.rm(uri.fsPath, { recursive: Boolean(opts && opts.recursive), force: true });
      },
    },
    getConfiguration: () => ({ get: () => undefined, update: async () => undefined }),
  },
  window: {
    showWarningMessage: async () => 'Allow once',
    showInformationMessage: () => undefined,
  },
  Uri: { file: (p) => ({ fsPath: p, path: p }) },
  ConfigurationTarget: { Global: 1 },
};

const originalResolve = Module._resolveFilename;
Module._resolveFilename = function (request, ...rest) {
  if (request === 'vscode') return 'vscode-stub';
  return originalResolve.call(this, request, ...rest);
};
require.cache['vscode-stub'] = { id: 'vscode-stub', filename: 'vscode-stub', loaded: true, exports: vscodeStub };

/* ── fixtures ──────────────────────────────────────────────────── */

function makeWorkspace() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kage-test-'));
  fs.mkdirSync(path.join(root, 'src'));
  fs.writeFileSync(path.join(root, 'src', 'app.ts'), 'export const answer = 41;\nconst name = "kage";\n');
  fs.writeFileSync(path.join(root, 'README.md'), '# demo\nsecond line\n');
  return root;
}

async function main() {
  /* ------------------------------------------------------------ */
  group('shared · path guard');

  const root = makeWorkspace();

  await test('resolves a relative path inside the workspace', () => {
    const abs = resolveInside(root, 'src/app.ts');
    assert.strictEqual(abs, path.join(root, 'src', 'app.ts'));
  });

  await test('rejects .. traversal', () => {
    assert.throws(() => resolveInside(root, '../secret.txt'), /traversal/);
  });

  await test('rejects nested .. traversal', () => {
    assert.throws(() => resolveInside(root, 'src/../../etc/passwd'), /traversal/);
  });

  await test('rejects an absolute path outside the workspace', () => {
    assert.throws(() => resolveInside(root, path.join(os.tmpdir(), 'elsewhere.txt')), /outside the workspace/);
  });

  await test('reads a leading slash as workspace-relative', () => {
    const abs = resolveInside(root, '/src/app.ts');
    assert.strictEqual(abs, path.join(root, 'src', 'app.ts'));
  });

  await test('still rejects traversal behind a leading slash', () => {
    assert.throws(() => resolveInside(root, '/../outside.txt'), /traversal/);
  });

  await test('rejects a null byte', () => {
    assert.throws(() => resolveInside(root, 'src/app.ts\0'), PathError);
  });

  await test('reports a missing path with a not_found code', () => {
    try {
      resolveInside(root, 'src/missing.ts');
      throw new Error('expected a throw');
    } catch (err) {
      assert.strictEqual(err.code, 'not_found');
    }
  });

  await test('allows a missing path when asked', () => {
    const abs = resolveInside(root, 'src/new/file.ts', { allowMissing: true });
    assert.strictEqual(abs, path.join(root, 'src', 'new', 'file.ts'));
  });

  await test('rejects a symlink that escapes the workspace', () => {
    const link = path.join(root, 'escape');
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'kage-outside-'));
    fs.writeFileSync(path.join(outside, 'secret.txt'), 'nope');
    try {
      fs.symlinkSync(outside, link, 'junction');
    } catch {
      return; // symlinks unavailable on this machine
    }
    assert.throws(() => resolveInside(root, 'escape/secret.txt'), /outside the workspace/);
  });

  /* ------------------------------------------------------------ */
  group('shared · protocol');

  await test('accepts every registered tool name', () => {
    for (const name of P.TOOL_NAMES) assert.ok(P.isToolName(name), name);
  });

  await test('rejects an unknown tool name', () => {
    assert.strictEqual(P.isToolName('rm_rf'), false);
  });

  await test('marks exactly the mutating tools', () => {
    const mutating = P.TOOL_NAMES.filter((n) => P.isMutating(n));
    assert.deepStrictEqual(mutating.sort(), ['delete_file', 'edit_file', 'write_file']);
  });

  await test('requires a path for read_file', () => {
    assert.ok(P.validateArgs('read_file', {}).error);
  });

  await test('clamps read_file maxBytes to the hard limit', () => {
    const out = P.validateArgs('read_file', { path: 'a.ts', maxBytes: 99_999_999 });
    assert.strictEqual(out.args.maxBytes, P.LIMITS.maxReadBytes);
  });

  await test('refuses permanent deletion on delete_file', () => {
    const out = P.validateArgs('delete_file', { path: 'a.ts', permanent: true });
    assert.strictEqual(out.args.permanent, false);
  });

  await test('caps list_directory depth', () => {
    const out = P.validateArgs('list_directory', { path: '.', depth: 99 });
    assert.strictEqual(out.args.depth, 5);
  });

  await test('rejects edit_file without find text', () => {
    assert.ok(P.validateArgs('edit_file', { path: 'a.ts', replace: 'x' }).error);
  });

  /* ------------------------------------------------------------ */
  group('tools · real implementations');

  const { ToolRunner } = require('../vscode-extension/out/tools.js');
  const runner = new ToolRunner({
    root: { fsPath: root, with: (patch) => ({ fsPath: patch.path, path: patch.path }) },
    rootPath: root,
    confirm: async () => true,
    log: { appendLine: () => undefined },
  });

  const call = (tool, args) => runner.run(tool, args);

  await test('read_file returns contents and byte count', async () => {
    const res = await call('read_file', { path: 'src/app.ts' });
    assert.strictEqual(res.success, true);
    assert.match(res.data.content, /answer = 41/);
    assert.strictEqual(res.data.path, 'src/app.ts');
  });

  await test('read_file refuses to escape the workspace', async () => {
    const res = await call('read_file', { path: '../../etc/hosts' });
    assert.strictEqual(res.success, false);
    assert.strictEqual(res.error.code, 'path_outside_workspace');
  });

  await test('read_file supports a line range', async () => {
    const res = await call('read_file', { path: 'src/app.ts', range: '2-2' });
    assert.match(res.data.content, /kage/);
    assert.doesNotMatch(res.data.content, /answer/);
  });

  await test('list_directory walks to the requested depth', async () => {
    const res = await call('list_directory', { path: '.', depth: 2 });
    assert.strictEqual(res.success, true);
    const paths = res.data.entries.map((e) => e.path);
    assert.ok(paths.includes('src/'));
    assert.ok(paths.includes('src/app.ts'));
  });

  await test('search_files finds by name', async () => {
    const res = await call('search_files', { query: 'app', mode: 'name', path: '.' });
    assert.ok(res.data.results.some((r) => r.path === 'src/app.ts'));
  });

  await test('search_files finds by content', async () => {
    const res = await call('search_files', { query: 'answer', mode: 'content', path: '.' });
    assert.ok(res.data.results.some((r) => r.path === 'src/app.ts' && r.line === 1));
  });

  await test('get_file_info reports type and size', async () => {
    const res = await call('get_file_info', { path: 'README.md' });
    assert.strictEqual(res.data.type, 'file');
    assert.ok(res.data.size > 0);
  });

  await test('write_file creates directories and a new file', async () => {
    const res = await call('write_file', { path: 'notes/deep/todo.md', content: 'hello\n' });
    assert.strictEqual(res.success, true);
    assert.strictEqual(res.data.created, true);
    assert.strictEqual(fs.readFileSync(path.join(root, 'notes/deep/todo.md'), 'utf8'), 'hello\n');
  });

  await test('write_file rejects a traversal path', async () => {
    const res = await call('write_file', { path: '../escaped.txt', content: 'x' });
    assert.strictEqual(res.success, false);
    assert.strictEqual(fs.existsSync(path.join(path.dirname(root), 'escaped.txt')), false);
  });

  await test('edit_file replaces a unique region', async () => {
    const res = await call('edit_file', { path: 'src/app.ts', find: 'answer = 41', replace: 'answer = 42' });
    assert.strictEqual(res.success, true);
    assert.match(fs.readFileSync(path.join(root, 'src/app.ts'), 'utf8'), /answer = 42/);
  });

  await test('edit_file refuses an ambiguous find', async () => {
    fs.writeFileSync(path.join(root, 'dup.txt'), 'aa\naa\n');
    const res = await call('edit_file', { path: 'dup.txt', find: 'aa', replace: 'bb' });
    assert.strictEqual(res.success, false);
    assert.match(res.error.message, /appears 2 times/);
  });

  await test('edit_file fails cleanly when the text is absent', async () => {
    const res = await call('edit_file', { path: 'src/app.ts', find: 'not here at all', replace: 'x' });
    assert.strictEqual(res.error.code, 'not_found');
  });

  await test('delete_file sends the file to the trash', async () => {
    fs.writeFileSync(path.join(root, 'gone.txt'), 'bye');
    const res = await call('delete_file', { path: 'gone.txt' });
    assert.strictEqual(res.success, true);
    assert.strictEqual(res.data.trashed, true);
    assert.strictEqual(fs.existsSync(path.join(root, 'gone.txt')), false);
  });

  await test('delete_file needs recursion for directories', async () => {
    fs.mkdirSync(path.join(root, 'tree/inner'), { recursive: true });
    const res = await call('delete_file', { path: 'tree' });
    assert.strictEqual(res.success, false);
    assert.ok(fs.existsSync(path.join(root, 'tree')));
  });

  /* ------------------------------------------------------------ */
  group('bridge · http + websocket');

  const port = 5900 + Math.floor(Math.random() * 200);
  const bridgeToken = 'test-token-' + Math.random().toString(36).slice(2);
  const bridge = createBridge({ port, token: bridgeToken, quiet: true });
  await new Promise((resolve) => bridge.server.listen(port, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${port}`;

  const post = (route, body, token = bridgeToken) =>
    fetch(base + route, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...(token ? { 'x-kage-token': token } : {}) },
      body: JSON.stringify(body),
    }).then(async (r) => ({ status: r.status, body: await r.json() }));

  await test('health answers without a token', async () => {
    const res = await fetch(base + '/v1/health').then((r) => r.json());
    assert.strictEqual(res.ok, true);
    assert.strictEqual(res.protocol, P.PROTOCOL_VERSION);
    assert.strictEqual(res.agentConnected, false);
  });

  await test('tool calls without a token are rejected', async () => {
    const res = await post('/v1/tool', { tool: 'read_file', args: { path: 'x' } }, null);
    assert.strictEqual(res.status, 401);
    assert.strictEqual(res.body.error.code, 'unauthorized');
  });

  await test('tool calls with a wrong token are rejected', async () => {
    const res = await post('/v1/tool', { tool: 'read_file', args: { path: 'x' } }, 'nope');
    assert.strictEqual(res.status, 401);
  });

  await test('unknown tools are rejected', async () => {
    const res = await post('/v1/tool', { tool: 'drop_tables', args: {} });
    assert.strictEqual(res.status, 400);
    assert.strictEqual(res.body.error.code, 'unknown_tool');
  });

  await test('calls fail fast when no agent is connected', async () => {
    const res = await post('/v1/tool', { tool: 'read_file', args: { path: 'src/app.ts' } });
    assert.strictEqual(res.body.success, false);
    assert.strictEqual(res.body.error.code, 'agent_offline');
  });

  const agent = await new Promise((resolve, reject) => {
    const socket = new WebSocket(`ws://127.0.0.1:${port}/v1/agent?token=${bridgeToken}&workspace=${encodeURIComponent(root)}`);
    socket.on('open', () => resolve(socket));
    socket.on('error', reject);
  });

  await test('a bad token cannot open the agent socket', async () => {
    await new Promise((resolve) => {
      const socket = new WebSocket(`ws://127.0.0.1:${port}/v1/agent?token=wrong`);
      socket.on('error', () => resolve());
      socket.on('open', () => {
        socket.close();
        throw new Error('socket should not have opened');
      });
    });
  });

  agent.on('message', (raw) => {
    const frame = JSON.parse(raw.toString());
    if (frame.type !== P.AGENT.TOOL_REQUEST) return;
    if (frame.tool === 'read_file') {
      agent.send(
        JSON.stringify({
          type: P.AGENT.TOOL_RESULT,
          id: frame.id,
          result: P.ok({ path: frame.args.path, content: 'from agent', bytes: 10 }),
        }),
      );
    } else {
      agent.send(
        JSON.stringify({
          type: P.AGENT.TOOL_RESULT,
          id: frame.id,
          result: P.fail('denied', 'agent said no'),
        }),
      );
    }
  });

  await new Promise((r) => setTimeout(r, 120));

  await test('status reports the connected agent', async () => {
    const res = await fetch(base + '/v1/status', { headers: { 'x-kage-token': bridgeToken } }).then((r) => r.json());
    assert.strictEqual(res.data.agent.connected, true);
  });

  await test('a tool call round-trips through the agent', async () => {
    const res = await post('/v1/tool', { tool: 'read_file', args: { path: 'src/app.ts' }, sessionId: 'roundtrip' });
    assert.strictEqual(res.body.success, true);
    assert.strictEqual(res.body.data.content, 'from agent');
    assert.ok(res.body.meta.durationMs >= 0);
  });

  await test('an agent failure is returned verbatim', async () => {
    const res = await post('/v1/tool', { tool: 'write_file', args: { path: 'x', content: 'y' } });
    assert.strictEqual(res.body.success, false);
    assert.strictEqual(res.body.error.code, 'denied');
  });

  await test('invalid arguments never reach the agent', async () => {
    const res = await post('/v1/tool', { tool: 'write_file', args: { path: 'x' } });
    assert.strictEqual(res.status, 400);
    assert.strictEqual(res.body.error.code, 'invalid_args');
  });

  await test('the agent loop is capped per session', async () => {
    const sessionId = 'cap-session';
    let last;
    for (let i = 0; i < P.LIMITS.maxLoopIterations + 1; i += 1) {
      last = await post('/v1/tool', { tool: 'read_file', args: { path: 'a' }, sessionId });
    }
    assert.strictEqual(last.body.success, false);
    assert.strictEqual(last.body.error.code, 'iteration_cap');
  });

  await test('resetting a session restores the budget', async () => {
    await post('/v1/session/reset', { sessionId: 'cap-session' });
    const res = await post('/v1/tool', { tool: 'read_file', args: { path: 'a' }, sessionId: 'cap-session' });
    assert.strictEqual(res.body.success, true);
  });

  const events = await new Promise((resolve, reject) => {
    const socket = new WebSocket(`ws://127.0.0.1:${port}/v1/events?token=${bridgeToken}`);
    const frames = [];
    socket.on('message', (raw) => frames.push(JSON.parse(raw.toString())));
    socket.on('open', () => setTimeout(() => resolve({ socket, frames }), 150));
    socket.on('error', reject);
  });

  await test('the dashboard socket receives a snapshot', () => {
    const snapshot = events.frames.find((f) => f.type === 'snapshot');
    assert.ok(snapshot, 'no snapshot frame');
    assert.strictEqual(snapshot.payload.agent.connected, true);
    assert.ok(Array.isArray(snapshot.payload.log));
  });

  await test('activity is broadcast live', async () => {
    await post('/v1/tool', { tool: 'read_file', args: { path: 'live.ts' }, sessionId: 'live' });
    await new Promise((r) => setTimeout(r, 120));
    const kinds = events.frames.map((f) => f.type);
    assert.ok(kinds.includes('tool_start'), 'no tool_start frame');
    assert.ok(kinds.includes('tool_end'), 'no tool_end frame');
  });

  await test('the dashboard html carries the token inline', async () => {
    const html = await fetch(base + '/').then((r) => r.text());
    assert.match(html, /name="kage-token" content="[^"]+"/);
    assert.doesNotMatch(html, /__KAGE_TOKEN__/);
  });

  await test('static assets are served with the right type', async () => {
    const css = await fetch(base + '/styles.css');
    assert.strictEqual(css.status, 200);
    assert.match(css.headers.get('content-type'), /text\/css/);
  });

  await test('log entries carry a monotonic id and honour since', async () => {
    const all = await fetch(base + '/v1/log', { headers: { 'x-kage-token': bridgeToken } }).then((r) => r.json());
    const ids = all.data.entries.map((e) => e.id);
    assert.ok(ids.length > 0);
    assert.strictEqual(ids[0], 1);
    assert.deepStrictEqual(ids, ids.slice().sort((a, b) => a - b));
    const tail = await fetch(base + '/v1/log?since=' + (ids[ids.length - 1] - 1), {
      headers: { 'x-kage-token': bridgeToken },
    }).then((r) => r.json());
    assert.ok(tail.data.entries.length >= 1);
    assert.ok(tail.data.entries.every((e) => e.id > ids[ids.length - 1] - 1));
  });

  await test('log entries distinguish the call id from the sequence id', async () => {
    const res = await fetch(base + '/v1/log', { headers: { 'x-kage-token': bridgeToken } }).then((r) => r.json());
    const start = res.data.entries.find((e) => e.type === 'tool_start');
    assert.ok(start, 'no tool_start entry');
    assert.strictEqual(typeof start.id, 'number');
    assert.strictEqual(typeof start.callId, 'string');
    assert.notStrictEqual(start.id, start.callId);
  });

  await test('unknown routes under /v1 return 404 with the envelope', async () => {
    const res = await fetch(base + '/v1/nope', { headers: { 'x-kage-token': bridgeToken } }).then((r) => r.json());
    assert.strictEqual(res.error.code, 'not_found');
  });

  agent.close();
  events.socket.close();
  await bridge.shutdown();
  await fsp.rm(root, { recursive: true, force: true });

  /* ------------------------------------------------------------ */
  process.stdout.write(`\n${passed} passed, ${failures.length} failed\n`);
  if (failures.length > 0) {
    for (const f of failures) process.stdout.write(`\n${f.name}\n${f.err.stack}\n`);
    process.exit(1);
  }
  process.exit(0);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
