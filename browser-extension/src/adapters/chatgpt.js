/* ChatGPT adapter. Selectors drift; every lookup has a fallback. */
(() => {
  const composer = () =>
    document.querySelector('#prompt-textarea') ||
    document.querySelector('div[contenteditable="true"][data-virtualkeyboard]') ||
    document.querySelector('form div[contenteditable="true"]');

  const sendButton = () =>
    document.querySelector('button[data-testid="send-button"]') ||
    document.querySelector('form button[type="submit"]') ||
    document.querySelector('button[aria-label*="Send"]');

  const assistantMessages = () =>
    Array.from(document.querySelectorAll('[data-message-author-role="assistant"]'));

  const streaming = () =>
    Boolean(document.querySelector('button[data-testid="stop-button"], .result-streaming, .streaming-animation'));

  window.KageAdapter = {
    id: 'chatgpt',
    label: 'ChatGPT',
    composer,
    sendButton,
    assistantMessages,
    streaming,
    assistantText(el) {
      const markdown = el.querySelector('.markdown, .prose');
      return (markdown || el).innerText || '';
    },
  };
})();
