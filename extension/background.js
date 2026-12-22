/*
 * Coursepath bridge service worker.
 *
 * The only network client in the extension. It talks to the local Coursepath
 * server at http://127.0.0.1:8765, keeps the bearer token in the extension
 * origin's IndexedDB (token-store.js; content scripts cannot reach it), keeps
 * per-launch claim tokens in memory-only chrome.storage.session, and drives
 * the provider content scripts. It never sends a chat message: attaching the
 * PDF can make the provider upload it before Send, but only the user sends.
 * A launch's conversation is linked only when the content script confirms
 * the user's own send from the prepared chat (see content/send-watch.js).
 */
"use strict";

importScripts("lib/urls.js", "lib/protocol.js", "lib/bytes.js", "lib/api.js", "lib/token-store.js");

const Urls = globalThis.CoursepathUrls;
const Protocol = globalThis.CoursepathProtocol;
const Bytes = globalThis.CoursepathBytes;
const { createClient, BridgeClientError } = globalThis.CoursepathApi;
const { createTokenStore } = globalThis.CoursepathTokenStore;

const SETTINGS_KEY = "settings";
const LAUNCHES_KEY = "launches";
const RESERVATIONS_KEY = "launchReservations";
const CANDIDATE_TABS_KEY = "candidateTabs";
const OWN_TABS_KEY = "ownTabIds";
const STATUS_KEY = "lastStatus";
const POLL_ALARM = "coursepath-poll";
const AUTO_START_WINDOW_SECONDS = 180;
const STATUS_MIN_INTERVAL_MS = 2500;
// The Coursepath app creates a launch and then opens the provider's new-chat
// page itself. A provider tab created within this window is a candidate to
// receive that launch instead of the extension opening a second tab.
const CANDIDATE_TAB_WINDOW_MS = 90 * 1000;
// A candidate tab may predate the launch by at most this much (clock and
// rounding slack); older tabs were not opened for it.
const TAB_BEFORE_LAUNCH_SLACK_MS = 5000;
// How long an app launch waits for its app-opened tab before the extension
// opens its own (polling recovery).
const APP_TAB_GRACE_SECONDS = 10;
// A reservation that never reached the claim (worker suspended mid-flow) can
// be retried after this long.
const RESERVATION_STALE_MS = 60 * 1000;
const ADOPTION_CHECK_DELAY_MS = 250;
// A conversation URL in a launch's tab that the content script has not
// confirmed as the user's send within this long is offered as "Save this chat?".
const CONFIRM_GRACE_MS = 3000;
// A confirmed send links its new conversation only if the URL arrives within
// this long of the send (send-watch.js allows 30 s; the rest is message slack).
const LINK_AFTER_SEND_MS = 40 * 1000;
// Repeated clicks on a create/save action within this long return the first result.
const ACTION_REPEAT_MS = 3000;
const DEFAULT_SETTINGS = Object.freeze({ provider: "chatgpt", autoStartAppLaunches: true });
const CONTENT_FILES = Object.freeze({
  chatgpt: ["lib/urls.js", "lib/bytes.js", "content/dom.js", "content/send-watch.js", "content/chatgpt.js", "content/agent.js"],
  claude: ["lib/urls.js", "lib/bytes.js", "content/dom.js", "content/send-watch.js", "content/claude.js", "content/agent.js"],
});
const ACTIVE_PHASES = new Set(["claimed", "opening", "preparing", "ready", "needs-attention"]);

const extensionOrigin = chrome.runtime.getURL("").replace(/\/$/, "");

// Claim tokens and prompts live in chrome.storage.session; keep it away from
// content scripts explicitly (this is also Chrome's default).
if (chrome.storage.session && typeof chrome.storage.session.setAccessLevel === "function") {
  Promise.resolve(chrome.storage.session.setAccessLevel({ accessLevel: "TRUSTED_CONTEXTS" })).catch(() => {});
}

const tokenStore = createTokenStore({ indexedDB: globalThis.indexedDB, legacyArea: chrome.storage.local });
// Older versions kept the token in chrome.storage.local, which content scripts can read.
const tokenReady = tokenStore.migrateLegacy().catch(() => {});

/** The stored pairing ({ token, pairedAt }) or null. */
async function pairing() {
  await tokenReady;
  try {
    return await tokenStore.read();
  } catch (_error) {
    return null;
  }
}

const client = createClient({
  fetchImpl: (...args) => fetch(...args),
  extensionOrigin,
  getToken: async () => {
    const record = await pairing();
    return record ? record.token : null;
  },
});

// ---------------------------------------------------------------------------
// Small utilities
// ---------------------------------------------------------------------------

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const nowIso = () => new Date().toISOString();

class UserFacingError extends Error {
  constructor(message, code = "error") {
    super(message);
    this.code = code;
  }
}

function makeQueue() {
  let queue = Promise.resolve();
  return (task) => {
    const run = queue.then(task, task);
    queue = run.catch(() => {});
    return run;
  };
}

/** Serialize read-modify-write updates of session state within this worker. */
const serialized = makeQueue();
/** Separate queue for the own-tab list so tab creation never waits on `serialized`. */
const serializedOwnTabs = makeQueue();

async function readSession(key, fallback) {
  const value = (await chrome.storage.session.get(key))[key];
  return value === undefined || value === null ? fallback : value;
}

async function getSettings() {
  const stored = (await chrome.storage.local.get(SETTINGS_KEY))[SETTINGS_KEY] || {};
  return {
    provider: Urls.isProvider(stored.provider) ? stored.provider : DEFAULT_SETTINGS.provider,
    autoStartAppLaunches: stored.autoStartAppLaunches !== false,
  };
}

async function readLaunches() {
  return (await chrome.storage.session.get(LAUNCHES_KEY))[LAUNCHES_KEY] || {};
}

/**
 * Apply `changes` (an object, or a function of the current launch) inside the
 * serialized queue. A function may return null to leave the launch untouched;
 * that is how duplicate or stale events are dropped without a write.
 */
function updateLaunch(launchId, changes) {
  return serialized(async () => {
    const launches = await readLaunches();
    const current = launches[launchId];
    if (!current) return null;
    const next = typeof changes === "function" ? changes({ ...current }) : { ...current, ...changes };
    if (!next) return current;
    next.updatedAt = nowIso();
    launches[launchId] = next;
    await chrome.storage.session.set({ [LAUNCHES_KEY]: launches });
    broadcast({ type: "cp:launch-updated", launch: publicLaunch(next) });
    return next;
  });
}

function putLaunch(launch) {
  return serialized(async () => {
    const launches = await readLaunches();
    launches[launch.id] = { ...launch, updatedAt: nowIso() };
    // Keep the session list short: drop finished launches older than a day.
    const cutoff = Date.now() - 24 * 3600 * 1000;
    for (const [id, item] of Object.entries(launches)) {
      if (!ACTIVE_PHASES.has(item.phase) && Date.parse(item.updatedAt || 0) < cutoff) delete launches[id];
    }
    await chrome.storage.session.set({ [LAUNCHES_KEY]: launches });
    broadcast({ type: "cp:launch-updated", launch: publicLaunch(launches[launch.id]) });
  });
}

function removeLaunch(launchId) {
  return serialized(async () => {
    const launches = await readLaunches();
    delete launches[launchId];
    await chrome.storage.session.set({ [LAUNCHES_KEY]: launches });
    broadcast({ type: "cp:launch-removed", launchId });
  });
}

/** What UI pages may see about a launch: never the claim token, prompt text, or tab-tracking internals. */
function publicLaunch(launch) {
  if (!launch) return null;
  const { claim: _claim, prompt: _prompt, watchId: _watchId, pendingConversation: _pending, ...rest } = launch;
  return { ...rest, hasPrompt: Boolean(launch.prompt) };
}

function broadcast(message) {
  chrome.runtime.sendMessage(message).catch(() => {});
}

function notifyStartFailure(error) {
  broadcast({ type: "cp:notice", level: "error", message: `Could not start the chat: ${friendlyError(error)}` });
}

function friendlyError(error) {
  if (error instanceof BridgeClientError || error instanceof UserFacingError) return error.message;
  const text = String((error && error.message) || error || "Something went wrong");
  if (/Receiving end does not exist|message port closed|No tab with id/i.test(text)) {
    return "The chat tab stopped responding. Reload it, then press Retry launch.";
  }
  return text;
}

