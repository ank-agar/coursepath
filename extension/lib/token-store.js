/*
 * Coursepath bridge: the pairing token's storage.
 *
 * The bearer token lives in IndexedDB of the extension's own origin
 * (chrome-extension://<id>), opened only by the service worker. Content
 * scripts run in the provider page's origin, so they reach chatgpt.com's or
 * claude.ai's IndexedDB, never this one, and unlike chrome.storage.local
 * (which content scripts can read and whose onChanged events they receive)
 * nothing here is visible to them. IndexedDB persists across service-worker
 * restarts and browser restarts, and is removed with the extension.
 *
 * Older versions kept the token in chrome.storage.local. migrateLegacy()
 * moves it here and always erases the old copy, even if the move fails
 * (fail closed: the user pairs again rather than the token staying readable).
 *
 * The indexedDB factory and the legacy storage area are passed in so the
 * module can be tested in Node.
 */
(function (root, factory) {
  const api = factory();
  if (typeof module === "object" && module.exports) module.exports = api;
  else root.CoursepathTokenStore = api;
})(typeof globalThis !== "undefined" ? globalThis : this, function () {
  "use strict";

  const DB_NAME = "coursepath-bridge";
  const DB_VERSION = 1;
  const STORE = "secrets";
  const RECORD_KEY = "pairing";
  const LEGACY_KEYS = Object.freeze(["bridgeToken", "bridgePairedAt"]);
  const SECRET = /^[A-Za-z0-9_-]{32,128}$/;

  const isToken = (value) => typeof value === "string" && SECRET.test(value);

  function createTokenStore({ indexedDB, legacyArea = null }) {
    if (!indexedDB || typeof indexedDB.open !== "function") throw new TypeError("indexedDB is required");
    let connection = null;
    let cached; // undefined: not read yet; null: not paired; otherwise { token, pairedAt }

    function open() {
      if (!connection) {
        connection = new Promise((resolve, reject) => {
          const request = indexedDB.open(DB_NAME, DB_VERSION);
          request.onupgradeneeded = () => {
            const db = request.result;
            if (!db.objectStoreNames.contains(STORE)) db.createObjectStore(STORE);
          };
          request.onsuccess = () => {
            const db = request.result;
            db.onversionchange = () => {
              db.close();
              connection = null;
            };
            resolve(db);
          };
          request.onerror = () => reject(request.error || new Error("Could not open the extension's storage"));
          request.onblocked = () => reject(new Error("The extension's storage is busy. Try again."));
        });
        connection.catch(() => {
          connection = null;
        });
      }
      return connection;
    }

    async function run(mode, action) {
      const db = await open();
      return new Promise((resolve, reject) => {
        const transaction = db.transaction(STORE, mode);
        const request = action(transaction.objectStore(STORE));
        let result;
        request.onsuccess = () => {
          result = request.result;
        };
        transaction.oncomplete = () => resolve(result);
        transaction.onerror = () => reject(transaction.error || request.error || new Error("Extension storage failed"));
        transaction.onabort = () => reject(transaction.error || new Error("Extension storage was interrupted"));
      });
    }

    /** The stored pairing, or null. */
    async function read() {
      if (cached !== undefined) return cached;
      const record = await run("readonly", (store) => store.get(RECORD_KEY));
      cached = record && isToken(record.token) ? { token: record.token, pairedAt: record.pairedAt || null } : null;
      return cached;
    }

    async function save(token, pairedAt) {
      if (!isToken(token)) throw new TypeError("Refusing to store an invalid pairing token");
      cached = undefined;
      await run("readwrite", (store) => store.put({ token, pairedAt: pairedAt || null }, RECORD_KEY));
      cached = { token, pairedAt: pairedAt || null };
    }

    async function clear() {
      cached = undefined;
      await run("readwrite", (store) => store.delete(RECORD_KEY));
      cached = null;
    }

    /** Move a token left in chrome.storage.local by an older version, then erase it there. */
    async function migrateLegacy() {
      if (!legacyArea) return { migrated: false, erased: false };
      const legacy = (await legacyArea.get([...LEGACY_KEYS])) || {};
      if (!LEGACY_KEYS.some((key) => key in legacy)) return { migrated: false, erased: false };
      let migrated = false;
      try {
        if (isToken(legacy.bridgeToken) && !(await read())) {
          await save(legacy.bridgeToken, typeof legacy.bridgePairedAt === "string" ? legacy.bridgePairedAt : null);
          migrated = true;
        }
      } finally {
        await legacyArea.remove([...LEGACY_KEYS]);
      }
      return { migrated, erased: true };
    }

    return Object.freeze({ read, save, clear, migrateLegacy });
  }

  return Object.freeze({ DB_NAME, DB_VERSION, STORE, RECORD_KEY, LEGACY_KEYS, createTokenStore });
});
