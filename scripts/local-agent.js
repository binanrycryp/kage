#!/usr/bin/env node
'use strict';

/**
 * Local agent: run the VS Code extension's real tool code from a terminal,
 * without installing or launching VS Code.
 *
 * It loads the compiled ToolRunner (vscode-extension/out/tools.js) and stubs the
 * small slice of the `vscode` API it needs:
 *   - confirmations become terminal prompts
 *   - `workspace.fs.delete({useTrash:true})` moves the file to .kage-trash/
 *
 * Because it is the same code path, path guards, argument validation and the
 * edit-ambiguity checks behave exactly as they do inside the editor.
 *
 *   node scripts/local-agent.js --root ./some-project
 *   node scripts/local-agent.js --root ./some-project --yes   # auto-approve
 */

const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const Module = require('node:module');
const readline = require('node:readline');

const P = require('../shared/protocol');

/* ── arguments ────────────────────────────────────────────────── */

const argv = process.argv.slice(2);
const arg = (name, fallback) => {
  const i = argv.indexOf('--' + name);
  return i >= 0 && argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[i + 1] : fallback;
};
const flag = (name) => argv.includes('--' + name);

if (flag('help') || flag('h')) {
  console.log(`Kage local agent — run tools without VS Code

  --root <dir>   folder the agent is allowed to touch (required)
  --port <n>     bridge port (default 5731 or KAGE_PORT)
  --token <t>    bridge token (default: local-bridge/.kage/token)
  --yes          approve every write/edit/delete without asking
`);
  process.exit(0);
}

const root = path.resolve(arg('root', ''));
if (!arg('root')) {
  console.error('missing --root <dir>');
  process.exit(1);
}
if (!fs.existsSync(root)) {
  console.error('root does not exist:', root);
  process.exit(1);
}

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
  console.error('no token: start the bridge once, or pass --token');
  process.exit(1);
}

/* ── compiled tools ───────────────────────────────────────────── */

const toolsPath = path.join(__dirname, '..', 'vscode-extension', 'out', 'tools.js');
if (!fs.existsSync(toolsPath)) {
  console.error('the extension is not compiled yet. run: npm run compile');
  process.exit(1);
}

const autoYes = flag('yes');
const trashDir = path.join(root, '.kage-trash');
let alwaysAllow = false;

const vscodeStub = {
  workspace: {
    fs: {
      // The real extension asks VS Code to use the OS trash; here a quarantine
      // folder stands in, so a delete is still recoverable.
      delete: async (uri, opts) => {
        const target = uri.fsPath;
        const stamp = new Date().toISOString().replace(/[:.]/g, '-');
        const dest = path.join(trashDir, `${stamp}-${path.basename(target)}`);
        await fsp.mkdir(trashDir, { recursive: true });
        await fsp.rename(target, dest);
        void opts;
      },
    },
    getConfiguration: () => ({ get: (_key, fallback) => fallback, update: async () => undefined }),
  },
  window: {
    showWarningMessage: async () => (autoYes ? 'Allow once' : 'Deny'),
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

const { ToolRunner } = require(toolsPath);

/* ── terminal confirmation ────────────────────────────────────── */

let rl = null;
function ask(summary) {
  return new Promise((resolve) => {
    if (autoYes || alwaysAllow) {
      resolve(true);
      return;
    }
    if (!process.stdin.isTTY) {
      // No terminal to ask in, so the safe answer is no.
      resolve(false);
      return;
    }
    if (!rl) rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    rl.question(`\n  allow? ${summary}\n  [y] once  [a] always  [n] deny  > `, (answer) => {
      const choice = answer.trim().toLowerCase();
      if (choice === 'a') {
        alwaysAllow = true;
        resolve(true);
        return;
      }
      resolve(choice === 'y' || choice === 'yes');
    });
  });
}

/* ── wire up the runner ───────────────────────────────────────── */

const log = { appendLine: (line) => console.log('  ' + line) };
const rootUri = {
  fsPath: root,
  path: root,
  with: (patch) => ({ fsPath: patch.path, path: patch.path }),
};

const runner = new ToolRunner({
  root: rootUri,
  rootPath: root,
  confirm: (tool, summary) => ask(`${tool} ${summary}`),
  log,
});

const WebSocket = require('../local-bridge/node_modules/ws');
const url =
  `ws://127.0.0.1:${port}/v1/agent?token=${encodeURIComponent(token)}` +
  `&workspace=${encodeURIComponent(root)}&workspaceName=${encodeURIComponent(path.basename(root))}` +
  `&autoApprove=${autoYes || alwaysAllow}&version=local`;

const socket = new WebSocket(url);

socket.on('open', () => {
  console.log(`\n  kage local agent`);
  console.log(`  root   ${root}`);
  console.log(`  bridge 127.0.0.1:${port}`);
  console.log(`  mode   ${autoYes ? 'auto-approve' : 'ask before writes'}`);
  console.log('  waiting for tool calls…  (ctrl-c to stop)\n');
});

socket.on('error', (err) => {
  console.error('cannot reach the bridge:', err.message);
  process.exit(1);
});

socket.on('close', () => {
  console.log('bridge closed the connection');
  process.exit(0);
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

  const label = P.describeCall(frame.tool, frame.args);
  console.log(`→ ${frame.tool} ${label}`);

  const result = await runner.run(frame.tool, frame.args || {});
  const status = result.success ? 'ok' : result.error.code;
  console.log(`← ${status}${result.meta && result.meta.durationMs != null ? ` (${result.meta.durationMs}ms)` : ''}`);

  socket.send(JSON.stringify({ type: P.AGENT.TOOL_RESULT, id: frame.id, result }));
});

process.on('SIGINT', () => {
  if (rl) rl.close();
  socket.close();
  process.exit(0);
});