// ---------------------------------------------------------------------------
// Connection status and polling
// ---------------------------------------------------------------------------

let lastStatusAt = 0;

async function refreshStatus({ force = false } = {}) {
  const stored = (await chrome.storage.session.get(STATUS_KEY))[STATUS_KEY];
  if (!force && stored && Date.now() - lastStatusAt < STATUS_MIN_INTERVAL_MS) return stored;
  lastStatusAt = Date.now();
  const record = await pairing();
  let status;
  if (!record) {
    status = { ok: false, code: "unpaired", message: "Not paired with Coursepath yet.", pending: [] };
  } else {
    try {
      const body = await client.status();
      const pending = (body.pending_launches || []).map(Protocol.validatePublicLaunch).filter(Boolean);
      status = { ok: true, code: "ok", message: "Connected", runtimeVersion: body.runtime_version, pending };
    } catch (error) {
      status = {
        ok: false,
        code: error.code || "error",
        message: friendlyError(error),
        pending: [],
      };
    }
  }
  status.checkedAt = nowIso();
  await chrome.storage.session.set({ [STATUS_KEY]: status });
  await surfaceUnconfirmedConversations();
  if (status.ok) {
    await autoStartAppLaunches(status.pending);
    await retryPendingReports();
  }
  return status;
}

/**
 * Start fresh app-created launches. Each launch first tries to take over the
 * provider tab the Coursepath app just opened for it; only after a short grace
 * period without such a tab does the extension open its own.
 */
async function autoStartAppLaunches(pending) {
  const settings = await getSettings();
  if (!settings.autoStartAppLaunches) return;
  const fresh = pending
    .filter((launch) => Protocol.isFreshAppLaunch(launch, AUTO_START_WINDOW_SECONDS))
    // Oldest launch first (smallest expiresIn) so it pairs with the oldest candidate tab.
    .sort((left, right) => left.expiresIn - right.expiresIn);
  for (const launch of fresh) {
    const ageSeconds = Protocol.LAUNCH_TTL_SECONDS - launch.expiresIn;
    const reservation = await reserveLaunch(launch.id, {
      info: launch,
      allowNewTab: ageSeconds >= APP_TAB_GRACE_SECONDS,
    });
    if (reservation.ok) {
      startLaunch(launch.id, { reservation }).catch(notifyStartFailure);
    } else if (reservation.wait) {
      scheduleStatusCheck((APP_TAB_GRACE_SECONDS - ageSeconds) * 1000 + 500);
    }
  }
}

/**
 * Prompt, coalesced status checks: after a provider tab appears, and at the
 * end of an app launch's grace period. The 30-second alarm stays as recovery
 * when the worker is suspended before a timer fires.
 */
let statusCheckTimer = null;
let statusCheckDueAt = 0;
function scheduleStatusCheck(delayMs = ADOPTION_CHECK_DELAY_MS) {
  const dueAt = Date.now() + Math.max(0, delayMs);
  if (statusCheckTimer && statusCheckDueAt <= dueAt) return;
  if (statusCheckTimer) clearTimeout(statusCheckTimer);
  statusCheckDueAt = dueAt;
  statusCheckTimer = setTimeout(() => {
    statusCheckTimer = null;
    statusCheckDueAt = 0;
    refreshStatus({ force: true }).catch(() => {});
  }, Math.max(0, delayMs));
}

function ensureAlarm() {
  chrome.alarms.get(POLL_ALARM, (existing) => {
    if (!existing) chrome.alarms.create(POLL_ALARM, { periodInMinutes: 0.5 });
  });
}

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === POLL_ALARM) refreshStatus({ force: true }).catch(() => {});
});

// ---------------------------------------------------------------------------
// Keep the optional panel, but the toolbar action opens a compact popup.
// ---------------------------------------------------------------------------

async function configureSurface() {
  try {
    if (chrome.sidePanel && typeof chrome.sidePanel.setPanelBehavior === "function") {
      await chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: false });
    }
  } catch (_error) {
    // The popup also works in browsers without the panel API.
  }
  await chrome.action.setPopup({ popup: "ui/popup.html" });
}

chrome.runtime.onInstalled.addListener((details) => {
  configureSurface().catch(() => {});
  ensureAlarm();
  if (details.reason === "install") chrome.runtime.openOptionsPage().catch(() => {});
});
chrome.runtime.onStartup.addListener(() => {
  configureSurface().catch(() => {});
  ensureAlarm();
});
configureSurface().catch(() => {});
ensureAlarm();

// ---------------------------------------------------------------------------
// Tabs and content-script messaging
// ---------------------------------------------------------------------------

async function sendToTab(tabId, message, timeoutMs = 20000) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new UserFacingError("The chat tab did not answer in time.", "timeout")), timeoutMs);
  });
  try {
    return await Promise.race([chrome.tabs.sendMessage(tabId, message, { frameId: 0 }), timeout]);
  } finally {
    clearTimeout(timer);
  }
}

async function getTab(tabId) {
  try {
    return await chrome.tabs.get(tabId);
  } catch (_error) {
    return null;
  }
}

async function injectContentScripts(tabId, provider) {
  if (!chrome.scripting) return;
  try {
    await chrome.scripting.executeScript({ target: { tabId, frameIds: [0] }, files: CONTENT_FILES[provider] });
  } catch (_error) {
    // The page may not be ready yet; the next probe will try again.
  }
}

/**
 * Wait until the provider page is usable. Returns the content script's probe
 * result, or a synthetic result describing why the page is not usable.
 */
async function waitForProviderPage(tabId, provider, timeoutMs = 30000) {
  const deadline = Date.now() + timeoutMs;
  let injected = false;
  let lastProbe = null;
  while (Date.now() < deadline) {
    const tab = await getTab(tabId);
    if (!tab) return { closed: true };
    const url = tab.url || tab.pendingUrl || "";
    if (Urls.isSignInUrl(url)) return { signedOut: true, url };
    if (url && tab.status === "complete" && Urls.providerForUrl(url) !== provider && !url.startsWith("about:")) {
      return { wrongPage: true, url };
    }
    if (tab.status === "complete") {
      try {
        lastProbe = await sendToTab(tabId, { type: "cp:probe" }, 3000);
        if (lastProbe && (lastProbe.composerFound || lastProbe.signedOut)) return lastProbe;
      } catch (_error) {
        if (!injected) {
          injected = true;
          await injectContentScripts(tabId, provider);
        }
      }
    }
    await sleep(600);
  }
  return lastProbe || { timeout: true };
}

/**
 * Bind a launch to a (new or reloaded) tab and start its tracking over: a new
 * watchId, nothing sent, no conversation seen, and attach/insert pending. The
 * previous tab, if any, stops watching for this launch.
 */
async function resetTracking(launchId, tabId, previousTabId = null) {
  const launch = await updateLaunch(launchId, (current) => ({
    ...current,
    tabId,
    watchId: crypto.randomUUID(),
    adoptedTab: false,
    sentAt: null,
    sawNewChat: false,
    lastUrl: null,
    temporary: false,
    savePrompt: null,
    pendingConversation: null,
    attach: current.hasPdf ? { state: "pending" } : current.attach,
    insert: { state: "pending" },
    warnings: [],
    error: "",
    phase: "opening",
  }));
  if (Number.isInteger(previousTabId) && previousTabId !== tabId) {
    sendToTab(previousTabId, { type: "cp:unwatch", launchId }, 2000).catch(() => {});
  }
  return launch;
}

/**
 * The tab a launch may be prepared in. Preparing never touches a saved
 * conversation or a chat this launch was already sent from: in those cases
 * (and when the tab is closed or on another site) a fresh provider new-chat
 * tab is opened and tracking restarts there, so its eventual send is
 * captured. A provider page that holds no conversation (a list page, say) is
 * loaded with the new-chat page in place.
 */
