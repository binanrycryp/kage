/* Claude adapter.
 *
 * Claude renders an answer as `.font-claude-message` with markdown inside, and
 * fenced code as a `code-block` container with its own chrome: a language chip
 * in the header and a "Copy" button. The code blocks are read directly, with
 * that chrome stripped, so JSON never arrives glued to the word "Copy".
 */
(() => {
  const list = (selector, root) => Array.from((root || document).querySelectorAll(selector));

  const CHROME = [
    '[class*="line-number"]',
    '[data-line-number]',
    '[class*="linenumber"]',
    '[class*="header"]',
    '[class*="copy"]',
    '[class*="language"]',
  ].join(',');

  /** innerText without the renderer's decorations. */
  const cleanNodeText = (node) => {
    if (!node) return '';
    const clone = node.cloneNode(true);
    for (const node2 of clone.querySelectorAll(CHROME)) node2.remove();
    return (clone.innerText || clone.textContent || '')
      .replace(/\u200b/g, '')
      .replace(/^\s*(copy|copy code|copied|copied!)\s*$/gim, '')
      .trim();
  };

  const composer = () =>
    document.querySelector('div[contenteditable="true"].ProseMirror') ||
    document.querySelector('fieldset div[contenteditable="true"]') ||
    document.querySelector('[data-testid="composer"] div[contenteditable="true"]') ||
    document.querySelector('div[contenteditable="true"][translate="no"]') ||
    document.querySelector('div[contenteditable="true"]');

  const sendButton = () => {
    const explicit =
      document.querySelector('button[aria-label="Send Message"]') ||
      document.querySelector('button[aria-label*="send message" i]') ||
      document.querySelector('[data-testid="send-button"]') ||
      document.querySelector('button[type="submit"]');
    if (explicit) return explicit;

    // Structural fallback: the last enabled icon button above the composer that
    // is not a stop / attach / menu control.
    const box = composer();
    if (!box) return null;
    const buttons = list('button').filter((button) => {
      if (button.disabled || button.getAttribute('aria-disabled') === 'true') return false;
      if (!button.querySelector('svg')) return false;
      const label = (button.getAttribute('aria-label') || '').toLowerCase();
      if (/stop|attach|file|upload|voice|dictate|settings|menu/.test(label)) return false;
      return box.compareDocumentPosition(button) & Node.DOCUMENT_POSITION_PRECEDING;
    });
    return buttons.length > 0 ? buttons[buttons.length - 1] : null;
  };

  const assistantMessages = () => {
    const box = composer();
    const outside = (nodes) => nodes.filter((node) => !box || !(node === box || node.contains(box) || box.contains(node)));
    for (const selector of [
      '.font-claude-message',
      '[data-testid="assistant-message"]',
      '[data-is-streaming]',
      '.standard-markdown',
      '.prose',
    ]) {
      const found = outside(list(selector));
      if (found.length > 0) return found;
    }
    return [];
  };

  /**
   * Rendered code blocks inside one reply, newest last.
   * @returns {Array<{lang: string, text: string}>}
   */
  const codeBlocks = (root) => {
    const host = root || document;
    const pres = list('pre', host);

    if (pres.length > 0) {
      return pres
        .map((pre) => {
          const code = pre.querySelector('code') || pre;
          let lang = '';

          const classMatch = (code.className || '').match(/language-([\w+#-]+)/i);
          if (classMatch) lang = classMatch[1].toLowerCase();

          if (!lang) {
            const holder = pre.closest('[class*="code-block"]') || pre.parentElement;
            const label = holder && holder.querySelector('[class*="lang"], [class*="header"] span, [class*="header"] div');
            const text = label && label.textContent ? label.textContent.trim() : '';
            if (/^[a-z0-9+#-]{1,16}$/i.test(text)) lang = text.toLowerCase();
          }

          return { lang, text: cleanNodeText(code) };
        })
        .filter((block) => block.text.length > 0);
    }

    // No <pre>: some renderers wrap each line in its own div.
    return list('[class*="code-block"]', host)
      .map((node) => {
        const label = node.querySelector('[class*="header"] span, [class*="lang"]');
        const text = label && label.textContent ? label.textContent.trim() : '';
        return {
          lang: /^[a-z0-9+#-]{1,16}$/i.test(text) ? text.toLowerCase() : '',
          text: cleanNodeText(node),
        };
      })
      .filter((block) => block.text.length > 0);
  };

  const streaming = () =>
    Boolean(
      document.querySelector('button[aria-label*="stop" i]') ||
        document.querySelector('div[data-is-streaming="true"]') ||
        document.querySelector('.animate-pulse'),
    );

  window.KageAdapter = {
    id: 'claude',
    label: 'Claude',
    composer,
    sendButton,
    assistantMessages,
    codeBlocks,
    streaming,
    assistantText(el) {
      // The blocks are parsed separately; keep prose only so a "Copy" label
      // never ends up inside the text we look at.
      const prose = el.querySelector('.prose, .standard-markdown, .contents');
      const source = prose || el;
      const clone = source.cloneNode(true);
      for (const node of clone.querySelectorAll('pre, [class*="code-block"]')) node.remove();
      return clone.innerText || '';
    },
  };
})();
