"use strict";
/*
 * Runs the real service worker (background.js) in a VM against a fake Chrome
 * and a fake Coursepath bridge, to check the app-opened-tab handoff: the
 * Coursepath app creates a launch and opens the provider's new-chat page, and
 * the extension must prepare that exact tab instead of opening a second one.
 */
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const nodeCrypto = require("node:crypto");
const { createFakeIndexedDB } = require("./fixtures/fake-indexeddb.js");

const ROOT = path.resolve(__dirname, "..");
const EXTENSION_ID = "a".repeat(32);
const TOKEN = "T".repeat(43);
const CLAIM = "C".repeat(43);
const TTL = 900;
const NEW_CHAT = { chatgpt: "https://chatgpt.com/", claude: "https://claude.ai/new" };
const CONVERSATION = "https://claude.ai/chat/0f1e2d3c-4b5a-4968-8776-655443322110";
const CONTENT_TYPES = new Set(["cp:probe", "cp:watch", "cp:unwatch", "cp:insert", "cp:pdf-begin", "cp:pdf-chunk", "cp:attach"]);

const realSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function until(check, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() > deadline) throw new Error("Timed out waiting for condition");
    await realSleep(20);
  }
}

// ---------------------------------------------------------------------------
// Fake Coursepath bridge
// ---------------------------------------------------------------------------

function createServer() {
  const launches = new Map();
  const claimAttempts = [];
  const results = [];
  const created = [];
  const options = { claimDelayMs: 0, hasPdf: false, dataFailures: 0 };

  function addLaunch({
    provider = "chatgpt",
    createdBy = "app",
    ageSeconds = 0,
    prompt = "Teach me Bayes rule, one idea at a time.",
  } = {}) {
    const id = nodeCrypto.randomBytes(16).toString("hex");
    launches.set(id, { id, provider, createdBy, prompt, createdAt: Date.now() - ageSeconds * 1000, status: "pending", claim: null });
    return id;
  }

  function age(id, seconds) {
    launches.get(id).createdAt -= seconds * 1000;
  }

  function publicLaunch(launch) {
    return {
      id: launch.id,
      provider: launch.provider,
      title: "Bayes rule",
      purpose: "",
      topic: { kind: "concept", paper_id: null, concept: "Bayes rule" },
      topic_key: "concept::bayes rule",
      status: launch.status,
      created_by: launch.createdBy,
      has_pdf: options.hasPdf,
      expires_in: Math.max(0, TTL - Math.floor((Date.now() - launch.createdAt) / 1000)),
    };
  }

  function reply(status, body) {
    return {
      ok: status < 300,
      status,
      headers: { get: (name) => (name.toLowerCase() === "content-type" ? "application/json" : null) },
      json: async () => body,
    };
  }

  async function fetchImpl(url, init) {
    const route = new URL(url).pathname.replace(/^\/api\/bridge/, "");
    if (init.headers.Authorization !== `Bearer ${TOKEN}`) return reply(401, { error: "Not paired" });
    if (init.method === "GET" && route === "/status") {
      const pending = [...launches.values()].filter((item) => item.status === "pending").map(publicLaunch);
      return reply(200, { paired: true, runtime_version: "test", pending_launches: pending });
    }
    if (init.method === "POST" && route === "/launches") {
      const body = JSON.parse(init.body);
      const id = addLaunch({ provider: body.provider, createdBy: "extension" });
      created.push(id);
      return reply(201, { launch: publicLaunch(launches.get(id)) });
    }
    if (init.method === "POST" && route === "/conversations") {
      const body = JSON.parse(init.body);
      results.push({ manual: true, url: body.url });
      return reply(201, { conversation: null, created: true });
    }
    const match = /^\/launches\/([0-9a-f]{32})\/(claim|data|result|pdf)$/.exec(route);
    const launch = match && launches.get(match[1]);
    if (!launch) return reply(404, { error: "Unknown launch" });
    if (match[2] === "claim") {
      claimAttempts.push(launch.id);
      if (options.claimDelayMs) await realSleep(options.claimDelayMs);
      if (launch.claim) return reply(409, { error: "This launch was already claimed" });
      launch.claim = CLAIM;
      launch.status = "claimed";
      return reply(201, { launch: publicLaunch(launch), claim_token: CLAIM });
    }
    if (init.headers["X-Coursepath-Launch-Claim"] !== launch.claim) return reply(403, { error: "Not claimed" });
    if (match[2] === "pdf") {
      const bytes = new TextEncoder().encode("%PDF-1.4 lesson");
      return {
        ok: true,
        status: 200,
        headers: { get: (name) => (name.toLowerCase() === "content-type" ? "application/pdf" : null) },
        arrayBuffer: async () => bytes.buffer.slice(0),
      };
    }
    if (match[2] === "data") {
      if (options.dataFailures > 0) {
        options.dataFailures -= 1;
        return reply(503, { error: "busy" });
      }
      return reply(200, {
        ...publicLaunch(launch),
        open_url: NEW_CHAT[launch.provider],
        prompt: launch.prompt,
        char_count: 40,
        pdf_name: options.hasPdf ? "lesson.pdf" : "",
        pdf_page_label: "",
        pdf_error: "",
      });
    }
    const result = JSON.parse(init.body);
    results.push({ launchId: launch.id, ...result });
    launch.status = result.ok ? "linked" : "failed";
    return reply(200, { launch: publicLaunch(launch), conversation: null });
  }

  return { launches, claimAttempts, results, created, options, addLaunch, age, fetch: fetchImpl };
}

