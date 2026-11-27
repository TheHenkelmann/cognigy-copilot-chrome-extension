/**
 * Cognigy Copilot — IndexedDB persistence.
 *
 * One DB (`cognigyCopilot`) with two object stores:
 *   - `releases` (keyed by `release_name`) — release snapshots, see release.js.
 *   - `projectMaps` (keyed by `project_id`) — legacy. The project-map used to
 *     cache itself here; it now always loads from the API and only calls
 *     `clearProjectMaps()` to purge old entries. The store stays so the DB
 *     version does not need to change.
 */
(function ccpProjectMapStorageModule() {
  const CCP = (window.__CCP__ = window.__CCP__ || {});
  const pm = (CCP.projectMap = CCP.projectMap || {});

  if (pm.createStorage) {
    return;
  }

  const DB_NAME = "cognigyCopilot";
  const DB_VERSION = 2;
  const STORE_PROJECT_MAPS = "projectMaps";
  const STORE_RELEASES = "releases";
  const LOG_PREFIX = "[CCP project-map storage]";

  let openPromise = null;

  function openDb() {
    if (openPromise) return openPromise;
    openPromise = new Promise(function (resolve, reject) {
      let req;
      try {
        req = window.indexedDB.open(DB_NAME, DB_VERSION);
      } catch (e) {
        reject(e);
        return;
      }
      req.onupgradeneeded = function () {
        const db = req.result;
        if (!db.objectStoreNames.contains(STORE_PROJECT_MAPS)) {
          db.createObjectStore(STORE_PROJECT_MAPS, { keyPath: "project_id" });
        }
        if (!db.objectStoreNames.contains(STORE_RELEASES)) {
          db.createObjectStore(STORE_RELEASES, { keyPath: "release_name" });
        }
      };
      req.onsuccess = function () {
        const db = req.result;
        db.onversionchange = function () {
          try {
            db.close();
          } catch (_) {}
          openPromise = null;
        };
        resolve(db);
      };
      req.onerror = function () {
        openPromise = null;
        reject(req.error || new Error("indexedDB open failed"));
      };
      req.onblocked = function () {
        openPromise = null;
        reject(new Error("indexedDB open blocked"));
      };
    });
    return openPromise;
  }

  function txAsync(storeName, mode, runner) {
    return openDb().then(function (db) {
      return new Promise(function (resolve, reject) {
        let tx;
        try {
          tx = db.transaction(storeName, mode);
        } catch (e) {
          reject(e);
          return;
        }
        let result;
        const store = tx.objectStore(storeName);
        try {
          result = runner(store);
        } catch (e) {
          reject(e);
          return;
        }
        tx.oncomplete = function () {
          if (result && typeof result.then === "function") {
            result.then(resolve, reject);
          } else {
            resolve(result);
          }
        };
        tx.onerror = function () {
          reject(tx.error || new Error("indexedDB tx error"));
        };
        tx.onabort = function () {
          reject(tx.error || new Error("indexedDB tx aborted"));
        };
      });
    });
  }

  function requestToPromise(request) {
    return new Promise(function (resolve, reject) {
      request.onsuccess = function () {
        resolve(request.result);
      };
      request.onerror = function () {
        reject(request.error || new Error("indexedDB request failed"));
      };
    });
  }

  /**
   * Remove every cached project map. The project-map no longer persists
   * (stale caches produced phantom issues); this purges what older
   * versions stored.
   */
  function clearProjectMaps() {
    return txAsync(STORE_PROJECT_MAPS, "readwrite", function (store) {
      return requestToPromise(store.clear());
    });
  }

  function saveRelease(payload) {
    if (!payload || !payload.release_name) {
      return Promise.reject(new Error("saveRelease: missing release_name"));
    }
    const toStore = Object.assign({}, payload, { saved_at: Date.now() });
    return txAsync(STORE_RELEASES, "readwrite", function (store) {
      return requestToPromise(store.put(toStore));
    });
  }

  function loadRelease(releaseName) {
    if (!releaseName) return Promise.resolve(null);
    return txAsync(STORE_RELEASES, "readonly", function (store) {
      return requestToPromise(store.get(String(releaseName))).then(function (val) {
        return val || null;
      });
    }).catch(function (e) {
      console.warn(LOG_PREFIX, "loadRelease failed", releaseName, e);
      return null;
    });
  }

  function deleteRelease(releaseName) {
    if (!releaseName) return Promise.resolve(false);
    return txAsync(STORE_RELEASES, "readwrite", function (store) {
      return requestToPromise(store.delete(String(releaseName))).then(function () {
        return true;
      });
    }).catch(function (e) {
      console.warn(LOG_PREFIX, "deleteRelease failed", releaseName, e);
      return false;
    });
  }

  function listReleaseKeys() {
    return txAsync(STORE_RELEASES, "readonly", function (store) {
      return requestToPromise(store.getAllKeys()).then(function (keys) {
        return (keys || []).map(String);
      });
    }).catch(function (e) {
      console.warn(LOG_PREFIX, "listReleaseKeys failed", e);
      return [];
    });
  }

  function loadAllReleases() {
    return txAsync(STORE_RELEASES, "readonly", function (store) {
      return requestToPromise(store.getAll()).then(function (rows) {
        return Array.isArray(rows) ? rows : [];
      });
    }).catch(function (e) {
      console.warn(LOG_PREFIX, "loadAllReleases failed", e);
      return [];
    });
  }

  pm.storageConstants = {
    DB_NAME,
    DB_VERSION,
    STORE_PROJECT_MAPS,
    STORE_RELEASES,
  };

  pm.createStorage = function createStorage() {
    return {
      clearProjectMaps,
      saveRelease,
      loadRelease,
      deleteRelease,
      listReleaseKeys,
      loadAllReleases,
    };
  };
})();
