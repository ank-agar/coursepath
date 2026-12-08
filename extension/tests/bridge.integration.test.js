"use strict";
/*
 * Runs the extension's API client against the real tracker.py bridge.
 * Skips if python3 is unavailable. The fetch wrapper stands in for Chrome:
 * it points the fixed 127.0.0.1:8765 origin at the test port and adds the
 * Origin header Chrome attaches to extension requests.
 */
const test = require("node:test");
const assert = require("node:assert/strict");
const { spawn, spawnSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { createClient } = require("../lib/api.js");
const Protocol = require("../lib/protocol.js");
const Bytes = require("../lib/bytes.js");

const REPO_ROOT = path.resolve(__dirname, "..", "..");
const EXTENSION_ORIGIN = "chrome-extension://" + "a".repeat(32);
const OTHER_ORIGIN = "chrome-extension://" + "b".repeat(32);
const CHATGPT_ID = "6751a2b3-1c2d-4e5f-8a9b-0c1d2e3f4a5b";
const CLAUDE_ID = "0f1e2d3c-4b5a-4968-8776-655443322110";

const hasPython = spawnSync("python3", ["--version"]).status === 0;

function startServer() {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "coursepath-ext-"));
  const child = spawn("python3", [path.join(__dirname, "fixtures", "bridge_server.py"), REPO_ROOT, stateDir], {
    stdio: ["ignore", "pipe", "pipe"],
  });
  return new Promise((resolve, reject) => {
    let output = "";
    let errors = "";
    const timer = setTimeout(() => reject(new Error(`Server did not start: ${errors}`)), 15000);
    child.stderr.on("data", (chunk) => (errors += chunk));
    child.stdout.on("data", (chunk) => {
      output += chunk;
      const line = output.split("\n")[0];
      if (/^\d+$/.test(line.trim())) {
        clearTimeout(timer);
        resolve({ child, port: Number(line.trim()), stateDir });
      }
    });
    child.on("exit", (code) => {
      clearTimeout(timer);
      reject(new Error(`Server exited (${code}): ${errors}`));
    });
  });
}

function clientFor(port, getToken, origin = EXTENSION_ORIGIN) {
  return createClient({
    fetchImpl: (url, init) =>
      fetch(url.replace(Protocol.API_ORIGIN, `http://127.0.0.1:${port}`), {
        ...init,
        headers: { ...init.headers, Origin: origin },
      }),
    getToken,
  });
}

