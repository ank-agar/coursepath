/*
 * Coursepath bridge: decides when a provider tab's new conversation may be
 * linked to the launch that prepared it.
 *
 * A launch's chat is linked only after this sequence in the prepared tab:
 *   1. a real (trusted) send action by the user - Enter in the message box or
 *      a click on the provider's Send button - while the prepared prompt is
 *      still in the message box and the tab is not showing a saved
 *      conversation;
 *   2. the message box clears (the provider took the message);
 *   3. the URL changes to a new canonical conversation URL;
 * with 2 and 3 inside short windows after 1, and no other user navigation in
 * between (a click outside the message box, a link click, a keyboard
 * shortcut, or back/forward cancels it). Anything else, such as opening an
 * older chat from the sidebar, is reported as "unconfirmed" so the panel can
 * offer "Save this chat?" instead.
 *
 * Pure (no DOM, the caller passes the time), so it is tested in Node. It
 * never sees message text: the caller passes only the composer's prompt
 * presence ("empty", "full", "partial", "duplicate", "other", or "missing").
 */
(function (root, factory) {
  const urls = typeof module === "object" && module.exports ? require("../lib/urls.js") : root.CoursepathUrls;
  const api = factory(urls);
  if (typeof module === "object" && module.exports) module.exports = api;
  else root.CoursepathSendWatch = api;
})(typeof globalThis !== "undefined" ? globalThis : this, function (urls) {
  "use strict";

  const WINDOWS = Object.freeze({
    // Send action -> message box cleared by the provider.
    clearWithinMs: 10000,
    // Send action -> new conversation URL.
    urlWithinMs: 30000,
    // Some providers may change the URL a moment before the box clears.
    clearAfterUrlMs: 2000,
  });
  /** Composer states that still contain the prepared prompt (possibly edited). */
  const SENDABLE = Object.freeze(["full", "partial", "duplicate"]);

  /** A provider page that can start a new chat: never a saved conversation or a sign-in page. */
  function isComposePage(url, provider) {
    return (
      urls.providerForUrl(url) === provider &&
      !urls.canonicalConversationUrl(url) &&
      !urls.isSignInUrl(url)
    );
  }

  function create({ provider, windows = {} } = {}) {
    if (!urls.isProvider(provider)) throw new TypeError("Unknown provider");
    const limits = { ...WINDOWS, ...windows };
    let watch = null; // { launchId, watchId }
    let pending = null; // { at, url, clearedAt, urlSeen: { url, at } | null }
    let sent = false; // a send of the prepared prompt was observed in this watch
    let done = false; // a linkable conversation was reported; the watch is finished
    let cancelled = ""; // why the last pending send stopped counting
    let lastUrl = "";

    const event = (type, extra) => ({ type, launchId: watch.launchId, watchId: watch.watchId, ...extra });

    function linkable(url) {
      done = true;
      pending = null;
      return event("linkable", { url });
    }

    function unconfirmed(url, reason) {
      return event("unconfirmed", { url, reason });
    }

    /** Drop a pending send whose windows have passed. */
    function expire(now) {
      if (!pending) return [];
      if (pending.urlSeen && now - pending.urlSeen.at > limits.clearAfterUrlMs) {
        const url = pending.urlSeen.url;
        pending = null;
        cancelled = "not-cleared";
        return [unconfirmed(url, cancelled)];
      }
      if (pending.clearedAt === null && now - pending.at > limits.clearWithinMs) {
        pending = null;
        cancelled = "not-sent";
      } else if (now - pending.at > limits.urlWithinMs) {
        pending = null;
        cancelled = "late";
      }
      return [];
    }

    /** The user did something else (clicked outside the composer, a link, a shortcut, back/forward). */
    function interrupt(kind, now) {
      const events = expire(now);
      if (!pending) return events;
      if (pending.urlSeen) events.push(unconfirmed(pending.urlSeen.url, kind));
      pending = null;
      cancelled = kind;
      return events;
    }

    return Object.freeze({
      /** Start (or keep) watching for this launch's send. A new watchId resets everything. */
      arm({ launchId, watchId, url }) {
        if (watch && watch.watchId === watchId && watch.launchId === launchId) return;
        watch = { launchId, watchId };
        pending = null;
        sent = false;
        done = false;
        cancelled = "";
        lastUrl = String(url || "");
      },

      disarm() {
        watch = null;
        pending = null;
      },

      status() {
        return {
          armed: Boolean(watch) && !done,
          launchId: watch ? watch.launchId : null,
          watchId: watch ? watch.watchId : null,
          pending: Boolean(pending),
          sent,
          done,
        };
      },

      /** A trusted send action (Enter in the composer, the Send button, or the composer form's submit). */
      send({ url, presence, now }) {
        if (!watch || done) return [];
        if (!SENDABLE.includes(presence)) return [];
        if (!isComposePage(url, provider)) return [];
        pending = { at: now, url, clearedAt: null, urlSeen: null };
        cancelled = "";
        return [];
      },

      /** The composer's prompt presence, sampled while a send is pending. */
      composer({ presence, now }) {
        const events = expire(now);
        if (!pending || pending.clearedAt !== null || presence !== "empty") return events;
        pending.clearedAt = now;
        sent = true;
        events.push(event("sent", { url: pending.url }));
        if (pending.urlSeen) events.push(linkable(pending.urlSeen.url));
        return events;
      },

      /** The tab's URL changed (same-document navigation, or a poll noticed it). */
      url({ url, presence, now, traverse = false }) {
        if (url === lastUrl) return [];
        lastUrl = url;
        const events = traverse ? interrupt("history", now) : [];
        if (!watch || done) return events;
        events.push(...expire(now));
        const conversation = urls.canonicalConversationUrl(url, provider);
        if (!conversation) return events;
        if (pending && !pending.urlSeen) {
          if (pending.clearedAt !== null) {
            events.push(linkable(conversation.url));
            return events;
          }
          if (presence === "empty") {
            pending.clearedAt = now;
            sent = true;
            events.push(event("sent", { url: pending.url }), linkable(conversation.url));
            return events;
          }
          pending.urlSeen = { url: conversation.url, at: now };
          return events;
        }
        // No qualifying send: an older chat, a cancelled or blocked send, or too late.
        const reason = pending ? "moved-again" : cancelled || "no-send";
        pending = null;
        cancelled = "";
        events.push(unconfirmed(conversation.url, reason));
        return events;
      },

      interrupt,

      /** Periodic check while a send is pending. */
      tick(now) {
        return expire(now);
      },
    });
  }

  return Object.freeze({ WINDOWS, SENDABLE, isComposePage, create });
});
