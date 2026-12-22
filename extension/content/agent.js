/*
 * Coursepath bridge: provider content-script runtime.
 *
 * Runs in the top frame of chatgpt.com and claude.ai. It answers requests
 * from the Coursepath service worker to attach the lesson PDF and insert the
 * editable prompt into a new chat, and it watches for the user's own Send so
 * the service worker can link the conversation the provider then creates
 * (see send-watch.js). It never sends a message itself and never reads
 * conversation messages or replies: only location.href, document.title, the
 * composer, its Send button, file inputs, attachment indicators, and whether
 * a click landed on a link or outside the composer.
 */
(function () {
  "use strict";

  if (window.top !== window) return;
  const Urls = globalThis.CoursepathUrls;
  const Bytes = globalThis.CoursepathBytes;
  const Dom = globalThis.CoursepathDom;
  const SendWatch = globalThis.CoursepathSendWatch;
  const providerId = Urls && Urls.providerForUrl(location.href);
  const adapter = providerId && globalThis.CoursepathProviders && globalThis.CoursepathProviders[providerId];
  if (!adapter || !Bytes || !Dom || !SendWatch) return;

  // Re-injection after an extension reload starts a fresh runtime; a duplicate
  // injection into a live one is ignored.
  if (globalThis.__coursepathAgent && globalThis.__coursepathAgent.alive()) return;
  let alive = true;
  globalThis.__coursepathAgent = { alive: () => alive && Boolean(chrome.runtime && chrome.runtime.id) };

  const selectors = adapter.selectors;
  const transfers = new Map(); // transferId -> ChunkAssembler
  const busy = new Map(); // "<type>:<launchId>" -> in-flight result, joined by duplicates
  // launchId -> { name, method, verified } for a PDF handed to the page in this
  // document. An unverified hand-over is never repeated without the user's
  // explicit "Checked: attach again" (message.force): the provider may already
  // be uploading that copy.
  const handedOver = new Map();
  const watcher = SendWatch.create({ provider: adapter.id });
  let fingerprint = null; // of the watched launch's prompt
  let sampler = null;
  let urlPoll = null;
  let lastUrl = location.href;

  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

  function liveComposer() {
    const composer = Dom.firstVisible(document, selectors.composer);
    return composer && Dom.isEditableComposer(composer) ? composer : null;
  }

  function locate() {
    const usable = liveComposer();
    const container = usable ? Dom.closestContainer(usable, selectors.composerContainer) : null;
    const inputs = Dom.queryAll(container || document, selectors.fileInput);
    const fallbackInputs = inputs.length ? inputs : Dom.queryAll(document, selectors.fileInput);
    const fileInput = Dom.rankFileInputs(fallbackInputs)[0] || null;
    const dropTarget = Dom.firstVisible(document, selectors.dropTarget) || container;
    return { composer: usable, container, fileInput, dropTarget };
  }

  function anyVisible(list) {
    return Boolean(Dom.firstVisible(document, list));
  }

  function isTemporaryHere() {
    return Urls.isTemporaryChatUrl(location.href) || anyVisible(selectors.temporaryIndicator);
  }

  function probe() {
    const context = locate();
    return {
      ok: true,
      provider: adapter.id,
      url: location.href,
      title: document.title,
      composerFound: Boolean(context.composer),
      fileInputFound: Boolean(context.fileInput),
      signedOut: Urls.isSignInUrl(location.href) || anyVisible(selectors.signedOut),
      temporary: isTemporaryHere(),
      isNewChat: Urls.isNewChatUrl(location.href, adapter.id),
      watch: watcher.status(),
    };
  }

  /** Never prepare a saved conversation, or a page this launch's message was already sent from. */
  function refusal(launchId, watchId) {
    if (!Urls.isNewChatUrl(location.href, adapter.id)) {
      return `Coursepath only prepares new ${adapter.label} chats. Press Retry launch to open a fresh one.`;
    }
    const status = watcher.status();
    if (status.pending || status.sent || status.done) {
      return "Send was detected in this tab. Check the chat before retrying.";
    }
    if (!alive || !status.armed || status.launchId !== launchId || status.watchId !== watchId) {
      return "This tab is no longer watching this lesson. Press Retry launch.";
    }
    return "";
  }

  // -- PDF transfer -----------------------------------------------------------

  function beginTransfer(message) {
    if (transfers.size > 4) transfers.clear();
    const assembler = new Bytes.ChunkAssembler({
      transferId: String(message.transferId || ""),
      size: message.size,
      count: message.count,
      checksum: message.checksum,
    });
    transfers.set(assembler.header.transferId, { assembler, launchId: message.launchId, name: message.name });
    return { ok: true };
  }

  function addChunk(message) {
    const entry = transfers.get(message.transferId);
    if (!entry) return { ok: false, error: "Unknown PDF transfer" };
    entry.assembler.add(message.transferId, message.index, message.data);
    return { ok: true };
  }

  function finishTransfer(transferId, launchId, name) {
    const entry = transfers.get(transferId);
    if (!entry || entry.launchId !== launchId) throw new Error("The PDF transfer is missing");
    transfers.delete(transferId);
    const bytes = entry.assembler.finish();
    if (!Bytes.isPdfBytes(bytes)) throw new Error("The transferred file is not a PDF");
    return Dom.makePdfFile(bytes, name);
  }

  // -- Attach -----------------------------------------------------------------

  /**
   * Hand the PDF to the page with the first method that can run, then verify.
   * Once a method has handed the file over (the provider may already be
   * uploading it), no other method is tried: an unconfirmed attachment stops
   * with "uncertain" instead of risking a second upload. The file name is
   * checked before every attempt.
   */
  async function attach(message) {
    const name = String(message.name || "");
    const file = finishTransfer(message.transferId, message.launchId, name);
    const { watchId } = watcher.status();
    const refused = refusal(message.launchId, watchId);
    if (refused) return { ok: false, error: refused };
    const context = locate();
    if (!context.composer) return { ok: false, error: `Could not find the ${adapter.label} message box.` };
    const state = ({ composer, container }) =>
      Dom.attachmentState(container, selectors.attachment, name, composer);
    const baseline = state(context);
    const previous = handedOver.get(message.launchId) || null;
    const decision = Dom.repeatAttachDecision(previous, name, baseline, message.force);
    if (decision === "attached") {
      if (previous) handedOver.set(message.launchId, { ...previous, verified: "confirmed" });
      return { ok: true, alreadyAttached: true, method: "existing", verified: "confirmed" };
    }
    if (decision === "blocked") {
      return {
        ok: false,
        uncertain: true,
        method: previous.method,
        error:
          `The PDF was already handed to ${adapter.label} in this tab (${previous.method}) without a visible attachment, ` +
          "so Coursepath did not send it again. Inspect the message box before retrying.",
      };
    }

    for (const method of adapter.attachOrder) {
      const fresh = locate();
      if (!fresh.composer || Dom.promptPresence(Dom.composerText(fresh.composer), fingerprint) !== "full") {
        return { ok: false, error: "The lesson prompt changed. Check your draft and attach the PDF manually." };
      }
      if (state(fresh).exact > 0) return { ok: true, alreadyAttached: true, method: "existing", verified: "confirmed" };
      const strategy = Dom.attachStrategies[method];
      const attempt = { ...fresh, executed: false };
      try {
        if (strategy) strategy(attempt, file);
      } catch (_error) {
        // Only an attempt that handed the file over (attempt.executed) counts.
      }
      if (!attempt.executed) continue; // Nothing reached the page, so the next method cannot duplicate it.
      handedOver.set(message.launchId, { name, method, verified: null });
      const verified = await Dom.waitFor(() => {
        if (refusal(message.launchId, watchId)) return "stopped";
        const live = locate();
        if (!live.composer) return null;
        const now = state(live);
        if (now.exact > 0) return "confirmed";
        if (now.prefix > baseline.prefix || now.total > baseline.total) return "likely";
        return null;
      }, adapter.attachWaitMs || 7000);
      if (verified && verified !== "stopped") {
        handedOver.set(message.launchId, { name, method, verified });
        return { ok: true, method, verified };
      }
      return {
        ok: false,
        uncertain: true,
        method,
        error:
          `Attachment may already be present - inspect the message box before retrying. ` +
          `${adapter.label} was handed the PDF (${method}), but Coursepath could not confirm it.`,
      };
    }
    return {
      ok: false,
      error: `Could not find a way to attach files in ${adapter.label}. Use Download PDF and drag it into the chat.`,
    };
  }

  // -- Insert -----------------------------------------------------------------

  async function insert(message) {
    const text = String(message.text || "");
    if (!text.trim()) return { ok: false, error: "The prompt is empty." };
    const { watchId } = watcher.status();
    const draftError = "Check the existing draft before using Insert text only. Coursepath left it in place.";
    let edited = false;
    let writing = false;
    const onEdit = (event) => {
      if (event.isTrusted && !writing && liveComposer()?.contains(event.target)) edited = true;
    };
    const stopped = () => refusal(message.launchId, watchId) || (edited && draftError);
    // The editor can be remounted between attempts. Never infer ownership
    // from a partial fingerprint, even if it shares a lesson's boilerplate.
    const normalize = value => value.replace(/\s+/g, " ").trim();
    const expected = normalize(text);
    let attempted = false;
    window.addEventListener("beforeinput", onEdit, true);
    try {
      for (const method of adapter.insertOrder) {
        const error = stopped();
        if (error) return { ok: false, error };
        const composer = liveComposer();
        if (!composer) return { ok: false, error: `Could not find the ${adapter.label} message box.` };
        const draft = normalize(Dom.composerText(composer));
        if (draft === expected) return { ok: true, alreadyInserted: true, method: "existing" };
        if (draft) {
          // ChatGPT may mirror a previous lesson into a new tab. Only replace
          // an intact known draft, including punctuation and case.
          if (attempted || !message.replaceablePrompts?.some(prompt => normalize(prompt) === draft)) {
            return { ok: false, error: draftError };
          }
          Dom.clearComposer(composer);
          if (stopped() || liveComposer() !== composer || Dom.composerText(composer).trim()) {
            return { ok: false, error: draftError };
          }
        }
        let performed = false;
        try {
          writing = true;
          performed = Dom.insertStrategies[method]?.(composer, text);
        } catch (_error) {
          // A strategy can fail after changing the composer. Recheck before retrying.
        } finally {
          writing = false;
        }
        attempted = true;
        if (!performed) continue;
        const settled = await Dom.waitFor(() => stopped() || presenceNow() === "full", 2500);
        if (settled && !stopped()) {
          await sleep(300);
          if (!stopped() && presenceNow() === "full") return { ok: true, method };
        }
      }
      return { ok: false, error: stopped() || "Could not verify the prompt. Check the draft before pasting a copy." };
    } finally {
      window.removeEventListener("beforeinput", onEdit, true);
    }
  }

  // -- Send detection -----------------------------------------------------------

  const MODIFIER_KEYS = new Set(["Shift", "Control", "Alt", "AltGraph", "Meta", "CapsLock", "Fn"]);

  /** How the composer relates to the watched prompt; never the text itself. */
  function presenceNow() {
    const composer = liveComposer();
    if (!composer) return "missing";
    return Dom.promptPresence(Dom.composerText(composer), fingerprint);
  }

  function inComposerArea(node) {
    const { composer, container } = locate();
    return Boolean(node && ((composer && composer.contains(node)) || (container && container.contains(node))));
  }

  function sendButtonFor(node) {
    if (!node || typeof node.closest !== "function") return null;
    for (const selector of selectors.sendButton || []) {
      try {
        const button = node.closest(selector);
        if (!button || !button.isConnected || button.disabled) continue;
        const { composer, container } = locate();
        if (!composer) return null;
        // The submit button can be a sibling of the inner editor container,
        // or a provider-specific control rendered outside the form.
        if (container?.contains(button) || button.form?.contains(composer)) return button;
        // Outside a form, require an explicit ID from the provider adapter.
        // Generic aria-label and submit selectors alone are too broad.
        if (selector.includes("#") || selector.includes("[data-testid")) return button;
      } catch (_error) {
        // Ignore unsupported selectors.
      }
    }
    return null;
  }

  function isLink(node) {
    return Boolean(node && typeof node.closest === "function" && node.closest("a[href]"));
  }

  function stopSampling() {
    if (sampler) clearInterval(sampler);
    sampler = null;
  }

  /** While a send is pending, check every 100 ms whether the composer cleared. */
  function startSampling() {
    if (sampler || !watcher.status().pending) return;
    sampler = setInterval(() => {
      if (!alive) return stopSampling();
      const now = Date.now();
      feed(watcher.composer({ presence: presenceNow(), now }));
      feed(watcher.tick(now));
      if (!watcher.status().pending) stopSampling();
    }, 100);
  }

  function noteSend() {
    feed(watcher.send({ url: location.href, presence: presenceNow(), now: Date.now() }));
    startSampling();
  }

  function noteInterruption(kind) {
    feed(watcher.interrupt(kind, Date.now()));
  }

  // Capture-phase listeners on window run before the provider's own handlers,
  // so the composer still holds the prompt when a send is noticed. Only
  // trusted (real user) events count; the page cannot fake them.
  window.addEventListener(
    "keydown",
    (event) => {
      if (!alive || !event.isTrusted || !watcher.status().armed) return;
      if (event.isComposing || event.keyCode === 229) return;
      const { composer } = locate();
      const inComposer = Boolean(composer && event.target && composer.contains(event.target));
      if (event.key === "Enter" && !event.shiftKey && inComposer) return noteSend();
      if (MODIFIER_KEYS.has(event.key)) return;
      if (!inComposer || event.metaKey || event.ctrlKey || event.altKey) noteInterruption("key");
    },
    true
  );
  window.addEventListener(
    "click",
    (event) => {
      if (!alive || !event.isTrusted || !watcher.status().armed) return;
      if (sendButtonFor(event.target)) return noteSend();
      if (isLink(event.target)) noteInterruption("link");
      else if (!inComposerArea(event.target)) noteInterruption("click");
    },
    true
  );
  window.addEventListener(
    "submit",
    (event) => {
      if (!alive || !event.isTrusted || !watcher.status().armed) return;
      const { composer } = locate();
      const form = event.target;
      if (composer && form && typeof form.contains === "function" && form.contains(composer)) noteSend();
    },
    true
  );

  // -- Messaging --------------------------------------------------------------

  function shutdown() {
    alive = false;
    stopSampling();
    if (urlPoll) clearInterval(urlPoll);
    urlPoll = null;
  }

  /** Fire-and-forget notice (URL changes, startup). */
  function notify(message) {
    if (!alive) return;
    try {
      chrome.runtime.sendMessage(message).catch(() => {});
    } catch (_error) {
      // The extension was reloaded or removed; stop watching.
      shutdown();
    }
  }

  /** A send/link decision: retried until the service worker acknowledges it. */
  async function deliver(message) {
    for (let attempt = 0; attempt < 4 && alive; attempt += 1) {
      const status = watcher.status();
      if (status.watchId !== message.watchId || status.launchId !== message.launchId) return null;
      if (attempt && message.type === "cp:conversation-linkable" &&
          Urls.canonicalConversationUrl(location.href, adapter.id)?.url !== message.url) return null;
      try {
        const reply = await chrome.runtime.sendMessage(message);
        // During SPA navigation the browser may briefly report the old sender URL.
        const transient = message.type === "cp:conversation-linkable" &&
          reply?.accepted === false && reply.reason === "url-mismatch";
        if (reply?.ok && !transient) return reply;
      } catch (_error) {
        if (!chrome.runtime || !chrome.runtime.id) {
          shutdown();
          return null;
        }
      }
      if (attempt < 3) await sleep(300 * (attempt + 1));
    }
    return null;
  }

  // Decisions are delivered strictly in order: the service worker links a
  // conversation only after it has accepted the send that preceded it.
  let deliveries = Promise.resolve();
  function feed(events) {
    for (const item of events || []) {
      const base = { launchId: item.launchId, watchId: item.watchId, url: item.url };
      let message = null;
      if (item.type === "sent") message = { type: "cp:send-observed", ...base };
      else if (item.type === "linkable") message = { type: "cp:conversation-linkable", ...base, temporary: isTemporaryHere() };
      else if (item.type === "unconfirmed") message = { type: "cp:conversation-unconfirmed", ...base, reason: item.reason };
      if (message) deliveries = deliveries.then(() => deliver(message)).catch(() => null);
    }
  }

  function watch(message) {
    const launchId = String(message.launchId || "");
    const watchId = String(message.watchId || "");
    const prompt = String(message.prompt || "");
    if (!launchId || !watchId || !prompt.trim()) return { ok: false, error: "Nothing to watch." };
    fingerprint = Dom.promptFingerprint(prompt);
    watcher.arm({ launchId, watchId, url: location.href });
    return { ok: true, watch: watcher.status() };
  }

  function unwatch(message) {
    if (watcher.status().launchId === message.launchId) {
      watcher.disarm();
      fingerprint = null;
      stopSampling();
    }
    return { ok: true };
  }

  const handlers = {
    "cp:probe": () => probe(),
    "cp:watch": (message) => watch(message),
    "cp:unwatch": (message) => unwatch(message),
    "cp:pdf-begin": (message) => beginTransfer(message),
    "cp:pdf-chunk": (message) => addChunk(message),
    "cp:attach": (message) => attach(message),
    "cp:insert": (message) => insert(message),
  };

  chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
    // Only the Coursepath service worker (not a page or another tab) may drive this.
    if (!sender || sender.id !== chrome.runtime.id || sender.tab) return false;
    const handler = message && handlers[message.type];
    if (!handler) return false;
    // A duplicate attach/insert for the same launch (a restarted service
    // worker, say) joins the running one instead of acting twice.
    const key = message.type === "cp:attach" || message.type === "cp:insert" ? `${message.type}:${message.launchId}` : null;
    let run = key ? busy.get(key) : null;
    if (!run) {
      run = Promise.resolve()
        .then(() => handler(message))
        .catch((error) => ({ ok: false, error: String((error && error.message) || error) }));
      if (key) {
        busy.set(key, run);
        run.finally(() => busy.get(key) === run && busy.delete(key));
      }
    }
    run.then((result) => sendResponse(result));
    return true;
  });

  // -- URL changes ----------------------------------------------------------

  // Provider apps change the URL with history.pushState when a new chat gets
  // its id. The Navigation API reports that at once (and back/forward as
  // "traverse"); a cheap location.href poll is the fallback.
  function checkUrl(traverse = false) {
    if (!alive) return;
    const url = location.href;
    if (url === lastUrl) return;
    lastUrl = url;
    notify({ type: "cp:url-changed", url });
    feed(watcher.url({ url, presence: presenceNow(), now: Date.now(), traverse }));
    startSampling();
  }

  const navigationApi = globalThis.navigation;
  if (navigationApi && typeof navigationApi.addEventListener === "function") {
    navigationApi.addEventListener("currententrychange", (event) =>
      checkUrl(Boolean(event && event.navigationType === "traverse"))
    );
  } else {
    window.addEventListener("popstate", (event) => checkUrl(event.isTrusted), true);
  }
  urlPoll = setInterval(() => checkUrl(false), 500);
  notify({ type: "cp:content-ready", url: location.href });
})();
