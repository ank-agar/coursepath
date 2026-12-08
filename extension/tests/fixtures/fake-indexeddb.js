"use strict";
/*
 * Minimal in-memory IndexedDB for tests: open() with onupgradeneeded,
 * out-of-line-key object stores, and get/put/delete in a transaction that
 * completes asynchronously. Values are structured-cloned like the real thing.
 * One factory is one browser profile: every connection sees the same data.
 */
function createFakeIndexedDB({ failOpen = false, failWrites = false } = {}) {
  const databases = new Map(); // name -> { version, stores: Map<name, Map> }
  const later = (fn) => setTimeout(fn, 0);

  function connection(db) {
    return {
      objectStoreNames: { contains: (name) => db.stores.has(name) },
      createObjectStore(name) {
        db.stores.set(name, new Map());
        return {};
      },
      close() {},
      transaction(storeName, mode = "readonly") {
        const store = db.stores.get(storeName);
        if (!store) throw new Error(`NotFoundError: ${storeName}`);
        const transaction = { oncomplete: null, onerror: null, onabort: null, error: null };
        const request = (operation) => {
          const req = { onsuccess: null, onerror: null, result: undefined, error: null };
          later(() => {
            if (mode !== "readwrite" && operation.write) {
              transaction.error = new Error("ReadOnlyError");
              if (transaction.onerror) transaction.onerror();
              return;
            }
            if (operation.write && failWrites) {
              transaction.error = new Error("QuotaExceededError");
              if (transaction.onerror) transaction.onerror();
              return;
            }
            req.result = operation.run();
            if (req.onsuccess) req.onsuccess();
            if (transaction.oncomplete) transaction.oncomplete();
          });
          return req;
        };
        transaction.objectStore = () => ({
          get: (key) => request({ run: () => (store.has(key) ? structuredClone(store.get(key)) : undefined) }),
          put: (value, key) => request({ write: true, run: () => (store.set(key, structuredClone(value)), key) }),
          delete: (key) => request({ write: true, run: () => (store.delete(key), undefined) }),
        });
        return transaction;
      },
    };
  }

  return {
    databases,
    open(name, version = 1) {
      const req = { onsuccess: null, onerror: null, onupgradeneeded: null, onblocked: null, result: null, error: null };
      later(() => {
        if (failOpen) {
          req.error = new Error("UnknownError");
          if (req.onerror) req.onerror();
          return;
        }
        let db = databases.get(name);
        const upgrade = !db || db.version < version;
        if (!db) databases.set(name, (db = { version, stores: new Map() }));
        req.result = connection(db);
        if (upgrade) {
          db.version = version;
          if (req.onupgradeneeded) req.onupgradeneeded();
        }
        if (req.onsuccess) req.onsuccess();
      });
      return req;
    },
  };
}

module.exports = { createFakeIndexedDB };