async function ensureFreshLaunchTab(launchId) {
  const launch = await requireLaunch(launchId);
  if (launch.url || launch.capturedUrl) throw new UserFacingError("This launch is already linked to a chat.", "linked");
  const newChatUrl = Urls.PROVIDERS[launch.provider].newChatUrl;
  const tab = Number.isInteger(launch.tabId) ? await getTab(launch.tabId) : null;
  const url = tabUrl(tab);
  if (tab && !launch.sentAt && !Urls.canonicalConversationUrl(url) && !(await tabAlreadySent(tab, launch))) {
    if (Urls.isSignInUrl(url)) return tab;
    if (Urls.providerForUrl(url) === launch.provider) {
      if (Urls.isNewChatUrl(url, launch.provider)) return tab;
      await chrome.tabs.update(tab.id, { url: newChatUrl });
      await resetTracking(launchId, tab.id);
      return (await getTab(tab.id)) || tab;
    }
  }
  const created = await createOwnTab({ url: newChatUrl, active: true });
  await resetTracking(launchId, created.id, tab ? tab.id : null);
  return created;
}

/**
 * Did the tab's content script see this launch's prompt sent, even if that
 * notice never reached this worker? Such a tab is never prepared again.
 */
async function tabAlreadySent(tab, launch) {
  if (!tab || tab.status !== "complete") return false;
  try {
    const probe = await sendToTab(tab.id, { type: "cp:probe" }, 1500);
    const watch = probe && probe.watch;
    return Boolean(watch && watch.launchId === launch.id && watch.watchId === launch.watchId && (watch.sent || watch.done));
  } catch (_error) {
    return false;
  }
}

// ---------------------------------------------------------------------------
// App-opened tab handoff
//
// The Coursepath app creates a launch and opens the provider's new-chat page
// in the default browser. Newly created tabs are remembered (in
// chrome.storage.session, so this survives service-worker suspension) and a
// fresh, unclaimed app launch for the same provider takes over that tab
// instead of opening a second one. Tabs the extension opens itself, tabs
// already bound to a launch, saved-conversation tabs, and tabs on the other
// provider are never taken over.
// ---------------------------------------------------------------------------

const creatingTabs = new Set();

/** Open a tab for the extension's own use; it is never treated as app-opened. */
function createOwnTab(options) {
  const run = (async () => {
    const tab = await chrome.tabs.create(options);
    await serializedOwnTabs(async () => {
      const own = await readSession(OWN_TABS_KEY, []);
      if (!own.includes(tab.id)) own.push(tab.id);
      await chrome.storage.session.set({ [OWN_TABS_KEY]: own.slice(-100) });
    });
    return tab;
  })();
  creatingTabs.add(run);
  run.finally(() => creatingTabs.delete(run)).catch(() => {});
  return run;
}

function tabUrl(tab) {
  return (tab && (tab.url || tab.pendingUrl)) || "";
}

/** A tab on the provider's blank new-chat page (or its sign-in page), never a saved chat. */
function isAdoptableTab(tab, provider) {
  const url = tabUrl(tab);
  if (!tab || !url || Urls.providerForUrl(url) !== provider) return false;
  if (Urls.canonicalConversationUrl(url) || Urls.isTemporaryChatUrl(url)) return false;
  return Urls.isNewChatUrl(url, provider) || Urls.isSignInUrl(url);
}

function pruneCandidates(candidates, now) {
  for (const [id, item] of Object.entries(candidates)) {
    if (!item || now - item.at > CANDIDATE_TAB_WINDOW_MS) delete candidates[id];
  }
  return candidates;
}

async function noteCreatedTab(tab) {
  if (!tab || !Number.isInteger(tab.id)) return;
  const now = Date.now();
  await serialized(async () => {
    const candidates = pruneCandidates(await readSession(CANDIDATE_TABS_KEY, {}), now);
    candidates[tab.id] = { at: now, tainted: Boolean(Urls.canonicalConversationUrl(tabUrl(tab))) };
    await chrome.storage.session.set({ [CANDIDATE_TABS_KEY]: candidates });
  });
  if (Urls.isProvider(Urls.providerForUrl(tabUrl(tab)))) scheduleStatusCheck();
}

/**
 * Track a candidate tab's navigation. A tab that has shown a saved
 * conversation is permanently excluded; one that reaches a provider page
 * triggers a prompt check for a matching launch.
 */
async function noteCandidateUrl(tabId, url) {
  if (!url) return;
  const candidate = (await readSession(CANDIDATE_TABS_KEY, {}))[tabId];
  if (!candidate || candidate.tainted || Date.now() - candidate.at > CANDIDATE_TAB_WINDOW_MS) return;
  if (Urls.canonicalConversationUrl(url)) {
    await serialized(async () => {
      const candidates = await readSession(CANDIDATE_TABS_KEY, {});
      if (candidates[tabId]) {
        candidates[tabId] = { ...candidates[tabId], tainted: true };
        await chrome.storage.session.set({ [CANDIDATE_TABS_KEY]: candidates });
      }
    });
    return;
  }
  const provider = Urls.providerForUrl(url);
  if (provider && isAdoptableTab({ url }, provider)) scheduleStatusCheck();
}

async function forgetCandidate(tabId) {
  await serialized(async () => {
    const candidates = await readSession(CANDIDATE_TABS_KEY, {});
    if (!(tabId in candidates)) return;
    delete candidates[tabId];
    await chrome.storage.session.set({ [CANDIDATE_TABS_KEY]: candidates });
  });
}

function reservationHoldsTab(reservation, now) {
  return Boolean(
    reservation &&
      Number.isInteger(reservation.tabId) &&
      (reservation.state === "claimed" || (reservation.state === "reserving" && now - reservation.at < RESERVATION_STALE_MS))
  );
}

/** The oldest fresh, unbound candidate tab that could have been opened for `info`. Call inside `serialized`. */
async function pickAdoptableTab(info, launches, reservations, now) {
  // A tab the extension is creating right now must be recognized as its own.
  await Promise.allSettled([...creatingTabs]);
  const candidates = pruneCandidates(await readSession(CANDIDATE_TABS_KEY, {}), now);
  const own = new Set(await readSession(OWN_TABS_KEY, []));
  const taken = new Set();
  for (const launch of Object.values(launches)) if (Number.isInteger(launch.tabId)) taken.add(launch.tabId);
  for (const item of Object.values(reservations)) if (reservationHoldsTab(item, now)) taken.add(item.tabId);
  const launchCreatedAt = now - (Protocol.LAUNCH_TTL_SECONDS - info.expiresIn) * 1000;
  const options = Object.entries(candidates)
    .map(([id, item]) => ({ id: Number(id), ...item }))
    .filter((item) => !item.tainted && !own.has(item.id) && !taken.has(item.id))
    .filter((item) => item.at >= launchCreatedAt - TAB_BEFORE_LAUNCH_SLACK_MS)
    .sort((left, right) => left.at - right.at);
  for (const item of options) {
    if (isAdoptableTab(await getTab(item.id), info.provider)) return item.id;
  }
  return null;
}

/**
 * Reserve a launch before claiming it so duplicate tab events, polls, panel
 * clicks, and a restarted worker never claim or prepare it twice. For an
 * app-created launch it also reserves the app-opened tab, if there is one.
 *
 * Returns { ok: true, tabId } on success; { ok: false, wait: true } when the
 * launch should keep waiting for its app-opened tab; or { ok: false } when it
 * is already owned elsewhere.
 */
function reserveLaunch(launchId, { info = null, allowNewTab = true, manual = false } = {}) {
  return serialized(async () => {
    const now = Date.now();
    const launches = await readLaunches();
    if (launches[launchId]) return { ok: false };
    const reservations = await readSession(RESERVATIONS_KEY, {});
    const existing = reservations[launchId];
    if (existing) {
      if (existing.state === "claimed") return { ok: false };
      if (existing.state === "failed" && !manual) return { ok: false };
      if (existing.state === "reserving" && now - existing.at < RESERVATION_STALE_MS) return { ok: false };
    }
    let tabId = null;
    if (info && info.createdBy === "app" && Urls.isProvider(info.provider)) {
      tabId = await pickAdoptableTab(info, launches, reservations, now);
    }
    if (tabId === null && !allowNewTab) return { ok: false, wait: true };
    reservations[launchId] = { at: now, state: "reserving", tabId };
    for (const [id, item] of Object.entries(reservations)) {
      if (now - item.at > 24 * 3600 * 1000) delete reservations[id];
    }
    await chrome.storage.session.set({ [RESERVATIONS_KEY]: reservations });
    return { ok: true, tabId };
  });
}

