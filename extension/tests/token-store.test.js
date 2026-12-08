"use strict";
/* The pairing token lives only in the extension origin's IndexedDB; legacy chrome.storage.local copies are migrated and erased. */
const test = require("node:test");
const assert = require("node:assert/strict");
const { createTokenStore, LEGACY_KEYS } = require("../lib/token-store.js");
const { createFakeIndexedDB } = require("./fixtures/fake-indexeddb.js");

const TOKEN = "A".repeat(43);
const OTHER = "B".repeat(43);

function legacyArea(initial = {}) {
  const map = new Map(Object.entries(initial));
  return {
    map,
    async get(keys) {
      const out = {};
      for (const key of [].concat(keys)) if (map.has(key)) out[key] = map.get(key);
      return out;
    },
    async remove(keys) {
      for (const key of [].concat(keys)) map.delete(key);
    },
  };
}

test("save, read, and clear persist across store instances (worker restarts)", async () => {
  const indexedDB = createFakeIndexedDB();
  const first = createTokenStore({ indexedDB });
  assert.equal(await first.read(), null);
  await first.save(TOKEN, "2026-12-01T00:00:00Z");
  const second = createTokenStore({ indexedDB });
  assert.deepEqual(await second.read(), { token: TOKEN, pairedAt: "2026-12-01T00:00:00Z" });
  await second.clear();
  assert.equal(await createTokenStore({ indexedDB }).read(), null);
});

test("invalid tokens are never stored", async () => {
  const store = createTokenStore({ indexedDB: createFakeIndexedDB() });
  await assert.rejects(store.save("short"), TypeError);
  assert.equal(await store.read(), null);
});

test("a legacy chrome.storage.local token is moved and erased", async () => {
  const indexedDB = createFakeIndexedDB();
  const legacy = legacyArea({ bridgeToken: TOKEN, bridgePairedAt: "2026-11-01T00:00:00Z", settings: { provider: "claude" } });
  const store = createTokenStore({ indexedDB, legacyArea: legacy });
  assert.deepEqual(await store.migrateLegacy(), { migrated: true, erased: true });
  assert.deepEqual(await createTokenStore({ indexedDB }).read(), { token: TOKEN, pairedAt: "2026-11-01T00:00:00Z" });
  for (const key of LEGACY_KEYS) assert.ok(!legacy.map.has(key), key);
  assert.ok(legacy.map.has("settings"), "other settings stay");
  assert.deepEqual(await store.migrateLegacy(), { migrated: false, erased: false });
});

test("migration never overwrites a newer pairing, and still erases the legacy copy", async () => {
  const indexedDB = createFakeIndexedDB();
  await createTokenStore({ indexedDB }).save(OTHER, null);
  const legacy = legacyArea({ bridgeToken: TOKEN });
  const store = createTokenStore({ indexedDB, legacyArea: legacy });
  assert.deepEqual(await store.migrateLegacy(), { migrated: false, erased: true });
  assert.equal((await store.read()).token, OTHER);
  assert.equal(legacy.map.size, 0);
});

test("a failed move fails closed: the legacy copy is erased anyway", async () => {
  const legacy = legacyArea({ bridgeToken: TOKEN });
  const store = createTokenStore({ indexedDB: createFakeIndexedDB({ failWrites: true }), legacyArea: legacy });
  await assert.rejects(store.migrateLegacy());
  assert.equal(legacy.map.size, 0);
});

test("the token store is the only place the extension keeps the token", () => {
  const fs = require("node:fs");
  const path = require("node:path");
  const root = path.resolve(__dirname, "..");
  for (const file of ["background.js", "ui/panel.js", "ui/options.js", "ui/common.js", "content/agent.js"]) {
    const text = fs.readFileSync(path.join(root, file), "utf8");
    assert.ok(!/storage\.(local|session)\.set\([^)]*[Tt]oken/.test(text), `token written to chrome.storage in ${file}`);
    assert.ok(!/bridgeToken/.test(text), `legacy token key used directly in ${file}`);
  }
});
