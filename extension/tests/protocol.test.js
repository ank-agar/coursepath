"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const Protocol = require("../lib/protocol.js");

const LAUNCH = "0123456789abcdef0123456789abcdef";
const EXTENSION_ID = "abcdefghijklmnopabcdefghijklmnop";

test("route allowlist matches tracker.py's bridge routes only", () => {
  const allowed = [
    ["POST", "/pair"],
    ["GET", "/status"],
    ["GET", "/topics"],
    ["POST", "/launches"],
    ["POST", `/launches/${LAUNCH}/claim`],
    ["GET", `/launches/${LAUNCH}/data`],
    ["GET", `/launches/${LAUNCH}/pdf`],
    ["POST", `/launches/${LAUNCH}/reveal`],
    ["POST", `/launches/${LAUNCH}/result`],
    ["POST", "/conversations"],
    ["POST", "/conversations/bc-0123456789ab"],
    ["POST", "/conversations/bc-0123456789ab/unlink"],
  ];
  for (const [method, path] of allowed) assert.ok(Protocol.isAllowedRoute(method, path), `${method} ${path}`);
  const refused = [
    ["POST", "/pairing/code"],
    ["POST", "/pairing/revoke"],
    ["GET", "/pairing"],
    ["GET", `/launches/${LAUNCH}/claim`],
    ["POST", `/launches/${LAUNCH}/data`],
    ["GET", `/launches/${LAUNCH.toUpperCase()}/data`],
    ["GET", `/launches/${LAUNCH}/../../state`],
    ["POST", "/conversations/bc-xyz"],
    ["GET", "/status?x=1"],
  ];
  for (const [method, path] of refused) assert.ok(!Protocol.isAllowedRoute(method, path), `${method} ${path}`);
  assert.equal(Protocol.routeUrl("GET", "/status"), "http://127.0.0.1:8765/api/bridge/status");
  assert.throws(() => Protocol.routeUrl("POST", "/pairing/code"), /unknown bridge route/i);
});

test("pairing codes normalize to the server alphabet", () => {
  assert.equal(Protocol.normalizePairingCode("abcd-efgh"), "ABCDEFGH");
  assert.equal(Protocol.normalizePairingCode(" WXYZ 2345 "), "WXYZ2345");
  for (const bad of ["", "ABCD-EFG", "ABCD-EFGHJ", "ABCD-EFG0", "ABCD-EFGI", "ABCD-EFGL", "ABCD-EFGO", "ABCD-EFG1", null]) {
    assert.equal(Protocol.normalizePairingCode(bad), null, String(bad));
  }
});

test("topic references are validated and cleaned", () => {
  assert.deepEqual(Protocol.normalizeTopic({ kind: "sections", course_id: "cs", section_ids: ["a", " b "], extra: 1 }), {
    kind: "sections",
    course_id: "cs",
    section_ids: ["a", "b"],
  });
  assert.deepEqual(Protocol.normalizeTopic({ kind: "thread", thread_id: "thread-1" }), { kind: "thread", thread_id: "thread-1" });
  assert.deepEqual(Protocol.normalizeTopic({ kind: "concept", concept: "  Bayes   rule " }), {
    kind: "concept",
    paper_id: null,
    concept: "Bayes rule",
  });
  const bad = [
    null,
    {},
    { kind: "sections", course_id: "cs", section_ids: [] },
    { kind: "thread" },
    { kind: "concept", concept: " - " },
    { kind: "other" },
  ];
  for (const item of bad) assert.equal(Protocol.normalizeTopic(item), null, JSON.stringify(item));
});

test("PDF download names are reduced to safe basenames", () => {
  assert.equal(Protocol.safePdfName("coursepath-cs-test-pages-11-15.pdf"), "coursepath-cs-test-pages-11-15.pdf");
  assert.equal(Protocol.safePdfName("../../etc/passwd.pdf"), "passwd.pdf");
  assert.equal(Protocol.safePdfName("a\\b\\..\\x y.pdf"), "x-y.pdf");
  assert.equal(Protocol.safePdfName("notes.txt"), "coursepath-lesson.pdf");
  assert.equal(Protocol.safePdfName(""), "coursepath-lesson.pdf");
  assert.equal(Protocol.safePdfName(".pdf"), "coursepath-lesson.pdf");
});

function launchData(overrides = {}) {
  return {
    id: LAUNCH,
    provider: "chatgpt",
    title: "CS · Lecture",
    purpose: "",
    topic: { kind: "sections", course_id: "cs", section_ids: ["cs-1"] },
    topic_key: "sections:cs:cs-1",
    status: "claimed",
    created_by: "app",
    has_pdf: true,
    expires_in: 800,
    open_url: "https://chatgpt.com/",
    prompt: "Teach me.",
    char_count: 9,
    pdf_name: "coursepath-cs-pages-1-5.pdf",
    pdf_page_label: "PDF pages 1–5",
    pdf_error: "",
    ...overrides,
  };
}