// ---------------------------------------------------------------------------
// Fake Chrome (shared by every worker instance, like a real browser profile)
// ---------------------------------------------------------------------------

function createBrowser() {
  const listeners = [];
  // An older version left the token in chrome.storage.local; the worker migrates it.
  const local = new Map([["bridgeToken", TOKEN]]);
  const indexedDB = createFakeIndexedDB();
  const session = new Map();
  const tabs = new Map();
  const extensionCreates = [];
  const tabMessages = [];
  const contentOverrides = {}; // message type -> (tab, message) => reply (may throw)
  let nextTabId = 100;

  const snapshot = (tab) => ({ ...tab });

  function emit(event, ...args) {
    for (const item of listeners.filter((entry) => entry.event === event)) item.fn(...args);
  }

  function area(map) {
    return {
      async get(keys) {
        const list = keys == null ? [...map.keys()] : Array.isArray(keys) ? keys : [keys];
        const out = {};
        for (const key of list) if (map.has(key)) out[key] = structuredClone(map.get(key));
        return out;
      },
      async set(values) {
        for (const [key, value] of Object.entries(values)) map.set(key, structuredClone(value));
      },
      async remove(keys) {
        for (const key of [].concat(keys)) map.delete(key);
      },
    };
  }

  function navigate(tabId, url) {
    const tab = tabs.get(tabId);
    if (!tab) return;
    Object.assign(tab, { url, pendingUrl: undefined, status: "loading" });
    emit("tabs.onUpdated", tabId, { url, status: "loading" }, snapshot(tab));
    setTimeout(() => {
      if (!tabs.has(tabId) || tab.url !== url) return;
      tab.status = "complete";
      emit("tabs.onUpdated", tabId, { status: "complete" }, snapshot(tab));
    }, 15);
  }

  /** Open a tab the way Chrome does for chrome.tabs.create or an external "open URL". */
  function openTab(url) {
    const tab = { id: nextTabId++, windowId: 1, url: "", pendingUrl: url, status: "loading", active: true, title: "" };
    tabs.set(tab.id, tab);
    emit("tabs.onCreated", snapshot(tab));
    setTimeout(() => navigate(tab.id, url), 15);
    return snapshot(tab);
  }

  function contentReply(tab, message) {
    if (contentOverrides[message.type]) return contentOverrides[message.type](tab, message);
    switch (message.type) {
      case "cp:probe":
        return {
          ok: true,
          url: tab.url,
          composerFound: true,
          signedOut: false,
          temporary: false,
          isNewChat: true,
        };
      case "cp:insert":
        return { ok: true, method: "execCommand" };
      case "cp:attach":
        return { ok: true, method: "input", verified: "confirmed" };
      default:
        return { ok: true };
    }
  }

  function chromeFor(owner) {
    const event = (name) => ({ addListener: (fn) => listeners.push({ owner, event: name, fn }) });
    return {
      runtime: {
        id: EXTENSION_ID,
        getURL: (file) => `chrome-extension://${EXTENSION_ID}/${file}`,
        sendMessage: () => Promise.resolve(),
        openOptionsPage: () => Promise.resolve(),
        onMessage: event("runtime.onMessage"),
        onInstalled: event("runtime.onInstalled"),
        onStartup: event("runtime.onStartup"),
      },
      storage: { local: area(local), session: area(session) },
      alarms: {
        get: (_name, callback) => callback(undefined),
        create: () => {},
        onAlarm: event("alarms.onAlarm"),
      },
      sidePanel: { setPanelBehavior: async () => {} },
      action: { setPopup: async () => {} },
      scripting: { executeScript: async () => [] },
      windows: { update: async () => ({}) },
      tabs: {
        async create({ url }) {
          extensionCreates.push(url);
          return openTab(url);
        },
        async get(tabId) {
          if (!tabs.has(tabId)) throw new Error(`No tab with id: ${tabId}`);
          return snapshot(tabs.get(tabId));
        },
        async query() {
          return [...tabs.values()].map(snapshot);
        },
        async update(tabId) {
          return snapshot(tabs.get(tabId));
        },
        async sendMessage(tabId, message) {
          const tab = tabs.get(tabId);
          if (!tab) throw new Error(`No tab with id: ${tabId}`);
          if (tab.status !== "complete") throw new Error("Receiving end does not exist");
          tabMessages.push({ tabId, type: message.type, message: structuredClone(message) });
          return contentReply(tab, message);
        },
        onCreated: event("tabs.onCreated"),
        onUpdated: event("tabs.onUpdated"),
        onRemoved: event("tabs.onRemoved"),
      },
    };
  }

  return {
    contentOverrides,
    local,
    indexedDB,
    session,
    tabs,
    extensionCreates,
    tabMessages,
    chromeFor,
    openTab,
    navigate,
    emit,
    /** Simulates MV3 suspension: the worker's listeners stop receiving events. */
    detach(owner) {
      for (let index = listeners.length - 1; index >= 0; index -= 1) {
        if (listeners[index].owner === owner) listeners.splice(index, 1);
      }
    },
    fireAlarm() {
      emit("alarms.onAlarm", { name: "coursepath-poll" });
    },
    sendUi(type, payload = {}) {
      return new Promise((resolve) => {
        const sender = { id: EXTENSION_ID, url: `chrome-extension://${EXTENSION_ID}/ui/sidepanel.html` };
        const handlers = listeners.filter((entry) => entry.event === "runtime.onMessage");
        for (const item of handlers) item.fn({ type, ...payload }, sender, resolve);
      });
    },
    /** A message from the content script in a provider tab's top frame. */
    sendContent(tabId, type, payload = {}, frameUrl) {
      return new Promise((resolve) => {
        const tab = tabs.get(tabId);
        const sender = { id: EXTENSION_ID, frameId: 0, url: frameUrl || tab.url, tab: snapshot(tab) };
        const handlers = listeners.filter((entry) => entry.event === "runtime.onMessage");
        for (const item of handlers) item.fn({ type, ...payload }, sender, resolve);
      });
    },
    /** Change a tab's URL in place, as a provider's pushState does (no reload). */
    pushUrl(tabId, url) {
      const tab = tabs.get(tabId);
      tab.url = url;
      emit("tabs.onUpdated", tabId, { url }, snapshot(tab));
    },
    sent(tabId, type) {
      return tabMessages.filter((item) => item.tabId === tabId && item.type === type).map((item) => item.message);
    },
    messagesTo(tabId) {
      return tabMessages.filter((item) => item.tabId === tabId).map((item) => item.type);
    },
    launches() {
      return structuredClone(session.get("launches") || {});
    },
  };
}