function setReservationState(launchId, state) {
  return serialized(async () => {
    const reservations = await readSession(RESERVATIONS_KEY, {});
    if (!reservations[launchId]) return;
    reservations[launchId] = { ...reservations[launchId], state };
    await chrome.storage.session.set({ [RESERVATIONS_KEY]: reservations });
  });
}

/** Use the reserved app-opened tab if it is still a blank chat for this provider, else open one. */
async function openLaunchTab(reservedTabId, provider, openUrl) {
  if (Number.isInteger(reservedTabId)) {
    const tab = await getTab(reservedTabId);
    if (isAdoptableTab(tab, provider)) {
      await forgetCandidate(reservedTabId);
      return { tab, adopted: true };
    }
  }
  return { tab: await createOwnTab({ url: openUrl, active: true }), adopted: false };
}

// ---------------------------------------------------------------------------
// Launch flow
// ---------------------------------------------------------------------------

const inflight = new Map();

/**
 * Single-flight by key. Keys are "<launchId>:<action>", so a duplicate request
 * for the same action joins the running one, while different actions on one
 * launch (Insert text only and Retry attachment, say) run independently. The
 * shared pieces underneath (":tab", ":step:attach", ":step:insert",
 * ":report") are keyed the same way, so concurrent actions never open two
 * tabs or attach/insert twice.
 */
function once(key, task) {
  if (inflight.has(key)) return inflight.get(key);
  const run = Promise.resolve()
    .then(task)
    .finally(() => inflight.delete(key));
  inflight.set(key, run);
  return run;
}

const recentResults = new Map();

/**
 * once(), and a successful result is also returned to repeats for a short
 * while afterwards, so a double click on Start fresh or Save never creates
 * two launches or two saves. Failures are not remembered.
 */
function onceRecent(key, task, holdMs = ACTION_REPEAT_MS) {
  const recent = recentResults.get(key);
  if (recent && Date.now() - recent.at < holdMs) return Promise.resolve(recent.value);
  return once(`recent:${key}`, async () => {
    const value = await task();
    recentResults.set(key, { at: Date.now(), value });
    setTimeout(() => {
      const entry = recentResults.get(key);
      if (entry && Date.now() - entry.at >= holdMs) recentResults.delete(key);
    }, holdMs + 50);
    return value;
  });
}

/**
 * Claim a launch, load its data, open (or take over the app-opened) fresh
 * provider chat, and prepare it.
 *
 * `reservation` comes from reserveLaunch() when the caller already reserved
 * the launch; otherwise it is reserved here. `info` is the public pending
 * launch, used to find an app-opened tab for manual starts.
 */
function startLaunch(launchId, { reservation = null, info = null } = {}) {
  return once(`${launchId}:start`, async () => {
    if (!Protocol.isLaunchId(launchId)) throw new UserFacingError("Unknown launch");
    const existing = (await readLaunches())[launchId];
    if (existing) {
      await retryLaunch(launchId);
      return publicLaunch((await readLaunches())[launchId]);
    }
    const reserved = reservation || (await reserveLaunch(launchId, { info, manual: true }));
    if (!reserved.ok) throw new UserFacingError("This launch is already being started.", "conflict");
    let claimed;
    try {
      claimed = await client.claim(launchId);
    } catch (error) {
      await setReservationState(launchId, "failed");
      throw error;
    }
    await setReservationState(launchId, "claimed");
    const base = {
      id: launchId,
      claim: claimed.claim_token,
      provider: claimed.launch.provider,
      title: claimed.launch.title || "",
      phase: "claimed",
      startedAt: nowIso(),
      attach: { state: "pending" },
      insert: { state: "pending" },
      warnings: [],
      error: "",
      url: null,
      conversation: null,
      reported: false,
    };
    await putLaunch(base);
    let data;
    try {
      data = await client.launchData(launchId, claimed.claim_token);
    } catch (error) {
      await failLaunch(launchId, friendlyError(error), { report: true });
      throw error;
    }
    const { tab, adopted } = await openLaunchTab(reserved.tabId, data.provider, data.openUrl);
    const adoptedUrl = adopted ? tabUrl(tab) : "";
    await updateLaunch(launchId, {
      adoptedTab: adopted,
      lastUrl: adopted ? adoptedUrl : null,
      sawNewChat: adopted && Urls.isNewChatUrl(adoptedUrl, data.provider),
      provider: data.provider,
      title: data.title,
      purpose: data.purpose,
      topic: data.topic,
      topicKey: data.topicKey,
      createdBy: data.createdBy,
      prompt: data.prompt,
      charCount: data.charCount,
      hasPdf: data.hasPdf,
      pdfName: data.pdfName,
      pdfPageLabel: data.pdfPageLabel,
      pdfError: data.pdfError,
      attach: data.hasPdf
        ? { state: "pending" }
        : { state: "skipped", message: data.pdfError || "No PDF for this topic." },
      tabId: tab.id,
      watchId: crypto.randomUUID(),
      sentAt: null,
      capturedUrl: null,
      savePrompt: null,
      pendingConversation: null,
      phase: "opening",
    });
    await once(`${launchId}:retry`, () => prepareLaunch(launchId, { attach: true, insert: true }));
    return publicLaunch((await readLaunches())[launchId]);
  });
}

/**
 * Retry launch: re-prepare in a fresh new chat when the old one was used,
 * closed, or replaced (ensureFreshLaunchTab), without re-attaching an
 * unconfirmed PDF in the same chat. A launch whose data never loaded loads it
 * again first.
 */
function retryLaunch(launchId) {
  return once(`${launchId}:retry`, async () => {
    const launch = await requireLaunch(launchId);
    if (!launch.prompt) await reloadLaunchData(launch);
    await prepareLaunch(launchId, { attach: true, insert: true, keepUncertainAttach: true });
  });
}

async function reloadLaunchData(launch) {
  if (!Protocol.isSecret(launch.claim)) throw new UserFacingError("This launch can no longer be prepared. Start a new one.");
  const data = await client.launchData(launch.id, launch.claim);
  await updateLaunch(launch.id, {
    provider: data.provider,
    title: data.title,
    purpose: data.purpose,
    topic: data.topic,
    topicKey: data.topicKey,
    createdBy: data.createdBy,
    prompt: data.prompt,
    charCount: data.charCount,
    hasPdf: data.hasPdf,
    pdfName: data.pdfName,
    pdfPageLabel: data.pdfPageLabel,
    pdfError: data.pdfError,
    attach: data.hasPdf ? { state: "pending" } : { state: "skipped", message: data.pdfError || "No PDF for this topic." },
    error: "",
  });
}

async function failLaunch(launchId, message, { report = false } = {}) {
  const launch = await updateLaunch(launchId, { phase: "failed", error: message });
  if (report && launch && !launch.reported) await reportFailure(launch, message);
}

function reportFailure(launch, message) {
  return once(`${launch.id}:report-failure`, async () => {
    const current = (await readLaunches())[launch.id];
    if (current && (current.reported || current.url || current.capturedUrl)) return;
    try {
      await client.reportResult(launch.id, launch.claim, { ok: false, error: message });
      await updateLaunch(launch.id, { reported: true });
    } catch (_error) {
      // Expired or offline: nothing else to record.
    }
  });
}

/**
 * The phase a launch settles in. "preparing" while this worker still runs one
 * of its steps; a "working" step left by a suspended worker does not count.
 */
function settledPhase(launch) {
  if (launch.url) return "linked";
  const running = (step, name) => Boolean(step && step.state === "working" && inflight.has(`${launch.id}:step:${name}`));
  if (running(launch.attach, "attach") || running(launch.insert, "insert")) return "preparing";
  const ok = (!launch.hasPdf || launch.attach.state === "done") && launch.insert.state === "done";
  return ok ? "ready" : "needs-attention";
}

/** Ask the tab's content script to watch for the user's send of this launch's prompt. */
async function armWatch(launch, tabId) {
  if (!launch || !launch.prompt || !Protocol.isWatchId(launch.watchId)) return false;
  try {
    const reply = await sendToTab(tabId, { type: "cp:watch", launchId: launch.id, watchId: launch.watchId, prompt: launch.prompt }, 5000);
    return Boolean(reply?.ok && (!reply.watch || (reply.watch.armed &&
      reply.watch.watchId === launch.watchId && reply.watch.launchId === launch.id)));
  } catch (_error) {
    return false;
  }
}

