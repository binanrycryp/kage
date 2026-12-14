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

  function setStatus(kind, label, dotClass) {
    $('pill-text').textContent = label;
    $('dot').className = 'dot' + (dotClass ? ' ' + dotClass : '');
    $('bridge-url').textContent = (settings.bridgeUrl || '').replace(/^https?:\/\//, '');
    void kind;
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
  paintSwitch('enabled', settings.enabled);
  paintSwitch('auto', settings.autoRun);

  /* ── actions ───────────────────────────────────────────────── */

  async function save() {
    const token = $('token').value.trim();
    let bridgeUrl = $('bridge-input').value.trim().replace(/\/+$/, '') || DEFAULTS.bridgeUrl;
    if (!/^https?:\/\//.test(bridgeUrl)) bridgeUrl = 'http://' + bridgeUrl;

    if (bridgeUrl.replace(/^https?:\/\//, '').split(':')[0] !== '127.0.0.1' && !/^http:\/\/localhost/.test(bridgeUrl)) {
      setMsg('only 127.0.0.1 or localhost is allowed', 'err');
      return;
    }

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
      setStatus('ok', health.agentConnected ? 'connected' : 'bridge up', health.agentConnected ? 'on' : '');

      const status = await fetch(settings.bridgeUrl + '/v1/status', {
        headers: { 'x-kage-token': settings.token },
        signal: AbortSignal.timeout(4000),
      }).then((r) => r.json());

      if (!status.success) {
        setStatus('err', 'token rejected', 'err');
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
      setStatus('err', 'offline', 'err');
      setMsg('bridge unreachable — run: node local-bridge/server.js', 'err');
      $('agent').textContent = 'offline';
      $('workspace').textContent = '—';
    }
  }

  $('save').addEventListener('click', () => void save());
  $('test').addEventListener('click', () => void test());

  bindSwitch('enabled', 'enabled');
  bindSwitch('auto', 'autoRun');

  $('dashboard').addEventListener('click', (e) => {
    e.preventDefault();
    chrome.tabs.create({ url: settings.bridgeUrl + '/' });
  });

  if (settings.token) void test();
  else {
    setStatus('idle', 'no token', '');
    setMsg('paste the token printed by the bridge');
  }
})();
