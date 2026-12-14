/* Kage bridge dashboard — no framework, one event socket, plain DOM. */
(function () {
  'use strict';

  const TOKEN = document.querySelector('meta[name="kage-token"]').content;
  const API = location.origin;
  const WS_URL = location.origin.replace(/^http/, 'ws') + '/v1/events?token=' + encodeURIComponent(TOKEN);

  const TOOLS = [
    ['read_file', 'Read a file from the workspace', false],
    ['list_directory', 'List files and folders', false],
    ['search_files', 'Search by name or content', false],
    ['get_file_info', 'Size, timestamps, type', false],
    ['write_file', 'Create or overwrite a file', true],
    ['edit_file', 'Replace an exact region', true],
    ['delete_file', 'Move a file to the system trash', true],
  ];

  const CAP = 24;

  const state = {
    agent: null,
    stats: { calls: 0, failures: 0, pending: 0 },
    sessions: [],
    log: [],
    filter: 'all',
    view: 'activity',
    socket: null,
    retry: 0,
    connectedAt: null,
    version: '0.1.0',
    uptimeMs: 0,
    startedAt: Date.now(),
    toolCounts: Object.create(null),
    pendingIds: new Set(),
  };

  const $ = (id) => document.getElementById(id);
  const el = (tag, cls, text) => {
    const node = document.createElement(tag);
    if (cls) node.className = cls;
    if (text !== undefined) node.textContent = text;
    return node;
  };

  /* ── transport ──────────────────────────────────────────────── */

  function connect() {
    const socket = new WebSocket(WS_URL);
    state.socket = socket;

    socket.addEventListener('open', () => {
      state.retry = 0;
      setConn('online', 'live');
    });

    socket.addEventListener('message', (event) => {
      let frame;
      try {
        frame = JSON.parse(event.data);
      } catch {
        return;
      }
      handleFrame(frame);
    });

    socket.addEventListener('close', () => {
      setConn('offline', 'reconnecting');
      state.pendingIds.clear();
      const delay = Math.min(1000 * 2 ** state.retry, 8000);
      state.retry += 1;
      setTimeout(connect, delay);
    });

    socket.addEventListener('error', () => setConn('error', 'socket error'));
  }

  function api(path, options) {
    return fetch(API + path, {
      ...options,
      headers: { 'content-type': 'application/json', 'x-kage-token': TOKEN, ...(options && options.headers) },
    }).then((r) => r.json());
  }

  function handleFrame(frame) {
    switch (frame.type) {
      case 'snapshot': {
        const p = frame.payload || {};
        state.agent = p.agent || null;
        state.stats = p.stats || state.stats;
        state.sessions = p.sessions || [];
        state.log = normalizeLog(Array.isArray(p.log) ? p.log : []);
        state.version = p.version || state.version;
        state.uptimeMs = p.uptimeMs || 0;
        state.startedAt = Date.now() - state.uptimeMs;
        state.pendingIds.clear();
        renderAll();
        break;
      }
      case 'tool_start': {
        const entry = frame.payload;
        state.pendingIds.add(entry.callId);
        state.log.push(entry);
        trimLog();
        renderLog();
        renderStats();
        break;
      }
      case 'tool_end': {
        const end = frame.payload;
        state.pendingIds.delete(end.callId);
        const start = state.log.find((e) => e.callId === end.callId && e.type === 'tool_start');
        const merged = {
          ...(start || { id: end.id, callId: end.callId, ts: start ? start.ts : frame.ts }),
          type: 'tool_end',
          status: end.status,
          durationMs: end.durationMs,
          error: end.error,
          tool: end.tool || (start && start.tool),
          summary: (start && start.summary) || '',
          bytes: end.bytes,
        };
        const index = state.log.findIndex((e) => e.callId === end.callId && e.type === 'tool_start');
        if (index >= 0) state.log[index] = merged;
        else state.log.push(merged);
        state.stats.calls = Math.max(state.stats.calls, 0);
        if (end.status !== 'ok') state.stats.failures = (state.stats.failures || 0) + 1;
        renderLog();
        renderStats();
        renderTools();
        break;
      }
      case 'agent_status': {
        state.agent = frame.payload;
        renderAgent();
        renderStats();
        renderBudget();
        toast(state.agent && state.agent.connected ? 'VS Code connected' : 'VS Code disconnected');
        break;
      }
      case 'log': {
        state.log.push(frame.payload);
        trimLog();
        renderLog();
        break;
      }
      default:
        break;
    }
  }

  /** Fold a snapshot's start/end pairs into one row per call. */
  function normalizeLog(entries) {
    const starts = new Map();
    const out = [];
    for (const entry of entries) {
      if (!entry || typeof entry !== 'object') continue;
      if (entry.type === 'tool_start') {
        starts.set(entry.callId, entry);
        out.push(entry);
        continue;
      }
      if (entry.type === 'tool_end') {
        const start = starts.get(entry.callId);
        if (start) {
          start.status = entry.status;
          start.durationMs = entry.durationMs;
          start.error = entry.error;
          start.bytes = entry.bytes;
          if (!start.tool) start.tool = entry.tool;
        } else {
          out.push(entry);
        }
        continue;
      }
      out.push(entry);
    }
    return out;
  }

  function trimLog() {
    if (state.log.length > 400) state.log = state.log.slice(-400);
  }

  /* ── render: chrome ─────────────────────────────────────────── */

  function setConn(kind, label) {
    const pill = $('conn-pill');
    pill.dataset.state = kind;
    $('conn-label').textContent = label;
  }

  function renderAll() {
    renderAgent();
    renderStats();
    renderBudget();
    renderLog();
    renderTools();
    renderGuardrails();
    $('bridge-version').textContent = 'v' + state.version;
    document.title = state.agent && state.agent.connected ? 'Kage · connected' : 'Kage · bridge';
  }

  function renderAgent() {
    const online = Boolean(state.agent && state.agent.connected);
    $('agent-dot').classList.toggle('is-on', online);
    $('agent-state').textContent = online ? 'agent online' : 'agent offline';
    $('agent-workspace').textContent = online
      ? state.agent.workspaceName || state.agent.workspace || 'workspace connected'
      : 'open VS Code and run Kage: Connect';

    const stat = $('stat-agent');
    stat.textContent = online ? 'online' : 'offline';
    stat.parentElement.dataset.tone = online ? 'ok' : 'bad';
    $('stat-agent-foot').textContent = online
      ? 'auto-approve ' + (state.agent.autoApprove ? 'on' : 'off')
      : 'waiting for VS Code';
    setConn(online ? 'online' : 'offline', online ? 'connected' : 'disconnected');
  }

  function renderStats() {
    $('stat-calls').textContent = String(state.stats.calls || 0);
    $('stat-pending').textContent = String(state.pendingIds.size);
    const failures = state.stats.failures || 0;
    $('stat-failures').textContent = failures + (failures === 1 ? ' failure' : ' failures');
    const uptime = Date.now() - state.startedAt;
    $('stat-uptime').textContent = fmtDuration(uptime);
    const callCount = state.log.filter((e) => e.type === 'tool_start' || e.type === 'tool_end').length;
    $('nav-activity-count').textContent = String(callCount);
  }

  function renderBudget() {
    const session = state.sessions && state.sessions[0];
    const used = session ? session.calls : 0;
    const cap = (session && session.cap) || CAP;
    const pct = Math.min(100, Math.round((used / cap) * 100));
    const fill = $('budget-fill');
    fill.style.width = pct + '%';
    fill.dataset.hot = used >= cap - 3 ? 'true' : 'false';
    $('budget-used').textContent = String(used);
    $('budget-left').textContent = Math.max(0, cap - used) + ' left';
    $('budget-cap').textContent = 'cap ' + cap;
    $('budget-meter').setAttribute('aria-valuemax', String(cap));
    $('budget-meter').setAttribute('aria-valuenow', String(used));
  }

  function renderLog() {
    const container = $('log');
    const rows = state.log
      .filter((e) => e.type === 'tool_start' || e.type === 'tool_end')
      .filter((e) => {
        if (state.filter === 'all') return true;
        if (state.filter === 'error') return e.status && e.status !== 'ok';
        if (state.filter === 'write') return ['write_file', 'edit_file', 'delete_file'].includes(e.tool);
        return true;
      });

    $('log-count').textContent = String(rows.length);
    if (rows.length === 0) {
      container.replaceChildren(emptyLog());
      return;
    }

    const fragment = document.createDocumentFragment();
    for (const entry of rows.slice(-160)) {
      fragment.appendChild(renderRow(entry));
    }
    container.replaceChildren(fragment);
    container.scrollTop = container.scrollHeight;
  }

  function emptyLog() {
    const wrap = el('div', 'empty');
    const glyph = el('div', 'empty-glyph');
    glyph.innerHTML = '<svg viewBox="0 0 48 48" aria-hidden="true"><path d="M10 34 24 10l14 24H10Z"/><path d="M17 30h14"/></svg>';
    wrap.appendChild(glyph);
    const title = el('p', null, emptyTitle());
    function emptyTitle() {
      if (state.filter === 'error') return 'No failures in this run.';
      if (state.filter === 'write') return 'No writes in this run.';
      return 'No tool calls yet.';
    }
    wrap.appendChild(title);
    wrap.appendChild(
      el(
        'span',
        null,
        state.filter === 'all'
          ? 'Ask the AI to read a file — the request shows up here in real time.'
          : 'Switch the filter back to all to see every call.',
      ),
    );
    return wrap;
  }

  function renderRow(entry) {
    const row = el('div', 'log-row');

    row.appendChild(el('span', 'log-time', fmtClock(entry.ts)));

    const main = el('div', 'log-main');
    const head = el('div', 'log-headline');
    head.appendChild(el('span', 'tool-name', entry.tool || 'log'));
    if (entry.summary) head.appendChild(el('span', 'log-arg', entry.summary));
    main.appendChild(head);
    if (entry.error) main.appendChild(el('div', 'log-note', entry.error));
    row.appendChild(main);

    const meta = el('div', 'log-meta');
    const running = state.pendingIds.has(entry.callId) && entry.type === 'tool_start';
    const chip = el('span', 'status-chip');
    if (running) {
      chip.dataset.s = 'run';
      chip.textContent = 'running';
    } else if (entry.status === 'ok') {
      chip.dataset.s = 'ok';
      chip.textContent = 'ok';
    } else if (entry.status) {
      chip.dataset.s = 'err';
      chip.textContent = entry.status;
    }
    meta.appendChild(chip);
    if (entry.durationMs !== undefined && entry.durationMs !== null) {
      meta.appendChild(el('span', null, fmtMs(entry.durationMs)));
    }
    if (entry.type === 'tool_end' && entry.status !== 'ok' && entry.error) {
      meta.appendChild(el('span', 'mut', 'failed'));
    }
    row.appendChild(meta);
    return row;
  }

  function renderTools() {
    const table = $('tool-table');
    table.replaceChildren();
    const head = el('div', 'tool-row tool-row-head');
    for (const label of ['tool', 'purpose', 'confirmation', 'calls']) head.appendChild(el('span', null, label));
    table.appendChild(head);

    const counts = Object.create(null);
    for (const entry of state.log) {
      if (entry.tool && entry.status) counts[entry.tool] = (counts[entry.tool] || 0) + 1;
    }

    for (const [name, purpose, confirm] of TOOLS) {
      const row = el('div', 'tool-row');
      const code = el('code', null, name);
      row.appendChild(code);
      row.appendChild(el('span', null, purpose));
      const cell = el('span');
      cell.appendChild(el('span', confirm ? 'pill-yes' : 'pill-no', confirm ? 'required' : 'none'));
      row.appendChild(cell);
      row.appendChild(el('span', 'tool-calls', String(counts[name] || 0)));
      table.appendChild(row);
    }
    $('nav-tool-count').textContent = String(TOOLS.length);
  }

  function renderGuardrails() {
    const off = Boolean(state.agent && state.agent.autoApprove);
    const node = $('guard-approve');
    node.dataset.off = off ? 'true' : 'false';
    node.textContent = off ? '·' : '✓';
    node.parentElement.style.color = off ? 'var(--warn)' : '';
    node.parentElement.lastChild.textContent = off ? ' confirm writes & deletes (auto-approve)' : ' confirm writes & deletes';
  }

  /* ── views ──────────────────────────────────────────────────── */

  function setView(view) {
    state.view = view;
    for (const btn of document.querySelectorAll('.nav-item')) {
      btn.classList.toggle('is-active', btn.dataset.view === view);
    }
    for (const section of document.querySelectorAll('.view')) {
      section.classList.toggle('is-active', section.dataset.view === view);
    }
    $('crumb-view').textContent = view;
    if (view === 'tools') renderTools();
  }

  /* ── palette ────────────────────────────────────────────────── */

  const ACTIONS = [
    { id: 'view-activity', label: 'Go to activity', hint: 'view', run: () => setView('activity') },
    { id: 'view-tools', label: 'Go to tool registry', hint: 'view', run: () => setView('tools') },
    { id: 'view-setup', label: 'Go to setup', hint: 'view', run: () => setView('setup') },
    { id: 'copy-token', label: 'Copy auth token', hint: 'security', run: copyToken },
    { id: 'refresh', label: 'Refresh snapshot', hint: 'bridge', run: refresh },
    { id: 'reset', label: 'Reset agent-loop session', hint: 'bridge', run: resetSession },
    { id: 'filter-errors', label: 'Filter activity to errors', hint: 'filter', run: () => setFilter('error') },
    { id: 'filter-writes', label: 'Filter activity to writes', hint: 'filter', run: () => setFilter('write') },
    { id: 'filter-all', label: 'Clear activity filter', hint: 'filter', run: () => setFilter('all') },
  ];

  let paletteIndex = 0;
  let paletteResults = ACTIONS.slice();

  function openPalette() {
    $('palette').hidden = false;
    const input = $('palette-query');
    input.value = '';
    paletteResults = ACTIONS.slice();
    paletteIndex = 0;
    paintPalette();
    input.focus();
  }

  function closePalette() {
    $('palette').hidden = true;
  }

  function paintPalette() {
    const list = $('palette-list');
    list.replaceChildren();
    if (paletteResults.length === 0) {
      list.appendChild(el('li', 'palette-empty', 'nothing matches'));
      return;
    }
    paletteResults.forEach((action, i) => {
      const item = el('li', 'palette-item');
      item.setAttribute('role', 'option');
      item.setAttribute('aria-selected', String(i === paletteIndex));
      item.id = 'palette-item-' + i;
      item.appendChild(el('span', null, action.label));
      item.appendChild(el('small', null, action.hint));
      item.addEventListener('mouseenter', () => {
        paletteIndex = i;
        paintPalette();
      });
      item.addEventListener('click', () => runPalette());
      list.appendChild(item);
    });
  }

  function runPalette() {
    const action = paletteResults[paletteIndex];
    closePalette();
    if (action) action.run();
  }

  /* ── actions ────────────────────────────────────────────────── */

  function toast(message) {
    const node = $('toast');
    node.textContent = message;
    node.classList.add('is-visible');
    clearTimeout(toast.timer);
    toast.timer = setTimeout(() => node.classList.remove('is-visible'), 2100);
  }

  async function copyToken() {
    try {
      await navigator.clipboard.writeText(TOKEN);
      toast('token copied');
    } catch {
      toast('clipboard blocked — copy from local-bridge/.kage/token');
    }
  }

  async function refresh() {
    try {
      const res = await api('/v1/status');
      if (res.success) {
        state.agent = res.data.agent;
        state.stats = res.data.stats;
        state.sessions = res.data.sessions;
        renderAgent();
        renderStats();
        renderBudget();
        toast('snapshot refreshed');
      }
    } catch {
      toast('bridge did not answer');
    }
  }

  async function resetSession() {
    try {
      await api('/v1/session/reset', { method: 'POST', body: '{}' });
      state.sessions = [];
      renderBudget();
      toast('session reset');
    } catch {
      toast('could not reset session');
    }
  }

  function setFilter(filter) {
    state.filter = filter;
    for (const btn of document.querySelectorAll('.seg')) {
      btn.classList.toggle('is-active', btn.dataset.filter === filter);
    }
    renderLog();
  }

  /* ── formatting ─────────────────────────────────────────────── */

  function fmtClock(ts) {
    const d = new Date(ts || Date.now());
    return d.toLocaleTimeString([], { hour12: false, hour: '2-digit', minute: '2-digit', second: '2-digit' });
  }

  function fmtMs(ms) {
    if (ms < 1000) return ms + 'ms';
    return (ms / 1000).toFixed(1) + 's';
  }

  function fmtDuration(ms) {
    const s = Math.floor(ms / 1000);
    if (s < 60) return s + 's';
    const m = Math.floor(s / 60);
    if (m < 60) return m + 'm ' + (s % 60) + 's';
    const h = Math.floor(m / 60);
    return h + 'h ' + (m % 60) + 'm';
  }

  /* ── wiring ─────────────────────────────────────────────────── */

  for (const btn of document.querySelectorAll('.nav-item')) {
    btn.addEventListener('click', () => setView(btn.dataset.view));
  }
  for (const btn of document.querySelectorAll('.seg')) {
    btn.addEventListener('click', () => setFilter(btn.dataset.filter));
  }
  $('open-palette').addEventListener('click', openPalette);
  $('btn-refresh').addEventListener('click', refresh);
  $('btn-reset').addEventListener('click', resetSession);
  $('copy-token').addEventListener('click', copyToken);
  $('copy-token-2').addEventListener('click', copyToken);

  $('palette').addEventListener('click', (e) => {
    if (e.target === $('palette')) closePalette();
  });
  $('palette-query').addEventListener('input', (e) => {
    const q = e.target.value.trim().toLowerCase();
    paletteResults = q ? ACTIONS.filter((a) => a.label.toLowerCase().includes(q) || a.hint.includes(q)) : ACTIONS.slice();
    paletteIndex = 0;
    paintPalette();
  });

  document.addEventListener('keydown', (e) => {
    if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
      e.preventDefault();
      if ($('palette').hidden) openPalette();
      else closePalette();
      return;
    }
    if ($('palette').hidden) return;
    if (e.key === 'Escape') {
      e.preventDefault();
      closePalette();
    } else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      if (!paletteResults.length) return;
      paletteIndex = (paletteIndex + (e.key === 'ArrowDown' ? 1 : -1) + paletteResults.length) % paletteResults.length;
      paintPalette();
      const active = document.getElementById('palette-item-' + paletteIndex);
      if (active) active.scrollIntoView({ block: 'nearest' });
    } else if (e.key === 'Enter') {
      e.preventDefault();
      runPalette();
    }
  });

  if (navigator.platform.toLowerCase().includes('mac')) $('palette-hint').textContent = '⌘K';
  else $('palette-hint').textContent = 'ctrl K';

  $('token-display').textContent = TOKEN.slice(0, 10) + '…' + TOKEN.slice(-4);

  // Paint immediately, then fill from the live socket snapshot.
  renderAll();
  connect();
  setInterval(() => {
    if (state.agent && state.agent.connected) $('stat-uptime').textContent = fmtDuration(Date.now() - state.startedAt);
  }, 1000);
})();
