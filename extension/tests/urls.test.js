"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const Urls = require("../lib/urls.js");

const CHATGPT_ID = "6751a2b3-1c2d-4e5f-8a9b-0c1d2e3f4a5b";
const CLAUDE_ID = "0f1e2d3c-4b5a-4968-8776-655443322110";

// These cases mirror CanonicalUrlTests in tests/test_bridge.py.
test("accepts exact conversation paths and canonicalizes them", () => {
  const cases = [
    [`https://chatgpt.com/c/${CHATGPT_ID}`, "chatgpt", `https://chatgpt.com/c/${CHATGPT_ID}`],
    [`https://chatgpt.com/c/${CHATGPT_ID.toUpperCase()}/`, "chatgpt", `https://chatgpt.com/c/${CHATGPT_ID}`],
    [`https://chatgpt.com/c/${CHATGPT_ID}?model=gpt#x`, "chatgpt", `https://chatgpt.com/c/${CHATGPT_ID}`],
    [`https://chatgpt.com/g/g-p-67ab12-study/c/${CHATGPT_ID}`, "chatgpt", `https://chatgpt.com/c/${CHATGPT_ID}`],
    [`  https://claude.ai/chat/${CLAUDE_ID}  `, "claude", `https://claude.ai/chat/${CLAUDE_ID}`],
    [`https://CLAUDE.ai/chat/${CLAUDE_ID}?utm=mobile`, "claude", `https://claude.ai/chat/${CLAUDE_ID}`],
  ];
  for (const [raw, provider, url] of cases) {
    const parsed = Urls.canonicalConversationUrl(raw);
    assert.ok(parsed, raw);
    assert.equal(parsed.provider, provider, raw);
    assert.equal(parsed.url, url, raw);
  }
});

test("rejects everything the server rejects", () => {
  const rejected = [
    "",
    `http://chatgpt.com/c/${CHATGPT_ID}`,
    `https://www.chatgpt.com/c/${CHATGPT_ID}`,
    `https://chat.openai.com/c/${CHATGPT_ID}`,
    `https://chatgpt.com.evil.example/c/${CHATGPT_ID}`,
    `https://user@chatgpt.com/c/${CHATGPT_ID}`,
    `https://chatgpt.com:443/c/${CHATGPT_ID}`,
    `https://chatgpt.com/share/${CHATGPT_ID}`,
    "https://chatgpt.com/c/not-a-conversation",
    `https://chatgpt.com/c/${CHATGPT_ID}/extra`,
    `https://chatgpt.com//c/${CHATGPT_ID}`,
    "https://chatgpt.com/",
    `https://claude.ai/chat/${CLAUDE_ID}/extra`,
    `https://claude.ai/project/${CLAUDE_ID}`,
    `https://claude.ai/share/${CLAUDE_ID}`,
    "https://claude.ai/new",
    `https://claude.ai/chat/${CLAUDE_ID} x`,
    `https://claude.ai\\chat/${CLAUDE_ID}`,
    `javascript://claude.ai/chat/${CLAUDE_ID}`,
    `https://chatgpt.com/x/../c/${CHATGPT_ID}`,
    `https://claude.ai./chat/${CLAUDE_ID}`,
    null,
    42,
  ];
  for (const raw of rejected) assert.equal(Urls.canonicalConversationUrl(raw), null, String(raw));
});

test("rejects a provider mismatch", () => {
  assert.equal(Urls.canonicalConversationUrl(`https://claude.ai/chat/${CLAUDE_ID}`, "chatgpt"), null);
  assert.ok(Urls.canonicalConversationUrl(`https://claude.ai/chat/${CLAUDE_ID}`, "claude"));
});

test("providerForUrl requires exact https host without credentials or port", () => {
  assert.equal(Urls.providerForUrl("https://chatgpt.com/"), "chatgpt");
  assert.equal(Urls.providerForUrl("https://claude.ai/new"), "claude");
  const rejected = [
    "http://chatgpt.com/",
    "https://chatgpt.com:8443/",
    "https://a@claude.ai/",
    "https://claude.ai.evil.example/",
    "https://evil.example/?https://claude.ai/",
    "chrome-extension://abc/claude.ai",
  ];
  for (const raw of rejected) assert.equal(Urls.providerForUrl(raw), null, raw);
});

test("new-chat, temporary-chat, and sign-in detection", () => {
  assert.ok(Urls.isNewChatUrl("https://chatgpt.com/", "chatgpt"));
  assert.ok(Urls.isNewChatUrl("https://chatgpt.com/?model=gpt-5", "chatgpt"));
  assert.ok(Urls.isNewChatUrl("https://claude.ai/new", "claude"));
  assert.ok(!Urls.isNewChatUrl("https://claude.ai/new", "chatgpt"));
  assert.ok(!Urls.isNewChatUrl(`https://claude.ai/chat/${CLAUDE_ID}`, "claude"));

  assert.ok(Urls.isTemporaryChatUrl("https://chatgpt.com/?temporary-chat=true"));
  assert.ok(!Urls.isTemporaryChatUrl("https://chatgpt.com/?temporary-chat=false"));
  assert.ok(Urls.isTemporaryChatUrl("https://claude.ai/new?incognito"));
  assert.ok(!Urls.isTemporaryChatUrl("https://claude.ai/new"));
  assert.ok(!Urls.isTemporaryChatUrl("https://evil.example/?temporary-chat=true"));

  assert.ok(Urls.isSignInUrl("https://claude.ai/login?returnTo=%2Fnew"));
  assert.ok(Urls.isSignInUrl("https://auth.openai.com/log-in"));
  assert.ok(Urls.isSignInUrl("https://chatgpt.com/auth/login"));
  assert.ok(!Urls.isSignInUrl("https://claude.ai/new"));
  assert.ok(!Urls.isSignInUrl("https://claude.ai/loginx"));
});

test("open_url must equal the fixed new-chat URL", () => {
  assert.ok(Urls.isExpectedOpenUrl("chatgpt", "https://chatgpt.com/"));
  assert.ok(Urls.isExpectedOpenUrl("claude", "https://claude.ai/new"));
  assert.ok(!Urls.isExpectedOpenUrl("claude", "https://claude.ai/new?x=1"));
  assert.ok(!Urls.isExpectedOpenUrl("chatgpt", "https://evil.example/"));
  assert.ok(!Urls.isExpectedOpenUrl("gemini", "https://gemini.google.com/"));
});

test("tab patterns target only the exact conversation", () => {
  assert.deepEqual(Urls.conversationTabPatterns(`https://claude.ai/chat/${CLAUDE_ID}`), [
    `https://claude.ai/chat/${CLAUDE_ID}*`,
  ]);
  assert.deepEqual(Urls.conversationTabPatterns(`https://chatgpt.com/c/${CHATGPT_ID}`), [
    `https://chatgpt.com/c/${CHATGPT_ID}*`,
    `https://chatgpt.com/g/*/c/${CHATGPT_ID}*`,
  ]);
  assert.deepEqual(Urls.conversationTabPatterns("https://evil.example/"), []);
});
