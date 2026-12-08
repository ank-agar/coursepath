/*
 * Coursepath bridge: authenticated client for http://127.0.0.1:8765/api/bridge.
 *
 * createClient() takes its fetch implementation and token getter as inputs so
 * it can be tested in Node. In the extension only the service worker uses it,
 * and the token getter reads the extension-only token store (token-store.js).
 */
(function (root, factory) {
  const protocol =
    typeof module === "object" && module.exports ? require("./protocol.js") : root.CoursepathProtocol;
  const api = factory(protocol);
  if (typeof module === "object" && module.exports) module.exports = api;
  else root.CoursepathApi = api;
})(typeof globalThis !== "undefined" ? globalThis : this, function (protocol) {
  "use strict";

  class BridgeClientError extends Error {
    constructor(status, serverMessage) {
      const failure = protocol.describeFailure(status, serverMessage);
      super(failure.message);
      this.name = "BridgeClientError";
      this.status = status;
      this.code = failure.code;
      this.serverMessage = serverMessage || "";
    }
  }

  function createClient({ fetchImpl, getToken, extensionOrigin = null, timeoutMs = 20000 }) {
    if (typeof fetchImpl !== "function") throw new TypeError("fetchImpl is required");
    if (typeof getToken !== "function") throw new TypeError("getToken is required");

    async function request(method, path, { body, claim, auth = true, expect = "json" } = {}) {
      const url = protocol.routeUrl(method, path);
      const headers = {};
      if (auth) {
        const token = await getToken();
        if (!protocol.isSecret(token)) throw new BridgeClientError(401, "This browser is not paired");
        headers.Authorization = `Bearer ${token}`;
        if (protocol.isExtensionOrigin(extensionOrigin)) {
          headers["X-Coursepath-Extension-Origin"] = extensionOrigin;
        }
      }
      if (claim !== undefined) {
        if (!protocol.isSecret(claim)) throw new BridgeClientError(403, "This launch has no valid claim");
        headers[protocol.CLAIM_HEADER] = claim;
      }
      let payload;
      if (method === "POST") {
        headers["Content-Type"] = "application/json";
        payload = JSON.stringify(body || {});
      }
      const controller = typeof AbortController === "function" ? new AbortController() : null;
      const timer = controller ? setTimeout(() => controller.abort(), timeoutMs) : null;
      let response;
      try {
        response = await fetchImpl(url, {
          method,
          headers,
          body: payload,
          credentials: "omit",
          cache: "no-store",
          redirect: "error",
          referrerPolicy: "no-referrer",
          signal: controller ? controller.signal : undefined,
        });
      } catch (_error) {
        throw new BridgeClientError(0, "");
      } finally {
        if (timer) clearTimeout(timer);
      }
      const contentType = (response.headers && response.headers.get && response.headers.get("content-type")) || "";
      if (!response.ok) {
        let message = "";
        if (contentType.startsWith("application/json")) {
          try {
            const parsed = await response.json();
            message = parsed && typeof parsed.error === "string" ? parsed.error : "";
          } catch (_error) {
            message = "";
          }
        }
        throw new BridgeClientError(response.status, message);
      }
      if (expect === "pdf") {
        if (!contentType.startsWith("application/pdf")) {
          throw new BridgeClientError(500, "Coursepath did not return a PDF");
        }
        return new Uint8Array(await response.arrayBuffer());
      }
      if (!contentType.startsWith("application/json")) {
        throw new BridgeClientError(500, "Coursepath returned an unexpected response");
      }
      return response.json();
    }

    const launchPath = (launchId, action) => {
      if (!protocol.isLaunchId(launchId)) throw new BridgeClientError(404, "Unknown launch");
      return `/launches/${launchId}/${action}`;
    };
    const conversationPath = (conversationId, suffix = "") => {
      if (!protocol.isConversationId(conversationId)) throw new BridgeClientError(404, "Unknown conversation");
      return `/conversations/${conversationId}${suffix}`;
    };

    return Object.freeze({
      request,
      pair: async (code, expectedOrigin) => {
        const normalized = protocol.normalizePairingCode(code);
        if (!normalized) throw new BridgeClientError(400, "Pairing codes look like ABCD-EFGH");
        const body = await request("POST", "/pair", { body: { code: normalized }, auth: false });
        return protocol.validatePairResponse(body, expectedOrigin);
      },
      status: async () => request("GET", "/status"),
      topics: async () => request("GET", "/topics"),
      createLaunch: async (fields) => request("POST", "/launches", { body: protocol.launchRequest(fields) }),
      claim: async (launchId) => protocol.validateClaimResponse(await request("POST", launchPath(launchId, "claim"))),
      launchData: async (launchId, claim) =>
        protocol.validateLaunchData(await request("GET", launchPath(launchId, "data"), { claim }), launchId),
      launchPdf: async (launchId, claim) => request("GET", launchPath(launchId, "pdf"), { claim, expect: "pdf" }),
      reveal: async (launchId, claim) => request("POST", launchPath(launchId, "reveal"), { claim }),
      reportResult: async (launchId, claim, result) =>
        request("POST", launchPath(launchId, "result"), {
          claim,
          body: result.ok
            ? { ok: true, url: result.url }
            : { ok: false, error: String(result.error || "Launch did not finish").slice(0, 300) },
        }),
      addConversation: async (fields) => request("POST", "/conversations", { body: protocol.conversationRequest(fields) }),
      updateConversation: async (conversationId, updates) =>
        request("POST", conversationPath(conversationId), { body: protocol.conversationUpdate(updates) }),
      unlinkConversation: async (conversationId) => request("POST", conversationPath(conversationId, "/unlink")),
    });
  }

  return Object.freeze({ createClient, BridgeClientError });
});
