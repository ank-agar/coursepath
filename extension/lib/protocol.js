/*
 * Coursepath bridge: wire protocol constants and validators.
 *
 * Everything here is pure so it can be tested in Node. Routes and payload
 * shapes match the /api/bridge handlers in tracker.py.
 */
(function (root, factory) {
  const urls = typeof module === "object" && module.exports ? require("./urls.js") : root.CoursepathUrls;
  const api = factory(urls);
  if (typeof module === "object" && module.exports) module.exports = api;
  else root.CoursepathProtocol = api;
})(typeof globalThis !== "undefined" ? globalThis : this, function (urls) {
  "use strict";

  const API_ORIGIN = "http://127.0.0.1:8765";
  const API_PREFIX = "/api/bridge";
  const CLAIM_HEADER = "X-Coursepath-Launch-Claim";
  const PAIRING_ALPHABET = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";
  const LAUNCH_TTL_SECONDS = 900;

  const LAUNCH_ID = /^[0-9a-f]{32}$/;
  const WATCH_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
  const SECRET = /^[A-Za-z0-9_-]{32,128}$/;
  const CONVERSATION_ID = /^bc-[0-9a-f]{12}$/;
  const EXTENSION_ORIGIN = /^chrome-extension:\/\/[a-p]{32}$/;
  const PAIRING_CODE = new RegExp(`^[${PAIRING_ALPHABET}]{8}$`);

  /** Every route the extension may call: [method, path pattern]. */
  const ROUTES = Object.freeze([
    ["POST", /^\/pair$/],
    ["GET", /^\/status$/],
    ["GET", /^\/topics$/],
    ["POST", /^\/launches$/],
    ["POST", /^\/launches\/[0-9a-f]{32}\/(claim|reveal|result)$/],
    ["GET", /^\/launches\/[0-9a-f]{32}\/(data|pdf)$/],
    ["POST", /^\/conversations$/],
    ["POST", /^\/conversations\/bc-[0-9a-f]{12}(\/unlink)?$/],
  ]);

  const isLaunchId = (value) => typeof value === "string" && LAUNCH_ID.test(value);
  /** Identifies one binding of a launch to a tab; a retry in a new tab gets a new one. */
  const isWatchId = (value) => typeof value === "string" && WATCH_ID.test(value);
  const isSecret = (value) => typeof value === "string" && SECRET.test(value);
  const isConversationId = (value) => typeof value === "string" && CONVERSATION_ID.test(value);
  const isExtensionOrigin = (value) => typeof value === "string" && EXTENSION_ORIGIN.test(value);

  function isAllowedRoute(method, path) {
    return ROUTES.some(([allowedMethod, pattern]) => allowedMethod === method && pattern.test(path));
  }

  function routeUrl(method, path) {
    if (!isAllowedRoute(method, path)) throw new Error(`Refusing unknown bridge route ${method} ${path}`);
    return API_ORIGIN + API_PREFIX + path;
  }

  /** Normalize "abcd-efgh" / "ABCD EFGH" to "ABCDEFGH", or null if malformed. */
  function normalizePairingCode(raw) {
    const cleaned = String(raw || "").replace(/[\s-]/g, "").toUpperCase();
    return PAIRING_CODE.test(cleaned) ? cleaned : null;
  }

  function cleanText(value, limit) {
    return String(value == null ? "" : value).replace(/\s+/g, " ").trim().slice(0, limit);
  }

  /** Validate a topic reference before sending it. Returns a clean copy or null. */
  function normalizeTopic(topic) {
    if (!topic || typeof topic !== "object") return null;
    if (topic.kind === "sections") {
      const courseId = cleanText(topic.course_id, 200);
      const ids = Array.isArray(topic.section_ids)
        ? topic.section_ids.map((item) => cleanText(item, 200)).filter(Boolean)
        : [];
      if (!courseId || !ids.length) return null;
      return { kind: "sections", course_id: courseId, section_ids: ids };
    }
    if (topic.kind === "thread") {
      const threadId = cleanText(topic.thread_id, 200);
      return threadId ? { kind: "thread", thread_id: threadId } : null;
    }
    if (topic.kind === "concept") {
      const concept = cleanText(topic.concept, 300);
      if (concept.replace(/[^\p{L}\p{N}]/gu, "").length < 2) return null;
      const paperId = topic.paper_id ? cleanText(topic.paper_id, 200) : null;
      return { kind: "concept", paper_id: paperId || null, concept };
    }
    return null;
  }

  /** Keep a server-provided download name to a plain, safe PDF basename. */
  function safePdfName(name) {
    const base = String(name || "").split(/[\\/]/).pop();
    const cleaned = base.replace(/[^A-Za-z0-9._-]/g, "-").replace(/^[.-]+/, "").slice(0, 120);
    return /\.pdf$/i.test(cleaned) && cleaned.length > 4 ? cleaned : "coursepath-lesson.pdf";
  }

  function validatePairResponse(body, expectedOrigin) {
    if (!body || !isSecret(body.token)) throw new Error("Coursepath returned an invalid pairing token");
    if (expectedOrigin && body.origin !== expectedOrigin) {
      throw new Error("Coursepath paired a different extension origin");
    }
    return { token: body.token, origin: body.origin };
  }

  function validateClaimResponse(body) {
    if (!body || !isSecret(body.claim_token) || !body.launch || !isLaunchId(body.launch.id)) {
      throw new Error("Coursepath returned an invalid launch claim");
    }
    return body;
  }

  /** Validate GET /launches/<id>/data. */
  function validateLaunchData(data, launchId) {
    if (!data || typeof data !== "object") throw new Error("Coursepath returned no launch data");
    if (!isLaunchId(data.id) || (launchId && data.id !== launchId)) throw new Error("Launch id mismatch");
    if (!urls.isProvider(data.provider)) throw new Error("Unknown provider in launch");
    if (!urls.isExpectedOpenUrl(data.provider, data.open_url)) {
      throw new Error("Refusing to open an unexpected provider URL");
    }
    if (typeof data.prompt !== "string" || !data.prompt.trim()) throw new Error("The launch prompt is empty");
    const topic = normalizeTopic(data.topic);
    if (!topic) throw new Error("The launch topic is invalid");
    return {
      id: data.id,
      provider: data.provider,
      openUrl: data.open_url,
      prompt: data.prompt,
      charCount: data.prompt.length,
      title: cleanText(data.title, 200),
      purpose: cleanText(data.purpose, 500),
      topic,
      topicKey: typeof data.topic_key === "string" ? data.topic_key : "",
      hasPdf: data.has_pdf === true,
      pdfName: data.has_pdf === true ? safePdfName(data.pdf_name) : "",
      pdfPageLabel: cleanText(data.pdf_page_label, 80),
      pdfError: cleanText(data.pdf_error, 300),
      createdBy: data.created_by === "app" ? "app" : "extension",
    };
  }

  /** Validate one entry of /status pending_launches or a public launch. */
  function validatePublicLaunch(launch) {
    if (!launch || !isLaunchId(launch.id) || !urls.isProvider(launch.provider)) return null;
    return {
      id: launch.id,
      provider: launch.provider,
      title: cleanText(launch.title, 200),
      purpose: cleanText(launch.purpose, 500),
      topic: normalizeTopic(launch.topic),
      topicKey: typeof launch.topic_key === "string" ? launch.topic_key : "",
      status: String(launch.status || ""),
      createdBy: launch.created_by === "app" ? "app" : "extension",
      hasPdf: launch.has_pdf === true,
      expiresIn: Number.isFinite(launch.expires_in) ? launch.expires_in : 0,
    };
  }

  /** Is an app-created pending launch fresh enough to start automatically? */
  function isFreshAppLaunch(launch, windowSeconds) {
    return Boolean(
      launch &&
        launch.createdBy === "app" &&
        launch.status === "pending" &&
        launch.expiresIn >= LAUNCH_TTL_SECONDS - windowSeconds
    );
  }

  /** Build the POST /launches body. */
  function launchRequest({ provider, topic, title, purpose }) {
    if (!urls.isProvider(provider)) throw new Error("Choose ChatGPT or Claude");
    const clean = normalizeTopic(topic);
    if (!clean) throw new Error("Choose a topic first");
    const body = { provider, topic: clean };
    if (cleanText(title, 200)) body.title = cleanText(title, 200);
    if (cleanText(purpose, 500)) body.purpose = cleanText(purpose, 500);
    return body;
  }

  /** Build the POST /conversations body for a manual save. */
  function conversationRequest({ topic, url, title, purpose }) {
    const clean = normalizeTopic(topic);
    if (!clean) throw new Error("Choose a topic first");
    const parsed = urls.canonicalConversationUrl(url);
    if (!parsed) throw new Error("This tab is not a saved ChatGPT or Claude conversation");
    const body = { topic: clean, url: parsed.url, provider: parsed.provider };
    if (cleanText(title, 200)) body.title = cleanText(title, 200);
    if (cleanText(purpose, 500)) body.purpose = cleanText(purpose, 500);
    return body;
  }

  /** Allowed keys for POST /conversations/<id>. */
  function conversationUpdate(updates) {
    const body = {};
    if (!updates || typeof updates !== "object") return body;
    if ("title" in updates) body.title = cleanText(updates.title, 200);
    if ("purpose" in updates) body.purpose = cleanText(updates.purpose, 500);
    if ("archived" in updates) body.archived = updates.archived === true;
    if (updates.opened === true) body.opened = true;
    return body;
  }

  /**
   * Turn a failed request into a user-facing message.
   * status 0 means the request never reached Coursepath.
   */
  function describeFailure(status, serverMessage) {
    const detail = cleanText(serverMessage, 300);
    if (status === 0) {
      return {
        code: "offline",
        message:
          "Coursepath is not running. Open the Coursepath app (or run python3 tracker.py serve) and try again.",
      };
    }
    if (status === 401) {
      return {
        code: "unpaired",
        message: `${detail || "This browser is not paired"}. Pair again from the extension options page.`,
      };
    }
    if (status === 403) return { code: "forbidden", message: detail || "Coursepath refused this request." };
    if (status === 404) return { code: "not-found", message: detail || "Coursepath could not find that item." };
    if (status === 409) return { code: "conflict", message: detail || "That launch was already started." };
    if (status === 410) return { code: "expired", message: detail || "That launch expired. Start it again." };
    if (status === 413) return { code: "too-large", message: detail || "The request was too large." };
    if (status === 429) return { code: "busy", message: detail || "Too many launches are waiting." };
    return { code: "error", message: detail || `Coursepath returned an error (${status}).` };
  }

  // -- Extension-internal message validation --------------------------------

  /** Messages UI pages may send to the service worker. */
  const UI_MESSAGES = Object.freeze([
    "cp:state",
    "cp:topics",
    "cp:pair",
    "cp:forget-pairing",
    "cp:settings",
    "cp:start-fresh",
    "cp:start-pending",
    "cp:open-conversation",
    "cp:save-current",
    "cp:update-conversation",
    "cp:unlink-conversation",
    "cp:copy-prompt",
    "cp:insert-only",
    "cp:retry-attach",
    "cp:retry-launch",
    "cp:download-pdf",
    "cp:reveal-pdf",
    "cp:focus-launch-tab",
    "cp:dismiss-launch",
    "cp:unlink-launch",
    "cp:save-launch-chat",
    "cp:dismiss-save-prompt",
  ]);

  /** Messages provider content scripts may send to the service worker. */
  const CONTENT_MESSAGES = Object.freeze([
    "cp:content-ready",
    "cp:url-changed",
    "cp:send-observed",
    "cp:conversation-linkable",
    "cp:conversation-unconfirmed",
  ]);

  function isUiMessage(message) {
    return Boolean(message && typeof message.type === "string" && UI_MESSAGES.includes(message.type));
  }

  function isContentMessage(message) {
    return Boolean(message && typeof message.type === "string" && CONTENT_MESSAGES.includes(message.type));
  }

  /**
   * Check that a runtime message really came from our own content script in
   * the top frame of a provider tab.
   */
  function isTrustedContentSender(sender, extensionId) {
    return Boolean(
      sender &&
        sender.id === extensionId &&
        sender.tab &&
        Number.isInteger(sender.tab.id) &&
        sender.frameId === 0 &&
        urls.providerForUrl(sender.url || sender.tab.url || "")
    );
  }

  /** Check that a runtime message came from one of our extension pages. */
  function isTrustedUiSender(sender, extensionId, extensionBaseUrl) {
    return Boolean(
      sender &&
        sender.id === extensionId &&
        typeof sender.url === "string" &&
        sender.url.startsWith(extensionBaseUrl)
    );
  }

  return Object.freeze({
    API_ORIGIN,
    API_PREFIX,
    CLAIM_HEADER,
    LAUNCH_TTL_SECONDS,
    PAIRING_ALPHABET,
    ROUTES,
    UI_MESSAGES,
    CONTENT_MESSAGES,
    isLaunchId,
    isWatchId,
    isSecret,
    isConversationId,
    isExtensionOrigin,
    isAllowedRoute,
    routeUrl,
    normalizePairingCode,
    normalizeTopic,
    safePdfName,
    validatePairResponse,
    validateClaimResponse,
    validateLaunchData,
    validatePublicLaunch,
    isFreshAppLaunch,
    launchRequest,
    conversationRequest,
    conversationUpdate,
    describeFailure,
    isUiMessage,
    isContentMessage,
    isTrustedContentSender,
    isTrustedUiSender,
  });
});
