/* Kage popup: token, bridge URL, switches, live status. */
(async () => {
  'use strict';

  const $ = (id) => document.getElementById(id);

  const DEFAULTS = {
    bridgeUrl: 'http://127.0.0.1:5731',
    token: '',
    enabled: true,
    maxIterations: 24,
    autoRun: false,
  };

  let settings = { ...DEFAULTS };

  function setMsg(text, tone) {
    const node = $('msg');
    node.textContent = text || '';
    node.className = 'msg' + (tone ? ' ' + tone : '');
  }

  function setStatus(kind, label) {
    $('pill-text').textContent = label;
    $('pill').className = 'pill' + (kind === 'ok' ? ' ok' : kind === 'err' ? ' err' : '');
    $('bridge-url').textContent = (settings.bridgeUrl || '').replace(/^https?:\/\//, '');
  }

  /* ── loopback only ─────────────────────────────────────────── */

  const LOOPBACK_HOSTS = ['127.0.0.1', 'localhost', '[::1]', '::1'];

  function normalizeBridge(value) {
    let url = String(value || '').trim().replace(/\/+$/, '');
    if (!/^https?:\/\//i.test(url)) url = 'http://' + url;
    return url;
  }

  function loopbackError(url) {
    let parsed;
    try {
      parsed = new URL(url);
    } catch {
      return 'not a valid url';
    }
    if (parsed.protocol !== 'http:') return 'http only — no remote or https bridge';
    if (!LOOPBACK_HOSTS.includes(parsed.hostname)) return 'loopback only — 127.0.0.1 or localhost';
    return '';
  }

  // Keeps the url field honest while typing: the bridge is never remote.
  function paintBridgeField() {
    const input = $('bridge-input');
    const hint = $('bridge-hint');
    const error = loopbackError(normalizeBridge(input.value));
    const bad = Boolean(error) && input.value.trim() !== '';
    input.setAttribute('aria-invalid', String(bad));
    hint.textContent = bad ? error : 'loopback only · 127.0.0.1 or localhost';
    hint.className = 'field-hint' + (bad ? ' err' : '');
    $('save').disabled = bad;
    return { url: normalizeBridge(input.value), error: bad ? error : '' };
  }

  function paintSwitch(id, on) {
    const node = $(id);
    node.setAttribute('aria-checked', String(Boolean(on)));
  }

  function bindSwitch(id, key, after) {
    const node = $(id);
    const flip = async () => {
      const next = node.getAttribute('aria-checked') !== 'true';
      paintSwitch(id, next);
      settings = { ...settings, [key]: next };
      await chrome.storage.local.set({ [key]: next });
      if (after) after(next);
    };
    node.addEventListener('click', flip);
    node.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        void flip();
      }
    });
  }

  /* ── load ──────────────────────────────────────────────────── */

  settings = await chrome.storage.local.get(DEFAULTS);
  $('token').value = settings.token || '';
  $('bridge-input').value = settings.bridgeUrl || DEFAULTS.bridgeUrl;
  paintBridgeField();
  paintSwitch('enabled', settings.enabled);
  paintSwitch('auto', settings.autoRun);

  /* ── actions ───────────────────────────────────────────────── */

  async function save() {
    const token = $('token').value.trim();
    const checked = paintBridgeField();
    if (checked.error) {
      setMsg(checked.error, 'err');
      return;
    }
    const bridgeUrl = checked.url || DEFAULTS.bridgeUrl;

    settings = { ...settings, token, bridgeUrl };
    await chrome.storage.local.set({ token, bridgeUrl });
    setMsg('saved', 'ok');
    await test();
  }

  async function test() {
    setStatus('checking', 'checking');
    setMsg('');
    try {
      const health = await fetch(settings.bridgeUrl + '/v1/health', { signal: AbortSignal.timeout(4000) }).then((r) => r.json());
      setStatus('ok', health.agentConnected ? 'connected' : 'bridge up');

      const status = await fetch(settings.bridgeUrl + '/v1/status', {
        headers: { 'x-kage-token': settings.token },
        signal: AbortSignal.timeout(4000),
      }).then((r) => r.json());

      if (!status.success) {
        setStatus('err', 'token rejected');
        setMsg('the bridge rejected this token', 'err');
        $('agent').textContent = 'offline';
        $('workspace').textContent = '—';
        return;
      }

      const agent = status.data.agent || {};
      $('agent').textContent = agent.connected ? 'connected' : 'offline';
      $('workspace').textContent = agent.workspaceName || agent.workspace || '—';
      if (!agent.connected) setMsg('start the bridge and run Kage: Connect in VS Code', 'err');
      else setMsg(`bridge reachable · protocol v${health.protocol}`, 'ok');
    } catch {
      setStatus('err', 'offline');
      setMsg('bridge unreachable — run: node local-bridge/server.js', 'err');
      $('agent').textContent = 'offline';
      $('workspace').textContent = '—';
    }
  }

  $('save').addEventListener('click', () => void save());
  $('test').addEventListener('click', () => void test());
  $('bridge-input').addEventListener('input', paintBridgeField);

  bindSwitch('enabled', 'enabled');
  bindSwitch('auto', 'autoRun');

  $('dashboard').addEventListener('click', (e) => {
    e.preventDefault();
    chrome.tabs.create({ url: settings.bridgeUrl + '/' });
  });

  if (settings.token) void test();
  else {
    setStatus('idle', 'no token');
    setMsg('paste the token printed by the bridge');
  }
})();
