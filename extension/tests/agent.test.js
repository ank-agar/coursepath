"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const vm = require("node:vm");
const Dom = require("../content/dom.js");

const prompt = "Teach this lesson using the excerpt. Pause after each example and check my answers.";
const conversation = "https://chatgpt.com/c/abcdef12-3456-7890-abcd-ef1234567890";

async function fixture() {
  const events = {};
  const page = { draft: { value: "" }, writes: 0, links: [] };
  const runtime = {
    id: "test",
    onMessage: { addListener(fn) { page.receive = fn; } },
    async sendMessage(message) {
      if (message.type === "cp:conversation-linkable") {
        page.links.push(message);
        if (page.links.length === 1) return { ok: true, accepted: false, reason: page.rejection };
      }
      return { ok: true, accepted: true };
    },
  };
  const win = {
    addEventListener(name, fn) { events[name] = fn; },
    removeEventListener(name) { delete events[name]; },
  };
  win.top = win;
  const write = (editor, value) => { page.writes++; editor.value = value; return true; };
  const location = { href: "https://chatgpt.com/" };
  const ctx = vm.createContext({
    window: win, document: {}, location, chrome: { runtime },
    CoursepathUrls: require("../lib/urls.js"), CoursepathBytes: {},
    CoursepathSendWatch: require("../content/send-watch.js"),
    CoursepathProviders: { chatgpt: {
      id: "chatgpt", label: "ChatGPT", selectors: { composer: ["editor"], sendButton: ["button#composer-submit-button", "button"] },
      insertOrder: ["first", "fallback"],
    } },
    CoursepathDom: {
      ...Dom, firstVisible: (_, list) => list ? page.draft : null, isEditableComposer: () => true,
      closestContainer: () => null, queryAll: () => [], composerText: editor => editor.value,
      clearComposer(editor) { editor.value = ""; }, insertStrategies: { first: write, fallback: write },
      waitFor: async check => check(),
    },
    setInterval(fn, ms) { if (ms === 500) page.poll = fn; return ms; },
    clearInterval() {},
    setTimeout(fn) { queueMicrotask(() => { page.duringWait?.(); fn(); }); },
  });
  page.draft.contains = target => target === page.draft;
  page.enter = () => events.keydown({ key: "Enter", isTrusted: true, target: page.draft });
  page.click = button => events.click({
    target: { closest: selector => selector === "button" || selector === "button#" + button.id ? button : null },
    isTrusted: true,
  });
  page.syntheticRoute = url => { location.href = url; events.popstate({ isTrusted: false }); };
  page.visit = url => { location.href = url; page.poll(); };
  page.request = (type, fields) => new Promise(resolve =>
    page.receive({ type, launchId: "lesson", ...fields }, { id: runtime.id }, resolve));
  page.insert = () => page.request("cp:insert", { text: prompt, replaceablePrompts: ["Prior lesson."] });
  vm.runInContext(fs.readFileSync(require.resolve("../content/agent.js"), "utf8"), ctx);
  await page.request("cp:watch", { watchId: "watch", prompt });
  return page;
}

test("partial, duplicated, punctuation-only and edited prior drafts remain untouched", async () => {
  const page = await fixture();
  for (const draft of [prompt + " My notes", prompt + "\n" + prompt, "?!", "Prior lesson?"]) {
    page.draft.value = draft;
    assert.equal((await page.insert()).ok, false);
    assert.equal(page.draft.value, draft);
  }
  assert.equal(page.writes, 0);
  page.draft.value = "Prior lesson.";
  assert.equal((await page.insert()).ok, true);
  assert.equal(page.draft.value, prompt);
});

test("sending during editor settle prevents reinsertion on a still-blank URL", async () => {
  const page = await fixture();
  page.duringWait = () => { page.enter(); page.draft.value = ""; };
  assert.equal((await page.insert()).ok, false);
  assert.equal(page.writes, 1);
  assert.equal(page.draft.value, "");
});

test("a remounted composer with another draft supersedes the detached editor", async () => {
  const page = await fixture();
  page.duringWait = () => { page.draft = { value: "Restored draft" }; };
  assert.equal((await page.insert()).ok, false);
  assert.equal(page.writes, 1);
  assert.equal(page.draft.value, "Restored draft");
});

test("trusted Send outside the inner composer survives a synthetic route notification", async () => {
  for (const control of [{ id: "composer-submit-button" }, { form: { contains: () => true } }]) {
    const page = await fixture();
    page.draft.value = prompt;
    page.click({ ...control, isConnected: true });
    page.draft.value = "";
    page.syntheticRoute(conversation);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(page.links.length, 1);
  }
});

test("only retry a transient mismatched sender URL on the same conversation", async () => {
  for (const [reason, moved, expected] of [["url-mismatch", false, 2], ["url-mismatch", true, 1], ["stale", false, 1]]) {
    const page = await fixture();
    page.rejection = reason;
    page.draft.value = prompt;
    page.enter();
    page.draft.value = "";
    page.visit(conversation);
    if (moved) page.duringWait = () => page.visit("https://chatgpt.com/");
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(page.links.length, expected);
    assert.ok(page.links.every(message => message.url === conversation && message.watchId === "watch"));
  }
});
