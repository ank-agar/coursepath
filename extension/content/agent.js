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

  function locate() {
    const composer = Dom.firstVisible(document, selectors.composer);
    const usable = composer && Dom.isEditableComposer(composer) ? composer : null;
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
  function refusal(launchId) {
    if (Urls.canonicalConversationUrl(location.href)) {
      return `This ${adapter.label} tab shows a saved conversation. Coursepath only prepares new chats: press Retry launch to open a fresh one.`;
    }
    const status = watcher.status();
    if (status.launchId === launchId && (status.sent || status.done)) {
      return "This launch's message was already sent from this tab. Press Retry launch to open a fresh chat.";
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
    const refused = refusal(message.launchId);
    if (refused) return { ok: false, error: refused };
    const context = locate();
    if (!context.composer) return { ok: false, error: `Could not find the ${adapter.label} message box.` };
    const scope = context.container || document;
    const state = () => Dom.attachmentState(scope, selectors.attachment, name, context.composer);
    const baseline = state();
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
      if (state().exact > 0) return { ok: true, alreadyAttached: true, method: "existing", verified: "confirmed" };
      const fresh = locate();
      const strategy = Dom.attachStrategies[method];
      const attempt = { ...fresh, container: fresh.container || scope, executed: false };
      try {
        if (strategy) strategy(attempt, file);
      } catch (_error) {
        // Only an attempt that handed the file over (attempt.executed) counts.
      }
      if (!attempt.executed) continue; // Nothing reached the page, so the next method cannot duplicate it.
      handedOver.set(message.launchId, { name, method, verified: null });
      const verified = await Dom.waitFor(() => {
        const now = state();
        if (now.exact > 0) return "confirmed";
        if (now.prefix > baseline.prefix || now.total > baseline.total) return "likely";
        return null;
      }, adapter.attachWaitMs || 7000);
      if (verified) {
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
    const refused = refusal(message.launchId);
    if (refused) return { ok: false, error: refused };
    const fingerprint = Dom.promptFingerprint(text);
    let { composer } = locate();
    if (!composer) return { ok: false, error: `Could not find the ${adapter.label} message box.` };
    const presence = () => Dom.promptPresence(Dom.composerText(composer), fingerprint);

    const initial = presence();
    if (initial === "full") return { ok: true, alreadyInserted: true, method: "existing" };
    if (initial === "other") {
      // ChatGPT can mirror an unsent draft into another new-chat tab. It is
      // safe to replace only an exact prompt from another Coursepath launch;
      // any user-written draft is still left untouched.
      if (Dom.matchesKnownPrompt(Dom.composerText(composer), message.replaceablePrompts)) {
        Dom.clearComposer(composer);
      } else {
        return {
          ok: false,
          error: "The message box already has other text. Clear it and press Insert text only, or use Copy prompt.",
        };
      }
    }
    if (initial === "partial" || initial === "duplicate") Dom.clearComposer(composer);

    const tried = [];
    for (const method of adapter.insertOrder) {
      composer = locate().composer || composer;
      const current = presence();
      if (current === "full") return { ok: true, method: tried[tried.length - 1] || "existing" };
      // Anything in the box now came from an earlier attempt in this call.
      if (current !== "empty") Dom.clearComposer(composer);
      const strategy = Dom.insertStrategies[method];
      let performed = false;
      try {
        performed = Boolean(strategy && strategy(composer, text));
      } catch (_error) {
        performed = false;
      }
      if (!performed) continue;
      tried.push(method);
      const settled = await Dom.waitFor(() => (presence() === "full" ? "full" : null), 2500);
      if (settled) {
        // Give the editor a moment to finish any async handling, then confirm
        // the prompt is still there exactly once.
        await new Promise((resolve) => setTimeout(resolve, 300));
        if (presence() === "full") return { ok: true, method };
      }
    }
    const final = presence();
    if (final !== "empty" && final !== "full") Dom.clearComposer(composer);
    return {
      ok: false,
      error: tried.length
        ? `Tried ${tried.join(", ")} but could not confirm the prompt in the message box. Use Copy prompt and paste it.`
        : "Could not insert the prompt. Use Copy prompt and paste it.",
    };
  }

  // -- Send detection -----------------------------------------------------------

  const MODIFIER_KEYS = new Set(["Shift", "Control", "Alt", "AltGraph", "Meta", "CapsLock", "Fn"]);

  /** How the composer relates to the watched prompt; never the text itself. */
  function presenceNow() {
    const { composer } = locate();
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
        if (button) return button;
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
      const button = sendButtonFor(event.target);
      if (button && inComposerArea(button)) return noteSend();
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
      try {
        const reply = await chrome.runtime.sendMessage(message);
        if (reply && reply.ok) return reply;
      } catch (_error) {
        if (!chrome.runtime || !chrome.runtime.id) {
          shutdown();
          return null;
        }
      }
      await sleep(300 * (attempt + 1));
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
  }
  window.addEventListener("popstate", () => checkUrl(true), true);
  urlPoll = setInterval(() => checkUrl(false), 500);
  notify({ type: "cp:content-ready", url: location.href });
})();
