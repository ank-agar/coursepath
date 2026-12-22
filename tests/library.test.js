// Run with node --test tests/library.test.js.
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const vm = require("node:vm");
const BridgeUI = require("../static/bridge-ui.js");

const library = fs.readFileSync(require.resolve("../static/library.js"), "utf8");
const app = fs.readFileSync(require.resolve("../static/app.js"), "utf8");
const chat = {
  id: "bc-abcdef012345", provider: "claude", archived: false,
  topic: { kind: "sections", course_id: "c1", section_ids: ["s1"] },
  title: "First lesson", purpose: "Worked examples",
  url: "https://claude.ai/chat/12345678-1234-1234-1234-123456789abc",
};

function fixture() {
  const calls = [];
  const nodes = {};
  const el = id => nodes[id] ??= {
    reset() {}, close() { this.open = false; }, showModal() { this.open = true; },
    replaceChildren(...options) { this.value = options[0]?.value || ""; },
  };
  const state = {
    view: { type: "home", id: null },
    data: {
      papers: [],
      courses: [
        { id: "c1", code: "CS1", name: "Algorithms", sections: [
          { id: "s1", title: "Graphs", status: "studying" },
          { id: "s2", title: "Sorting", status: "studying" },
        ] },
        { id: "c2", code: "CS2", name: "Systems", sections: [{ id: "s3", title: "Memory" }] },
      ],
      bridge_conversations: [chat, { ...chat, id: "bc-012345abcdef", provider: "chatgpt", archived: true, title: "Earlier work" }],
    },
  };
  const ctx = vm.createContext({
    state, el, BridgeUI, JSON_HEADERS: {}, main: { scrollTop: 0, querySelector: el },
    document: { querySelector: () => null },
    window: { coursepathShowSection: id => calls.push([state.view.id, id]) },
    Option: function (name, value) { this.value = value; },
    render() {}, toast() {}, loadState() {}, statusLabel: String, escapeHtml: String,
    bridgeConversations: () => state.data.bridge_conversations,
    request: async (url, options) => {
      calls.push([options.method, url, JSON.parse(options.body)]);
      return { created: true };
    },
  });
  vm.runInContext(library + "\n" + app.slice(app.indexOf("function navigate("), app.indexOf("let stateLoadInFlight")), ctx);
  return { ctx, state, calls, el };
}

test("link uses the selected course section and edit updates just the saved chat", async () => {
  const { ctx, calls, el } = fixture();
  const submit = () => el("chatLinkForm").onsubmit({ preventDefault() {} });
  ctx.editChatLink();
  el("chatLinkCourse").value = "c2";
  el("chatLinkCourse").onchange();
  el("chatLinkUrl").value = chat.url;
  el("chatLinkName").value = "  Memory review  ";
  await submit();
  ctx.editChatLink(chat);
  el("chatLinkNote").value = "  Practice again  ";
  await submit();
  assert.deepEqual(calls, [
    ["POST", "/api/bridge/conversations", {
      url: chat.url, title: "Memory review", provider: "claude",
      topic: { kind: "sections", course_id: "c2", section_ids: ["s3"] },
    }],
    ["POST", "/api/bridge/conversations/" + chat.id,
      { url: chat.url, title: chat.title, purpose: "Practice again" }],
  ]);
});

test("a rejected edit keeps the form open for correction", async () => {
  const { ctx, el } = fixture();
  ctx.request = async () => { throw new Error("That conversation is already linked to this topic"); };
  ctx.editChatLink(chat);
  await el("chatLinkForm").onsubmit({ preventDefault() {} });
  assert.match(el("chatLinkError").textContent, /already linked/);
  assert.equal(el("chatLinkDialog").open, true);
  assert.equal(el("saveChatLink").disabled, false);
});

test("chat search combines notes, course, provider and archive status", () => {
  const { ctx, el } = fixture();
  ctx.renderChatLibrary();
  const filter = el(".library-filters").oninput;
  el("filterChats").value = "EXAMPLES graphs cs1";
  filter();
  assert.match(el("libraryChats").innerHTML, /First lesson/);
  assert.doesNotMatch(el("libraryChats").innerHTML, /Earlier work/);
  el("filterProvider").value = "chatgpt";
  filter();
  assert.doesNotMatch(el("libraryChats").innerHTML, /data-open-chat/);
  el("filterArchived").checked = true;
  filter();
  assert.match(el("libraryChats").innerHTML, /Earlier work/);
  assert.match(el("libraryChats").innerHTML, /Restore/);
});

test("continue avoids duplicates, section search opens the right course, and history restores scroll", () => {
  const { ctx, calls, state, el } = fixture();
  const home = ctx.renderContinue();
  assert.match(home, /data-resume-study="s2"/);
  assert.doesNotMatch(home, /data-resume-study="s1"|Earlier work/);
  ctx.main.scrollTop = 210;
  ctx.libraryEntries().find(entry => entry.name === "Memory").open();
  assert.deepEqual(calls, [["c2", "s3"]]);
  ctx.main.scrollTop = 440;
  ctx.stepHistory(-1);
  assert.equal(state.view.type, "home");
  assert.equal(ctx.main.scrollTop, 210);
  ctx.stepHistory(1);
  assert.equal(state.view.id, "c2");
  assert.equal(ctx.main.scrollTop, 440);
  ctx.stepHistory(-1);
  ctx.navigate("chats");
  assert.equal(el("goForward").disabled, true);
});
