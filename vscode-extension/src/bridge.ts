import * as vscode from 'vscode';
import WebSocket from 'ws';

const P = require('./vendor/protocol');

export type AgentInfo = {
  workspace: string | null;
  workspaceName: string | null;
  autoApprove: boolean;
  version: string;
};

export type ToolRequest = {
  id: string;
  tool: string;
  args: Record<string, unknown>;
  sessionId?: string;
};

export type BridgeEvents = {
  onStatus: (connected: boolean, reason?: string) => void;
  onTool: (request: ToolRequest) => void;
  onLog: (level: 'info' | 'warn' | 'error', message: string) => void;
};

const BACKOFF_MS = [500, 1000, 2000, 4000, 8000, 15000];

export class BridgeClient implements vscode.Disposable {
  private socket: WebSocket | null = null;
  private retry = 0;
  private timer: NodeJS.Timeout | null = null;
  private heartbeat: NodeJS.Timeout | null = null;
  private wantConnected = false;
  private readonly output: vscode.OutputChannel;

  /** Masked tail of the stored token, for read-only display. */
  tokenMask: string | null = null;

  constructor(
    private readonly context: vscode.ExtensionContext,
    private readonly events: BridgeEvents,
    output: vscode.OutputChannel,
  ) {
    this.output = output;
  }

  get connected(): boolean {
    return this.socket !== null && this.socket.readyState === WebSocket.OPEN;
  }

  get bridgeBase(): string {
    const raw = vscode.workspace.getConfiguration('kage').get<string>('bridgeUrl') || 'ws://127.0.0.1:5731';
    return raw.replace(/\/+$/, '');
  }

  get httpBase(): string {
    return this.bridgeBase.replace(/^ws/, 'http');
  }

  async token(): Promise<string | undefined> {
    const stored = await this.context.secrets.get('kage.token');
    if (stored) {
      this.tokenMask = maskToken(stored);
      return stored;
    }
    return await this.promptForToken();
  }

  async promptForToken(): Promise<string | undefined> {
    const value = await vscode.window.showInputBox({
      title: 'Kage: auth token',
      prompt: 'Paste the token printed by the bridge, or read local-bridge/.kage/token',
      password: true,
      ignoreFocusOut: true,
      placeHolder: 'base64url token',
      validateInput: (input) => (input.trim().length >= 16 ? undefined : 'token looks too short'),
    });
    if (!value) return undefined;
    const trimmed = value.trim();
    await this.context.secrets.store('kage.token', trimmed);
    this.tokenMask = maskToken(trimmed);
    this.events.onLog('info', 'auth token stored');
    return trimmed;
  }

  async connect(): Promise<void> {
    if (this.connected) return;
    this.wantConnected = true;
    const token = await this.token();
    if (!token) {
      this.events.onStatus(false, 'no token');
      return;
    }
    this.open(token);
  }

  private open(token: string): void {
    this.clearTimer();
    const folder = vscode.workspace.workspaceFolders?.find((f) => f.uri.scheme === 'file');
    const params = new URLSearchParams({
      token,
      workspace: folder ? folder.uri.fsPath : '',
      workspaceName: folder ? folder.name : '',
      autoApprove: String(this.autoApprove),
      version: this.context.extension.packageJSON.version || '0.0.0',
    });
    const url = `${this.bridgeBase}/v1/agent?${params.toString()}`;

    try {
      const socket = new WebSocket(url, { handshakeTimeout: 4000 });
      this.socket = socket;

      socket.on('open', () => {
        this.retry = 0;
        this.events.onStatus(true);
        this.events.onLog('info', `connected to ${this.bridgeBase}`);
        this.startHeartbeat();
      });

      socket.on('message', (raw) => {
        let frame: any;
        try {
          frame = JSON.parse(raw.toString());
        } catch {
          return;
        }
        if (!frame || typeof frame !== 'object') return;
        if (frame.type === P.AGENT.HELLO_ACK) {
          this.events.onLog('info', `bridge protocol v${frame.protocol}`);
        } else if (frame.type === P.AGENT.TOOL_REQUEST) {
          this.events.onTool({ id: frame.id, tool: frame.tool, args: frame.args || {}, sessionId: frame.sessionId });
        } else if (frame.type === P.AGENT.PING) {
          this.send({ type: P.AGENT.PONG, ts: Date.now() });
        }
      });

      socket.on('error', (err) => {
        this.events.onLog('warn', `socket error: ${err.message}`);
      });

      socket.on('close', (code) => {
        this.stopHeartbeat();
        this.socket = null;
        const reason = code === 4000 ? 'replaced by another window' : 'bridge unreachable';
        this.events.onStatus(false, reason);
        if (this.wantConnected && code !== 4000) this.scheduleRetry(token);
      });
    } catch (err) {
      this.events.onLog('error', `connect failed: ${(err as Error).message}`);
      this.scheduleRetry(token);
    }
  }

  private scheduleRetry(token: string): void {
    if (!this.wantConnected) return;
    const delay = BACKOFF_MS[Math.min(this.retry, BACKOFF_MS.length - 1)];
    this.retry += 1;
    this.clearTimer();
    this.timer = setTimeout(() => {
      if (this.wantConnected) this.open(token);
    }, delay);
  }

  private clearTimer(): void {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
  }

  private startHeartbeat(): void {
    this.stopHeartbeat();
    this.heartbeat = setInterval(() => {
      if (this.socket && this.socket.readyState === WebSocket.OPEN) this.socket.ping();
    }, 20000);
  }

  private stopHeartbeat(): void {
    if (this.heartbeat) {
      clearInterval(this.heartbeat);
      this.heartbeat = null;
    }
  }

  get autoApprove(): boolean {
    return this.context.globalState.get<boolean>('kage.autoApprove') === true;
  }

  async setAutoApprove(value: boolean): Promise<void> {
    await this.context.globalState.update('kage.autoApprove', value);
    this.send({
      type: P.AGENT.HELLO,
      info: {
        autoApprove: value,
        workspace: vscode.workspace.workspaceFolders?.[0]?.uri.fsPath ?? null,
        workspaceName: vscode.workspace.workspaceFolders?.[0]?.name ?? null,
        version: this.context.extension.packageJSON.version,
      },
    });
  }

  send(frame: unknown): boolean {
    if (!this.socket || this.socket.readyState !== WebSocket.OPEN) return false;
    try {
      this.socket.send(JSON.stringify(frame));
      return true;
    } catch {
      return false;
    }
  }

  result(id: string, result: unknown): void {
    this.send({ type: P.AGENT.TOOL_RESULT, id, result });
  }

  disconnect(): void {
    this.wantConnected = false;
    this.clearTimer();
    this.stopHeartbeat();
    if (this.socket) {
      try {
        this.socket.close(1000, 'user disconnected');
      } catch {
        /* ignore */
      }
      this.socket = null;
    }
    this.events.onStatus(false, 'disconnected');
  }

  dispose(): void {
    this.disconnect();
  }
}

function maskToken(token: string): string {
  if (token.length <= 8) return '••••';
  return `${token.slice(0, 4)}…${token.slice(-4)}`;
}

export function logLine(output: vscode.OutputChannel, level: string, message: string): void {
  const stamp = new Date().toISOString().slice(11, 19);
  output.appendLine(`[${stamp}] ${level.padEnd(5)} ${message}`);
}
