'use strict';

/**
 * Kage local bridge.
 *
 * Listens on 127.0.0.1 only. Relays tool calls from the browser extension to
 * the VS Code extension over a WebSocket, and serves a local dashboard.
 */

const http = require('node:http');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const { URL } = require('node:url');
const { WebSocketServer } = require('ws');

const P = require('../shared/protocol');
const auth = require('./auth');
const { ActivityLog } = require('./log');
const { Hub } = require('./hub');

const PUBLIC_DIR = path.join(__dirname, 'public');
const VERSION = require('./package.json').version;
const HOST = '127.0.0.1';

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.woff2': 'font/woff2',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
};

function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--port' || arg === '-p') out.port = Number(argv[++i]);
    else if (arg === '--quiet' || arg === '-q') out.quiet = true;
    else if (arg === '--no-open') out.noOpen = true;
    else if (arg === '--help' || arg === '-h') out.help = true;
  }
  return out;
}

function createBridge({ port, token, quiet = false } = {}) {
  const log = new ActivityLog();
  const hub = new Hub(log);
  const startedAt = Date.now();
  let boundary = token || process.env.KAGE_TOKEN || auth.loadToken();

  const server = http.createServer((req, res) => {
    handleHttp(req, res).catch((err) => {
      log.error(`request failed: ${err.message}`);
      if (!res.headersSent) sendJson(res, 500, P.fail('bad_request', 'internal bridge error'));
      else res.end();
    });
  });

  const wss = new WebSocketServer({ noServer: true });

  server.on('upgrade', (req, socket, head) => {
    const url = new URL(req.url, `http://${HOST}`);
    const given = auth.extractToken(req, url);
    if (!auth.tokenMatches(boundary, given)) {
      socket.write('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }
    if (url.pathname === '/v1/agent') {
      wss.handleUpgrade(req, socket, head, (ws) => onAgentSocket(ws, url));
    } else if (url.pathname === '/v1/events') {
      wss.handleUpgrade(req, socket, head, (ws) => onEventSocket(ws, url));
    } else {
      socket.destroy();
    }
  });

  function onAgentSocket(ws, url) {
    const info = {
      workspace: url.searchParams.get('workspace') || null,
      workspaceName: url.searchParams.get('workspaceName') || null,
      autoApprove: url.searchParams.get('autoApprove') === 'true',
      version: url.searchParams.get('version') || null,
    };
    hub.attachAgent(ws, info);
    ws.send(JSON.stringify({ type: P.AGENT.HELLO_ACK, protocol: P.PROTOCOL_VERSION, serverTime: Date.now() }));

    ws.on('message', (raw) => {
      let frame;
      try {
        frame = JSON.parse(raw.toString());
      } catch {
        return;
      }
      if (!frame || typeof frame !== 'object') return;
      switch (frame.type) {
        case P.AGENT.PONG:
          break;
        case P.AGENT.TOOL_RESULT:
          hub.settle(frame.id, frame.result);
          break;
        case P.AGENT.HELLO: {
          if (hub.agent) {
            hub.agent.info = { ...hub.agent.info, ...frame.info, autoApprove: Boolean(frame.info && frame.info.autoApprove) };
            hub.broadcast(P.EVENT.AGENT_STATUS, hub.agentStatus());
          }
          break;
        }
        case P.AGENT.ERROR:
          log.error(`agent error: ${frame.message || 'unknown'}`);
          break;
        default:
          break;
      }
    });

    const heartbeat = setInterval(() => {
      try {
        ws.send(JSON.stringify({ type: P.AGENT.PING, ts: Date.now() }));
      } catch {
        clearInterval(heartbeat);
      }
    }, 15_000);

    ws.on('close', () => {
      clearInterval(heartbeat);
      hub.detachAgent(ws);
    });
    ws.on('error', () => {
      clearInterval(heartbeat);
      hub.detachAgent(ws);
    });
  }

  function onEventSocket(ws, url) {
    hub.addEventClient(ws);
    ws.send(
      JSON.stringify({
        type: P.EVENT.SNAPSHOT,
        payload: {
          ...hub.snapshot(),
          log: log.recent(80),
          protocol: P.PROTOCOL_VERSION,
          version: VERSION,
          uptimeMs: Date.now() - startedAt,
        },
        ts: Date.now(),
      }),
    );
    ws.on('message', (raw) => {
      let frame;
      try {
        frame = JSON.parse(raw.toString());
      } catch {
        return;
      }
      if (frame && frame.type === 'ping') ws.send(JSON.stringify({ type: 'pong', ts: Date.now() }));
    });
    ws.on('error', () => hub.eventClients.delete(ws));
  }

  const unsubscribe = log.subscribe((entry) => {
    hub.broadcast(entry.type, entry);
  });

  async function handleHttp(req, res) {
    const url = new URL(req.url, `http://${HOST}`);
    const { pathname } = url;

    // Same-origin only for everything that is not the health probe.
    const origin = req.headers.origin;
    if (origin && !isAllowedOrigin(origin)) {
      sendJson(res, 403, P.fail('unauthorized', 'origin not allowed'));
      return;
    }

    if (origin) {
      // Cross-origin readers (the extension worker, local test pages) need the
      // allow header on the real response too, not only on the preflight.
      res.setHeader('Access-Control-Allow-Origin', origin);
      res.setHeader('Vary', 'Origin');
    }

    if (req.method === 'OPTIONS') {
      res.writeHead(204, {
        'Access-Control-Allow-Origin': origin || 'null',
        'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
        'Access-Control-Allow-Headers': 'content-type, x-kage-token, authorization',
        // Chrome's Private Network Access preflight: a page may only reach
        // 127.0.0.1 from a public/file context if the server opts in.
        'Access-Control-Allow-Private-Network': 'true',
        'Access-Control-Max-Age': '600',
        Vary: 'Origin',
      });
      res.end();
      return;
    }

    if (pathname === '/v1/health' && req.method === 'GET') {
      sendJson(res, 200, {
        ok: true,
        name: 'kage-bridge',
        version: VERSION,
        protocol: P.PROTOCOL_VERSION,
        agentConnected: Boolean(hub.agent),
        workspace: hub.agent ? hub.agent.info.workspace || null : null,
        uptimeMs: Date.now() - startedAt,
      });
      return;
    }

    // Static dashboard assets never need a token, but the dashboard itself is
    // handed the token inline so the API stays closed to everything else.
    if (req.method === 'GET' && !pathname.startsWith('/v1/')) {
      // The brand logo lives with the repo assets, not in public/, so the same
      // file feeds the README and the dashboard.
      if (pathname === '/logo.png') {
        await serveFile(path.join(__dirname, '..', '.github', 'logo.png'), res);
        return;
      }
      await serveStatic(pathname, res);
      return;
    }

    const given = auth.extractToken(req, url);
    if (!auth.tokenMatches(boundary, given)) {
      sendJson(res, 401, P.fail('unauthorized', 'missing or invalid token'));
      return;
    }

    if (pathname === '/v1/status' && req.method === 'GET') {
      sendJson(res, 200, P.ok({ ...hub.snapshot(), uptimeMs: Date.now() - startedAt, version: VERSION }));
      return;
    }

    if (pathname === '/v1/log' && req.method === 'GET') {
      const lastId = Number(url.searchParams.get('since')) || 0;
      sendJson(res, 200, P.ok({ entries: log.since(lastId) }));
      return;
    }

    if (pathname === '/v1/tool' && req.method === 'POST') {
      const body = await readJson(req);
      if (body.error) {
        sendJson(res, 400, P.fail('bad_request', body.error));
        return;
      }
      const { tool, args, sessionId } = body.value;
      if (!P.isToolName(tool)) {
        sendJson(res, 400, P.fail('unknown_tool', `unknown tool "${tool}"`));
        return;
      }
      const valid = P.validateArgs(tool, args);
      if (valid.error) {
        sendJson(res, 400, P.fail('invalid_args', valid.error));
        return;
      }
      const result = await hub.callTool(tool, valid.args, { sessionId });
      sendJson(res, 200, result);
      return;
    }

    if (pathname === '/v1/session/reset' && req.method === 'POST') {
      const body = await readJson(req);
      hub.resetSession(body.value && body.value.sessionId);
      sendJson(res, 200, P.ok({ reset: true }));
      return;
    }

    if (pathname === '/v1/token/rotate' && req.method === 'POST') {
      const next = auth.rotateToken();
      boundary = next;
      log.warn('token rotated — reconnect VS Code and the browser extension');
      sendJson(res, 200, P.ok({ token: next }));
      return;
    }

    sendJson(res, 404, P.fail('not_found', 'no such endpoint'));
  }

  async function serveFile(abs, res) {
    let data;
    try {
      data = await fsp.readFile(abs);
    } catch {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' }).end('not found');
      return;
    }
    const ext = path.extname(abs).toLowerCase();
    const type = MIME[ext] || 'application/octet-stream';
    if (ext === '.html') {
      const html = data.toString('utf8').replace('__KAGE_TOKEN__', boundary);
      res.writeHead(200, { 'Content-Type': type, 'Cache-Control': 'no-store' });
      res.end(html);
      return;
    }
    res.writeHead(200, {
      'Content-Type': type,
      'Cache-Control': ext === '.woff2' ? 'public, max-age=31536000, immutable' : 'no-cache',
    });
    res.end(data);
  }

  async function serveStatic(pathname, res) {
    const rel = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
    const abs = path.join(PUBLIC_DIR, rel);
    if (!abs.startsWith(PUBLIC_DIR)) {
      res.writeHead(403).end('forbidden');
      return;
    }
    await serveFile(abs, res);
  }

  /**
   * Stop accepting work and close every socket. Resolves once the HTTP server
   * has closed; the command line entry point is what actually exits.
   */
  function shutdown() {
    unsubscribe();
    hub.drain();
    for (const client of hub.eventClients) {
      try {
        client.close(1001, 'bridge stopping');
      } catch {
        /* ignore */
      }
    }
    return new Promise((resolve) => {
      server.close(() => resolve());
      // A stuck WebSocket must not hold the process open forever.
      setTimeout(resolve, 500).unref();
    });
  }

  return { server, hub, log, token: boundary, shutdown };
}

function isAllowedOrigin(origin) {
  if (origin === 'null') return true;
  try {
    const u = new URL(origin);
    if (u.hostname === '127.0.0.1' || u.hostname === 'localhost') return true;
    return u.protocol === 'chrome-extension:' || u.protocol === 'moz-extension:' || u.protocol === 'safari-web-extension:';
  } catch {
    return false;
  }
}

function sendJson(res, status, payload) {
  if (res.writableEnded) return;
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(payload));
}

function readJson(req) {
  return new Promise((resolve) => {
    let size = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > P.LIMITS.maxBodyBytes) {
        req.destroy();
        resolve({ error: 'request body too large' });
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      try {
        const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
        if (!parsed || typeof parsed !== 'object') resolve({ error: 'body must be a JSON object' });
        else resolve({ value: parsed });
      } catch {
        resolve({ error: 'body is not valid JSON' });
      }
    });
    req.on('error', () => resolve({ error: 'request stream failed' }));
  });
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    console.log(`Kage bridge

Usage: node local-bridge/server.js [--port 5731] [--quiet] [--no-open]

  --port, -p   port to bind on 127.0.0.1 (default 5731, or KAGE_PORT)
  --quiet, -q  suppress the startup banner
  --no-open    do not open the dashboard in a browser
`);
    return;
  }

  const config = auth.readConfig();
  const port = Number(args.port || process.env.KAGE_PORT || config.port || P.DEFAULT_PORT);
  const { server, shutdown, token } = createBridge({ port, quiet: args.quiet });

  server.on('error', (err) => {
    if (err.code === 'EADDRINUSE') {
      console.error(`\n  kage: port ${port} is already in use — is the bridge already running?`);
      console.error(`  try: node local-bridge/server.js --port ${port + 1}\n`);
    } else {
      console.error(`\n  kage: failed to start bridge — ${err.message}\n`);
    }
    process.exit(1);
  });

  server.listen(port, HOST, () => {
    const url = `http://${HOST}:${port}/`;
    if (!args.quiet) {
      const line = '─'.repeat(58);
      console.log(`\n  ${line}`);
      console.log('  kage bridge · listening on ' + url);
      console.log(`  token  ${token.slice(0, 8)}…${token.slice(-4)}   (local-bridge/.kage/token)`);
      console.log(`  paste the full token into the VS Code command "Kage: Set Auth Token"`);
      console.log('  and into the Kage browser extension popup.');
      console.log(`  ${line}\n`);
    }
    if (!args.noOpen && process.env.KAGE_NO_OPEN !== '1') {
      openBrowser(url);
    }
  });

  const stop = () => {
    if (!args.quiet) console.log('\n  kage bridge stopping…');
    shutdown().then(() => process.exit(0));
    setTimeout(() => process.exit(0), 800).unref();
  };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
}

function openBrowser(url) {
  const { spawn } = require('node:child_process');
  const platform = process.platform;
  try {
    if (platform === 'win32') spawn('cmd', ['/c', 'start', '', url], { detached: true, stdio: 'ignore' }).unref();
    else if (platform === 'darwin') spawn('open', [url], { detached: true, stdio: 'ignore' }).unref();
    else spawn('xdg-open', [url], { detached: true, stdio: 'ignore' }).unref();
  } catch {
    /* opening the browser is a convenience, not a requirement */
  }
}

if (require.main === module) main();

module.exports = { createBridge };
