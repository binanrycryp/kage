#!/usr/bin/env node
'use strict';

/**
 * A stand-in for the VS Code extension.
 *
 * Useful when working on the bridge or the dashboard without an editor:
 * it speaks the same agent protocol and serves read-only tools from a folder.
 *
 *   node scripts/fake-agent.js --root . --token <token>
 */

const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const WebSocket = require('../local-bridge/node_modules/ws');

const P = require('../shared/protocol');
const { resolveInside, toWorkspacePath } = require('../shared/paths');

const args = process.argv.slice(2);
const arg = (name, fallback) => {
  const i = args.indexOf('--' + name);
  return i >= 0 && args[i + 1] ? args[i + 1] : fallback;
};

const root = path.resolve(arg('root', process.cwd()));
const port = Number(arg('port', process.env.KAGE_PORT || P.DEFAULT_PORT));
const token =
  arg('token', process.env.KAGE_TOKEN) ||
  (() => {
    try {
      return fs.readFileSync(path.join(__dirname, '..', 'local-bridge', '.kage', 'token'), 'utf8').trim();
    } catch {
      return '';
    }
  })();

if (!token) {
  console.error('no token: pass --token or start the bridge once');
  process.exit(1);
}

const url = `ws://127.0.0.1:${port}/v1/agent?token=${encodeURIComponent(token)}&workspace=${encodeURIComponent(root)}&workspaceName=${encodeURIComponent(path.basename(root))}&version=demo`;

const socket = new WebSocket(url);

socket.on('open', () => {
  console.log(`fake agent connected · ${root}`);
  console.log('read-only tools are served; writes are refused');
});

socket.on('close', () => {
  console.log('bridge closed the connection');
  process.exit(0);
});

socket.on('error', (err) => {
  console.error('cannot reach the bridge:', err.message);
  process.exit(1);
});

socket.on('message', async (raw) => {
  let frame;
  try {
    frame = JSON.parse(raw.toString());
  } catch {
    return;
  }

  if (frame.type === P.AGENT.PING) {
    socket.send(JSON.stringify({ type: P.AGENT.PONG, ts: Date.now() }));
    return;
  }
  if (frame.type !== P.AGENT.TOOL_REQUEST) return;

  const result = await run(frame.tool, frame.args || {});
  socket.send(JSON.stringify({ type: P.AGENT.TOOL_RESULT, id: frame.id, result }));
});

setInterval(() => {
  if (socket.readyState === WebSocket.OPEN) {
    socket.send(
      JSON.stringify({
        type: P.AGENT.HELLO,
        info: { workspace: root, workspaceName: path.basename(root), autoApprove: false, version: 'demo' },
      }),
    );
  }
}, 20000);

async function run(tool, args) {
  try {
    if (P.isMutating(tool)) {
      return P.fail('denied', 'the demo agent is read-only — use the VS Code extension for writes');
    }
    const abs = resolveInside(root, String(args.path || '.'), { allowMissing: tool === 'write_file' });
    const rel = toWorkspacePath(root, abs);

    switch (tool) {
      case 'read_file': {
        const stat = await fsp.stat(abs);
        if (stat.isDirectory()) return P.fail('invalid_args', 'that is a directory');
        const text = await fsp.readFile(abs, 'utf8');
        return P.ok({ path: rel, bytes: stat.size, content: text.slice(0, 20000), truncated: text.length > 20000 });
      }
      case 'list_directory': {
        const depth = Math.min(Number(args.depth) || 1, 3);
        const entries = [];
        const walk = async (dir, level) => {
          for (const item of await fsp.readdir(dir, { withFileTypes: true })) {
            if (item.name.startsWith('.') || item.name === 'node_modules') continue;
            const full = path.join(dir, item.name);
            entries.push({
              name: item.name,
              path: toWorkspacePath(root, full) + (item.isDirectory() ? '/' : ''),
              type: item.isDirectory() ? 'dir' : 'file',
            });
            if (item.isDirectory() && level < depth) await walk(full, level + 1);
          }
        };
        await walk(abs, 1);
        return P.ok({ path: rel, count: entries.length, entries: entries.slice(0, 200) });
      }
      case 'search_files': {
        const needle = String(args.query || '').toLowerCase();
        const hits = [];
        const walk = async (dir) => {
          for (const item of await fsp.readdir(dir, { withFileTypes: true })) {
            if (hits.length >= 50) return;
            if (item.name.startsWith('.') || item.name === 'node_modules') continue;
            const full = path.join(dir, item.name);
            if (item.isDirectory()) await walk(full);
            else if (item.name.toLowerCase().includes(needle)) hits.push({ path: toWorkspacePath(root, full) });
          }
        };
        await walk(abs);
        return P.ok({ query: args.query, count: hits.length, results: hits });
      }
      case 'get_file_info': {
        const stat = await fsp.stat(abs);
        return P.ok({
          path: rel,
          type: stat.isDirectory() ? 'dir' : 'file',
          size: stat.size,
          modified: new Date(stat.mtimeMs).toISOString(),
        });
      }
      default:
        return P.fail('unknown_tool', `demo agent does not implement ${tool}`);
    }
  } catch (err) {
    return P.fail(err.code === 'not_found' ? 'not_found' : 'bad_request', err.message);
  }
}
