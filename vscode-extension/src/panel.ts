import * as vscode from 'vscode';

export type PanelCall = {
  id: string;
  tool: string;
  summary: string;
  status: 'running' | 'ok' | 'error';
  detail?: string;
  durationMs?: number;
  at: number;
};

export type PanelState = {
  connected: boolean;
  workspace: string | null;
  workspaceName: string | null;
  autoApprove: boolean;
  tokenMask: string | null;
  bridgeBase: string;
  version: string;
  calls?: PanelCall[];
  note?: string;
};

/**
 * Side panel: the same status the dashboard shows, without leaving the editor.
 * Plain webview HTML, Open Mono Light 300, one postMessage channel.
 */
export class StatusPanel implements vscode.Disposable {
  static current: StatusPanel | undefined;

  private panel: vscode.WebviewPanel;
  private state: PanelState & { calls: PanelCall[] };
  private disposables: vscode.Disposable[] = [];

  static show(context: vscode.ExtensionContext, state: PanelState): StatusPanel {
    if (StatusPanel.current) {
      StatusPanel.current.update(state);
      StatusPanel.current.panel.reveal(vscode.ViewColumn.Beside, true);
      return StatusPanel.current;
    }
    const panel = vscode.window.createWebviewPanel('kageStatus', 'Kage', vscode.ViewColumn.Beside, {
      enableScripts: true,
      retainContextWhenHidden: true,
      localResourceRoots: [vscode.Uri.joinPath(context.extensionUri, 'media')],
    });
    StatusPanel.current = new StatusPanel(panel, context, state);
    return StatusPanel.current;
  }

  private constructor(
    panel: vscode.WebviewPanel,
    private readonly context: vscode.ExtensionContext,
    state: PanelState,
  ) {
    this.panel = panel;
    this.state = { ...state, calls: state.calls || [] };
    this.panel.webview.html = this.html();
    this.panel.iconPath = vscode.Uri.joinPath(context.extensionUri, 'media', 'kage.svg');

    this.panel.webview.onDidReceiveMessage(
      (msg) => {
        if (!msg || typeof msg !== 'object') return;
        switch (msg.type) {
          case 'command':
            if (typeof msg.command === 'string' && msg.command.startsWith('kage.')) {
              vscode.commands.executeCommand(msg.command, ...(Array.isArray(msg.args) ? msg.args : []));
            }
            break;
          case 'ready':
            this.push();
            break;
          default:
            break;
        }
      },
      undefined,
      this.disposables,
    );

    this.panel.onDidDispose(
      () => {
        StatusPanel.current = undefined;
        this.dispose();
      },
      undefined,
      this.disposables,
    );
  }

  update(patch: Partial<PanelState>): void {
    // `calls` is owned by the panel so a status refresh never clears the list.
    const { calls, ...rest } = patch;
    this.state = { ...this.state, ...rest };
    this.push();
  }

  addCall(call: PanelCall): void {
    const calls = [call, ...this.state.calls].slice(0, 60);
    this.update({ calls });
  }

  updateCall(id: string, patch: Partial<PanelCall>): void {
    const calls = this.state.calls.map((c) => (c.id === id ? { ...c, ...patch } : c));
    this.update({ calls });
  }

  private push(): void {
    void this.panel.webview.postMessage({ type: 'state', state: this.state });
  }

