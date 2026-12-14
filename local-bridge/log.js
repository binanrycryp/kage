'use strict';

/**
 * Ring-buffered activity log plus a tiny event bus.
 *
 * The bridge keeps the last N events so a freshly opened dashboard can
 * render history immediately, then receives live updates over the
 * `/v1/events` WebSocket.
 */

const { LIMITS, EVENT } = require('../shared/protocol');

class ActivityLog {
  constructor(limit = LIMITS.logRingSize) {
    this.limit = limit;
    this.entries = [];
    this.seq = 0;
    this.listeners = new Set();
  }

  subscribe(fn) {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  publish(type, payload) {
    const entry = {
      id: ++this.seq,
      ts: Date.now(),
      type,
      ...payload,
    };
    this.entries.push(entry);
    if (this.entries.length > this.limit) this.entries.splice(0, this.entries.length - this.limit);
    for (const fn of this.listeners) {
      try {
        fn(entry);
      } catch {
        /* a broken subscriber must not break the loop */
      }
    }
    return entry;
  }

  // `id` on an entry is the monotonic sequence number; the tool call's own
  // identifier travels as `callId` so the two can never collide.
  toolStart({ callId, tool, summary, sessionId }) {
    return this.publish(EVENT.TOOL_START, { callId, tool, summary, sessionId });
  }

  toolEnd({ callId, tool, status, durationMs, error, sessionId, bytes }) {
    return this.publish(EVENT.TOOL_END, { callId, tool, status, durationMs, error, sessionId, bytes });
  }

  info(message, extra) {
    return this.publish(EVENT.LOG, { level: 'info', message, ...extra });
  }

  warn(message, extra) {
    return this.publish(EVENT.LOG, { level: 'warn', message, ...extra });
  }

  error(message, extra) {
    return this.publish(EVENT.LOG, { level: 'error', message, ...extra });
  }

  since(lastId) {
    return this.entries.filter((e) => e.id > lastId);
  }

  recent(n = 50) {
    return this.entries.slice(-n);
  }
}

module.exports = { ActivityLog };
