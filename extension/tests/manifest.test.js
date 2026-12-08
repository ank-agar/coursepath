"use strict";
/* Static checks on the packaged extension: permissions, file references, and banned APIs. */
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const ROOT = path.resolve(__dirname, "..");
const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, "manifest.json"), "utf8"));

function walk(directory) {
  return fs.readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(directory, entry.name);
    if (entry.isDirectory()) return entry.name === "tests" ? [] : walk(full);
    return [full];
  });
}

const shipped = walk(ROOT);
const sources = shipped.filter((file) => /\.(js|html)$/.test(file));

test("manifest is MV3 with narrow permissions", () => {
  assert.equal(manifest.manifest_version, 3);
  assert.deepEqual([...manifest.permissions].sort(), ["alarms", "scripting", "sidePanel", "storage"]);
  assert.deepEqual(manifest.host_permissions, ["http://127.0.0.1:8765/*", "https://chatgpt.com/*", "https://claude.ai/*"]);
  for (const banned of ["tabs", "<all_urls>", "webRequest", "cookies", "history", "downloads", "clipboardRead"]) {
    assert.ok(!manifest.permissions.includes(banned), banned);
    assert.ok(!manifest.host_permissions.includes(banned), banned);
  }
  assert.equal(manifest.externally_connectable, undefined);
  assert.equal(manifest.web_accessible_resources, undefined);
  assert.match(manifest.content_security_policy.extension_pages, /script-src 'self'/);
});

test("every file the manifest and pages reference exists", () => {
  const referenced = [
    manifest.background.service_worker,
    manifest.side_panel.default_path,
    manifest.options_ui.page,
    "ui/popup.html",
    ...manifest.content_scripts.flatMap((entry) => entry.js),
  ];
  for (const file of referenced) assert.ok(fs.existsSync(path.join(ROOT, file)), file);
  const background = fs.readFileSync(path.join(ROOT, "background.js"), "utf8");
  for (const [, list] of background.matchAll(/importScripts\(([^)]*)\)/g)) {
    for (const [, file] of list.matchAll(/"([^"]+)"/g)) assert.ok(fs.existsSync(path.join(ROOT, file)), file);
  }
  for (const page of shipped.filter((file) => file.endsWith(".html"))) {
    const html = fs.readFileSync(page, "utf8");
    for (const [, src] of html.matchAll(/<(?:script|link)[^>]+(?:src|href)="([^"]+)"/g)) {
      assert.ok(!/^[a-z]+:/i.test(src), `remote resource ${src} in ${page}`);
      assert.ok(fs.existsSync(path.resolve(path.dirname(page), src)), `${src} in ${page}`);
    }
    assert.ok(!/<script>(?!<\/script>)/.test(html) && !/\son[a-z]+="/i.test(html), `inline script in ${page}`);
  }
});

test("content scripts load shared helpers before the provider adapter and agent", () => {
  const byHost = Object.fromEntries(manifest.content_scripts.map((entry) => [entry.matches[0], entry.js]));
  assert.deepEqual(byHost["https://chatgpt.com/*"].slice(-2), ["content/chatgpt.js", "content/agent.js"]);
  assert.deepEqual(byHost["https://claude.ai/*"].slice(-2), ["content/claude.js", "content/agent.js"]);
  for (const entry of manifest.content_scripts) assert.equal(entry.all_frames, false);
  const background = fs.readFileSync(path.join(ROOT, "background.js"), "utf8");
  assert.ok(background.includes(JSON.stringify(byHost["https://chatgpt.com/*"]).replace(/,/g, ", ")));
  assert.ok(background.includes(JSON.stringify(byHost["https://claude.ai/*"]).replace(/,/g, ", ")));
});

test("no sync storage, remote code, analytics, HTML injection, or auto-send", () => {
  for (const file of sources) {
    const text = fs.readFileSync(file, "utf8");
    const name = path.relative(ROOT, file);
    assert.ok(!text.includes("storage.sync"), `storage.sync in ${name}`);
    assert.ok(!/\beval\(|new Function\(/.test(text), `dynamic code in ${name}`);
    assert.ok(!/\.innerHTML\s*=|insertAdjacentHTML|outerHTML\s*=/.test(text), `HTML injection in ${name}`);
    assert.ok(!/google-analytics|googletagmanager|sentry|mixpanel|segment\.io/i.test(text), `analytics in ${name}`);
    const urls = text.match(/https?:\/\/[^\s"'`)<]+/g) || [];
    for (const url of urls) {
      assert.ok(
        /^(https:\/\/(chatgpt\.com|claude\.ai|auth\.openai\.com)|http:\/\/127\.0\.0\.1:8765)/.test(url),
        `unexpected URL ${url} in ${name}`
      );
    }
  }
  for (const file of sources.filter((item) => item.includes(`${path.sep}content${path.sep}`))) {
    const text = fs.readFileSync(file, "utf8");
    assert.ok(!/\.click\(|requestSubmit|form\.submit|key:\s*"Enter"|new KeyboardEvent|new MouseEvent|new PointerEvent/.test(text), `possible auto-send in ${file}`);
    // Send buttons are named only in the adapters' observe-only selector lists.
    const adapter = /content[\\/](chatgpt|claude)\.js$/.test(file);
    if (!adapter) assert.ok(!/send-button|Send message|Send prompt/.test(text), `send button referenced in ${file}`);
  }
  const agent = fs.readFileSync(path.join(ROOT, "content", "agent.js"), "utf8");
  const sendButtonUses = agent.match(/selectors\.sendButton[^\n]*/g) || [];
  assert.ok(sendButtonUses.length > 0 && sendButtonUses.every((line) => /\|\| \[\]\)/.test(line)), "send buttons are only matched with closest()");
  assert.ok(/node\.closest\(selector\)/.test(agent));
});

test("the manifest key is a stable RSA public key for the documented extension id", () => {
  const crypto = require("node:crypto");
  assert.equal(typeof manifest.key, "string");
  const der = Buffer.from(manifest.key, "base64");
  const key = crypto.createPublicKey({ key: der, format: "der", type: "spki" });
  assert.equal(key.asymmetricKeyType, "rsa");
  assert.ok(key.asymmetricKeyDetails.modulusLength >= 2048);
  // Chrome's id: the first 128 bits of SHA-256(SPKI DER), hex digits mapped to a-p.
  const hex = crypto.createHash("sha256").update(der).digest("hex").slice(0, 32);
  const id = [...hex].map((digit) => String.fromCharCode(97 + parseInt(digit, 16))).join("");
  assert.equal(id, "nkbobopmdlmfjkfjfnjmijppolcagglp");
  assert.ok(fs.readFileSync(path.join(ROOT, "README.md"), "utf8").includes(id), "README documents the extension id");
});

test("provider selectors live only in the provider adapters", () => {
  const selectorHints = /#prompt-textarea|data-testid=|ProseMirror/;
  for (const file of sources) {
    const name = path.relative(ROOT, file);
    if (name === path.join("content", "chatgpt.js") || name === path.join("content", "claude.js")) continue;
    assert.ok(!selectorHints.test(fs.readFileSync(file, "utf8")), `provider selector outside adapters in ${name}`);
  }
});
