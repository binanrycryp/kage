/**
 * Kage wire protocol.
 *
 * Shared by the local bridge, the VS Code extension and the browser extension.
 * Browser contexts load this file as a plain script (it registers
 * `globalThis.KageProtocol`); Node contexts `require()` it.
 */
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.KageProtocol = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  const PROTOCOL_VERSION = 1;
  const DEFAULT_PORT = 5731;

  /** Tools the VS Code extension is allowed to execute. */
  const TOOLS = {
    read_file: { mutating: false, label: 'Read file' },
    list_directory: { mutating: false, label: 'List directory' },
    search_files: { mutating: false, label: 'Search files' },
    get_file_info: { mutating: false, label: 'File info' },
    write_file: { mutating: true, label: 'Write file' },
    edit_file: { mutating: true, label: 'Edit file' },
    delete_file: { mutating: true, label: 'Delete file' },
  };

  const TOOL_NAMES = Object.keys(TOOLS);

  /** Frame types on the `/v1/agent` socket (VS Code <-> bridge). */
  const AGENT = {
    HELLO: 'hello',
    HELLO_ACK: 'hello_ack',
    TOOL_REQUEST: 'tool_request',
    TOOL_RESULT: 'tool_result',
    PING: 'ping',
    PONG: 'pong',
    ERROR: 'error',
  };

  /** Frame types on the `/v1/events` socket (browser/dashboard <-> bridge). */
  const EVENT = {
    SNAPSHOT: 'snapshot',
    TOOL_START: 'tool_start',
    TOOL_END: 'tool_end',
    AGENT_STATUS: 'agent_status',
    LOG: 'log',
    SESSION: 'session',
    ERROR: 'error',
  };

  const LIMITS = {
    /** Hard cap on tool calls in one agent session. Never unbounded. */
    maxLoopIterations: 24,
    /** A single tool call must answer within this window. Deliberately generous:
     *  a mutating call may wait on a human reading the confirmation dialog. */
    toolTimeoutMs: 120_000,
    /** Read limit for `read_file`, in bytes. */
    maxReadBytes: 512 * 1024,
    /** Largest body the bridge accepts. */
    maxBodyBytes: 1024 * 1024,
    /** Live log ring buffer length. */
    logRingSize: 500,
    /** Queued tool calls while VS Code is disconnected. */
    maxQueued: 50,
  };

  const ERROR = {
    UNAUTHORIZED: 'unauthorized',
    BAD_REQUEST: 'bad_request',
    UNKNOWN_TOOL: 'unknown_tool',
    INVALID_ARGS: 'invalid_args',
    PATH_OUTSIDE_WORKSPACE: 'path_outside_workspace',
    NO_WORKSPACE: 'no_workspace',
    AGENT_OFFLINE: 'agent_offline',
    TIMEOUT: 'timeout',
    ITERATION_CAP: 'iteration_cap',
    DENIED: 'denied',
    NOT_FOUND: 'not_found',
  };

  function ok(data, meta) {
    return { success: true, data: data === undefined ? null : data, error: null, meta: meta || null };
  }

  function fail(code, message, meta) {
    return { success: false, data: null, error: { code, message }, meta: meta || null };
  }

  function isToolName(name) {
    return typeof name === 'string' && Object.prototype.hasOwnProperty.call(TOOLS, name);
  }

  function isMutating(name) {
    return isToolName(name) && TOOLS[name].mutating === true;
  }

  /** Validate and normalise arguments for a tool. Returns {args} or {error}. */
  function validateArgs(name, raw) {
    const args = raw && typeof raw === 'object' ? raw : {};
    const need = (key, type) => {
      const v = args[key];
      if (type === 'string') {
        if (typeof v !== 'string' || v.length === 0) return `"${key}" must be a non-empty string`;
        return null;
      }
      if (type === 'number') {
        if (typeof v !== 'number' || !Number.isFinite(v)) return `"${key}" must be a number`;
        return null;
      }
      return null;
    };

    const out = {};
    switch (name) {
      case 'read_file': {
        const e = need('path', 'string');
        if (e) return { error: e };
        out.path = args.path;
        if (args.maxBytes !== undefined) {
          const n = Number(args.maxBytes);
          if (!Number.isFinite(n) || n <= 0) return { error: '"maxBytes" must be a positive number' };
          out.maxBytes = Math.min(n, LIMITS.maxReadBytes);
        }
        if (typeof args.range === 'string' && /^\d+-\d+$/.test(args.range)) out.range = args.range;
        return { args: out };
      }
      case 'list_directory': {
        if (args.path !== undefined && typeof args.path !== 'string') return { error: '"path" must be a string' };
        out.path = args.path || '.';
        out.depth = Math.min(Math.max(Number(args.depth) || 1, 1), 5);
        out.includeHidden = args.includeHidden === true;
        return { args: out };
      }
      case 'search_files': {
        const e = need('query', 'string');
        if (e) return { error: e };
        out.query = args.query;
        out.path = typeof args.path === 'string' && args.path ? args.path : '.';
        out.mode = args.mode === 'content' ? 'content' : 'name';
        out.caseSensitive = args.caseSensitive === true;
        out.maxResults = Math.min(Math.max(Number(args.maxResults) || 50, 1), 500);
        if (typeof args.glob === 'string' && args.glob) out.glob = args.glob;
        return { args: out };
      }
      case 'get_file_info': {
        const e = need('path', 'string');
        if (e) return { error: e };
        out.path = args.path;
        return { args: out };
      }
      case 'write_file': {
        const p = need('path', 'string');
        if (p) return { error: p };
        if (typeof args.content !== 'string') return { error: '"content" must be a string' };
        out.path = args.path;
        out.content = args.content;
        out.createDirs = args.createDirs !== false;
        out.overwrite = args.overwrite !== false;
        return { args: out };
      }
      case 'edit_file': {
        const p = need('path', 'string');
        if (p) return { error: p };
        if (args.replaceAll === true) {
          if (typeof args.find !== 'string' || args.find.length === 0) return { error: '"find" must be a non-empty string' };
          if (typeof args.replace !== 'string') return { error: '"replace" must be a string' };
          out.path = args.path;
          out.find = args.find;
          out.replace = args.replace;
          out.replaceAll = true;
          return { args: out };
        }
        if (typeof args.find !== 'string' || args.find.length === 0) return { error: '"find" must be a non-empty string' };
        if (typeof args.replace !== 'string') return { error: '"replace" must be a string' };
        out.path = args.path;
        out.find = args.find;
        out.replace = args.replace;
        out.replaceAll = false;
        return { args: out };
      }
      case 'delete_file': {
        const p = need('path', 'string');
        if (p) return { error: p };
        out.path = args.path;
        out.recursive = args.recursive === true;
        out.permanent = false; // never honoured, kept for shape compatibility
        return { args: out };
      }
      default:
        return { error: `unknown tool "${name}"` };
    }
  }

  /** Compact, single-line argument summary for logs and the dashboard. */
  function describeCall(name, args) {
    const a = args || {};
    switch (name) {
      case 'read_file':
        return a.path;
      case 'list_directory':
        return a.path || '.';
      case 'search_files':
        return `${a.mode === 'content' ? 'content' : 'name'} "${a.query}" in ${a.path || '.'}`;
      case 'get_file_info':
        return a.path;
      case 'write_file':
        return `${a.path} (+${typeof a.content === 'string' ? a.content.length : 0} bytes)`;
      case 'edit_file':
        return `${a.path} (${a.replaceAll ? 'replace all' : 'replace one'})`;
      case 'delete_file':
        return `${a.path}${a.recursive ? ' (recursive)' : ''}`;
      default:
        return '';
    }
  }

  return {
    PROTOCOL_VERSION,
    DEFAULT_PORT,
    TOOLS,
    TOOL_NAMES,
    AGENT,
    EVENT,
    LIMITS,
    ERROR,
    ok,
    fail,
    isToolName,
    isMutating,
    validateArgs,
    describeCall,
  };
});