/**
 * Attach the PDF and/or insert the prompt into a fresh, unused new chat. Every
 * step is idempotent: the content script skips an attachment that already
 * shows the same file name and a prompt that is already present, refuses to
 * touch a saved conversation, and never tries a second attach method after
 * one has handed the file over. Concurrent actions share the tab and step
 * single-flights, so nothing is attached or inserted twice.
 *
 * keepUncertainAttach: leave an "uncertain" attachment alone (Retry launch in
 * the same chat); only Retry attachment, after the user has checked, tries it
 * again.
 */
async function prepareLaunch(launchId, { attach = false, insert = false, keepUncertainAttach = false, forceAttach = false }) {
  let launch = await requireLaunch(launchId);
  if (!launch.prompt) throw new UserFacingError("This launch has no prompt yet.");
  const tab = await once(`${launchId}:tab`, () => ensureFreshLaunchTab(launchId));
  await updateLaunch(launchId, { phase: "preparing", error: "" });
  launch = await requireLaunch(launchId);
  const probe = await waitForProviderPage(tab.id, launch.provider);
  const label = Urls.providerLabel(launch.provider);

  if (probe.closed) {
    await handleTabClosed(tab.id);
    return;
  }
  const warnings = [];
  if (probe.temporary) {
    warnings.push(`${label} is in a temporary/incognito chat. It will not be saved, so Coursepath cannot link it.`);
  }
  if (probe.signedOut) {
    await updateLaunch(launchId, {
      phase: "needs-attention",
      warnings,
      error: `You appear to be signed out of ${label}. Sign in in this tab, then press Retry launch.`,
    });
    return;
  }
  if (probe.wrongPage || probe.timeout || !probe.composerFound) {
    await updateLaunch(launchId, {
      phase: "needs-attention",
      warnings,
      error: `Could not find the ${label} message box. Make sure the page finished loading, then press Retry launch, or use Copy prompt.`,
    });
    return;
  }
  if (probe.url && Urls.canonicalConversationUrl(probe.url)) {
    // The tab moved to a saved chat while it was loading: never prepare it.
    await updateLaunch(launchId, {
      phase: "needs-attention",
      error: `This ${label} tab now shows a saved chat, so Coursepath left it alone. Press Retry launch for a fresh chat.`,
    });
    return;
  }
  await updateLaunch(launchId, (current) => ({
    ...current,
    warnings,
    temporary: Boolean(probe.temporary),
    sawNewChat: current.sawNewChat || Boolean(probe.url && Urls.isNewChatUrl(probe.url, current.provider)),
    lastUrl: probe.url || current.lastUrl,
  }));

  // Watch for the user's send before the prompt appears, so a quick send is seen.
  if (!await armWatch(await requireLaunch(launchId), tab.id)) {
    await updateLaunch(launchId, { phase: "needs-attention", error: "Could not watch this tab for your message. Retry the launch or use Link this chat after sending." });
    return;
  }
  launch = await requireLaunch(launchId);
  const skipAttach = keepUncertainAttach && launch.attach && launch.attach.state === "uncertain";
  if (insert) await once(`${launchId}:step:insert`, () => insertPrompt(launchId, tab.id));
  // Never upload a new lesson PDF beside a different draft. Prompt insertion
  // runs first and attachment proceeds only after that exact prompt is ready.
  launch = await requireLaunch(launchId);
  if (attach && launch.hasPdf && !skipAttach && launch.insert && launch.insert.state === "done") {
    await once(`${launchId}:step:attach`, () => attachPdf(launchId, tab.id, { force: forceAttach }));
  }

  await updateLaunch(launchId, (current) => {
    const phase = settledPhase(current);
    if (phase === "preparing") return null; // Another action is still working; it settles the launch.
    return { ...current, phase, error: phase === "ready" ? "" : current.error };
  });
}

async function attachPdf(launchId, tabId, { force = false } = {}) {
  const launch = await requireLaunch(launchId);
  await updateLaunch(launch.id, { attach: { state: "working", message: "Attaching the lesson PDF…" } });
  let handedToTab = false;
  try {
    const bytes = await client.launchPdf(launch.id, launch.claim);
    if (!Bytes.isPdfBytes(bytes)) throw new UserFacingError("Coursepath did not return a valid PDF.");
    const transferId = crypto.randomUUID();
    const header = Bytes.transferHeader(transferId, launch.pdfName, bytes);
    const begin = await sendToTab(tabId, { type: "cp:pdf-begin", launchId: launch.id, ...header });
    if (!begin || !begin.ok) throw new UserFacingError((begin && begin.error) || "The chat tab refused the PDF.");
    const chunks = Bytes.encodeChunks(bytes);
    for (let index = 0; index < chunks.length; index += 1) {
      const reply = await sendToTab(tabId, { type: "cp:pdf-chunk", transferId, index, data: chunks[index] });
      if (!reply || !reply.ok) throw new UserFacingError((reply && reply.error) || "The PDF transfer failed.");
    }
    handedToTab = true;
    const result = await sendToTab(
      tabId,
      { type: "cp:attach", launchId: launch.id, transferId, name: launch.pdfName, force: force === true },
      45000
    );
    if (result && result.ok) {
      const message = result.alreadyAttached
        ? "PDF was already attached."
        : result.verified === "confirmed"
          ? `PDF attached (${result.method}).`
          : `PDF probably attached (${result.method}); check the message box.`;
      await updateLaunch(launch.id, {
        attach: { state: "done", method: result.method, verified: result.verified, message },
      });
    } else if (result && result.uncertain) {
      // The page received the file but showed no recognizable attachment. Stop:
      // another attempt could upload a second copy.
      await updateLaunch(launch.id, {
        attach: {
          state: "uncertain",
          method: result.method,
          message: result.error || "Attachment may already be present - inspect the message box before retrying.",
        },
      });
    } else {
      await updateLaunch(launch.id, {
        attach: {
          state: "failed",
          message: (result && result.error) || "Could not attach the PDF. Use Download PDF and drag it into the chat.",
        },
      });
    }
  } catch (error) {
    // Once cp:attach was sent the page may have the file even though no answer
    // came back: treat it as unconfirmed so nothing re-attaches it unasked.
    await updateLaunch(launch.id, {
      attach: handedToTab
        ? {
            state: "uncertain",
            message: `${friendlyError(error)} The PDF may already be attached - inspect the message box before retrying.`,
          }
        : { state: "failed", message: friendlyError(error) },
    });
  }
}

async function insertPrompt(launchId, tabId) {
  const launch = await requireLaunch(launchId);
  const launches = await readLaunches();
  const replaceablePrompts = Object.values(launches)
    .filter((item) => item.id !== launch.id && item.provider === launch.provider && typeof item.prompt === "string")
    .map((item) => item.prompt)
    .filter(Boolean)
    .slice(-8);
  await updateLaunch(launch.id, { insert: { state: "working", message: "Inserting the prompt…" } });
  try {
    const result = await sendToTab(
      tabId,
      { type: "cp:insert", launchId: launch.id, text: launch.prompt, replaceablePrompts },
      30000
    );
    if (result && result.ok) {
      await updateLaunch(launch.id, {
        insert: {
          state: "done",
          method: result.method,
          message: result.alreadyInserted ? "Prompt was already in the message box." : `Prompt inserted (${result.method}).`,
        },
      });
    } else {
      await updateLaunch(launch.id, {
        insert: {
          state: "failed",
          message: (result && result.error) || "Could not insert the prompt. Use Copy prompt and paste it.",
        },
      });
    }
  } catch (error) {
    await updateLaunch(launch.id, { insert: { state: "failed", message: friendlyError(error) } });
  }
}

// ---------------------------------------------------------------------------
// Conversation capture
//
// A tab's URL alone never links a launch: opening an older chat from the
// provider's sidebar changes the URL exactly like a new chat does. The launch
// is linked only when the tab's content script confirms the user's own send
// from the prepared chat followed by a new conversation URL
// (cp:conversation-linkable). A conversation URL without that confirmation
// is offered as "Save this chat?" (savePrompt), which the user can accept.
// ---------------------------------------------------------------------------

