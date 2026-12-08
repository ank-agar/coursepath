/*
 * Coursepath bridge: Claude (claude.ai) adapter.
 *
 * Every Claude-specific selector lives here. Selectors are ordered from most
 * to least specific; the agent uses the first visible match. They only target
 * the composer, its Send button (observed, never clicked), file inputs,
 * attachment thumbnails, and sign-in/incognito indicators, never conversation
 * messages. Update this file when Claude's markup changes (see
 * SMOKE_CHECKLIST.md).
 */
(function (root) {
  "use strict";
  const registry = root.CoursepathProviders || (root.CoursepathProviders = {});
  registry.claude = Object.freeze({
    id: "claude",
    host: "claude.ai",
    label: "Claude",
    selectors: Object.freeze({
      composer: [
        'div[contenteditable="true"][data-testid="chat-input"]',
        '[data-testid="chat-input"] [contenteditable="true"]',
        'fieldset div.ProseMirror[contenteditable="true"]',
        'div.ProseMirror[contenteditable="true"]',
        'div[contenteditable="true"][role="textbox"]',
      ],
      composerContainer: ['[data-testid="chat-input-container"]', "fieldset", "form"],
      // Observed only, to notice the user's own send. Coursepath never clicks it.
      sendButton: [
        'button[aria-label="Send message" i]',
        'fieldset button[type="submit"]',
        'form button[type="submit"]',
      ],
      dropTarget: ['[data-testid="chat-input-container"]', "fieldset", "main"],
      fileInput: [
        'input[data-testid="file-upload"]',
        'fieldset input[type="file"]',
        'input[type="file"]',
      ],
      attachment: [
        '[data-testid="file-thumbnail"]',
        '[data-testid*="attachment" i]',
        '[data-testid*="file" i]:not(input)',
        'button[aria-label^="Remove" i]',
        '[aria-label*=".pdf" i]',
        '[title*=".pdf" i]',
      ],
      signedOut: [
        'a[href="/login"]',
        'a[href^="/login?"]',
        '[data-testid="login-button"]',
      ],
      temporaryIndicator: [
        '[data-testid*="incognito" i][aria-pressed="true"]',
        '[data-testid*="incognito" i][aria-checked="true"]',
        'button[aria-label*="incognito" i][aria-pressed="true"]',
      ],
    }),
    // Claude turns long pastes into a "pasted content" attachment instead of
    // composer text, so synthetic paste is tried only after direct insertion.
    insertOrder: Object.freeze(["textarea", "execCommand", "paragraphs", "paste"]),
    attachOrder: Object.freeze(["input", "drop", "paste"]),
    attachWaitMs: 7000,
  });
})(typeof globalThis !== "undefined" ? globalThis : this);
