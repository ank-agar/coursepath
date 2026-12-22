// Run with node --test tests/launch.test.js. No browser or local server needed.
const { test } = require("node:test");
const assert = require("node:assert/strict");
const vm = require("node:vm");
const fs = require("node:fs");
const BridgeUI = require("../static/bridge-ui.js");

const source = fs.readFileSync(require.resolve("../static/app.js"), "utf8");
function fixture() {
  const events = [];
  const nodes = {};
  const saved = new Map();
  const el = id => nodes[id] ??= { value: "", focus() {}, select() {}, querySelectorAll: () => [] };
  const app = vm.createContext({
    BridgeUI, el, handoffDialog: { open: true }, JSON_HEADERS: {},
    bridgeConversations: () => [{id: "prior"}],
    state: { activeTopic: { topic: BridgeUI.conceptTopic("paper", "Entropy") }, bridge: { paired: false } },
    localStorage: { getItem: key => saved.get(key), setItem: (key, value) => saved.set(key, value) },
    navigator: { clipboard: { writeText: text => events.push(["copy", text]) } },
    openExternalUrl: url => events.push(["open", url]),
    request: async (url, options) => {
      events.push([url, JSON.parse(options.body).prompt]);
      return { launch: {} };
    },
    savePreferredProvider() {}, toast() {}, setBrowserChatStatus() {}, renderBrowserChatChoices() {},
  });
  vm.runInContext(source.slice(source.indexOf("const STYLE_FEATURES"), source.indexOf("function draftKey")) +
    source.slice(source.indexOf("function showPromptWarning"), source.indexOf("function findSavedConversation")), app);
  app.state.launchTeachingStyle = app.styleFromPreset();
  return { app, events, preview: el("launchPromptPreview") };
}

test("style changes preserve edits and update extra instructions once", () => {
  const { app } = fixture();
  const initial = app.styleFromPreset("straight-explanation");
  const next = { ...initial, features: { diagrams: true }, custom: "Use geometry" };
  const text = "- Goal: My own goal\n\nStart now.";
  const prompt = app.updateLaunchPrompt(text, initial, next);
  const updated = app.updateLaunchPrompt(prompt, next, { ...next, custom: "Use algebra", features: {} });
  assert.equal(updated, "- Goal: My own goal\n\nTeaching instructions:\n- Use algebra\n\nStart now.");
});

test("course preferences exclude lesson-specific text", () => {
  const { app } = fixture();
  app.state.activeTopic.topic = { kind: "sections", course_id: "a" };
  app.el("launchStyleDepth").value = "prerequisite";
  app.el("launchStyleCustom").value = "Just once";
  app.styleEditorChanged("launch");
  assert.equal(app.courseTeachingStyle("a").depth, "prerequisite");
  assert.equal(app.courseTeachingStyle("a").features.diagrams, false);
  assert.equal(app.courseTeachingStyle("a").custom, "");
  assert.equal(app.courseTeachingStyle("b").depth, "full-course");
});

test("manual launch copies first, paired launch posts first, neither puts text in a URL", async () => {
  const { app, events, preview } = fixture();
  preview.value = "Line 1\n\nMy own prompt";
  await app.startFreshBrowserChat("claude");
  app.state.bridge.paired = true;
  await app.startFreshBrowserChat("chatgpt");
  assert.ok(app.state.activeTopic.waitingForLink.has("prior"));
  assert.deepEqual(events, [
    ["copy", preview.value], ["open", "https://claude.ai/new"],
    ["/api/bridge/launches", preview.value], ["open", "https://chatgpt.com/"],
  ]);
});

test("clipboard failure, empty and oversized prompts never open the provider", async () => {
  const { app, events, preview } = fixture();
  app.navigator.clipboard.writeText = () => { throw new Error("unavailable"); };
  preview.value = "Prompt";
  await app.startFreshBrowserChat("claude");
  assert.match(app.el("launchPromptWarning").textContent, /manually/);
  app.state.bridge.paired = true;
  for (const text of [" ", "x".repeat(30001)]) {
    preview.value = text;
    await app.startFreshBrowserChat("claude");
  }
  assert.deepEqual(events, []);
});