async function launchForTab(tabId) {
  const launches = await readLaunches();
  return Object.values(launches).find((item) => item.tabId === tabId && ACTIVE_PHASES.has(item.phase)) || null;
}

/** Track the launch tab's URL (tab events and content-script notices; duplicates are dropped). */
async function handleTabUrl(tabId, url) {
  if (!url) return;
  const launch = await launchForTab(tabId);
  if (!launch || launch.url || launch.capturedUrl) return;
  const conversation = Urls.canonicalConversationUrl(url, launch.provider);
  let firstSighting = false;
  await updateLaunch(launch.id, (current) => {
    if (current.tabId !== tabId || current.url || current.capturedUrl || current.lastUrl === url) return null;
    if (!conversation) {
      return {
        ...current,
        lastUrl: url,
        sawNewChat: current.sawNewChat || Urls.isNewChatUrl(url, current.provider),
        temporary: Urls.isNewChatUrl(url, current.provider) ? Urls.isTemporaryChatUrl(url) : current.temporary,
        pendingConversation: null,
        savePrompt: null,
      };
    }
    if (current.savePrompt && current.savePrompt.url === conversation.url) return { ...current, lastUrl: url };
    // The same conversation seen again (another tab event, a content notice): keep the first sighting.
    if (current.pendingConversation && current.pendingConversation.url === conversation.url) return { ...current, lastUrl: url };
    firstSighting = true;
    return { ...current, lastUrl: url, pendingConversation: { url: conversation.url, at: Date.now() } };
  });
  if (firstSighting) {
    setTimeout(() => surfaceUnconfirmed(launch.id).catch(() => {}), CONFIRM_GRACE_MS + 50);
  }
}

/** A conversation URL the content script did not confirm in time becomes "Save this chat?". */
async function surfaceUnconfirmed(launchId) {
  await updateLaunch(launchId, (current) => {
    const pending = current.pendingConversation;
    if (!pending || current.url || current.capturedUrl) return null;
    if (Date.now() - pending.at < CONFIRM_GRACE_MS) return null;
    return { ...current, pendingConversation: null, savePrompt: { url: pending.url, at: nowIso(), reason: "unconfirmed" } };
  });
}

async function surfaceUnconfirmedConversations() {
  for (const launch of Object.values(await readLaunches())) {
    if (launch.pendingConversation) await surfaceUnconfirmed(launch.id);
  }
}

/** Is this content-script message about the launch's current tab binding? */
function matchesBinding(launch, message, sender) {
  return Boolean(
    launch &&
      sender.tab &&
      launch.tabId === sender.tab.id &&
      Protocol.isWatchId(message.watchId) &&
      launch.watchId === message.watchId
  );
}

/** A same-document transition can leave sender.url on the temporary local
 * route even after Chrome displays the permanent address. Only trust a
 * current URL from the same bound tab, never a different conversation. */
async function senderConversation(sender) {
  const frame = sender.url || sender.tab.url || "";
  const provider = Urls.providerForUrl(frame);
  if (!provider) return null;
  const tab = await getTab(sender.tab.id);
  const current = Urls.canonicalConversationUrl(tab?.url, provider);
  if (!current || Urls.isTemporaryChatUrl(tab.url)) return null;
  const original = Urls.canonicalConversationUrl(frame, provider);
  if (original) return original.url === current.url ? current : null;
  if (Urls.isNewChatUrl(frame, provider) ||
      /^https:\/\/chatgpt\.com\/c\/local-chatgpt(?:%3a|:)/i.test(frame)) return current;
  return null;
}

async function handleSendObserved(message, sender) {
  if (!Protocol.isLaunchId(message.launchId)) return { accepted: false };
  let accepted = false;
  await updateLaunch(message.launchId, (current) => {
    if (!matchesBinding(current, message, sender) || current.sentAt || current.url) return null;
    accepted = true;
    return { ...current, sentAt: nowIso() };
  });
  return { accepted };
}

/** The content script confirmed: user send from the prepared chat, box cleared, new conversation URL. */
async function handleConversationLinkable(message, sender) {
  const reported = Urls.canonicalConversationUrl(message.url);
  const actual = await senderConversation(sender);
  if (!Protocol.isLaunchId(message.launchId) || !reported || !actual || reported.url !== actual.url) {
    return { accepted: false, reason: "url-mismatch" };
  }
  const temporary =
    message.temporary === true ||
    Urls.isTemporaryChatUrl(message.url) ||
    Urls.isTemporaryChatUrl(sender.url || "") ||
    Urls.isTemporaryChatUrl((sender.tab && sender.tab.url) || "");
  let outcome = { accepted: false, reason: "unknown-launch" };
  await updateLaunch(message.launchId, (current) => {
    if (!matchesBinding(current, message, sender)) {
      outcome = { accepted: false, reason: "stale" };
      return null;
    }
    if (current.url || current.capturedUrl) {
      outcome = { accepted: false, reason: "duplicate" };
      return null;
    }
    if (reported.provider !== current.provider) {
      outcome = { accepted: false, reason: "provider" };
      return null;
    }
    const sentAt = Date.parse(current.sentAt || "");
    if (!Number.isFinite(sentAt) || Date.now() - sentAt > LINK_AFTER_SEND_MS) {
      // No accepted send of the prepared prompt just before this URL (an older
      // chat opened from the sidebar, say): never link it, only offer to save it.
      outcome = { accepted: false, reason: Number.isFinite(sentAt) ? "late" : "no-send" };
      if (current.savePrompt && current.savePrompt.url === reported.url) return null;
      return {
        ...current,
        lastUrl: message.url,
        pendingConversation: null,
        savePrompt: { url: reported.url, at: nowIso(), reason: outcome.reason },
      };
    }
    if (temporary || current.temporary) {
      outcome = { accepted: false, reason: "temporary" };
      return {
        ...current,
        lastUrl: message.url,
        pendingConversation: null,
        savePrompt: null,
        phase: "needs-attention",
        error: "This was a temporary/incognito chat, so it was not linked.",
      };
    }
    outcome = { accepted: true };
    return {
      ...current,
      capturedUrl: reported.url,
      lastUrl: message.url,
      pendingConversation: null,
      savePrompt: null,
      error: "",
    };
  });
  if (outcome.accepted) reportCapturedUrl(message.launchId).catch(() => {});
  return outcome;
}

/** A conversation URL that was not this launch's send (an older chat, say): offer "Save this chat?". */
async function handleConversationUnconfirmed(message, sender) {
  const reported = Urls.canonicalConversationUrl(message.url);
  const actual = await senderConversation(sender);
  if (!Protocol.isLaunchId(message.launchId) || !reported || !actual || reported.url !== actual.url) {
    return { accepted: false };
  }
  let accepted = false;
  await updateLaunch(message.launchId, (current) => {
    if (!matchesBinding(current, message, sender) || current.url || current.capturedUrl) return null;
    if (reported.provider !== current.provider) return null;
    accepted = true;
    if (current.savePrompt && current.savePrompt.url === reported.url) return null;
    return {
      ...current,
      pendingConversation: null,
      savePrompt: { url: reported.url, at: nowIso(), reason: String(message.reason || "").slice(0, 40) },
    };
  });
  return { accepted };
}

/**
 * Report the captured URL once. Duplicate confirmations, URL events, and
 * status polls all join the same in-flight report; a slow report never
 * produces warnings, and a retry after a failure reports the same URL.
 */
function reportCapturedUrl(launchId) {
  return once(`${launchId}:report`, async () => {
    const launch = (await readLaunches())[launchId];
    if (!launch || !launch.capturedUrl || launch.url) return;
    const url = launch.capturedUrl;
    const linked = (conversation, extra = {}) =>
      updateLaunch(launchId, (current) =>
        current.url
          ? null
          : { ...current, url, conversation: conversation || null, reported: true, phase: "linked", error: "", ...extra }
      );
    try {
      const result = await client.reportResult(launch.id, launch.claim, { ok: true, url });
      await linked(result.conversation);
    } catch (error) {
      if (error.status === 404 || error.status === 410) {
        // The 15-minute launch expired before the chat was sent; save it as a manual link.
        try {
          const saved = await client.addConversation({ topic: launch.topic, url, title: launch.title, purpose: launch.purpose });
          await linked(saved.conversation, {
            warnings: [...(launch.warnings || []), "The launch had expired, so the chat was saved as a manual link."],
          });
        } catch (saveError) {
          await updateLaunch(launchId, { phase: "needs-attention", error: friendlyError(saveError) });
        }
        return;
      }
      await updateLaunch(launchId, {
        phase: "needs-attention",
        error: `Could not save the chat link yet: ${friendlyError(error)} It will retry automatically.`,
      });
    }
  });
}

