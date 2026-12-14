import * as vscode from 'vscode';
import { BridgeClient, logLine, ToolRequest } from './bridge';
import { Confirmer } from './confirm';
import { ToolRunner } from './tools';
import { PanelCall, PanelState, StatusPanel } from './panel';

const P = require('./vendor/protocol');

let output: vscode.OutputChannel;
let statusBar: vscode.StatusBarItem;
let client: BridgeClient;
let confirmer: Confirmer;
let runner: ToolRunner;
let panel: StatusPanel | undefined;
let connected = false;
let lastNote: string | undefined;
let inFlight = 0;

export function activate(context: vscode.ExtensionContext): void {
  output = vscode.window.createOutputChannel('Kage');
  context.subscriptions.push(output);

  statusBar = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 90);
  statusBar.command = 'kage.showPanel';
  statusBar.name = 'Kage';
  statusBar.text = '$(plug) kage';
  statusBar.tooltip = 'Kage: AI to VS Code bridge';
  statusBar.show();
  context.subscriptions.push(statusBar);

  confirmer = new Confirmer(
    () => client.autoApprove,
    output,
    async (enabled) => {
      await client.setAutoApprove(enabled);
      syncPanel();
    },
  );
  context.subscriptions.push({ dispose: () => confirmer.dispose() });

  runner = new ToolRunner({
    get root(): vscode.Uri {
      return activeFolder()!.uri;
    },
    get rootPath(): string {
      return activeFolder()!.uri.fsPath;
    },
    confirm: (tool: string, summary: string) => confirmer.ask(tool, summary),
    log: output,
  } as any);

  client = new BridgeClient(
    context,
    {
      onStatus: (isConnected, reason) => {
        connected = isConnected;
        lastNote = isConnected ? undefined : reason;
        paintStatus();
        syncPanel();
      },
      onTool: (request) => void handleTool(request),
      onLog: (level, message) => {
        logLine(output, level, message);
        if (level !== 'info') logToPanel(level, message);
      },
    },
    output,
  );
  context.subscriptions.push(client);

  register(context);

  if (vscode.workspace.getConfiguration('kage').get<boolean>('connectOnStartup', true)) {
    void client.connect();
  }

  context.subscriptions.push(
    vscode.workspace.onDidChangeWorkspaceFolders(() => {
      logLine(output, 'info', `workspace changed: ${activeFolder()?.name || 'none'}`);
      syncPanel();
      client.setAutoApprove(client.autoApprove);
    }),
  );

  context.subscriptions.push(
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (e.affectsConfiguration('kage.bridgeUrl')) {
        logLine(output, 'info', 'bridge url changed, reconnecting');
        client.disconnect();
        void client.connect();
      }
    }),
  );
}

export function deactivate(): void {
  client?.disconnect();
  StatusPanel.current?.dispose();
}

/* ── commands ──────────────────────────────────────────────────── */

function register(context: vscode.ExtensionContext): void {
  const cmd = (id: string, fn: (...args: unknown[]) => unknown) =>
    context.subscriptions.push(vscode.commands.registerCommand(id, fn));

  cmd('kage.connect', async () => {
    await client.connect();
    if (!client.connected) {
      vscode.window.showInformationMessage('Kage: bridge did not answer. Start it with `node local-bridge/server.js`.');
    }
  });

  cmd('kage.disconnect', () => client.disconnect());

  cmd('kage.setToken', async () => {
    const token = await client.promptForToken();
    if (token) {
      await client.disconnect();
      await client.connect();
      vscode.window.showInformationMessage('Kage: token saved.');
    }
  });

  cmd('kage.showPanel', () => {
    panel = StatusPanel.show(context, buildPanelState());
    return panel;
  });

  cmd('kage.toggleAutoApprove', async (explicit?: unknown) => {
    const next = typeof explicit === 'boolean' ? explicit : !client.autoApprove;
    await client.setAutoApprove(next);
    if (next) {
      const keep = await vscode.window.showWarningMessage(
        'Kage: auto-approve is on. The AI can now write, edit and delete files in this workspace without asking.',
        'Keep on',
        'Turn off',
      );
      if (keep !== 'Keep on') {
        await client.setAutoApprove(false);
        vscode.window.showInformationMessage('Kage: auto-approve off.');
      }
    }
    syncPanel();
  });

  cmd('kage.openDashboard', () => {
    void vscode.env.openExternal(vscode.Uri.parse(client.httpBase + '/'));
  });

  cmd('kage.resetSession', async () => {
    const token = await client.token();
    if (!token) return;
    try {
      const res = await fetch(`${client.httpBase}/v1/session/reset`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-kage-token': token },
        body: '{}',
      });
      if (res.ok) vscode.window.showInformationMessage('Kage: agent loop reset.');
      else vscode.window.showWarningMessage('Kage: bridge rejected the reset.');
    } catch {
      vscode.window.showWarningMessage('Kage: bridge is not reachable.');
    }
  });
}