async function appPost(port, route, body = {}) {
  const response = await fetch(`http://127.0.0.1:${port}/api/bridge${route}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  return { status: response.status, body: await response.json() };
}

test("extension client works end to end against tracker.py", { skip: !hasPython && "python3 not found" }, async (t) => {
  const { child, port, stateDir } = await startServer();
  t.after(() => {
    child.kill();
    fs.rmSync(stateDir, { recursive: true, force: true });
  });

  let token = null;
  const client = clientFor(port, async () => token);

  // Unpaired: clear error, no request needed.
  await assert.rejects(() => client.status(), (error) => error.code === "unpaired");

  // Pair with an app-issued code.
  const code = await appPost(port, "/pairing/code");
  assert.equal(code.status, 201);
  const paired = await client.pair(code.body.code, EXTENSION_ORIGIN);
  token = paired.token;
  assert.ok(Protocol.isSecret(token));

  const status = await client.status();
  assert.equal(status.paired, true);
  assert.deepEqual(status.pending_launches, []);

  // A different extension origin is refused even with the right token.
  const impostor = clientFor(port, async () => token, OTHER_ORIGIN);
  await assert.rejects(() => impostor.status(), (error) => error.status === 403);

  // Topics.
  const topics = await client.topics();
  const sectionTopic = topics.topics.find((item) => item.topic_key === "sections:cs-test:cs-test-2");
  assert.ok(sectionTopic);
  assert.equal(sectionTopic.status, "unstarted");

  // App-created launch shows up as a fresh pending launch.
  const appLaunch = await appPost(port, "/launches", { provider: "chatgpt", topic: sectionTopic.topic });
  assert.equal(appLaunch.status, 201);
  const pending = (await client.status()).pending_launches.map(Protocol.validatePublicLaunch);
  assert.equal(pending.length, 1);
  assert.ok(Protocol.isFreshAppLaunch(pending[0], 180));

  // Claim, load data, fetch the PDF exactly as the service worker does.
  const claimed = await client.claim(pending[0].id);
  await assert.rejects(() => client.claim(pending[0].id), (error) => error.code === "conflict");
  const data = await client.launchData(pending[0].id, claimed.claim_token);
  assert.equal(data.openUrl, "https://chatgpt.com/");
  assert.equal(data.hasPdf, true);
  assert.equal(data.pdfName, "coursepath-cs-test-pages-11-20.pdf");
  assert.match(data.prompt, /PDF pages 11–20/);
  const pdf = await client.launchPdf(pending[0].id, claimed.claim_token);
  assert.ok(Bytes.isPdfBytes(pdf));
  await assert.rejects(() => client.launchData(pending[0].id, "Z".repeat(43)), (error) => error.status === 403);

  // Report the canonical URL: creates an auto conversation, never changes mastery.
  const reported = await client.reportResult(pending[0].id, claimed.claim_token, {
    ok: true,
    url: `https://chatgpt.com/c/${CHATGPT_ID}`,
  });
  assert.equal(reported.conversation.source, "auto");
  assert.equal(reported.conversation.url, `https://chatgpt.com/c/${CHATGPT_ID}`);

  // Extension-created launch for a concept; failure report records no link.
  const created = await client.createLaunch({ provider: "claude", topic: { kind: "concept", concept: "Bayes rule" }, purpose: "intuition" });
  assert.equal(created.launch.created_by, "extension");
  const claim2 = await client.claim(created.launch.id);
  const concept = await client.launchData(created.launch.id, claim2.claim_token);
  assert.equal(concept.openUrl, "https://claude.ai/new");
  assert.equal(concept.hasPdf, false);
  const failed = await client.reportResult(created.launch.id, claim2.claim_token, { ok: false, error: "Composer not found" });
  assert.equal(failed.launch.status, "failed");
  assert.equal(failed.conversation, null);

  // Manual save, idempotent re-save, edit, archive, unlink.
  const saved = await client.addConversation({
    topic: sectionTopic.topic,
    url: `https://claude.ai/chat/${CLAUDE_ID.toUpperCase()}?from=ios`,
    title: "Phone chat",
    purpose: "Practice",
  });
  assert.equal(saved.created, true);
  assert.equal(saved.conversation.source, "manual");
  const again = await client.addConversation({ topic: sectionTopic.topic, url: `https://claude.ai/chat/${CLAUDE_ID}` });
  assert.equal(again.created, false);
  const updated = await client.updateConversation(saved.conversation.id, { title: "Renamed", archived: true, opened: true });
  assert.equal(updated.conversation.title, "Renamed");
  assert.equal(updated.conversation.archived, true);

  const after = await client.topics();
  const linked = after.topics.find((item) => item.topic_key === "sections:cs-test:cs-test-2");
  assert.equal(linked.conversations.length, 2);
  assert.equal(linked.status, "studying");
  const mastered = after.topics.find((item) => item.topic_key === "sections:cs-test:cs-test-1");
  assert.equal(mastered.status, "mastered");

  await client.unlinkConversation(saved.conversation.id);
  const final = await client.topics();
  assert.equal(final.topics.find((item) => item.topic_key === "sections:cs-test:cs-test-2").conversations.length, 1);

  // Revocation from the app makes the stored token useless.
  await appPost(port, "/pairing/revoke");
  await assert.rejects(() => client.status(), (error) => error.code === "unpaired");
});
