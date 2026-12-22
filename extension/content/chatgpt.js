/*
 * Coursepath bridge: ChatGPT (chatgpt.com) adapter.
 *
 * Every ChatGPT-specific selector lives here. Selectors are ordered from most
 * to least specific; the agent uses the first visible match. They only target
 * the composer, its Send button (observed, never clicked), file inputs,
 * attachment chips, and sign-in/temporary-chat indicators, never conversation
 * messages. Update this file when ChatGPT's markup changes (see
 * SMOKE_CHECKLIST.md).
 */
(function (root) {
  "use strict";
  const registry = root.CoursepathProviders || (root.CoursepathProviders = {});
  registry.chatgpt = Object.freeze({
    id: "chatgpt",
    host: "chatgpt.com",
    label: "ChatGPT",
    selectors: Object.freeze({
      composer: [
        '#prompt-textarea[contenteditable="true"]',
        'div.ProseMirror#prompt-textarea',
        'form[data-type="unified-composer"] div.ProseMirror[contenteditable="true"]',
        'main form div.ProseMirror[contenteditable="true"]',
        "textarea#prompt-textarea",
        'main form textarea[name="prompt-textarea"]',
      ],
      composerContainer: ['form[data-type="unified-composer"]', '[data-testid="composer"]', "form"],
      // Observed only, to notice the user's own send. Coursepath never clicks it.
      sendButton: [
        'button[data-testid="send-button"]',
        "button#composer-submit-button",
        'button[aria-label="Send prompt" i]',
        'button[aria-label="Send" i]',
        'form button[type="submit"]',
      ],
      dropTarget: ['form[data-type="unified-composer"]', "main form", "main"],
      fileInput: [
        'form input[type="file"]#upload-files',
        'input[type="file"]#upload-files',
        'form input[type="file"]',
        'input[type="file"]',
      ],
      attachment: [
        '[data-testid*="attachment" i]',
        '[data-testid*="file-tile" i]',
        '[data-testid*="file" i]:not(input)',
        'button[aria-label*="Remove file" i]',
        '[aria-label*=".pdf" i]',
        '[title*=".pdf" i]',
        '[class*="file-tile" i]',
        '[class*="attachment" i]',
      ],
      signedOut: [
        '[data-testid="login-button"]',
        '[data-testid="signup-button"]',
        'button[data-testid="welcome-login-button"]',
        'a[href^="/auth/login"]',
      ],
      temporaryIndicator: [
        '[data-testid*="temporary-chat" i][aria-pressed="true"]',
        '[data-testid*="temporary-chat" i][aria-checked="true"]',
        'button[aria-label*="temporary chat" i][aria-pressed="true"]',
      ],
    }),
    // ProseMirror composer: execCommand keeps the editor's own state in sync;
    // a synthetic paste is the fallback; rebuilding paragraphs is a last resort.
    insertOrder: Object.freeze(["textarea", "execCommand", "paste", "paragraphs"]),
    attachOrder: Object.freeze(["input", "paste", "drop"]),
    attachWaitMs: 7000,
  });
})(typeof globalThis !== "undefined" ? globalThis : this);
