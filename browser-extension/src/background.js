/* Kage browser extension — MV3 service worker.
 *
 * The only place that talks to the local bridge. Content scripts ask it for
 * tool calls and status; it holds the token, the bridge URL and the per-tab
 * loop counters.
 */

const DEFAULTS = {
  bridgeUrl: 'http://127.0.0.1:5731',
  token: '',
  enabled: true,
  maxIterations: 24,
};

const MAX_ITERATIONS_CEILING = 40;
const sessions = new Map(); // tabId -> { id, calls, startedAt }

/* ── settings ──────────────────────────────────────────────────── */

async function getSettings() {
  const stored = await chrome.storage.local.get(DEFAULTS);
  return { ...DEFAULTS, ...stored };
}

async function setSettings(patch) {
  const clean = {};
  for (const key of Object.keys(DEFAULTS)) {
    if (!(key in patch)) continue;
    if (key === 'token') clean.token = String(patch.token || '').trim();
    else if (key === 'bridgeUrl') clean.bridgeUrl = String(patch.bridgeUrl || '').trim().replace(/\/+$/, '');
    else if (key === 'enabled') clean.enabled = Boolean(patch.enabled);
    else if (key === 'maxIterations') {
      clean.maxIterations = Math.min(MAX_ITERATIONS_CEILING, Math.max(1, Number(patch.maxIterations) || DEFAULTS.maxIterations));
    }
  }
  await chrome.storage.local.set(clean);
  return getSettings();
}

/* ── bridge ────────────────────────────────────────────────────── */

async function bridgeFetch(route, { method = 'GET', body, timeoutMs = 8000 } = {}) {
  const { bridgeUrl, token } = await getSettings();
  if (!token) {
    return { success: false, error: { code: 'unauthorized', message: 'no token set — open the Kage popup' } };
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(bridgeUrl + route, {
      method,
      headers: { 'content-type': 'application/json', 'x-kage-token': token },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: controller.signal,
    });
    const json = await res.json().catch(() => ({}));
    if (!res.ok && json && json.error) return json;
    if (!res.ok) {
      return { success: false, error: { code: 'bad_request', message: `bridge answered ${res.status}` } };
    }
    return json;
  } catch (err) {
    const message =
      err && err.name === 'AbortError'
        ? 'bridge did not answer in time'
        : 'bridge unreachable — start it with: node local-bridge/server.js';
    return { success: false, error: { code: 'agent_offline', message } };
  } finally {
    clearTimeout(timer);
  }
}

/* ── loop accounting (client-side mirror of the bridge cap) ────── */

function sessionFor(tabId) {
  let session = sessions.get(tabId);
  if (!session) {
    session = { id: crypto.randomUUID(), calls: 0, startedAt: Date.now() };
    sessions.set(tabId, session);
  }
  return session;
}

async function runTool(tabId, tool, args) {
  const { maxIterations, enabled } = await getSettings();
  if (!enabled) {
    return { success: false, error: { code: 'denied', message: 'Kage is disabled in the popup' } };
  }
  const session = sessionFor(tabId);
  if (session.calls >= maxIterations) {
    return {
      success: false,
      error: { code: 'iteration_cap', message: `this chat reached ${maxIterations} tool calls — reset the loop in the Kage panel` },
    };
  }
  session.calls += 1;
  const result = await bridgeFetch('/v1/tool', {
    method: 'POST',
    body: { tool, args, sessionId: session.id },
    // Must outlast the bridge's own 120s tool timeout, plus approval time.
    timeoutMs: 130_000,
  });
  session.lastTool = tool;
  session.lastStatus = result && result.success ? 'ok' : 'error';
  updateBadge(tabId);
  return result;
}

async function resetSession(tabId) {
  const session = sessionFor(tabId);
  await bridgeFetch('/v1/session/reset', { method: 'POST', body: { sessionId: session.id } });
  session.calls = 0;
  session.startedAt = Date.now();
  updateBadge(tabId);
  return sessionSnapshot(tabId);
}

function sessionSnapshot(tabId) {
  const session = sessions.get(tabId);
  return {
    calls: session ? session.calls : 0,
    startedAt: session ? session.startedAt : null,
    lastTool: session ? session.lastTool || null : null,
    lastStatus: session ? session.lastStatus || null : null,
  };
}

/* ── badge ─────────────────────────────────────────────────────── */

async function updateBadge(tabId) {
  try {
    const { enabled, token } = await getSettings();
    if (!enabled || !token) {
      await chrome.action.setBadgeText({ tabId, text: '' });
      return;
    }
    const session = sessions.get(tabId);
    const calls = session ? session.calls : 0;
    await chrome.action.setBadgeText({ tabId, text: calls > 0 ? String(calls) : '' });
    await chrome.action.setBadgeBackgroundColor({ tabId, color: '#1f2126' });
  } catch {
    /* tab closed */
  }
}

/* ── messaging ─────────────────────────────────────────────────── */

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (!message || typeof message !== 'object') return false;
  const tabId = (sender.tab && sender.tab.id) || message.tabId;

  const reply = (promise) => {
    promise
      .then((value) => sendResponse(value))
      .catch((err) => sendResponse({ success: false, error: { code: 'bad_request', message: String(err && err.message) } }));
    return true;
  };

  switch (message.type) {
    case 'kage:health':
      return reply(
        bridgeFetch('/v1/health').then((res) => ({
          ...res,
          settings: { enabled: true },
          session: sessionSnapshot(tabId),
        })),
      );

    case 'kage:status':
      return reply(
        Promise.all([bridgeFetch('/v1/status'), getSettings()]).then(([status, settings]) => ({
          ...status,
          settings: { enabled: settings.enabled, maxIterations: settings.maxIterations, hasToken: Boolean(settings.token) },
          session: sessionSnapshot(tabId),
        })),
      );

    case 'kage:tool':
      return reply(runTool(tabId, message.tool, message.args || {}));

    case 'kage:reset':
      return reply(resetSession(tabId));

    case 'kage:settings:get':
      return reply(getSettings());

    case 'kage:settings:set':
      return reply(setSettings(message.patch || {}));

    default:
      return false;
  }
});

chrome.tabs.onRemoved.addListener((tabId) => sessions.delete(tabId));

chrome.runtime.onInstalled.addListener(async () => {
  // Only fill in missing keys so an update never wipes the saved token.
  const existing = await chrome.storage.local.get(DEFAULTS);
  const missing = {};
  for (const [key, value] of Object.entries(DEFAULTS)) {
    if (existing[key] === undefined) missing[key] = value;
  }
  if (Object.keys(missing).length > 0) await chrome.storage.local.set(missing);
});