async function retryPendingReports() {
  const launches = await readLaunches();
  for (const launch of Object.values(launches)) {
    if (launch.capturedUrl && !launch.url) await reportCapturedUrl(launch.id);
  }
}

async function handleTabClosed(tabId) {
  const launch = await launchForTab(tabId);
  if (!launch || launch.url || launch.capturedUrl) return;
  await updateLaunch(launch.id, { phase: "closed", error: "The chat tab was closed before the chat was created." });
  if (!launch.reported) await reportFailure(launch, "The chat tab was closed before the chat was created");
}

/** A (re)started content script in a launch's tab watches for that launch's send again. */
async function rearmWatch(tabId) {
  const launch = await launchForTab(tabId);
  if (!launch || launch.url || launch.capturedUrl || !launch.prompt) return;
  await armWatch(launch, tabId);
}

chrome.tabs.onCreated.addListener((tab) => {
  noteCreatedTab(tab).catch(() => {});
});
chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
  const url = changeInfo.url || (changeInfo.status === "complete" ? tab.url : null);
  if (url) {
    handleTabUrl(tabId, url).catch(() => {});
    noteCandidateUrl(tabId, url).catch(() => {});
  }
});
chrome.tabs.onRemoved.addListener((tabId) => {
  handleTabClosed(tabId).catch(() => {});
  forgetCandidate(tabId).catch(() => {});
});

// ---------------------------------------------------------------------------
// Current tab helpers
// ---------------------------------------------------------------------------

/** Never offer another tab's conversation as the current chat. */
async function currentProviderTab() {
  const [active] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
  return active && Urls.providerForUrl(active.url || "") ? active : null;
}

function describeTab(tab) {
  if (!tab) return null;
  const provider = Urls.providerForUrl(tab.url || "");
  const conversation = Urls.canonicalConversationUrl(tab.url || "");
  return {
    tabId: tab.id,
    provider,
    title: tab.title || "",
    conversationUrl: conversation ? conversation.url : null,
    temporary: Boolean(tab.incognito) || Urls.isTemporaryChatUrl(tab.url || ""),
    signedOut: Urls.isSignInUrl(tab.url || ""),
    isNewChat: Urls.isNewChatUrl(tab.url || "", provider),
  };
}

// ---------------------------------------------------------------------------
// UI message handlers
// ---------------------------------------------------------------------------

async function requireLaunch(launchId) {
  const launch = (await readLaunches())[launchId];
  if (!launch) throw new UserFacingError("This launch is no longer available.");
  return launch;
}

const uiHandlers = {
  async "cp:state"(message) {
    const status = await refreshStatus({ force: message.refresh === true });
    const currentTab = describeTab(await currentProviderTab());
    if (currentTab?.conversationUrl && !currentTab.temporary) {
      // Catch missed same-document navigation events when the worker wakes.
      // A URL alone can only offer a manual link, never confirm a send.
      await handleTabUrl(currentTab.tabId, currentTab.conversationUrl);
    }
    const launches = Object.values(await readLaunches())
      .sort((left, right) => Date.parse(right.startedAt || 0) - Date.parse(left.startedAt || 0))
      .map(publicLaunch);
    const known = new Set(launches.map((item) => item.id));
    const record = await pairing();
    return {
      paired: Boolean(record),
      pairedAt: (record && record.pairedAt) || null,
      extensionOrigin,
      connection: { ok: status.ok, code: status.code, message: status.message, runtimeVersion: status.runtimeVersion },
      pending: (status.pending || []).filter((item) => !known.has(item.id)),
      launches,
      settings: await getSettings(),
      currentTab,
      sidePanel: Boolean(chrome.sidePanel),
    };
  },

  async "cp:topics"() {
    const body = await client.topics();
    return { courses: body.courses || [], topics: body.topics || [] };
  },

  async "cp:pair"(message) {
    const result = await client.pair(message.code, extensionOrigin);
    await tokenReady;
    try {
      await tokenStore.save(result.token, nowIso());
    } catch (_error) {
      throw new UserFacingError(
        "Coursepath paired, but this browser could not keep the token in the extension's private storage. Create a new code in Coursepath and pair again."
      );
    }
    const status = await refreshStatus({ force: true });
    return { paired: true, connection: status };
  },

  async "cp:forget-pairing"() {
    await tokenReady;
    await tokenStore.clear();
    await chrome.storage.local.remove([...globalThis.CoursepathTokenStore.LEGACY_KEYS]);
    await chrome.storage.session.remove([STATUS_KEY]);
    return { paired: false };
  },

  async "cp:settings"(message) {
    const current = await getSettings();
    if (message.update && typeof message.update === "object") {
      const next = { ...current };
      if (Urls.isProvider(message.update.provider)) next.provider = message.update.provider;
      if (typeof message.update.autoStartAppLaunches === "boolean") {
        next.autoStartAppLaunches = message.update.autoStartAppLaunches;
      }
      await chrome.storage.local.set({ [SETTINGS_KEY]: next });
      return { settings: next };
    }
    return { settings: current };
  },

  async "cp:start-fresh"(message) {
    const settings = await getSettings();
    const provider = Urls.isProvider(message.provider) ? message.provider : settings.provider;
    const fields = { provider, topic: message.topic, title: message.title, purpose: message.purpose };
    // A repeated click for the same topic joins the first launch instead of creating another.
    return onceRecent(`start-fresh:${JSON.stringify(fields)}`, async () => {
      const created = await client.createLaunch(fields);
      const launchId = created && created.launch && created.launch.id;
      if (!Protocol.isLaunchId(launchId)) throw new UserFacingError("Coursepath did not create a launch.");
      // Side-panel launches always open their own tab.
      const reservation = await reserveLaunch(launchId, { manual: true });
      startLaunch(launchId, { reservation }).catch(notifyStartFailure);
      return { launchId };
    });
  },

  async "cp:start-pending"(message) {
    if (!Protocol.isLaunchId(message.launchId)) throw new UserFacingError("Unknown launch");
    // An app launch started by hand still takes over its app-opened tab if one is waiting.
    const status = await readSession(STATUS_KEY, null);
    const info = ((status && status.pending) || []).find((item) => item.id === message.launchId) || null;
    startLaunch(message.launchId, { info }).catch(notifyStartFailure);
    return { launchId: message.launchId };
  },

  async "cp:open-conversation"(message) {
    const parsed = Urls.canonicalConversationUrl(message.url);
    if (!parsed) throw new UserFacingError("That is not a ChatGPT or Claude conversation link.");
    const patterns = Urls.conversationTabPatterns(parsed.url);
    const [existing] = patterns.length ? await chrome.tabs.query({ url: patterns }) : [];
    if (existing) {
      await chrome.tabs.update(existing.id, { active: true });
      await chrome.windows.update(existing.windowId, { focused: true });
    } else {
      await createOwnTab({ url: parsed.url, active: true });
    }
    if (Protocol.isConversationId(message.conversationId)) {
      await client.updateConversation(message.conversationId, { opened: true }).catch(() => {});
    }
    return { opened: parsed.url };
  },

  async "cp:save-current"(message) {
    const tab = await currentProviderTab();
    const info = describeTab(tab);
    if (!info || !info.provider) throw new UserFacingError("Open a ChatGPT or Claude chat first.");
    if (info.temporary) {
      throw new UserFacingError("This is a temporary/incognito chat. The provider will not keep it, so it cannot be saved.");
    }
    if (!info.conversationUrl) {
      throw new UserFacingError(
        `This ${Urls.providerLabel(info.provider)} tab does not have a saved conversation link yet. Send the first message, then try again.`
      );
    }
    if (message.expectedUrl !== undefined && message.expectedUrl !== info.conversationUrl) {
      throw new UserFacingError("The active chat changed. Refresh Coursepath and check the chat title before linking.");
    }
    const fields = { topic: message.topic, url: info.conversationUrl, title: message.title, purpose: message.purpose };
    return onceRecent(`save-current:${JSON.stringify(fields)}`, async () => {
      const result = await client.addConversation(fields);
      return { conversation: result.conversation, created: result.created };
    });
  },

  async "cp:update-conversation"(message) {
    const result = await client.updateConversation(message.conversationId, message.updates || {});
    return { conversation: result.conversation };
  },

  async "cp:unlink-conversation"(message) {
    const result = await client.unlinkConversation(message.conversationId);
    return { conversation: result.conversation };
  },

  async "cp:copy-prompt"(message) {
    const launch = await requireLaunch(message.launchId);
    if (!launch.prompt) throw new UserFacingError("This launch has no prompt.");
    return { prompt: launch.prompt };
  },

  // In-flight requests are keyed by launch and action: a second click on the
  // same action joins the first, while Insert text only and Retry attachment
  // run independently. All three prepare a fresh new chat when the launch's
  // tab shows a saved conversation or was already used to send.
  async "cp:insert-only"(message) {
    const launch = await requireLaunch(message.launchId);
    return once(`${launch.id}:insert`, () => prepareLaunch(launch.id, { insert: true })).then(() => ({}));
  },

  async "cp:retry-attach"(message) {
    const launch = await requireLaunch(message.launchId);
    if (!launch.hasPdf) throw new UserFacingError(launch.pdfError || "This launch has no PDF.");
    // An unconfirmed attachment may already be uploading: attach again only
    // after the user has checked the message box and confirmed.
    const uncertain = Boolean(launch.attach && launch.attach.state === "uncertain");
    if (uncertain && message.confirmed !== true) {
      throw new UserFacingError("The PDF may already be attached. Check the message box, then confirm Retry attachment.", "confirm");
    }
    return once(`${launch.id}:attach`, () =>
      prepareLaunch(launch.id, { attach: true, forceAttach: uncertain && message.confirmed === true })
    ).then(() => ({}));
  },

  async "cp:retry-launch"(message) {
    const launch = await requireLaunch(message.launchId);
    return retryLaunch(launch.id).then(() => ({}));
  },

  /** Accept the "Save this chat?" offer: link the chat the launch's tab now shows, as a manual save. */
  async "cp:save-launch-chat"(message) {
    return once(`${message.launchId}:save-launch-chat`, () => saveLaunchChat(message.launchId));
  },

  async "cp:dismiss-save-prompt"(message) {
    const launch = await requireLaunch(message.launchId);
    await updateLaunch(launch.id, (current) => (current.savePrompt ? { ...current, savePrompt: null } : null));
    return {};
  },

  async "cp:download-pdf"(message) {
    const launch = await requireLaunch(message.launchId);
    if (!launch.hasPdf) throw new UserFacingError(launch.pdfError || "This launch has no PDF.");
    const bytes = await once(`${launch.id}:download-pdf`, () => client.launchPdf(launch.id, launch.claim));
    if (!Bytes.isPdfBytes(bytes)) throw new UserFacingError("Coursepath did not return a valid PDF.");
    return { name: launch.pdfName, base64: Bytes.bytesToBase64(bytes) };
  },

  async "cp:reveal-pdf"(message) {
    const launch = await requireLaunch(message.launchId);
    if (!launch.hasPdf) throw new UserFacingError(launch.pdfError || "This launch has no PDF.");
    await once(`${launch.id}:reveal-pdf`, () => client.reveal(launch.id, launch.claim));
    return { revealed: true };
  },

  async "cp:focus-launch-tab"(message) {
    const launch = await requireLaunch(message.launchId);
    const tab = Number.isInteger(launch.tabId) ? await getTab(launch.tabId) : null;
    if (!tab) throw new UserFacingError("The chat tab is closed.");
    await chrome.tabs.update(tab.id, { active: true });
    await chrome.windows.update(tab.windowId, { focused: true });
    return {};
  },

  async "cp:dismiss-launch"(message) {
    return once(`${message.launchId}:dismiss`, () => dismissLaunch(message.launchId));
  },

  async "cp:unlink-launch"(message) {
    return once(`${message.launchId}:unlink`, () => unlinkLaunch(message.launchId));
  },
};

