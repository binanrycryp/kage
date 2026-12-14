/* Kage content script — capture tool calls from the chat and run the loop. */
(() => {
  'use strict';

  if (window.__kageInjected) return;
  window.__kageInjected = true;

  const adapter = window.KageAdapter;
  if (!adapter) return;

  const P = window.KageProtocol || { TOOLS: {}, LIMITS: { maxLoopIterations: 24 } };
  const KNOWN_TOOLS = Object.keys(P.TOOLS || {});
  const MAX_RESULT_CHARS = 16000;
  const POLL_MS = 400;
  const REPLY_TIMEOUT_MS = 180_000;

  const state = {
    running: false,
    loopToken: 0,
    calls: 0,
    cap: 24,
    lastTool: null,
    lastStatus: null,
    lastError: null,
    bridge: { connected: false, workspace: null, agentConnected: false },
    settings: { enabled: true, hasToken: false },
    autoRun: false,
    panelOpen: false,
    completed: false,
    diagnostic: null,
  };

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  /* ── bridge calls ─────────────────────────────────────────── */

  function send(type, payload) {
    return new Promise((resolve) => {
      try {
        chrome.runtime.sendMessage({ type, ...(payload || {}) }, (res) => {
          if (chrome.runtime.lastError) {
            resolve({ success: false, error: { code: 'agent_offline', message: 'extension worker restarted — reload the page' } });
            return;
          }
          resolve(res || { success: false, error: { code: 'bad_request', message: 'no answer from the worker' } });
        });
      } catch {
        resolve({ success: false, error: { code: 'agent_offline', message: 'extension context lost — reload the page' } });
      }
    });
  }

  async function refreshStatus() {
    const res = await send('kage:status');
    if (res && res.settings) {
      state.settings = res.settings;
      state.cap = res.settings.maxIterations || 24;
    }
    if (res && res.success && res.data) {
      const agent = res.data.agent || {};
      state.bridge = {
        connected: Boolean(agent.connected),
        workspace: agent.workspaceName || agent.workspace || null,
        agentConnected: Boolean(agent.connected),
      };
    } else if (res && res.error) {
      state.bridge.connected = false;
      state.lastError = res.error.message;
    }
    if (res && res.session) state.calls = res.session.calls || 0;
    paint();
  }

  /* ── chat plumbing ────────────────────────────────────────── */

  function lastAssistantElement() {
    const messages = adapter.assistantMessages() || [];
    return messages.length > 0 ? messages[messages.length - 1] : null;
  }

  function assistantText() {
    const element = lastAssistantElement();
    if (!element) return '';
    return adapter.assistantText(element) || '';
  }

  /**
   * Change detector for "has the reply grown?". This must include code blocks —
   * a tool call with no prose around it is common, and prose-only text would look
   * unchanged and stall the loop waiting for a reply that already arrived.
   */
  function replyKey() {
    const element = lastAssistantElement();
    if (!element) return '';
    return (element.innerText || '').trim();
  }

  function describeAdapter() {
    return adapter.label || adapter.id;
  }

  function fillComposer(text) {
    const el = adapter.composer();
    if (!el) return false;
    el.focus();
    if (el.tagName === 'TEXTAREA' || el.tagName === 'INPUT') {
      const proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
      const setter = Object.getOwnPropertyDescriptor(proto, 'value').set;
      setter.call(el, text);
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
      return true;
    }
    // contenteditable: select everything, then insert as a single edit so the
    // editor's own model picks it up.
    const range = document.createRange();
    range.selectNodeContents(el);
    const selection = window.getSelection();
    selection.removeAllRanges();
    selection.addRange(range);
    let inserted = false;
    try {
      inserted = document.execCommand('insertText', false, text);
    } catch {
      inserted = false;
    }
    if (!inserted) {
      el.textContent = text;
      el.dispatchEvent(new InputEvent('input', { bubbles: true, data: text, inputType: 'insertText' }));
    }
    return true;
  }

  function composerHasText() {
    const el = adapter.composer();
    if (!el) return false;
    const value = el.tagName === 'TEXTAREA' || el.tagName === 'INPUT' ? el.value : el.innerText;
    return Boolean(value && value.trim().length > 0);
  }

  async function submit() {
    // React-style editors enable the send button a tick after the input event.
    for (let i = 0; i < 10; i += 1) {
      const button = adapter.sendButton();
      const blocked = button && (button.disabled || button.getAttribute('aria-disabled') === 'true');
      if (button && !blocked) {
        button.click();
        return true;
      }
      await sleep(150);
    }
    const el = adapter.composer();
    if (!el) return false;
    el.focus();
    for (const type of ['keydown', 'keypress', 'keyup']) {
      el.dispatchEvent(new KeyboardEvent(type, { key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true }));
    }
    return true;
  }

  async function waitForNewReply(previousText) {
    const started = Date.now();
    let stableFor = 0;
    let last = '';
    while (Date.now() - started < REPLY_TIMEOUT_MS) {
      await sleep(POLL_MS);
      const text = replyKey();
      const changed = text && text !== previousText;
      const busy = adapter.streaming();
      if (changed && text === last && !busy) stableFor += 1;
      else stableFor = 0;
      last = text;
      if (changed && !busy && stableFor >= 2) return text;
    }
    return replyKey();
  }

  /* ── protocol blocks ──────────────────────────────────────── */

  /**
   * Pull the code blocks out of a rendered reply.
   *
   * Every chat UI renders fenced code as <pre><code>, plus its own chrome
   * (language chip, "Copy" button, sometimes a line-number gutter). Reading the
   * blocks directly is steadier than scraping the whole message text, where that
   * chrome ends up glued to the JSON.
   */
  function extractCodeBlocks(element) {
    if (!element) return [];
    if (typeof adapter.codeBlocks === 'function') {
      try {
        const custom = adapter.codeBlocks(element);
        if (Array.isArray(custom) && custom.length > 0) return custom;
      } catch {
        /* fall through to the generic reader */
      }
    }

    const pres = [...element.querySelectorAll('pre')];
    if (pres.length === 0) {
      // Some editors render code as divs with a language-* class instead.
      return [...element.querySelectorAll('[class*="language-"]')].map((node) => {
        const match = (node.className || '').match(/language-([\w+#-]+)/i);
        return { lang: match ? match[1].toLowerCase() : '', text: cleanCodeText(node.innerText || '') };
      });
    }

    return pres.map((pre) => {
      const code = pre.querySelector('code') || pre;
      const match = (code.className || '').match(/language-([\w+#-]+)/i);
      let lang = match ? match[1].toLowerCase() : '';
      if (!lang) {
        const label = pre.getAttribute('data-language') || pre.getAttribute('data-lang') || '';
        if (label) lang = label.trim().toLowerCase();
      }
      return { lang, text: cleanCodeText(code.innerText || code.textContent || '') };
    });
  }

  function cleanCodeText(raw) {
    return String(raw)
      .replace(/\u200b/g, '')
      .replace(/^\s*(copy|copy code|copied|copied!)\s*$/gim, '')
      .replace(/^\s*(copy|copy code)\s*\n/i, '')
      .trim();
  }

  /** JSON.parse with a little tolerance for how renderers mangle text. */
  function tolerantJson(text) {
    if (!text) return null;
    const attempts = [];
    const trimmed = text.trim();
    attempts.push(trimmed);

    // Strip a language word the renderer printed as the first line.
    const firstNewline = trimmed.indexOf('\n');
    if (firstNewline > 0 && /^[a-z0-9+#-]{1,12}$/i.test(trimmed.slice(0, firstNewline).trim())) {
      attempts.push(trimmed.slice(firstNewline + 1));
    }

    // A block that wraps the JSON in prose: take the outermost object.
    const start = trimmed.indexOf('{');
    const end = trimmed.lastIndexOf('}');
    if (start >= 0 && end > start) attempts.push(trimmed.slice(start, end + 1));

    for (const attempt of attempts) {
      for (const candidate of [attempt, attempt.replace(/[\u201c\u201d]/g, '"').replace(/[\u2018\u2019]/g, "'")]) {
        try {
          return JSON.parse(candidate);
        } catch {
          /* next attempt */
        }
      }
    }
    return null;
  }

  function callFromBlocks(element) {
    const blocks = extractCodeBlocks(element);
    for (let i = blocks.length - 1; i >= 0; i -= 1) {
      const block = blocks[i];
      if (!block.text) continue;
      if (block.lang === 'kage_result') continue;
      const parsed = tolerantJson(block.text);
      const call = normaliseCall(parsed);
      if (call) return call;
    }
    return null;
  }

  function parseToolCall(element, fallbackText) {
    // 1. the rendered code blocks, newest first
    const fromBlocks = callFromBlocks(element);
    if (fromBlocks) return fromBlocks;

    // 2. fenced text, for editors that keep the fences in the message body
    const text = fallbackText || (element ? element.innerText || '' : '');
    if (!text) return null;
    const fences = [...text.matchAll(/```(kage|kage_result|json)?\s*\n([\s\S]*?)```/g)];
    for (let i = fences.length - 1; i >= 0; i -= 1) {
      const [, lang, body] = fences[i];
      if (lang === 'kage_result') continue;
      const call = normaliseCall(tolerantJson(body));
      if (call) return call;
    }
    return null;
  }

  function normaliseCall(parsed) {
    if (!parsed || typeof parsed !== 'object') return null;
    const name = parsed.tool || parsed.name || parsed.function;
    if (typeof name !== 'string' || !KNOWN_TOOLS.includes(name)) return null;
    let args = parsed.args || parsed.arguments || parsed.parameters || {};
    if (typeof args === 'string') {
      try {
        args = JSON.parse(args);
      } catch {
        return null;
      }
    }
    if (typeof args !== 'object' || args === null) return null;
    return { tool: name, args };
  }

  function resultMessage(result, tool) {
    const ok = result && result.success;
    const payload = ok
      ? { success: true, data: result.data }
      : { success: false, error: result && result.error ? result.error : { code: 'bad_request', message: 'no result' } };

    let json = JSON.stringify(payload, null, 2);
    let note = '';
    if (json.length > MAX_RESULT_CHARS) {
      json = json.slice(0, MAX_RESULT_CHARS);
      note = '\n\n[result truncated by Kage — call read_file again with a line range if you need the rest]';
    }

    return (
      '```kage_result\n' +
      json +
      '\n```' +
      note +
      '\n\nContinue with the next tool call, or answer the user if you are done. Use one ```kage block per step.'
    );
  }

  function primeMessage() {
    const tools = KNOWN_TOOLS.join(', ');
    return [
      'You are connected to my VS Code workspace through Kage.',
      '',
      'To use a tool, reply with a single fenced block and nothing else:',
      '```kage',
      '{"tool": "read_file", "args": {"path": "src/app.ts"}}',
      '```',
      '',
      `Available tools: ${tools}.`,
      'Paths are relative to the workspace root. Read before you edit.',
      'I will send the result back as a ```kage_result block, then you decide the next step.',
    ].join('\n');
  }

  /* ── the loop ─────────────────────────────────────────────── */

  async function runLoop() {
    if (state.running) return;
    state.running = true;
    state.lastError = null;
    state.completed = false;
    state.diagnostic = null;
    const token = ++state.loopToken;
    paint();

    let previous = replyKey();
    let steps = 0;

    try {
      while (state.running && token === state.loopToken) {
        const call = parseToolCall(lastAssistantElement(), previous);
        if (!call) {
          if (steps === 0) {
            state.lastError = `no kage block in the last ${describeAdapter()} reply — press "prime ai" first`;
          } else {
            state.completed = true;
          }
          break;
        }
        if (steps >= state.cap) {
          state.lastError = `loop cap reached (${state.cap})`;
          break;
        }
        steps += 1;

        state.lastTool = call.tool;
        state.lastStatus = 'running';
        paint();

        const result = await send('kage:tool', { tool: call.tool, args: call.args });
        state.lastStatus = result && result.success ? 'ok' : 'error';
        state.lastError = explainFailure(result);
        if (result && result.meta && result.meta.iteration) state.calls = result.meta.iteration;
        paint();

        if (!fillComposer(resultMessage(result, call.tool))) {
          state.lastError = 'could not write into the chat box';
          break;
        }
        if (!composerHasText()) {
          state.lastError = 'the chat box is still empty after writing';
          break;
        }
        if (!(await submit())) {
          state.lastError = 'could not send the result';
          break;
        }

        const before = previous;
        const next = await waitForNewReply(before);
        if (!next || next === before) {
          state.lastError = 'reply timed out';
          break;
        }
        previous = next;
        await refreshStatus();
      }
    } catch (err) {
      state.lastError = String((err && err.message) || err);
    } finally {
      state.running = false;
      paint();
    }
  }

  /** Turn a bridge error into something the user can act on. */
  function explainFailure(result) {
    const error = result && result.error;
    if (!error) return null;
    switch (error.code) {
      case 'timeout':
        return 'timed out waiting for VS Code — check for a confirmation dialog there';
      case 'denied':
        return 'denied in VS Code';
      case 'agent_offline':
        return 'VS Code is not connected to the bridge';
      case 'path_outside_workspace':
        return 'the AI used a path outside the open folder';
      case 'iteration_cap':
        return 'loop cap reached — press reset';
      default:
        return `${error.code}: ${error.message}`;
    }
  }

  function stopLoop() {
    state.running = false;
    state.loopToken += 1;
    paint();
  }

  /* ── overlay ──────────────────────────────────────────────── */

  const fontUrl = chrome.runtime.getURL('popup/OpenMono-Light.woff2');
  const host = document.createElement('div');
  host.id = 'kage-root';
  host.style.cssText = 'position:fixed;z-index:2147483000;right:18px;bottom:18px;font-family:monospace;';
  const shadow = host.attachShadow({ mode: 'open' });
  shadow.innerHTML = `
    <style>
      @font-face {
        font-family: 'Open Mono';
        src: url('${fontUrl}') format('woff2');
        font-weight: 300;
        font-display: swap;
      }
      :host { all: initial; }
      * { box-sizing: border-box; font-family: 'Open Mono', ui-monospace, monospace; font-weight: 300; }
      .root { display: flex; flex-direction: column; align-items: flex-end; gap: 8px; }
      .pill {
        display: inline-flex; align-items: center; gap: 8px; padding: 7px 12px;
        border: 1px solid rgba(255,255,255,.14); border-radius: 999px;
        background: rgba(12,13,16,.92); color: #e8e6e0; font-size: 11px; letter-spacing: .1em;
        cursor: pointer; backdrop-filter: blur(8px); box-shadow: 0 10px 30px rgba(0,0,0,.45);
      }
      .pill:hover { border-color: rgba(255,255,255,.28); }
      .dot { width: 5px; height: 5px; border-radius: 50%; background: #6a6a66; }
      .dot.on { background: #9fd9a8; box-shadow: 0 0 8px rgba(159,217,168,.7); }
      .dot.busy { background: #e3c88a; box-shadow: 0 0 8px rgba(227,200,138,.7); }
      .dot.err { background: #e39a94; }
      .count { font-size: 9.5px; color: #8b8b86; }
      .panel {
        width: 264px; border: 1px solid rgba(255,255,255,.12); border-radius: 12px;
        background: rgba(10,11,13,.96); color: #e8e6e0; backdrop-filter: blur(10px);
        box-shadow: 0 24px 60px rgba(0,0,0,.55); overflow: hidden;
        animation: rise 160ms ease;
      }
      @keyframes rise { from { opacity: 0; transform: translateY(6px); } to { opacity: 1; transform: none; } }
      .head { display: flex; align-items: center; justify-content: space-between; padding: 11px 12px; border-bottom: 1px solid rgba(255,255,255,.08); }
      .brand { display: flex; align-items: center; gap: 8px; font-size: 12px; letter-spacing: .14em; }
      .brand small { font-size: 8.5px; letter-spacing: .08em; color: #5f5f5c; display: block; }
      .x { background: none; border: none; color: #7d7d78; cursor: pointer; font-size: 12px; padding: 2px 4px; }
      .x:hover { color: #e8e6e0; }
      .rows { padding: 10px 12px; display: flex; flex-direction: column; gap: 7px; }
      .row { display: flex; align-items: baseline; justify-content: space-between; gap: 10px; font-size: 10px; color: #7d7d78; }
      .row b { font-weight: 300; color: #cfcdc7; font-size: 10.5px; text-align: right; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; max-width: 150px; }
      .meter { height: 2px; background: rgba(255,255,255,.08); border-radius: 99px; overflow: hidden; margin: 2px 0 4px; }
      .meter i { display: block; height: 100%; width: 0; background: #e8e6e0; transition: width .3s ease; }
      .last { margin: 0 12px; padding: 8px 10px; border: 1px solid rgba(255,255,255,.08); border-radius: 8px; font-size: 9.5px; color: #8b8b86; line-height: 1.6; min-height: 30px; word-break: break-word; }
      .last.err { color: #e39a94; border-color: rgba(227,154,148,.28); }
      .last.ok { color: #9fd9a8; border-color: rgba(159,217,168,.24); }
      .actions { display: flex; flex-wrap: wrap; gap: 6px; padding: 10px 12px 4px; }
      button.act {
        padding: 5px 10px; border-radius: 6px; border: 1px solid rgba(255,255,255,.14);
        background: rgba(255,255,255,.03); color: #d8d6d0; font-size: 9.5px; letter-spacing: .06em; cursor: pointer;
      }
      button.act:hover { border-color: rgba(255,255,255,.3); background: rgba(255,255,255,.07); }
      button.act[disabled] { opacity: .4; cursor: not-allowed; }
      button.primary { background: #e8e6e0; color: #0b0b0c; border-color: transparent; }
      button.primary:hover { background: #fff; }
      .foot { padding: 8px 12px 11px; font-size: 8.5px; color: #565654; letter-spacing: .04em; line-height: 1.6; }
      .foot a { color: #8b8b86; text-decoration: none; border-bottom: 1px solid rgba(255,255,255,.15); }
    </style>
    <div class="root">
      <div class="panel" id="panel" hidden>
        <div class="head">
          <div class="brand">
            <svg width="15" height="15" viewBox="0 0 32 32" fill="currentColor" aria-hidden="true"><path d="M9 23V9h2.6v6.2L17.6 9H21l-6.4 6.6L21 23h-3.4l-5-6.4V23H9Z"/></svg>
            <div>kage<small id="surface"></small></div>
          </div>
          <button class="x" id="close" title="Close">✕</button>
        </div>
        <div class="rows">
          <div class="row"><span>bridge</span><b id="bridge">offline</b></div>
          <div class="row"><span>workspace</span><b id="ws">—</b></div>
          <div class="row"><span>calls</span><b id="calls">0 / 24</b></div>
        </div>
        <div class="meter"><i id="meter"></i></div>
        <div class="last" id="last">idle</div>
        <div class="actions">
          <button class="act primary" id="run">run loop</button>
          <button class="act" id="stop" disabled>stop</button>
          <button class="act" id="prime">prime ai</button>
          <button class="act" id="reset">reset</button>
          <button class="act" id="probe">diagnose</button>
          <button class="act" id="testwrite">test write</button>
        </div>
        <div class="foot">
          The AI prints a <code>kage</code> block, Kage runs it in VS Code.<br />
          <a id="dash" target="_blank" rel="noreferrer">open dashboard ↗</a>
        </div>
      </div>
      <button class="pill" id="pill" title="Kage">
        <span class="dot" id="dot"></span>
        <span>kage</span>
        <span class="count" id="pillcount"></span>
      </button>
    </div>
  `;
  (document.body || document.documentElement).appendChild(host);

  const $ = (id) => shadow.getElementById(id);

  function paint() {
    const dot = $('dot');
    dot.className = 'dot' + (state.running ? ' busy' : state.bridge.agentConnected ? ' on' : state.lastError ? ' err' : '');
    $('pillcount').textContent = state.calls > 0 ? String(state.calls) : '';

    $('surface').textContent = describeAdapter();
    $('bridge').textContent = state.bridge.agentConnected ? 'connected' : state.settings.hasToken ? 'offline' : 'no token';
    $('ws').textContent = state.bridge.workspace || '—';
    $('calls').textContent = `${state.calls} / ${state.cap}`;
    $('meter').style.width = Math.min(100, Math.round((state.calls / state.cap) * 100)) + '%';

    const last = $('last');
    if (state.running) {
      last.className = 'last';
      last.textContent = state.lastTool ? `running ${state.lastTool}…` : 'waiting for a tool block…';
    } else if (state.diagnostic) {
      last.className = 'last';
      last.textContent = state.diagnostic;
    } else if (state.lastError) {
      last.className = 'last err';
      last.textContent = state.lastError;
    } else if (state.completed) {
      last.className = 'last ok';
      last.textContent = `loop complete · ${state.calls} tool call${state.calls === 1 ? '' : 's'}`;
    } else if (state.lastTool) {
      last.className = 'last ok';
      last.textContent = `${state.lastTool} · ${state.lastStatus || 'idle'}`;
    } else {
      last.className = 'last';
      last.textContent = 'idle — ask the AI to read a file';
    }

    $('run').textContent = state.running ? 'running…' : 'run loop';
    $('run').disabled = state.running;
    $('stop').disabled = !state.running;
  }

  $('pill').addEventListener('click', () => {
    state.panelOpen = !state.panelOpen;
    $('panel').hidden = !state.panelOpen;
    if (state.panelOpen) refreshStatus();
  });
  $('close').addEventListener('click', () => {
    state.panelOpen = false;
    $('panel').hidden = true;
  });
  $('run').addEventListener('click', () => void runLoop());
  $('stop').addEventListener('click', stopLoop);
  $('prime').addEventListener('click', async () => {
    if (fillComposer(primeMessage())) {
      state.lastError = null;
      paint();
    } else {
      state.lastError = 'could not write into the chat box';
      paint();
    }
  });
  function diagnose() {
    const composer = adapter.composer();
    const sendButton = adapter.sendButton();
    const messages = adapter.assistantMessages() || [];
    const text = assistantText();
    const blocks = extractCodeBlocks(lastAssistantElement());
    const report = [
      `adapter:${adapter.id}`,
      `composer:${composer ? 'found' : 'MISSING'}`,
      `send:${sendButton ? 'found' : 'MISSING'}`,
      `messages:${messages.length}`,
      `last:${text.length}ch`,
      `blocks:${blocks.length}`,
      `streaming:${adapter.streaming() ? 'yes' : 'no'}`,
      `bridge:${state.bridge.agentConnected ? 'ok' : 'offline'}`,
    ].join(' · ');
    state.lastError = null;
    state.lastTool = null;
    state.completed = false;
    state.diagnostic = report;
    paint();
    return report;
  }

  $('probe').addEventListener('click', () => {
    // Also echo it to the console so it can be copied out of DevTools.
    console.log('[kage]', diagnose());
  });

  $('testwrite').addEventListener('click', async () => {
    state.lastError = null;
    state.completed = false;
    state.diagnostic = null;
    state.lastTool = 'write_file (test)';
    state.lastStatus = 'running';
    paint();

    const res = await send('kage:tool', {
      tool: 'write_file',
      args: {
        path: '.kage-write-test.txt',
        content: `kage write test ${new Date().toISOString()}
`,
        createDirs: true,
        overwrite: true,
      },
    });

    const ok = Boolean(res && res.success);
    state.lastStatus = ok ? 'ok' : 'error';
    state.lastError = ok ? null : (res && res.error ? `${res.error.code}: ${res.error.message}` : 'failed');
    paint();

    // Report what actually landed, or why it did not.
    console.log('[kage] write test', res);
  });

  $('reset').addEventListener('click', async () => {
    const res = await send('kage:reset');
    state.calls = 0;
    state.lastError = null;
    state.lastTool = null;
    state.lastStatus = null;
    state.completed = false;
    paint();
    void res;
  });
  $('dash').addEventListener('click', (e) => {
    e.preventDefault();
    chrome.runtime.sendMessage({ type: 'kage:settings:get' }, (settings) => {
      const base = (settings && settings.bridgeUrl) || 'http://127.0.0.1:5731';
      window.open(base + '/', '_blank', 'noreferrer');
    });
  });

  /* ── auto-run (opt-in, off by default) ────────────────────── */

  let lastSeen = '';
  let debounce = null;
  const observer = new MutationObserver(() => {
    if (!state.autoRun || state.running) return;
    clearTimeout(debounce);
    debounce = setTimeout(() => {
      if (state.running || adapter.streaming()) return;
      const text = assistantText();
      if (!text || text === lastSeen) return;
      lastSeen = text;
      if (parseToolCall(lastAssistantElement(), text)) void runLoop();
    }, 900);
  });
  observer.observe(document.body || document.documentElement, { childList: true, subtree: true, characterData: true });

  chrome.storage.onChanged.addListener((changes) => {
    if (changes.autoRun) state.autoRun = Boolean(changes.autoRun.newValue);
  });
  chrome.storage.local.get({ autoRun: false }, (values) => {
    state.autoRun = Boolean(values.autoRun);
  });

  paint();
  void refreshStatus();
  setInterval(() => {
    if (!state.running) void refreshStatus();
  }, 15000);
})();
