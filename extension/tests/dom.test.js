"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const Dom = require("../content/dom.js");

const PROMPT = [
  "Teach me the assigned course material using the PDF excerpt attached to this message.",
  "",
  "# Course and goal",
  "",
  "- Course: CS 101 \u2014 Synthetic Course",
  "- Goal: understand the assigned material well enough to explain it, reason with it, and apply it.",
  "- Teach interactively in coherent pieces and pause for my answers before moving on.",
  "",
  "# Assigned material",
  "",
  "- `cs-3` \u2014 Lecture 3 Induction (PDF pages 11–15)",
  "",
  "Start the lesson now.",
].join("\n");

test("loose text ignores markdown and whitespace formatting", () => {
  assert.equal(Dom.looseText("# Title\n\n- **Bold**  item \u2014  x"), "title bold item x");
  assert.equal(Dom.looseText("Ünïcode text"), "ünïcode text");
});

test("prompt presence is classified for idempotent insertion", () => {
  const fingerprint = Dom.promptFingerprint(PROMPT);
  // How a rich editor might render it: headings and bullets lose their markers.
  const rendered = PROMPT.replace(/^# /gm, "").replace(/^- /gm, "• ").replace(/`/g, "");
  assert.equal(Dom.promptPresence("", fingerprint), "empty");
  assert.equal(Dom.promptPresence("\n  \n", fingerprint), "empty");
  assert.equal(Dom.promptPresence(PROMPT, fingerprint), "full");
  assert.equal(Dom.promptPresence(rendered, fingerprint), "full");
  assert.equal(Dom.promptPresence(`${PROMPT}\n${PROMPT}`, fingerprint), "duplicate");
  assert.equal(Dom.promptPresence(PROMPT.slice(0, 200), fingerprint), "partial");
  assert.equal(Dom.promptPresence("my own draft question", fingerprint), "other");
});

test("short prompts still fingerprint", () => {
  const fingerprint = Dom.promptFingerprint("Explain Bayes rule.");
  assert.equal(fingerprint.head, "explain bayes rule");
  assert.equal(Dom.promptPresence("Explain Bayes rule.", fingerprint), "full");
  assert.equal(Dom.promptPresence("Explain Bayes rule. Explain Bayes rule.", fingerprint), "duplicate");
});

test("only an exact previous Coursepath prompt is a replaceable draft", () => {
  const old = PROMPT.replace("Lecture 3 Induction", "Lecture 2 Recursion");
  assert.equal(Dom.matchesKnownPrompt(old, [old]), true);
  assert.equal(Dom.matchesKnownPrompt(old.replace(/^# /gm, ""), [old]), true);
  assert.equal(Dom.matchesKnownPrompt("my own draft question", [old]), false);
  assert.equal(Dom.matchesKnownPrompt(PROMPT, []), false);
});

test("similar Coursepath prompts with different assigned material are not the same prompt", () => {
  const first = `${PROMPT}\nAssigned material: pages 1–5, introduction`;
  const second = `${PROMPT}\nAssigned material: pages 85–92, neural networks`;
  assert.equal(Dom.promptPresence(second, Dom.promptFingerprint(first)), "partial");
  assert.equal(Dom.matchesKnownPrompt(second, [first]), false);
});

test("attachment indicators match the exact file or a truncated name", () => {
  const name = "coursepath-cs-test-pages-11-15.pdf";
  assert.ok(Dom.namesFile("PDF coursepath-cs-test-pages-11-15.pdf Remove", name));
  assert.ok(Dom.namesFile("coursepath-cs-test-pages-11-15 PDF", name));
  assert.ok(!Dom.namesFile("coursepath-cs-test-pages-16-20.pdf", name));
  assert.ok(Dom.namesFilePrefix("coursepath-cs-tes…pdf", name));
  assert.ok(!Dom.namesFilePrefix("other.pdf", name));
  assert.ok(!Dom.namesFile("anything", ""));
});

test("file inputs are ranked for PDFs and image-only inputs are skipped", () => {
  const input = (accept, extra = {}) => ({
    getAttribute: (key) => (key === "accept" ? accept : null),
    disabled: false,
    multiple: false,
    ...extra,
  });
  const images = input("image/png,image/jpeg");
  const camera = input("image/*");
  const any = input(null, { multiple: true });
  const pdf = input("application/pdf,.docx");
  const disabled = input(".pdf", { disabled: true });
  const other = input(".csv");
  assert.deepEqual(Dom.rankFileInputs([images, camera, any, pdf, disabled, other]), [pdf, any, other]);
  assert.deepEqual(Dom.rankFileInputs([]), []);
});

test("occurrence counting does not overlap", () => {
  assert.equal(Dom.countOccurrences("a b a b a b", "a b"), 3);
  assert.equal(Dom.countOccurrences("aaa", "aa"), 1);
  assert.equal(Dom.countOccurrences("abc", ""), 0);
});

test("an unverified PDF hand-over is not repeated in the same page without confirmation", () => {
  const none = { total: 0, exact: 0, prefix: 0 };
  const visible = { total: 1, exact: 1, prefix: 0 };
  const unverified = { name: "lesson.pdf", method: "input", verified: null };
  assert.equal(Dom.repeatAttachDecision(null, "lesson.pdf", none, false), "proceed");
  assert.equal(Dom.repeatAttachDecision(unverified, "lesson.pdf", none, false), "blocked");
  assert.equal(Dom.repeatAttachDecision(unverified, "lesson.pdf", none, undefined), "blocked");
  assert.equal(Dom.repeatAttachDecision(unverified, "lesson.pdf", none, true), "proceed");
  assert.equal(Dom.repeatAttachDecision(unverified, "lesson.pdf", visible, false), "attached");
  // A confirmed attachment the user removed by hand may be attached again.
  assert.equal(Dom.repeatAttachDecision({ ...unverified, verified: "confirmed" }, "lesson.pdf", none, false), "proceed");
  assert.equal(Dom.repeatAttachDecision(unverified, "other.pdf", none, false), "proceed");
});