/** Accept the "Save this chat?" offer: link the chat the launch's tab now shows, as a manual save. */
async function saveLaunchChat(launchId) {
  const launch = await requireLaunch(launchId);
  if (launch.url || launch.capturedUrl) throw new UserFacingError("This launch is already linked to a chat.", "linked");
  if (!launch.savePrompt) throw new UserFacingError("There is no chat to save for this launch.");
  const tab = Number.isInteger(launch.tabId) ? await getTab(launch.tabId) : null;
  const current = Urls.canonicalConversationUrl(tabUrl(tab), launch.provider);
  if (!current || current.url !== launch.savePrompt.url) {
    throw new UserFacingError("The chat tab no longer shows that chat. Open it again, or use Save current chat.");
  }
  if (Urls.isTemporaryChatUrl(tabUrl(tab))) {
    throw new UserFacingError("This is a temporary/incognito chat. The provider will not keep it, so it cannot be saved.");
  }
  const saved = await client.addConversation({
    topic: launch.topic,
    url: current.url,
    title: launch.title,
    purpose: launch.purpose,
  });
  await updateLaunch(launch.id, (latest) => ({
    ...latest,
    url: current.url,
    conversation: saved.conversation || null,
    savedManually: true,
    savePrompt: null,
    pendingConversation: null,
    phase: "linked",
    error: "",
  }));
  sendToTab(tab.id, { type: "cp:unwatch", launchId: launch.id }, 2000).catch(() => {});
  return { conversation: saved.conversation, created: saved.created };
}

async function dismissLaunch(launchId) {
  const launch = (await readLaunches())[launchId];
  if (!launch) return {}; // Already removed (a repeated click).
  if (!launch.url && !launch.capturedUrl && !launch.reported && launch.claim) {
    await reportFailure(launch, "Dismissed in the extension");
  }
  if (Number.isInteger(launch.tabId)) sendToTab(launch.tabId, { type: "cp:unwatch", launchId: launch.id }, 2000).catch(() => {});
  await removeLaunch(launch.id);
  return {};
}

async function unlinkLaunch(launchId) {
  const launch = await requireLaunch(launchId);
  if (!launch.conversation || !Protocol.isConversationId(launch.conversation.id)) {
    throw new UserFacingError("This launch is not linked to a conversation.");
  }
  await client.unlinkConversation(launch.conversation.id);
  await updateLaunch(launch.id, {
    phase: "closed",
    url: null,
    capturedUrl: null,
    conversation: null,
    sentAt: null,
    error: "Link removed. Use Save current chat to link the right conversation, or Retry launch for a fresh chat.",
  });
  return {};
}

/** Messages from our content scripts in provider tabs (sender already checked). */
const contentHandlers = {
  async "cp:content-ready"(message, sender) {
    await handleTabUrl(sender.tab.id, sender.url || sender.tab.url);
    await rearmWatch(sender.tab.id);
    return {};
  },
  async "cp:url-changed"(message, sender) {
    await handleTabUrl(sender.tab.id, sender.url || sender.tab.url);
    return {};
  },
  "cp:send-observed": handleSendObserved,
  "cp:conversation-linkable": handleConversationLinkable,
  "cp:conversation-unconfirmed": handleConversationUnconfirmed,
};

// ---------------------------------------------------------------------------
// Message routing
// ---------------------------------------------------------------------------

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (Protocol.isContentMessage(message)) {
    if (!Protocol.isTrustedContentSender(sender, chrome.runtime.id)) return false;
    contentHandlers[message.type](message, sender)
      .then((result) => sendResponse({ ok: true, ...(result || {}) }))
      .catch((error) => sendResponse({ ok: false, error: friendlyError(error) }));
    return true;
  }
  if (!Protocol.isUiMessage(message)) return false;
  if (!Protocol.isTrustedUiSender(sender, chrome.runtime.id, chrome.runtime.getURL(""))) return false;
  uiHandlers[message.type](message)
    .then((result) => sendResponse({ ok: true, ...(result || {}) }))
    .catch((error) => sendResponse({ ok: false, error: friendlyError(error), code: error.code || "error" }));
  return true;
});
