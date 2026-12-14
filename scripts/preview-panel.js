#!/usr/bin/env node
'use strict';

/**
 * Render the VS Code panel HTML outside the editor so its layout can be checked
 * in a normal browser. Stubs the small slice of the `vscode` API the panel uses.
 *
 *   node scripts/preview-panel.js            → writes .tmp/panel-preview.html
 */

const fs = require('node:fs');
const path = require('node:path');
const Module = require('node:module');

const root = path.resolve(__dirname, '..');
const out = path.join(root, 'vscode-extension', 'out');

if (!fs.existsSync(path.join(out, 'panel.js'))) {
  console.error('compile the extension first: npm run compile');
  process.exit(1);
}

const dispose = () => undefined;

const stub = {
  window: { createWebviewPanel: () => panel, showInformationMessage: dispose },
  Uri: { joinPath: (base, ...parts) => ({ fsPath: path.join(base.fsPath, ...parts) }) },
  ViewColumn: { Beside: 2 },
  Disposable: class {},
  commands: { executeCommand: dispose },
};

const panel = {
  reveal: dispose,
  onDidDispose: () => ({ dispose }),
  dispose,
  iconPath: null,
  webview: {
    cspSource: 'vscode-resource:',
    asWebviewUri: (uri) => 'file://' + uri.fsPath.replace(/\\/g, '/'),
    postMessage: () => Promise.resolve(true),
    onDidReceiveMessage: () => ({ dispose }),
    set html(value) {
      this._html = value;
    },
    get html() {
      return this._html;
    },
  },
};

const originalResolve = Module._resolveFilename;
Module._resolveFilename = function (request, ...rest) {
  if (request === 'vscode') return 'vscode-stub';
  return originalResolve.call(this, request, ...rest);
};
require.cache['vscode-stub'] = { id: 'vscode-stub', filename: 'vscode-stub', loaded: true, exports: stub };

const { StatusPanel } = require(path.join(out, 'panel.js'));
const context = { extensionUri: { fsPath: path.join(root, 'vscode-extension') }, subscriptions: [] };

const state = {
  connected: true,
  workspace: 'C:/work/example-app',
  workspaceName: 'example-app',
  autoApprove: false,
  tokenMask: 'aj5W…nUlw',
  bridgeBase: 'http://127.0.0.1:5731',
  version: '0.1.0',
  calls: [
    { id: '1', tool: 'read_file', summary: 'src/app.ts', status: 'ok', detail: 'src/app.ts', durationMs: 12, at: Date.now() },
    { id: '2', tool: 'edit_file', summary: 'src/app.ts (replace one)', status: 'error', detail: '"find" appears 2 times', durationMs: 4, at: Date.now() },
    { id: '3', tool: 'search_files', summary: 'content "bridge" in .', status: 'ok', detail: 'ok', durationMs: 31, at: Date.now() },
  ],
};

StatusPanel.show(context, state);

let html = panel.webview.html;

// Give the preview the editor's theme variables so colours resolve.
const theme = `<style>
  :root {
    --vscode-editor-background: #0f1013;
    --vscode-foreground: #e8e6e0;
    --vscode-button-background: #e8e6e0;
    --vscode-button-foreground: #0b0b0c;
    --vscode-button-secondaryBackground: #17181c;
    --vscode-editor-font-family: 'Open Mono', monospace;
  }
  body { max-width: 420px; }
</style>`;
html = html.replace('</head>', theme + '</head>');

// The preview has no extension host: swap the CSP for a tiny shim that answers
// the panel's `ready` message with the sample state.
html = html.replace(/<meta http-equiv="Content-Security-Policy"[^>]*>/, '');
html = html.replace(
  '<script nonce="',
  `<script>
    window.__state = ${JSON.stringify(state)};
    window.acquireVsCodeApi = () => ({
      postMessage(message) {
        if (message && message.type === 'ready') {
          window.dispatchEvent(new MessageEvent('message', { data: { type: 'state', state: window.__state } }));
        }
      },
      getState() { return undefined; },
      setState() {},
    });
  </script><script nonce="`,
);

const target = path.join(root, '.tmp', 'panel-preview.html');
fs.mkdirSync(path.dirname(target), { recursive: true });
fs.writeFileSync(target, html);
console.log('wrote', target);