test("launch data is validated before any tab is opened", () => {
  const data = Protocol.validateLaunchData(launchData(), LAUNCH);
  assert.equal(data.openUrl, "https://chatgpt.com/");
  assert.equal(data.hasPdf, true);
  assert.equal(data.createdBy, "app");
  assert.throws(() => Protocol.validateLaunchData(launchData({ open_url: "https://evil.example/" })), /unexpected provider URL/);
  assert.throws(() => Protocol.validateLaunchData(launchData({ open_url: "https://claude.ai/new" })), /unexpected provider URL/);
  assert.throws(() => Protocol.validateLaunchData(launchData({ provider: "gemini" })), /Unknown provider/);
  assert.throws(() => Protocol.validateLaunchData(launchData({ prompt: "  " })), /empty/);
  assert.throws(() => Protocol.validateLaunchData(launchData(), "f".repeat(32)), /mismatch/);
  const noPdf = Protocol.validateLaunchData(launchData({ has_pdf: false, pdf_name: "", pdf_error: "No PDFtk" }));
  assert.equal(noPdf.pdfName, "");
  assert.equal(noPdf.pdfError, "No PDFtk");
});

test("only fresh, pending, app-created launches auto-start", () => {
  const fresh = Protocol.validatePublicLaunch(launchData({ status: "pending", expires_in: 850 }));
  assert.ok(Protocol.isFreshAppLaunch(fresh, 180));
  assert.ok(!Protocol.isFreshAppLaunch({ ...fresh, expiresIn: 600 }, 180));
  assert.ok(!Protocol.isFreshAppLaunch({ ...fresh, createdBy: "extension" }, 180));
  assert.ok(!Protocol.isFreshAppLaunch({ ...fresh, status: "claimed" }, 180));
  assert.equal(Protocol.validatePublicLaunch({ id: "nope", provider: "chatgpt" }), null);
});

test("request bodies are built from validated fields only", () => {
  assert.deepEqual(
    Protocol.launchRequest({ provider: "claude", topic: { kind: "concept", concept: "Bayes" }, purpose: "  quick  " }),
    { provider: "claude", topic: { kind: "concept", paper_id: null, concept: "Bayes" }, purpose: "quick" }
  );
  assert.throws(() => Protocol.launchRequest({ provider: "gemini", topic: { kind: "concept", concept: "x y" } }), /ChatGPT or Claude/);
  const body = Protocol.conversationRequest({
    topic: { kind: "thread", thread_id: "t1" },
    url: "https://chatgpt.com/c/6751A2B3-1C2D-4E5F-8A9B-0C1D2E3F4A5B?x=1",
    title: "My chat",
  });
  assert.deepEqual(body, {
    topic: { kind: "thread", thread_id: "t1" },
    url: "https://chatgpt.com/c/6751a2b3-1c2d-4e5f-8a9b-0c1d2e3f4a5b",
    provider: "chatgpt",
    title: "My chat",
  });
  assert.throws(
    () => Protocol.conversationRequest({ topic: { kind: "thread", thread_id: "t1" }, url: "https://chatgpt.com/" }),
    /not a saved/
  );
  assert.deepEqual(Protocol.conversationUpdate({ title: " T ", archived: 1, opened: true, url: "x", evil: 1 }), {
    title: "T",
    archived: false,
    opened: true,
  });
});

test("failures become clear user-facing messages", () => {
  assert.equal(Protocol.describeFailure(0).code, "offline");
  assert.match(Protocol.describeFailure(0).message, /not running/);
  assert.equal(Protocol.describeFailure(401, "The Coursepath bridge token is missing or invalid").code, "unpaired");
  assert.match(Protocol.describeFailure(401, "x").message, /Pair again/);
  assert.equal(Protocol.describeFailure(410).code, "expired");
  assert.equal(Protocol.describeFailure(409).code, "conflict");
  assert.equal(Protocol.describeFailure(500, "boom").message, "boom");
});

test("message senders are checked", () => {
  const base = `chrome-extension://${EXTENSION_ID}/`;
  assert.ok(Protocol.isTrustedUiSender({ id: EXTENSION_ID, url: `${base}ui/sidepanel.html` }, EXTENSION_ID, base));
  assert.ok(!Protocol.isTrustedUiSender({ id: "other", url: `${base}ui/sidepanel.html` }, EXTENSION_ID, base));
  assert.ok(!Protocol.isTrustedUiSender({ id: EXTENSION_ID, url: "https://chatgpt.com/" }, EXTENSION_ID, base));

  const tab = { id: 4, url: "https://claude.ai/new" };
  assert.ok(Protocol.isTrustedContentSender({ id: EXTENSION_ID, tab, frameId: 0, url: tab.url }, EXTENSION_ID));
  assert.ok(!Protocol.isTrustedContentSender({ id: EXTENSION_ID, tab, frameId: 3, url: tab.url }, EXTENSION_ID));
  const evilTab = { id: 4, url: "https://evil.example/" };
  assert.ok(!Protocol.isTrustedContentSender({ id: EXTENSION_ID, tab: evilTab, frameId: 0, url: evilTab.url }, EXTENSION_ID));
  assert.ok(!Protocol.isTrustedContentSender({ id: EXTENSION_ID, frameId: 0, url: tab.url }, EXTENSION_ID));

  assert.ok(Protocol.isUiMessage({ type: "cp:state" }));
  assert.ok(!Protocol.isUiMessage({ type: "cp:url-changed" }));
  assert.ok(Protocol.isContentMessage({ type: "cp:url-changed" }));
  assert.ok(!Protocol.isContentMessage({ type: "cp:pair" }));
  assert.ok(Protocol.isExtensionOrigin(`chrome-extension://${EXTENSION_ID}`));
  assert.ok(!Protocol.isExtensionOrigin("chrome-extension://short"));
});
