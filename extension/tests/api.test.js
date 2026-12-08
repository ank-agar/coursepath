"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { createClient, BridgeClientError } = require("../lib/api.js");

const TOKEN = "T".repeat(43);
const CLAIM = "C".repeat(43);
const LAUNCH = "0123456789abcdef0123456789abcdef";

function fakeResponse(status, body, contentType = "application/json; charset=utf-8") {
  const bytes = body instanceof Uint8Array ? body : new TextEncoder().encode(JSON.stringify(body));
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: (name) => (name.toLowerCase() === "content-type" ? contentType : null) },
    json: async () => JSON.parse(new TextDecoder().decode(bytes)),
    arrayBuffer: async () => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength),
  };
}

function recordingClient(responder, token = TOKEN) {
  const calls = [];
  const client = createClient({
    fetchImpl: async (url, init) => {
      calls.push({ url, init });
      return responder(url, init);
    },
    getToken: async () => token,
  });
  return { client, calls };
}

test("authenticated GET sends bearer token and never credentials or referrer", async () => {
  const { client, calls } = recordingClient(() => fakeResponse(200, { paired: true, pending_launches: [] }));
  const body = await client.status();
  assert.equal(body.paired, true);
  assert.equal(calls[0].url, "http://127.0.0.1:8765/api/bridge/status");
  assert.equal(calls[0].init.method, "GET");
  assert.equal(calls[0].init.headers.Authorization, `Bearer ${TOKEN}`);
  assert.equal(calls[0].init.credentials, "omit");
  assert.equal(calls[0].init.referrerPolicy, "no-referrer");
  assert.equal(calls[0].init.redirect, "error");
  assert.equal(calls[0].init.body, undefined);
});

test("pairing sends only the normalized code, without a token", async () => {
  const origin = "chrome-extension://" + "a".repeat(32);
  const { client, calls } = recordingClient(() => fakeResponse(201, { token: TOKEN, origin }), null);
  const result = await client.pair("abcd-efgh", origin);
  assert.equal(result.token, TOKEN);
  assert.equal(calls[0].init.headers.Authorization, undefined);
  assert.deepEqual(JSON.parse(calls[0].init.body), { code: "ABCDEFGH" });
  await assert.rejects(() => client.pair("bad"), /ABCD-EFGH/);
  const { client: mismatched } = recordingClient(() => fakeResponse(201, { token: TOKEN, origin: "chrome-extension://" + "b".repeat(32) }), null);
  await assert.rejects(() => mismatched.pair("ABCD-EFGH", origin), /different extension/);
});

test("missing token fails locally without a request", async () => {
  const { client, calls } = recordingClient(() => fakeResponse(200, {}), null);
  await assert.rejects(() => client.topics(), (error) => error instanceof BridgeClientError && error.code === "unpaired");
  assert.equal(calls.length, 0);
});

test("launch calls carry the claim header and validate responses", async () => {
  const data = {
    id: LAUNCH,
    provider: "claude",
    title: "Topic",
    purpose: "",
    topic: { kind: "concept", paper_id: null, concept: "Bayes rule" },
    topic_key: "concept::bayes rule",
    status: "claimed",
    created_by: "extension",
    has_pdf: false,
    expires_in: 800,
    open_url: "https://claude.ai/new",
    prompt: "Teach me Bayes rule.",
    char_count: 20,
    pdf_name: "",
    pdf_page_label: "",
    pdf_error: "",
  };
  const { client, calls } = recordingClient((url) => {
    if (url.endsWith("/claim")) return fakeResponse(201, { launch: { id: LAUNCH }, claim_token: CLAIM });
    if (url.endsWith("/data")) return fakeResponse(200, data);
    if (url.endsWith("/pdf")) return fakeResponse(200, new TextEncoder().encode("%PDF-1.4"), "application/pdf");
    return fakeResponse(200, { launch: { id: LAUNCH }, conversation: null, created: false });
  });
  const claimed = await client.claim(LAUNCH);
  assert.equal(claimed.claim_token, CLAIM);
  const launch = await client.launchData(LAUNCH, CLAIM);
  assert.equal(launch.openUrl, "https://claude.ai/new");
  assert.equal(calls[1].init.headers["X-Coursepath-Launch-Claim"], CLAIM);
  const pdf = await client.launchPdf(LAUNCH, CLAIM);
  assert.equal(new TextDecoder().decode(pdf), "%PDF-1.4");
  await client.reportResult(LAUNCH, CLAIM, { ok: false, error: "x".repeat(400) });
  assert.equal(JSON.parse(calls[3].init.body).error.length, 300);
  await assert.rejects(() => client.launchData("nope", CLAIM), /Unknown launch/);
  await assert.rejects(() => client.launchData(LAUNCH, "short"), /no valid claim/);
});

test("server and network failures map to user-facing errors", async () => {
  const offline = recordingClient(() => {
    throw new TypeError("Failed to fetch");
  }).client;
  await assert.rejects(() => offline.status(), (error) => error.code === "offline" && error.status === 0);

  const unpaired = recordingClient(() => fakeResponse(401, { error: "The Coursepath bridge token is missing or invalid" })).client;
  await assert.rejects(() => unpaired.status(), (error) => error.code === "unpaired" && /Pair again/.test(error.message));

  const expired = recordingClient(() => fakeResponse(410, { error: "This launch has expired. Start it again from Coursepath." })).client;
  await assert.rejects(() => expired.launchData(LAUNCH, CLAIM), (error) => error.code === "expired");

  const htmlPdf = recordingClient(() => fakeResponse(200, new TextEncoder().encode("<html>"), "text/html")).client;
  await assert.rejects(() => htmlPdf.launchPdf(LAUNCH, CLAIM), /did not return a PDF/);

  const badOpenUrl = recordingClient(() =>
    fakeResponse(200, { id: LAUNCH, provider: "chatgpt", open_url: "https://evil.example/", prompt: "x", topic: { kind: "concept", concept: "ab" } })
  ).client;
  await assert.rejects(() => badOpenUrl.launchData(LAUNCH, CLAIM), /unexpected provider URL/);
});

test("conversation helpers validate ids and URLs before sending", async () => {
  const { client, calls } = recordingClient(() => fakeResponse(200, { conversation: {} }));
  await assert.rejects(() => client.updateConversation("bc-../x", { title: "x" }), /Unknown conversation/);
  await assert.rejects(
    () => client.addConversation({ topic: { kind: "concept", concept: "ab" }, url: "https://evil.example/c/1" }),
    /not a saved/
  );
  assert.equal(calls.length, 0);
  await client.unlinkConversation("bc-0123456789ab");
  assert.equal(calls[0].url, "http://127.0.0.1:8765/api/bridge/conversations/bc-0123456789ab/unlink");
});