/* ── tool execution ────────────────────────────────────────────── */

async function handleTool(request: ToolRequest): Promise<void> {
  const folder = activeFolder();
  if (!folder) {
    client.result(request.id, P.fail('no_workspace', 'open a folder in VS Code before using Kage'));
    return;
  }

  const call: PanelCall = {
    id: request.id,
    tool: request.tool,
    summary: P.describeCall(request.tool, request.args),
    status: 'running',
    at: Date.now(),
  };
  inFlight += 1;
  paintStatus();
  if (panel) panel.addCall(call);

  const started = Date.now();
  let result: any;
  try {
    result = await runner.run(request.tool, request.args);
  } catch (err) {
    result = P.fail('bad_request', (err as Error).message);
  }
  inFlight = Math.max(0, inFlight - 1);
  paintStatus();

  const ok = Boolean(result && result.success);
  const detail = ok
    ? result.data && typeof result.data === 'object' && 'path' in result.data
      ? String((result.data as any).path)
      : 'ok'
    : (result && result.error && result.error.message) || 'failed';

  logLine(output, ok ? 'info' : 'warn', `${request.tool} ${call.summary} → ${ok ? 'ok' : detail}`);
  if (panel) panel.update({ note: ok ? lastNote : detail });
  if (panel) {
    panel.updateCall(request.id, {
      status: ok ? 'ok' : 'error',
      detail,
      durationMs: Date.now() - started,
    });
  }

  client.result(request.id, result);
}

/* ── state helpers ─────────────────────────────────────────────── */

function activeFolder(): vscode.WorkspaceFolder | undefined {
  const folders = vscode.workspace.workspaceFolders || [];
  return folders.find((f) => f.uri.scheme === 'file');
}

function paintStatus(): void {
  if (!statusBar) return;
  if (connected) {
    const folder = activeFolder();
    statusBar.text = inFlight > 0 ? `$(sync~spin) kage · ${inFlight}` : '$(plug) kage';
    statusBar.tooltip = folder
      ? `Kage connected · ${folder.name}${client.autoApprove ? ' · auto-approve ON' : ''}`
      : 'Kage connected · no folder open';
    statusBar.backgroundColor = undefined;
  } else {
    statusBar.text = '$(debug-disconnect) kage';
    statusBar.tooltip = lastNote ? `Kage offline: ${lastNote}` : 'Kage offline';
    statusBar.backgroundColor = undefined;
  }
}

function syncPanel(): void {
  if (!panel) return;
  panel.update(buildPanelState());
}

function buildPanelState(): PanelState {
  const folder = activeFolder();
  return {
    connected,
    workspace: folder ? folder.uri.fsPath : null,
    workspaceName: folder ? folder.name : null,
    autoApprove: client ? client.autoApprove : false,
    tokenMask: client ? client.tokenMask : null,
    bridgeBase: client ? client.httpBase : 'http://127.0.0.1:5731',
    version: vscode.extensions.getExtension('kage.kage-vscode')?.packageJSON?.version || '0.1.0',
    note: lastNote,
  };
}

function logToPanel(level: string, message: string): void {
  if (!panel) return;
  panel.addCall({
    id: `log-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
    tool: level,
    summary: message,
    status: level === 'error' ? 'error' : 'ok',
    detail: message,
    at: Date.now(),
  });
}
