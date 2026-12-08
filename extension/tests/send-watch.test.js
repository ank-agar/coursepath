"use strict";
/* The content script's send watcher: when a provider tab's new conversation may be linked. */
const test = require("node:test");
const assert = require("node:assert/strict");
const SendWatch = require("../content/send-watch.js");

const NEW = "https://chatgpt.com/";
const CHAT = "https://chatgpt.com/c/0f1e2d3c-4b5a-4968-8776-655443322110";
const OLD = "https://chatgpt.com/c/11111111-2222-4333-8444-555555555555";

function armed() {
  const watcher = SendWatch.create({ provider: "chatgpt" });
  watcher.arm({ launchId: "L1", watchId: "W1", url: NEW });
  return watcher;
}

const types = (events) => events.map((item) => item.type);

test("an older sidebar chat before any send is unconfirmed, never linkable", () => {
  const watcher = armed();
  const events = watcher.url({ url: OLD, presence: "missing", now: 1000 });
  assert.deepEqual(types(events), ["unconfirmed"]);
  assert.equal(events[0].reason, "no-send");
  assert.equal(watcher.status().done, false);
});

test("a click outside the composer after Send cancels it, so a sidebar chat is not linked", () => {
  const watcher = armed();
  watcher.send({ url: NEW, presence: "full", now: 0 });
  watcher.interrupt("click", 100);
  const events = watcher.url({ url: OLD, presence: "empty", now: 200 });
  assert.deepEqual(types(events), ["unconfirmed"]);
  assert.equal(events[0].reason, "click");
});

test("Enter with an unrelated or empty composer does not count as the prepared send", () => {
  for (const presence of ["empty", "other", "missing"]) {
    const watcher = armed();
    watcher.send({ url: NEW, presence, now: 0 });
    assert.equal(watcher.status().pending, false, presence);
    assert.deepEqual(types(watcher.url({ url: CHAT, presence: "empty", now: 100 })), ["unconfirmed"]);
  }
});

test("a send from a saved conversation page never arms a link", () => {
  const watcher = SendWatch.create({ provider: "chatgpt" });
  watcher.arm({ launchId: "L1", watchId: "W1", url: OLD });
  watcher.send({ url: OLD, presence: "full", now: 0 });
  assert.equal(watcher.status().pending, false);
});

test("send, composer clears, new URL shortly after: linkable once", () => {
  const watcher = armed();
  watcher.send({ url: NEW, presence: "full", now: 0 });
  assert.deepEqual(types(watcher.composer({ presence: "empty", now: 300 })), ["sent"]);
  const events = watcher.url({ url: CHAT, presence: "empty", now: 1500 });
  assert.deepEqual(types(events), ["linkable"]);
  assert.equal(events[0].url, CHAT);
  assert.equal(events[0].watchId, "W1");
  // Duplicate URL notices and later moves are ignored once done.
  assert.deepEqual(watcher.url({ url: CHAT, presence: "empty", now: 1600 }), []);
  assert.deepEqual(watcher.url({ url: OLD, presence: "empty", now: 1700 }), []);
  assert.equal(watcher.status().done, true);
});

test("URL before the composer clears links only if it clears within the short window", () => {
  const quick = armed();
  quick.send({ url: NEW, presence: "full", now: 0 });
  assert.deepEqual(quick.url({ url: CHAT, presence: "full", now: 500 }), []);
  assert.deepEqual(types(quick.composer({ presence: "empty", now: 900 })), ["sent", "linkable"]);

  const slow = armed();
  slow.send({ url: NEW, presence: "full", now: 0 });
  slow.url({ url: CHAT, presence: "full", now: 500 });
  const events = slow.tick(500 + SendWatch.WINDOWS.clearAfterUrlMs + 1);
  assert.deepEqual(types(events), ["unconfirmed"]);
  assert.equal(events[0].reason, "not-cleared");
});

test("a new URL long after the send is unconfirmed", () => {
  const watcher = armed();
  watcher.send({ url: NEW, presence: "full", now: 0 });
  watcher.composer({ presence: "empty", now: 200 });
  const events = watcher.url({ url: CHAT, presence: "empty", now: SendWatch.WINDOWS.urlWithinMs + 1000 });
  assert.deepEqual(types(events), ["unconfirmed"]);
  assert.equal(events[0].reason, "late");
});

test("back/forward between send and URL cancels the link", () => {
  const watcher = armed();
  watcher.send({ url: NEW, presence: "full", now: 0 });
  watcher.composer({ presence: "empty", now: 200 });
  const events = watcher.url({ url: OLD, presence: "empty", now: 400, traverse: true });
  assert.deepEqual(types(events), ["unconfirmed"]);
});

test("re-arming with the same watch keeps state; a new watchId starts fresh", () => {
  const watcher = armed();
  watcher.send({ url: NEW, presence: "full", now: 0 });
  watcher.composer({ presence: "empty", now: 100 });
  watcher.url({ url: CHAT, presence: "empty", now: 200 });
  watcher.arm({ launchId: "L1", watchId: "W1", url: CHAT });
  assert.equal(watcher.status().done, true);
  watcher.arm({ launchId: "L1", watchId: "W2", url: NEW });
  assert.deepEqual(watcher.status(), { armed: true, launchId: "L1", watchId: "W2", pending: false, sent: false, done: false });
});
