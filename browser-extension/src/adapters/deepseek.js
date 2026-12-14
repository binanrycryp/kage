/* DeepSeek adapter. */
(() => {
  const composer = () =>
    document.querySelector('textarea#chat-input') ||
    document.querySelector('textarea[placeholder]') ||
    document.querySelector('div[contenteditable="true"]');

  const sendButton = () => {
    const explicit = document.querySelector('div[role="button"][aria-disabled="false"] svg');
    const candidates = Array.from(document.querySelectorAll('button, div[role="button"]'));
    const near = candidates.filter((node) => {
      const label = (node.getAttribute('aria-label') || '') + ' ' + (node.className || '');
      return /send/i.test(label) || node.querySelector('svg path[d^="M"]');
    });
    if (explicit && explicit.closest('div[role="button"]')) return explicit.closest('div[role="button"]');
    return near.length > 0 ? near[near.length - 1] : null;
  };

  const assistantMessages = () => {
    const markdown = Array.from(document.querySelectorAll('.ds-markdown, .markdown'));
    if (markdown.length > 0) return markdown;
    return Array.from(document.querySelectorAll('div[class*="assistant"]'));
  };

  const streaming = () =>
    Boolean(document.querySelector('.ds-loading, [class*="loading"], button[aria-label*="Stop" i]'));

  window.KageAdapter = {
    id: 'deepseek',
    label: 'DeepSeek',
    composer,
    sendButton,
    assistantMessages,
    streaming,
    assistantText(el) {
      return el.innerText || '';
    },
  };
})();