let workerCount = 0;

/** Load background.js as a fresh service-worker instance. */
function startWorker(browser, server) {
  const owner = `worker-${(workerCount += 1)}`;
  const timers = new Set();
  const context = {
    console,
    crypto: globalThis.crypto,
    AbortController,
    TextEncoder,
    TextDecoder,
    btoa,
    atob,
    structuredClone,
    fetch: server.fetch,
    indexedDB: browser.indexedDB,
    chrome: browser.chromeFor(owner),
    setTimeout(fn, ms, ...args) {
      const handle = setTimeout(() => {
        timers.delete(handle);
        fn(...args);
      }, ms);
      handle.unref();
      timers.add(handle);
      return handle;
    },
    clearTimeout(handle) {
      timers.delete(handle);
      clearTimeout(handle);
    },
  };
  context.importScripts = (...files) => {
    for (const file of files) vm.runInContext(fs.readFileSync(path.join(ROOT, file), "utf8"), context, { filename: file });
  };
  vm.createContext(context);
  vm.runInContext(fs.readFileSync(path.join(ROOT, "background.js"), "utf8"), context, { filename: "background.js" });
  return {
    owner,
    stop() {
      browser.detach(owner);
      for (const handle of timers) clearTimeout(handle);
      timers.clear();
    },
  };
}

function setup(t) {
  const browser = createBrowser();
  const server = createServer();
  const workers = [];
  const start = () => {
    const worker = startWorker(browser, server);
    workers.push(worker);
    return worker;
  };
  t.after(() => workers.forEach((worker) => worker.stop()));
  return { browser, server, start };
}

async function waitForPhase(browser, launchId, phase = "ready") {
  return until(() => {
    const launch = browser.launches()[launchId];
    return launch && launch.phase === phase ? launch : null;
  });
}

