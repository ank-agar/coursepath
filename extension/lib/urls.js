/*
 * Coursepath bridge: exact provider URL helpers.
 *
 * Loaded as a classic script by the service worker (importScripts), the UI
 * pages (<script>), and content scripts, and via require() by Node tests.
 * The conversation-URL rules intentionally mirror canonical_conversation_url()
 * in tracker.py so the extension never sends a URL the server would reject.
 */
(function (root, factory) {
  const api = factory();
  if (typeof module === "object" && module.exports) module.exports = api;
  else root.CoursepathUrls = api;
})(typeof globalThis !== "undefined" ? globalThis : this, function () {
  "use strict";

  const PROVIDERS = Object.freeze({
    chatgpt: Object.freeze({
      id: "chatgpt",
      label: "ChatGPT",
      host: "chatgpt.com",
      newChatUrl: "https://chatgpt.com/",
      conversationBase: "https://chatgpt.com/c/",
    }),
    claude: Object.freeze({
      id: "claude",
      label: "Claude",
      host: "claude.ai",
      newChatUrl: "https://claude.ai/new",
      conversationBase: "https://claude.ai/chat/",
    }),
  });

  const UUID = "[0-9A-Fa-f]{8}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{12}";
  const CHATGPT_PATH = new RegExp(`^/(?:g/g-[A-Za-z0-9-]+/)?c/(${UUID})/?$`);
  const CLAUDE_PATH = new RegExp(`^/chat/(${UUID})/?$`);
  // scheme://authority path ?query #fragment, without any normalization.
  const RAW_URL = /^([A-Za-z][A-Za-z0-9+.-]*):\/\/([^/?#]*)([^?#]*)(\?[^#]*)?(#.*)?$/;

  function isProvider(value) {
    return typeof value === "string" && Object.prototype.hasOwnProperty.call(PROVIDERS, value);
  }

  /**
   * Split a URL string without normalizing it. Returns null for anything that
   * is not a clean absolute URL (whitespace, control characters, backslashes,
   * or over 2048 characters), matching the server's pre-checks.
   */
  function splitRaw(raw) {
    if (typeof raw !== "string") return null;
    const text = raw.trim();
    if (!text || text.length > 2048) return null;
    for (const char of text) {
      const code = char.codePointAt(0);
      if (code < 33 || code === 127 || char === "\\" || /\s/u.test(char)) return null;
    }
    const match = RAW_URL.exec(text);
    if (!match) return null;
    return {
      scheme: match[1].toLowerCase(),
      authority: match[2],
      path: match[3] || "",
      query: match[4] ? match[4].slice(1) : "",
      fragment: match[5] ? match[5].slice(1) : "",
    };
  }

  /**
   * Provider id when the URL is https on exactly chatgpt.com or claude.ai with
   * no credentials, port, or subdomain; otherwise null.
   */
  function providerForUrl(raw) {
    const parts = splitRaw(raw);
    if (!parts || parts.scheme !== "https") return null;
    const host = parts.authority.toLowerCase();
    for (const provider of Object.values(PROVIDERS)) {
      if (host === provider.host) return provider.id;
    }
    return null;
  }

  /**
   * Canonical conversation link, or null. Mirrors tracker.py:
   * https://chatgpt.com/c/<uuid> (optionally under /g/g-…/) and
   * https://claude.ai/chat/<uuid>; query and fragment are dropped and the id
   * is lower-cased.
   */
  function canonicalConversationUrl(raw, expectedProvider) {
    const parts = splitRaw(raw);
    if (!parts || parts.scheme !== "https") return null;
    const provider = providerForUrl(raw);
    if (!provider) return null;
    const pattern = provider === "chatgpt" ? CHATGPT_PATH : CLAUDE_PATH;
    const match = pattern.exec(parts.path);
    if (!match) return null;
    if (expectedProvider !== undefined && expectedProvider !== null && expectedProvider !== provider) {
      return null;
    }
    const id = match[1].toLowerCase();
    return { provider, id, url: PROVIDERS[provider].conversationBase + id };
  }

  function queryParams(query) {
    const params = new Map();
    for (const piece of String(query || "").split("&")) {
      if (!piece) continue;
      const index = piece.indexOf("=");
      const key = index === -1 ? piece : piece.slice(0, index);
      const value = index === -1 ? "" : piece.slice(index + 1);
      try {
        params.set(decodeURIComponent(key).toLowerCase(), decodeURIComponent(value));
      } catch (_error) {
        params.set(key.toLowerCase(), value);
      }
    }
    return params;
  }

  /** True when the URL is the provider's blank new-chat page. */
  function isNewChatUrl(raw, provider) {
    const parts = splitRaw(raw);
    const detected = providerForUrl(raw);
    if (!parts || !detected || (provider && provider !== detected)) return false;
    if (detected === "chatgpt") return parts.path === "/" || parts.path === "";
    return parts.path === "/new" || parts.path === "/new/";
  }

  /** ChatGPT temporary chats and Claude incognito chats are not saved by the provider. */
  function isTemporaryChatUrl(raw) {
    const parts = splitRaw(raw);
    const provider = providerForUrl(raw);
    if (!parts || !provider) return false;
    const params = queryParams(parts.query);
    if (provider === "chatgpt") {
      const value = (params.get("temporary-chat") || "").toLowerCase();
      return params.has("temporary-chat") && value !== "false" && value !== "0";
    }
    if (params.has("incognito")) {
      const value = (params.get("incognito") || "").toLowerCase();
      return value !== "false" && value !== "0";
    }
    return false;
  }

  /** Provider sign-in pages that mean the user is signed out. */
  function isSignInUrl(raw) {
    const parts = splitRaw(raw);
    if (!parts || parts.scheme !== "https") return false;
    const host = parts.authority.toLowerCase();
    if (host === "auth.openai.com" || host === "auth0.openai.com") return true;
    const provider = providerForUrl(raw);
    if (provider === "chatgpt") return /^\/auth\/(login|signup)/.test(parts.path);
    if (provider === "claude") return /^\/(login|logout|signup)(\/|$)/.test(parts.path);
    return false;
  }

  /** The server-provided open_url must equal the provider's fixed new-chat URL. */
  function isExpectedOpenUrl(provider, url) {
    return isProvider(provider) && url === PROVIDERS[provider].newChatUrl;
  }

  function providerLabel(provider) {
    return isProvider(provider) ? PROVIDERS[provider].label : "Unknown";
  }

  /** Match patterns used to look for an already-open tab of a conversation. */
  function conversationTabPatterns(canonicalUrl) {
    const parsed = canonicalConversationUrl(canonicalUrl);
    if (!parsed) return [];
    if (parsed.provider === "claude") return [`https://claude.ai/chat/${parsed.id}*`];
    return [`https://chatgpt.com/c/${parsed.id}*`, `https://chatgpt.com/g/*/c/${parsed.id}*`];
  }

  return Object.freeze({
    PROVIDERS,
    isProvider,
    splitRaw,
    providerForUrl,
    canonicalConversationUrl,
    isNewChatUrl,
    isTemporaryChatUrl,
    isSignInUrl,
    isExpectedOpenUrl,
    providerLabel,
    conversationTabPatterns,
  });
});
