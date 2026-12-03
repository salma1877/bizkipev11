/* BizKipe offline helpers (public file, contains no secrets).
   1) A queue of documents saved while offline; they upload when the connection returns.
   2) A read-only copy of the signed-in user's dashboard data, so it can be viewed offline.
   Everything is stored in this browser only (IndexedDB). Sign-out removes the dashboard copy. */
(function () {
  'use strict';
  var DB = 'bizkipe-offline', dbp = null;
  function open() {
    if (dbp) return dbp;
    dbp = new Promise(function (resolve) {
      try {
        var r = indexedDB.open(DB, 1);
        r.onupgradeneeded = function () {
          var d = r.result;
          if (!d.objectStoreNames.contains('kv')) d.createObjectStore('kv');
          if (!d.objectStoreNames.contains('queue')) d.createObjectStore('queue', { keyPath: 'qid' });
        };
        r.onsuccess = function () { resolve(r.result); };
        r.onerror = function () { resolve(null); };
        r.onblocked = function () { resolve(null); };
      } catch (e) { resolve(null); }
    });
    return dbp;
  }
  function tx(store, mode, fn) {
    return open().then(function (db) {
      if (!db) return null;
      return new Promise(function (resolve) {
        try {
          var t = db.transaction(store, mode), s = t.objectStore(store), req = fn(s);
          t.oncomplete = function () { resolve(req && 'result' in req ? req.result : true); };
          t.onerror = t.onabort = function () { resolve(null); };
        } catch (e) { resolve(null); }
      });
    });
  }
  function uuid() {
    if (window.crypto && crypto.randomUUID) return crypto.randomUUID();
    var b = new Uint8Array(16); (window.crypto || {}).getRandomValues ? crypto.getRandomValues(b) : b.forEach(function (_, i) { b[i] = Math.random() * 256; });
    b[6] = (b[6] & 15) | 64; b[8] = (b[8] & 63) | 128;
    var h = Array.prototype.map.call(b, function (x) { return ('0' + x.toString(16)).slice(-2); }).join('');
    return h.slice(0, 8) + '-' + h.slice(8, 12) + '-' + h.slice(12, 16) + '-' + h.slice(16, 20) + '-' + h.slice(20);
  }
  function isNetworkError(e) {
    var m = String((e && (e.message || e.details)) || e || '');
    return navigator.onLine === false || /failed to fetch|networkerror|network request failed|load failed|fetch failed|timeout|offline/i.test(m);
  }
  // The signed-in user as stored by the Supabase library. Works with no internet; never leaves this browser.
  function storedSession() {
    try {
      for (var i = 0; i < localStorage.length; i++) {
        var k = localStorage.key(i);
        if (k && /^sb-.*-auth-token$/.test(k)) {
          var v = JSON.parse(localStorage.getItem(k));
          var u = v && (v.user || (v.currentSession && v.currentSession.user));
          if (u && u.id) return { user: { id: u.id, email: u.email || '' } };
        }
      }
    } catch (e) {}
    return null;
  }

  // Ask the browser not to delete our saved data when the phone runs low on space. Quiet, once per visit.
  var persistAsked = false;
  function keepSafe() {
    if (persistAsked) return;
    persistAsked = true;
    try {
      if (navigator.storage && navigator.storage.persist) {
        (navigator.storage.persisted ? navigator.storage.persisted() : Promise.resolve(false)).then(function (yes) {
          if (!yes) navigator.storage.persist().catch(function () {});
        }).catch(function () {});
      }
    } catch (e) {}
  }

  // ---- dashboard copy (read-only offline view)
  function cacheSet(uid, data) {
    keepSafe();
    return tx('kv', 'readwrite', function (s) { return s.put({ uid: uid, savedAt: Date.now(), data: data }, 'dashboard'); });
  }
  function cacheGet() { return tx('kv', 'readonly', function (s) { return s.get('dashboard'); }); }
  function cacheClear() { return tx('kv', 'readwrite', function (s) { return s.delete('dashboard'); }); }
  function cachedRecord(id) {
    return cacheGet().then(function (c) {
      var s = storedSession();
      if (!c || !s || c.uid !== s.user.id) return null;
      var rows = (c.data && c.data.records) || [];
      for (var i = 0; i < rows.length; i++) if (rows[i].id === id) return rows[i];
      return null;
    });
  }

  // ---- queue of documents saved offline
  function queuePut(item) { keepSafe(); return tx('queue', 'readwrite', function (s) { return s.put(item); }); }
  function queueRemove(qid) { return tx('queue', 'readwrite', function (s) { return s.delete(qid); }); }
  function queueList() { return tx('queue', 'readonly', function (s) { return s.getAll(); }).then(function (r) { return Array.isArray(r) ? r : []; }); }
  function pendingCount(uid) { return queueList().then(function (l) { return l.filter(function (i) { return !uid || i.user_id === uid; }).length; }); }

  // Upload one queued document. Inserting the same id twice is safe: a duplicate becomes an update.
  async function pushItem(client, item) {
    var p = Object.assign({}, item.payload);
    if (item.mode === 'update') {
      return client.from('saved_documents').update(p).eq('id', item.id).select('id').single();
    }
    var ins = await client.from('saved_documents').insert(Object.assign({ id: item.id }, p)).select('id').single();
    if (ins.error && (ins.error.code === '23505' || /duplicate key/i.test(ins.error.message || ''))) {
      return client.from('saved_documents').update(p).eq('id', item.id).select('id').single();
    }
    return ins;
  }

  // Upload everything waiting for this signed-in user. Returns { synced, failed, left }.
  async function flush(client, uid) {
    var run = async function () {
      var list = (await queueList()).filter(function (i) { return i.user_id === uid; }).sort(function (a, b) { return a.queued_at - b.queued_at; });
      var synced = 0, failed = 0;
      for (var i = 0; i < list.length; i++) {
        var item = list[i], r;
        try { r = await pushItem(client, item); } catch (e) { r = { error: e }; }
        if (!r.error) { await queueRemove(item.qid); synced++; continue; }
        if (isNetworkError(r.error)) break;                 // still offline: try again later
        failed++;
        item.error = String(r.error.message || 'Could not save').slice(0, 200);
        await queuePut(item);
      }
      return { synced: synced, failed: failed, left: (await pendingCount(uid)) };
    };
    if (navigator.locks && navigator.locks.request) return navigator.locks.request('bizkipe-sync', run);
    return run();
  }

  window.BizkipeOffline = {
    uuid: uuid, isNetworkError: isNetworkError, storedSession: storedSession,
    cacheSet: cacheSet, cacheGet: cacheGet, cacheClear: cacheClear, cachedRecord: cachedRecord,
    queuePut: queuePut, queueRemove: queueRemove, queueList: queueList, pendingCount: pendingCount,
    pushItem: pushItem, flush: flush, keepSafe: keepSafe
  };
})();