  private html(): string {
    const font = this.panel.webview.asWebviewUri(
      vscode.Uri.joinPath(this.context.extensionUri, 'media', 'OpenMono-Light.woff2'),
    );
    const nonce = makeNonce();
    const csp = [
      "default-src 'none'",
      `font-src ${this.panel.webview.cspSource}`,
      `style-src ${this.panel.webview.cspSource} 'unsafe-inline'`,
      `script-src 'nonce-${nonce}'`,
    ].join('; ');

    return /* html */ `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta http-equiv="Content-Security-Policy" content="${csp}" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<style>
  @font-face {
    font-family: 'Open Mono';
    src: url('${font}') format('woff2');
    font-weight: 300;
    font-display: swap;
  }
  :root {
    --line: color-mix(in srgb, var(--vscode-foreground) 12%, transparent);
    --panel: color-mix(in srgb, var(--vscode-foreground) 4%, transparent);
    --muted: color-mix(in srgb, var(--vscode-foreground) 55%, transparent);
    --dim: color-mix(in srgb, var(--vscode-foreground) 38%, transparent);
    --ok: #9fd9a8;
    --bad: #e39a94;
    --warn: #e3c88a;
  }
  * { box-sizing: border-box; }
  body {
    margin: 0;
    padding: 20px 20px 32px;
    background: var(--vscode-editor-background);
    color: var(--vscode-foreground);
    font-family: 'Open Mono', var(--vscode-editor-font-family, monospace);
    font-weight: 300;
    font-size: 12px;
    line-height: 1.65;
  }
  header { display: flex; align-items: center; justify-content: space-between; gap: 12px; padding-bottom: 16px; border-bottom: 1px solid var(--line); }
  .title { display: flex; align-items: center; gap: 10px; }
  .mark { width: 26px; height: 26px; display: grid; place-items: center; border: 1px solid var(--line); border-radius: 8px; }
  .mark svg { width: 16px; height: 16px; }
  .name { letter-spacing: 0.16em; font-size: 13px; }
  .sub { display: block; font-size: 9px; letter-spacing: 0.1em; color: var(--dim); }
  .pill { display: inline-flex; align-items: center; gap: 6px; padding: 4px 10px; border: 1px solid var(--line); border-radius: 999px; font-size: 10px; letter-spacing: 0.07em; color: var(--muted); }
  .pill i { width: 5px; height: 5px; border-radius: 50%; background: var(--dim); }
  .pill.on { color: var(--ok); border-color: color-mix(in srgb, var(--ok) 35%, transparent); }
  .pill.on i { background: var(--ok); box-shadow: 0 0 8px var(--ok); }
  .grid { display: grid; grid-template-columns: 1fr 1fr; gap: 8px; margin: 16px 0; }
  .cell { padding: 10px 12px; border: 1px solid var(--line); border-radius: 8px; background: var(--panel); min-width: 0; }
  .cell span { display: block; font-size: 8.5px; letter-spacing: 0.14em; text-transform: uppercase; color: var(--dim); margin-bottom: 4px; }
  .cell strong { font-weight: 300; font-size: 11.5px; word-break: break-all; }
  .actions { display: flex; flex-wrap: wrap; gap: 6px; margin-bottom: 18px; }
  button {
    font-family: inherit; font-weight: 300; font-size: 10.5px; letter-spacing: 0.05em;
    padding: 6px 11px; border-radius: 6px; cursor: pointer;
    color: var(--vscode-foreground); background: var(--vscode-button-secondaryBackground, transparent);
    border: 1px solid var(--line);
  }
  button:hover { background: color-mix(in srgb, var(--vscode-foreground) 9%, transparent); }
  button.primary { background: var(--vscode-button-background); color: var(--vscode-button-foreground); border-color: transparent; }
  h2 { font-size: 10px; font-weight: 300; letter-spacing: 0.14em; text-transform: uppercase; color: var(--dim); margin: 0 0 8px; }
  .calls { display: flex; flex-direction: column; border: 1px solid var(--line); border-radius: 8px; overflow: hidden; }
  .call { display: grid; grid-template-columns: 1fr auto; gap: 10px; padding: 8px 12px; border-bottom: 1px solid var(--line); animation: in 180ms ease; }
  .call:last-child { border-bottom: none; }
  @keyframes in { from { opacity: 0; } to { opacity: 1; } }
  .call b { font-weight: 300; font-size: 11.5px; }
  .call em { display: block; font-style: normal; font-size: 10px; color: var(--muted); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; max-width: 46ch; }
  .call .meta { font-size: 9px; color: var(--dim); text-align: right; white-space: nowrap; }
  .call .meta s { display: block; text-decoration: none; }
  .ok { color: var(--ok); } .err { color: var(--bad); } .run { color: var(--warn); }
  .empty { padding: 28px 12px; text-align: center; color: var(--dim); font-size: 10.5px; }
  footer { margin-top: 18px; padding-top: 14px; border-top: 1px solid var(--line); display: flex; flex-wrap: wrap; gap: 10px 16px; font-size: 9px; color: var(--dim); letter-spacing: 0.04em; }
  .note { margin: 0 0 12px; padding: 8px 11px; border: 1px solid color-mix(in srgb, var(--warn) 30%, transparent); border-radius: 7px; color: var(--warn); font-size: 10px; }
</style>
</head>
<body>
  <header>
    <div class="title">
      <div class="mark" aria-hidden="true"><svg viewBox="0 0 32 32" fill="currentColor"><path d="M9 23V9h2.6v6.2L17.6 9H21l-6.4 6.6L21 23h-3.4l-5-6.4V23H9Z"/></svg></div>
      <div><span class="name">kage</span><span class="sub" id="ver">bridge panel</span></div>
    </div>
    <div class="pill" id="pill"><i></i><span id="pill-text">offline</span></div>
  </header>

  <p class="note" id="note" hidden></p>

  <div class="grid">
    <div class="cell"><span>workspace</span><strong id="ws">—</strong></div>
    <div class="cell"><span>bridge</span><strong id="bridge">—</strong></div>
    <div class="cell"><span>auto-approve</span><strong id="auto">off</strong></div>
    <div class="cell"><span>token</span><strong id="token">not set</strong></div>
  </div>

  <div class="actions">
    <button class="primary" data-cmd="kage.connect">connect</button>
    <button data-cmd="kage.disconnect">disconnect</button>
    <button data-cmd="kage.setToken">set token</button>
    <button data-cmd="kage.toggleAutoApprove">toggle auto-approve</button>
    <button data-cmd="kage.openDashboard">dashboard</button>
  </div>

  <h2>Recent tool calls</h2>
  <div class="calls" id="calls"><div class="empty">No calls yet. Ask the AI to read a file.</div></div>

  <footer>
    <span>loopback only</span><span>workspace-scoped paths</span><span>trash instead of delete</span><span>capped loop</span>
  </footer>

<script nonce="${nonce}">
  const vscode = acquireVsCodeApi();
  const $ = (id) => document.getElementById(id);
  let state = { calls: [] };

  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  }

  function render() {
    const pill = $('pill');
    pill.classList.toggle('on', !!state.connected);
    $('pill-text').textContent = state.connected ? 'connected' : 'offline';
    $('ws').textContent = state.workspaceName || state.workspace || 'no folder';
    $('bridge').textContent = state.bridgeBase || '—';
    $('auto').textContent = state.autoApprove ? 'on' : 'off';
    $('token').textContent = state.tokenMask || 'not set';
    $('ver').textContent = 'v' + (state.version || '0.1.0');
    const note = $('note');
    if (state.note) { note.hidden = false; note.textContent = state.note; } else { note.hidden = true; }

    const list = $('calls');
    if (!state.calls || state.calls.length === 0) {
      list.innerHTML = '<div class="empty">No calls yet. Ask the AI to read a file.</div>';
      return;
    }
    list.innerHTML = state.calls.map((c) => {
      const cls = c.status === 'ok' ? 'ok' : c.status === 'error' ? 'err' : 'run';
      const label = c.status === 'running' ? 'running' : c.status === 'ok' ? 'ok' : 'failed';
      const dur = c.durationMs != null ? '<s>' + Math.round(c.durationMs) + 'ms</s>' : '';
      return '<div class="call"><div><b>' + esc(c.tool) + '</b><em>' + esc(c.detail || c.summary || '') + '</em></div>' +
        '<div class="meta"><span class="' + cls + '">' + label + '</span>' + dur + '</div></div>';
    }).join('');
  }

  for (const btn of document.querySelectorAll('button[data-cmd]')) {
    btn.addEventListener('click', () => vscode.postMessage({ type: 'command', command: btn.dataset.cmd }));
  }

  window.addEventListener('message', (event) => {
    const msg = event.data;
    if (msg && msg.type === 'state') {
      state = msg.state;
      render();
    }
  });

  vscode.postMessage({ type: 'ready' });
  render();
</script>
</body>
</html>`;
  }

  dispose(): void {
    for (const d of this.disposables) d.dispose();
    this.disposables = [];
  }
}

function makeNonce(): string {
  const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
  let out = '';
  for (let i = 0; i < 32; i += 1) out += chars.charAt(Math.floor(Math.random() * chars.length));
  return out;
}