function assertNeverSends(browser) {
  for (const item of browser.tabMessages) assert.ok(CONTENT_TYPES.has(item.type), `unexpected tab message ${item.type}`);
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

test("reuses the provider tab the app opened instead of opening a second one", async (t) => {
  const { browser, server, start } = setup(t);
  const launchId = server.addLaunch({ provider: "chatgpt" });
  start();

  const appTab = browser.openTab(NEW_CHAT.chatgpt); // Coursepath app -> default browser
  const launch = await waitForPhase(browser, launchId);

  assert.equal(launch.tabId, appTab.id);
  assert.equal(launch.adoptedTab, true);
  assert.equal(launch.sawNewChat, true);
  assert.deepEqual(browser.extensionCreates, []);
  assert.equal(browser.tabs.size, 1);
  assert.deepEqual(server.claimAttempts, [launchId]);
  assert.equal(browser.messagesTo(appTab.id).filter((type) => type === "cp:insert").length, 1);
  assertNeverSends(browser);
});

test("a poll that runs before the app's tab appears waits instead of opening a duplicate", async (t) => {
  const { browser, server, start } = setup(t);
  const launchId = server.addLaunch({ provider: "claude" });
  start();

  browser.fireAlarm();
  await realSleep(300);
  assert.deepEqual(server.claimAttempts, [], "a brand-new app launch waits for its tab");
  assert.deepEqual(browser.extensionCreates, []);

  const appTab = browser.openTab(NEW_CHAT.claude);
  const launch = await waitForPhase(browser, launchId);
  browser.fireAlarm();
  browser.fireAlarm();
  await realSleep(300);

  assert.equal(launch.tabId, appTab.id);
  assert.deepEqual(browser.extensionCreates, []);
  assert.equal(browser.tabs.size, 1);
  assert.deepEqual(server.claimAttempts, [launchId]);
});

test("never takes over a tab on the wrong provider or a saved conversation", async (t) => {
  const { browser, server, start } = setup(t);
  const launchId = server.addLaunch({ provider: "claude" });
  start();

  const chatgptTab = browser.openTab(NEW_CHAT.chatgpt);
  const conversationTab = browser.openTab(CONVERSATION);
  await realSleep(400);
  // A tab that showed a saved conversation stays excluded even after it moves to /new.
  browser.navigate(conversationTab.id, NEW_CHAT.claude);
  await realSleep(400);
  browser.fireAlarm();
  await realSleep(300);
  assert.deepEqual(server.claimAttempts, []);

  // Recovery: after the grace period the extension opens its own Claude tab.
  server.age(launchId, 15);
  browser.fireAlarm();
  const launch = await waitForPhase(browser, launchId);

  assert.deepEqual(browser.extensionCreates, [NEW_CHAT.claude]);
  assert.ok(![chatgptTab.id, conversationTab.id].includes(launch.tabId));
  assert.equal(launch.adoptedTab, false);
  assert.deepEqual(browser.messagesTo(chatgptTab.id), []);
  assert.deepEqual(browser.messagesTo(conversationTab.id), []);
});

test("ignores stale launches and tabs opened before the launch", async (t) => {
  const { browser, server, start } = setup(t);
  const staleId = server.addLaunch({ provider: "chatgpt", ageSeconds: 200 });
  start();

  const staleTab = browser.openTab(NEW_CHAT.chatgpt);
  await realSleep(400);
  browser.fireAlarm();
  await realSleep(300);
  assert.deepEqual(server.claimAttempts, [], "launches older than the auto-start window are not started");
  assert.deepEqual(browser.messagesTo(staleTab.id), []);
  server.launches.delete(staleId);

  // A tab opened well before the launch was not opened for it.
  const candidates = browser.session.get("candidateTabs");
  candidates[staleTab.id].at -= 30 * 1000;
  browser.session.set("candidateTabs", candidates);
  const freshId = server.addLaunch({ provider: "chatgpt" });
  browser.fireAlarm();
  await realSleep(300);
  assert.deepEqual(server.claimAttempts, []);

  server.age(freshId, 15);
  browser.fireAlarm();
  const launch = await waitForPhase(browser, freshId);
  assert.notEqual(launch.tabId, staleTab.id);
  assert.deepEqual(browser.extensionCreates, [NEW_CHAT.chatgpt]);
  assert.deepEqual(browser.messagesTo(staleTab.id), []);
});

test("duplicate tab events, polls, and clicks claim and prepare the launch once", async (t) => {
  const { browser, server, start } = setup(t);
  const launchId = server.addLaunch({ provider: "chatgpt" });
  start();

  const appTab = browser.openTab(NEW_CHAT.chatgpt);
  await until(() => browser.tabs.get(appTab.id).status === "complete");
  for (let index = 0; index < 5; index += 1) {
    browser.emit("tabs.onUpdated", appTab.id, { status: "complete" }, { ...browser.tabs.get(appTab.id) });
    browser.fireAlarm();
  }
  await browser.sendUi("cp:state", { refresh: true });
  const clicked = await browser.sendUi("cp:start-pending", { launchId });
  assert.equal(clicked.ok, true);
  const launch = await waitForPhase(browser, launchId);
  browser.fireAlarm();
  await realSleep(400);

  assert.equal(launch.tabId, appTab.id);
  assert.deepEqual(server.claimAttempts, [launchId]);
  assert.deepEqual(browser.extensionCreates, []);
  assert.equal(browser.messagesTo(appTab.id).filter((type) => type === "cp:insert").length, 1);
  assertNeverSends(browser);
});

test("prepares the exact prompt before uploading its lesson PDF", async (t) => {
  const { browser, server, start } = setup(t);
  server.options.hasPdf = true;
  start();
  const launchId = server.addLaunch({ provider: "chatgpt" });
  const appTab = browser.openTab(NEW_CHAT.chatgpt);
  await waitForPhase(browser, launchId);

  const actions = browser.messagesTo(appTab.id);
  assert.ok(actions.indexOf("cp:insert") < actions.indexOf("cp:attach"));
});

test("does not upload a lesson PDF when a different draft blocks prompt insertion", async (t) => {
  const { browser, server, start } = setup(t);
  server.options.hasPdf = true;
  browser.contentOverrides["cp:insert"] = () => ({ ok: false, error: "The message box already has other text." });
  start();
  const launchId = server.addLaunch({ provider: "chatgpt" });
  const appTab = browser.openTab(NEW_CHAT.chatgpt);
  const launch = await waitForPhase(browser, launchId, "needs-attention");

  assert.equal(launch.insert.state, "failed");
  assert.equal(browser.sent(appTab.id, "cp:attach").length, 0);
});

test("a later launch may replace only a prompt from another Coursepath launch", async (t) => {
  const { browser, server, start } = setup(t);
  start();
  const oldPrompt = "Teach the first Coursepath lesson.";
  const firstId = server.addLaunch({ provider: "chatgpt", prompt: oldPrompt });
  browser.openTab(NEW_CHAT.chatgpt);
  await waitForPhase(browser, firstId);

  const secondId = server.addLaunch({ provider: "chatgpt", prompt: "Teach the second Coursepath lesson." });
  const secondTab = browser.openTab(NEW_CHAT.chatgpt);
  await waitForPhase(browser, secondId);
  const insert = browser.sent(secondTab.id, "cp:insert")[0];

  assert.deepEqual(insert.replaceablePrompts, [oldPrompt]);
});

test("an app-opened tab seen before service-worker suspension is still reused", async (t) => {
  const { browser, server, start } = setup(t);
  const first = start();
  const appTab = browser.openTab(NEW_CHAT.chatgpt);
  await until(() => browser.tabs.get(appTab.id).status === "complete");
  await realSleep(400); // let the first worker's prompt check finish
  first.stop();

  // The worker restarts (alarm wake-up) with only chrome.storage.session state.
  start();
  const launchId = server.addLaunch({ provider: "chatgpt" });
  browser.fireAlarm();
  const launch = await waitForPhase(browser, launchId);

  assert.equal(launch.tabId, appTab.id);
  assert.deepEqual(browser.extensionCreates, []);
  assert.deepEqual(server.claimAttempts, [launchId]);
});

test("a restarted worker does not re-claim a launch another generation reserved", async (t) => {
  const { browser, server, start } = setup(t);
  server.options.claimDelayMs = 600; // the launch stays "pending" on the server meanwhile
  // Past the grace period, so only the persisted launch reservation stops a second claim.
  const launchId = server.addLaunch({ provider: "chatgpt", ageSeconds: 11 });
  const first = start();
  const appTab = browser.openTab(NEW_CHAT.chatgpt);
  await until(() => server.claimAttempts.length === 1);

  // The first generation stops receiving events; a new one wakes for the alarm and tab events.
  first.stop();
  start();
  browser.fireAlarm();
  browser.emit("tabs.onUpdated", appTab.id, { status: "complete" }, { ...browser.tabs.get(appTab.id) });
  await realSleep(900);

  assert.deepEqual(server.claimAttempts, [launchId]);
  assert.deepEqual(browser.extensionCreates, []);
});

test("recovery polling opens a tab when the app's tab never arrives", async (t) => {
  const { browser, server, start } = setup(t);
  const launchId = server.addLaunch({ provider: "chatgpt" });
  start();

  browser.fireAlarm();
  await realSleep(300);
  assert.deepEqual(server.claimAttempts, []);

  server.age(launchId, 12);
  browser.fireAlarm();
  const launch = await waitForPhase(browser, launchId);
  browser.fireAlarm();
  await realSleep(300);

  assert.deepEqual(browser.extensionCreates, [NEW_CHAT.chatgpt]);
  assert.equal(launch.tabId, browser.tabs.values().next().value.id);
  assert.equal(launch.adoptedTab, false);
  assert.deepEqual(server.claimAttempts, [launchId]);
});

test("side-panel launches open their own tab, and an app launch never takes it", async (t) => {
  const { browser, server, start } = setup(t);
  const appLaunchId = server.addLaunch({ provider: "chatgpt" });
  start();

  const started = await browser.sendUi("cp:start-fresh", {
    provider: "chatgpt",
    topic: { kind: "concept", paper_id: null, concept: "Entropy" },
  });
  assert.equal(started.ok, true);
  const panelLaunch = await waitForPhase(browser, started.launchId);
  await realSleep(400);
  assert.deepEqual(browser.extensionCreates, [NEW_CHAT.chatgpt]);
  assert.deepEqual(server.claimAttempts, [started.launchId], "the app launch did not take the extension's tab");

  // Even once the panel launch is dismissed and its tab is unbound, that tab stays the extension's own.
  const dismissed = await browser.sendUi("cp:dismiss-launch", { launchId: started.launchId });
  assert.equal(dismissed.ok, true);
  browser.fireAlarm();
  await realSleep(300);
  assert.deepEqual(server.claimAttempts, [started.launchId]);

  const appTab = browser.openTab(NEW_CHAT.chatgpt);
  const appLaunch = await waitForPhase(browser, appLaunchId);
  assert.equal(appLaunch.tabId, appTab.id);
  assert.notEqual(appLaunch.tabId, panelLaunch.tabId);
  assert.deepEqual(browser.extensionCreates, [NEW_CHAT.chatgpt]);
  assertNeverSends(browser);
});

// ---------------------------------------------------------------------------
// Linking, retry, attachment, and action idempotency
// ---------------------------------------------------------------------------

const CHATGPT_CHAT = "https://chatgpt.com/c/0f1e2d3c-4b5a-4968-8776-655443322110";
const CHATGPT_OLD = "https://chatgpt.com/c/11111111-2222-4333-8444-555555555555";

/** Start a side-panel launch and wait until it is ready in its own tab. */
async function readyPanelLaunch(browser) {
  const started = await browser.sendUi("cp:start-fresh", {
    provider: "chatgpt",
    topic: { kind: "concept", paper_id: null, concept: "Entropy" },
  });
  assert.equal(started.ok, true);
  const launch = await waitForPhase(browser, started.launchId);
  return { launchId: started.launchId, launch };
}

test("the token migrates out of chrome.storage.local and the worker still connects", async (t) => {
  const { browser, server, start } = setup(t);
  start();
  await readyPanelLaunch(browser);
  assert.equal(browser.local.has("bridgeToken"), false);
  const state = await browser.sendUi("cp:state", { refresh: true });
  assert.equal(state.paired, true);
  assert.equal(state.connection.ok, true);
  assert.equal(server.created.length, 1);
});

test("an older sidebar chat is never linked without an accepted send; it is offered as Save this chat?", async (t) => {
  const { browser, server, start } = setup(t);
  start();
  const { launchId, launch } = await readyPanelLaunch(browser);
  const tabId = launch.tabId;

  browser.pushUrl(tabId, CHATGPT_OLD);
  // Even a (buggy or stale) linkable claim without a prior send is refused.
  const reply = await browser.sendContent(tabId, "cp:conversation-linkable", { launchId, watchId: launch.watchId, url: CHATGPT_OLD });
  assert.equal(reply.accepted, false);
  assert.equal(reply.reason, "no-send");
  const after = browser.launches()[launchId];
  assert.equal(after.capturedUrl || null, null);
  assert.equal(after.url, null);
  assert.equal(after.savePrompt.url, CHATGPT_OLD);
  await realSleep(3300); // past the confirmation grace for the bare tab URL event
  assert.equal(browser.launches()[launchId].url, null);
  assert.deepEqual(server.results.filter((item) => item.ok), []);
});

test("a send then a new URL links once, even with duplicate URL events and confirmations", async (t) => {
  const { browser, server, start } = setup(t);
  start();
  const { launchId, launch } = await readyPanelLaunch(browser);
  const tabId = launch.tabId;
  const base = { launchId, watchId: launch.watchId };

  const sent = await browser.sendContent(tabId, "cp:send-observed", { ...base, url: NEW_CHAT.chatgpt });
  assert.equal(sent.accepted, true);
  browser.pushUrl(tabId, CHATGPT_CHAT);
  browser.pushUrl(tabId, CHATGPT_CHAT);
  const replies = await Promise.all([
    browser.sendContent(tabId, "cp:conversation-linkable", { ...base, url: CHATGPT_CHAT }),
    browser.sendContent(tabId, "cp:conversation-linkable", { ...base, url: CHATGPT_CHAT }),
    browser.sendContent(tabId, "cp:url-changed", { url: CHATGPT_CHAT }),
  ]);
  assert.deepEqual(replies.slice(0, 2).map((item) => item.accepted).sort(), [false, true]);
  const linked = await waitForPhase(browser, launchId, "linked");
  assert.equal(linked.url, CHATGPT_CHAT);
  browser.fireAlarm();
  await browser.sendContent(tabId, "cp:conversation-linkable", { ...base, url: CHATGPT_CHAT });
  await realSleep(200);
  assert.deepEqual(server.results.filter((item) => item.ok).map((item) => item.url), [CHATGPT_CHAT]);
});

test("a transient ChatGPT address may settle only on the current tab's verified URL", async (t) => {
  const { browser, start } = setup(t);
  start();
  const { launchId, launch } = await readyPanelLaunch(browser);
  const meta = { launchId, watchId: launch.watchId };
  const local = "https://chatgpt.com/c/local-chatgpt%3A00000000-1111-4222-8333-444444444444";
  await browser.sendContent(launch.tabId, "cp:send-observed", meta);
  browser.pushUrl(launch.tabId, CHATGPT_CHAT);
  const confirm = (url, frame) => browser.sendContent(launch.tabId, "cp:conversation-linkable", {...meta, url}, frame);
  assert.equal((await confirm(CHATGPT_OLD, local)).accepted, false);
  assert.equal((await confirm(CHATGPT_CHAT, CHATGPT_OLD)).accepted, false);
  assert.equal((await confirm(CHATGPT_CHAT, local)).accepted, true);
  assert.equal((await waitForPhase(browser, launchId, "linked")).url, CHATGPT_CHAT);
});

test("manual linking rejects changed tabs and never falls back to a background chat", async (t) => {
  const { browser, server, start } = setup(t);
  start();
  const tab = browser.openTab(CHATGPT_CHAT);
  await until(() => browser.tabs.get(tab.id).url === CHATGPT_CHAT);
  const save = () => browser.sendUi("cp:save-current", { topic: {kind: "concept", concept: "Bayes rule"}, expectedUrl: CHATGPT_CHAT });
  browser.pushUrl(tab.id, CHATGPT_OLD);
  assert.equal((await save()).ok, false);
  browser.pushUrl(tab.id, "https://example.org/");
  browser.openTab(CHATGPT_CHAT);
  await realSleep(50);
  assert.equal((await browser.sendUi("cp:state")).currentTab, null);
  assert.equal((await save()).ok, false);
  assert.equal(server.results.length, 0);
  browser.pushUrl(tab.id, CHATGPT_CHAT);
  assert.equal((await save()).ok, true);
  assert.equal(server.results[0].url, CHATGPT_CHAT);
});

test("a watch failure stops a launch before a prompt or PDF is added", async (t) => {
  const { browser, start } = setup(t);
  browser.contentOverrides["cp:watch"] = () => ({ok:false});
  start();
  const {launchId} = await browser.sendUi("cp:start-fresh", {
    provider:"chatgpt", topic:{kind:"concept", concept:"Bayes rule"}
  });
  const launch = await waitForPhase(browser, launchId, "needs-attention");
  assert.equal(browser.sent(launch.tabId, "cp:insert").length, 0);
  assert.match(launch.error, /watch/);
});

test("a stale watch (previous binding) cannot link, and a late URL is only offered", async (t) => {
  const { browser, start } = setup(t);
  start();
  const { launchId, launch } = await readyPanelLaunch(browser);
  const tabId = launch.tabId;
  const stale = await browser.sendContent(tabId, "cp:conversation-linkable", {
    launchId,
    watchId: "00000000-0000-4000-8000-000000000000",
    url: NEW_CHAT.chatgpt,
  });
  assert.equal(stale.accepted, false);

  await browser.sendContent(tabId, "cp:send-observed", { launchId, watchId: launch.watchId, url: NEW_CHAT.chatgpt });
  // Pretend the send happened long ago.
  const launches = browser.launches();
  launches[launchId].sentAt = new Date(Date.now() - 120 * 1000).toISOString();
  browser.session.set("launches", launches);
  browser.pushUrl(tabId, CHATGPT_CHAT);
  const late = await browser.sendContent(tabId, "cp:conversation-linkable", { launchId, watchId: launch.watchId, url: CHATGPT_CHAT });
  assert.equal(late.reason, "late");
  assert.equal(browser.launches()[launchId].url, null);
  assert.equal(browser.launches()[launchId].savePrompt.url, CHATGPT_CHAT);
});

test("Retry launch after the prompt was sent starts fresh: new tab, new watch, nothing re-sent to the old tab", async (t) => {
  const { browser, start } = setup(t);
  start();
  const { launchId, launch } = await readyPanelLaunch(browser);
  const oldTab = launch.tabId;
  await browser.sendContent(oldTab, "cp:send-observed", { launchId, watchId: launch.watchId, url: NEW_CHAT.chatgpt });
  const insertsBefore = browser.sent(oldTab, "cp:insert").length;

  const retried = await browser.sendUi("cp:retry-launch", { launchId });
  assert.equal(retried.ok, true);
  const fresh = await waitForPhase(browser, launchId);
  assert.notEqual(fresh.tabId, oldTab);
  assert.notEqual(fresh.watchId, launch.watchId);
  assert.equal(fresh.sentAt, null);
  assert.equal(browser.sent(oldTab, "cp:insert").length, insertsBefore);
  assert.equal(browser.sent(fresh.tabId, "cp:insert").length, 1);
  assert.deepEqual(browser.sent(oldTab, "cp:unwatch").map((item) => item.launchId), [launchId]);
  // The old binding can no longer link anything.
  const old = await browser.sendContent(oldTab, "cp:conversation-linkable", { launchId, watchId: launch.watchId, url: NEW_CHAT.chatgpt });
  assert.equal(old.accepted, false);
});

test("Retry launch also starts fresh when only the tab saw the send", async (t) => {
  const { browser, start } = setup(t);
  start();
  const { launchId, launch } = await readyPanelLaunch(browser);
  const oldTab = launch.tabId;
  browser.contentOverrides["cp:probe"] = (tab) => ({
    ok: true,
    url: tab.url,
    composerFound: true,
    watch: tab.id === oldTab ? { launchId, watchId: launch.watchId, sent: true, done: false } : null,
  });
  await browser.sendUi("cp:retry-launch", { launchId });
  const fresh = await waitForPhase(browser, launchId);
  assert.notEqual(fresh.tabId, oldTab);
});

test("Retry launch reloads launch data that never loaded", async (t) => {
  const { browser, server, start } = setup(t);
  server.options.dataFailures = 1;
  start();
  const started = await browser.sendUi("cp:start-fresh", {
    provider: "chatgpt",
    topic: { kind: "concept", paper_id: null, concept: "Entropy" },
  });
  await waitForPhase(browser, started.launchId, "failed");
  const retried = await browser.sendUi("cp:retry-launch", { launchId: started.launchId });
  assert.equal(retried.ok, true);
  const launch = await waitForPhase(browser, started.launchId);
  assert.equal(browser.sent(launch.tabId, "cp:insert").length, 1);
});

test("an unverified PDF hand-over is never repeated without explicit confirmation", async (t) => {
  const { browser, server, start } = setup(t);
  server.options.hasPdf = true;
  browser.contentOverrides["cp:attach"] = () => ({ ok: false, uncertain: true, method: "input", error: "Attachment may already be present" });
  start();
  const started = await browser.sendUi("cp:start-fresh", {
    provider: "chatgpt",
    topic: { kind: "concept", paper_id: null, concept: "Entropy" },
  });
  const launch = await waitForPhase(browser, started.launchId, "needs-attention");
  const tabId = launch.tabId;
  assert.equal(launch.attach.state, "uncertain");
  assert.equal(browser.sent(tabId, "cp:attach").length, 1);

  await browser.sendUi("cp:retry-launch", { launchId: started.launchId });
  const unconfirmed = await browser.sendUi("cp:retry-attach", { launchId: started.launchId });
  assert.equal(unconfirmed.ok, false);
  assert.equal(unconfirmed.code, "confirm");
  assert.equal(browser.sent(tabId, "cp:attach").length, 1, "neither Retry launch nor an unconfirmed retry re-attached");

  browser.contentOverrides["cp:attach"] = () => ({ ok: true, method: "input", verified: "confirmed" });
  const confirmed = await browser.sendUi("cp:retry-attach", { launchId: started.launchId, confirmed: true });
  assert.equal(confirmed.ok, true);
  const attaches = browser.sent(tabId, "cp:attach");
  assert.equal(attaches.length, 2);
  assert.equal(attaches[0].force, false);
  assert.equal(attaches[1].force, true);
  assert.equal(browser.launches()[started.launchId].attach.state, "done");
});

test("a lost answer after the PDF was handed to the tab counts as unconfirmed, not failed", async (t) => {
  const { browser, server, start } = setup(t);
  server.options.hasPdf = true;
  browser.contentOverrides["cp:attach"] = () => {
    throw new Error("The message port closed before a response was received.");
  };
  start();
  const started = await browser.sendUi("cp:start-fresh", {
    provider: "chatgpt",
    topic: { kind: "concept", paper_id: null, concept: "Entropy" },
  });
  const launch = await waitForPhase(browser, started.launchId, "needs-attention");
  assert.equal(launch.attach.state, "uncertain");
  const retry = await browser.sendUi("cp:retry-attach", { launchId: started.launchId });
  assert.equal(retry.code, "confirm");
  assert.equal(browser.sent(launch.tabId, "cp:attach").length, 1);
});

test("double clicks on Start fresh and on launch actions act once", async (t) => {
  const { browser, server, start } = setup(t);
  start();
  const payload = { provider: "chatgpt", topic: { kind: "concept", paper_id: null, concept: "Entropy" } };
  const [first, second] = await Promise.all([browser.sendUi("cp:start-fresh", payload), browser.sendUi("cp:start-fresh", payload)]);
  assert.equal(first.launchId, second.launchId);
  const third = await browser.sendUi("cp:start-fresh", payload);
  assert.equal(third.launchId, first.launchId, "a repeat right after still joins");
  assert.equal(server.created.length, 1);
  const launch = await waitForPhase(browser, first.launchId);

  await Promise.all([
    browser.sendUi("cp:insert-only", { launchId: first.launchId }),
    browser.sendUi("cp:insert-only", { launchId: first.launchId }),
    browser.sendUi("cp:retry-launch", { launchId: first.launchId }),
    browser.sendUi("cp:retry-launch", { launchId: first.launchId }),
  ]);
  // Initial insert + at most one per distinct action (insert-only, retry), never per click.
  assert.ok(browser.sent(launch.tabId, "cp:insert").length <= 3);
  assert.equal(browser.extensionCreates.length, 1);

  const dismissals = await Promise.all([
    browser.sendUi("cp:dismiss-launch", { launchId: first.launchId }),
    browser.sendUi("cp:dismiss-launch", { launchId: first.launchId }),
  ]);
  assert.ok(dismissals.every((item) => item.ok));
  assert.equal(server.results.filter((item) => item.ok === false).length, 1);
});
