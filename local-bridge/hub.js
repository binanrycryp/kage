'use strict';

/**
 * Connection hub: one VS Code agent socket, many read-only event sockets,
 * and a bounded queue of pending tool calls.
 */

const crypto = require('node:crypto');
const { AGENT, EVENT, LIMITS, ok, fail, describeCall } = require('../shared/protocol');

class Hub {
  constructor(log) {
    this.log = log;
    this.agent = null; // { socket, info, connectedAt }
    this.eventClients = new Set();
    this.pending = new Map(); // requestId -> { resolve, timer, tool }
    this.sessions = new Map(); // sessionId -> { calls, startedAt }
    this.stats = { calls: 0, failures: 0, since: Date.now() };
  }

  /* ------------------------------------------------------------------ agent */

  attachAgent(socket, info) {
    if (this.agent && this.agent.socket !== socket) {
      try {
        this.agent.socket.close(4000, 'replaced by a newer agent connection');
      } catch {
        /* already gone */
      }
    }
    this.agent = { socket, info: info || {}, connectedAt: Date.now() };
    this.log.info('VS Code agent connected', { workspace: this.agent.info.workspace || null });
    this.broadcast(EVENT.AGENT_STATUS, this.agentStatus());
    this.flushPending();
  }

  detachAgent(socket) {
    if (!this.agent || this.agent.socket !== socket) return;
    this.agent = null;
    this.log.warn('VS Code agent disconnected');
    this.broadcast(EVENT.AGENT_STATUS, this.agentStatus());
  }

  agentStatus() {
    return {
      connected: Boolean(this.agent),
      workspace: this.agent ? this.agent.info.workspace || null : null,
      workspaceName: this.agent ? this.agent.info.workspaceName || null : null,
      autoApprove: this.agent ? Boolean(this.agent.info.autoApprove) : false,
      version: this.agent ? this.agent.info.version || null : null,
      connectedAt: this.agent ? this.agent.connectedAt : null,
      queued: this.pending.size,
    };
  }

  flushPending() {
    if (!this.agent) return;
    for (const [id, entry] of this.pending) {
      this.sendToAgent({ type: AGENT.TOOL_REQUEST, id, tool: entry.tool, args: entry.args, sessionId: entry.sessionId });
    }
  }

  sendToAgent(frame) {
    if (!this.agent) return false;
    try {
      this.agent.socket.send(JSON.stringify(frame));
      return true;
    } catch {
      return false;
    }
  }

  /* ----------------------------------------------------------------- events */

  addEventClient(socket) {
    this.eventClients.add(socket);
    socket.on('close', () => this.eventClients.delete(socket));
    socket.on('error', () => this.eventClients.delete(socket));
  }

  broadcast(type, payload) {
    if (this.eventClients.size === 0) return;
    const frame = JSON.stringify({ type, payload, ts: Date.now() });
    for (const socket of this.eventClients) {
      if (socket.readyState !== 1) continue;
      try {
        socket.send(frame);
      } catch {
        this.eventClients.delete(socket);
      }
    }
  }

  /* ----------------------------------------------------------- tool calling */

  /** Track and enforce the agent-loop iteration cap per session. */
  bumpSession(sessionId) {
    const key = typeof sessionId === 'string' && sessionId ? sessionId : 'default';
    const session = this.sessions.get(key) || { calls: 0, startedAt: Date.now() };
    session.calls += 1;
    session.lastAt = Date.now();
    this.sessions.set(key, session);
    // Keep the map from growing without bound.
    if (this.sessions.size > 32) {
      const oldest = [...this.sessions.entries()].sort((a, b) => a[1].lastAt - b[1].lastAt)[0];
      if (oldest && oldest[0] !== key) this.sessions.delete(oldest[0]);
    }
    return { key, calls: session.calls, over: session.calls > LIMITS.maxLoopIterations };
  }

  resetSession(sessionId) {
    if (sessionId) this.sessions.delete(sessionId);
    else this.sessions.clear();
  }

  /**
   * Execute a tool via the connected agent.
   * Resolves with the `{success, data, error}` envelope — never throws.
   */
  callTool(tool, args, { sessionId } = {}) {
    const id = crypto.randomUUID();
    const summary = describeCall(tool, args);
    const iteration = this.bumpSession(sessionId);

    if (iteration.over) {
      this.stats.failures += 1;
      return Promise.resolve(
        fail('iteration_cap', `agent loop cap reached (${LIMITS.maxLoopIterations} tool calls in one session)`),
      );
    }

    if (!this.agent) {
      return Promise.resolve(fail('agent_offline', 'VS Code is not connected to the bridge'));
    }
    if (this.pending.size >= LIMITS.maxQueued) {
      return Promise.resolve(fail('agent_offline', 'bridge queue is full, try again shortly'));
    }

    this.stats.calls += 1;
    this.log.toolStart({ callId: id, tool, summary, sessionId: iteration.key });

    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        this.stats.failures += 1;
        this.log.toolEnd({
          callId: id,
          tool,
          status: 'timeout',
          durationMs: LIMITS.toolTimeoutMs,
          sessionId: iteration.key,
        });
        resolve(fail('timeout', `tool "${tool}" did not answer within ${LIMITS.toolTimeoutMs}ms`));
      }, LIMITS.toolTimeoutMs);

      this.pending.set(id, { resolve, timer, tool, args, sessionId: iteration.key, startedAt: Date.now(), summary });

      const sent = this.sendToAgent({
        type: AGENT.TOOL_REQUEST,
        id,
        tool,
        args,
        sessionId: iteration.key,
        iteration: iteration.calls,
      });
      if (!sent) {
        clearTimeout(timer);
        this.pending.delete(id);
        this.stats.failures += 1;
        resolve(fail('agent_offline', 'failed to reach VS Code'));
      }
    });
  }

  /** Resolve a pending call with the agent's result frame. */
  settle(id, payload) {
    const entry = this.pending.get(id);
    if (!entry) return;
    clearTimeout(entry.timer);
    this.pending.delete(id);

    const durationMs = Date.now() - entry.startedAt;
    const result = payload && typeof payload === 'object' ? payload : fail('bad_request', 'malformed tool result');
    if (!result.success) this.stats.failures += 1;

    this.log.toolEnd({
      callId: id,
      tool: entry.tool,
      status: result.success ? 'ok' : (result.error && result.error.code) || 'error',
      durationMs,
      error: result.success ? null : result.error && result.error.message,
      bytes: result.meta && result.meta.bytes,
      sessionId: entry.sessionId,
    });
    entry.resolve({ ...result, meta: { ...(result.meta || {}), durationMs, iteration: undefined } });
  }

  /** Fail every in-flight call (used on shutdown). */
  drain(reason = 'bridge shutting down') {
    for (const [, entry] of this.pending) {
      clearTimeout(entry.timer);
      entry.resolve(fail('timeout', reason));
    }
    this.pending.clear();
  }

  snapshot() {
    return {
      agent: this.agentStatus(),
      stats: { ...this.stats, pending: this.pending.size },
      sessions: [...this.sessions.entries()].map(([id, s]) => ({
        id,
        calls: s.calls,
        startedAt: s.startedAt,
        cap: LIMITS.maxLoopIterations,
      })),
    };
  }
}

module.exports = { Hub };
