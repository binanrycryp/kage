import * as vscode from 'vscode';

const P = require('./vendor/protocol');

type Pending = {
  resolve: (allowed: boolean) => void;
};

/**
 * Serialises confirmation prompts so a burst of tool calls cannot stack
 * modals the user has to dismiss one by one. Mutating tools always pass
 * through here unless auto-approve is explicitly enabled.
 */
export class Confirmer {
  private queue: Pending[] = [];
  private busy = false;

  constructor(
    private readonly isAutoApprove: () => boolean,
    private readonly log: vscode.OutputChannel,
    private readonly onAlwaysAllow: (enabled: boolean) => Promise<void>,
  ) {}

  async ask(tool: string, summary: string): Promise<boolean> {
    if (this.isAutoApprove()) {
      this.log.appendLine(`[auto] ${tool} ${summary}`);
      return true;
    }

    const label = (P.TOOLS[tool] && P.TOOLS[tool].label) || tool;

    return new Promise<boolean>((resolve) => {
      this.queue.push({ resolve });
      void this.pump(label, summary);
    });
  }

  private async pump(label: string, summary: string): Promise<void> {
    if (this.busy) return;
    this.busy = true;
    while (this.queue.length > 0) {
      const job = this.queue.shift()!;
      let allowed = false;
      try {
        const choice = await vscode.window.showWarningMessage(
          `Kage · ${label}`,
          { modal: true, detail: `${summary}\n\nRequested by the AI chat through the local bridge.` },
          'Allow once',
          'Always allow',
          'Deny',
        );
        if (choice === 'Always allow') {
          await this.onAlwaysAllow(true);
          allowed = true;
        } else {
          allowed = choice === 'Allow once';
        }
      } catch {
        allowed = false;
      }
      this.log.appendLine(`[${allowed ? 'allow' : 'deny'}] ${label} ${summary}`);
      job.resolve(allowed);
    }
    this.busy = false;
  }

  dispose(): void {
    for (const job of this.queue) job.resolve(false);
    this.queue = [];
  }
}
