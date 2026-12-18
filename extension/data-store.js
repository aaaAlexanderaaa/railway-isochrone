// Role: 扩展时刻表快照加载、IndexedDB 缓存与 GitHub 在线更新校验。
// 契约：docs/specs/extension.md；在线拉取失败绝不破坏已验证的内置或缓存快照。
'use strict';

(function (globalScope) {
  const DB_NAME = 'rail-map-extension-db';
  const STORE = 'snapshots';
  const KEY = 'latest';
  const REMOTE_BASE = 'https://raw.githubusercontent.com/aaaAlexanderaaa/railway-isochrone/main/public/data';

  function openDb() {
    return new Promise((resolve, reject) => {
      const req = indexedDB.open(DB_NAME, 1);
      req.onupgradeneeded = () => {
        if (!req.result.objectStoreNames.contains(STORE)) {
          req.result.createObjectStore(STORE);
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error || new Error('无法打开本地缓存库'));
    });
  }

  async function idbGet(key) {
    const db = await openDb();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(STORE, 'readonly');
      const req = tx.objectStore(STORE).get(key);
      req.onsuccess = () => resolve(req.result || null);
      req.onerror = () => reject(req.error);
      tx.oncomplete = () => db.close();
    });
  }

  async function idbPut(key, val) {
    const db = await openDb();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(STORE, 'readwrite');
      tx.objectStore(STORE).put(val, key);
      tx.oncomplete = () => { db.close(); resolve(); };
      tx.onerror = () => { db.close(); reject(tx.error || new Error('写入缓存失败')); };
    });
  }

  async function idbDelete(key) {
    const db = await openDb();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(STORE, 'readwrite');
      tx.objectStore(STORE).delete(key);
      tx.oncomplete = () => { db.close(); resolve(); };
      tx.onerror = () => { db.close(); reject(tx.error); };
    });
  }

  function releaseRank(tag) {
    const m = String(tag || '').match(/gtfs-(\d{8})-(\d{6})/);
    return m ? `${m[1]}${m[2]}` : '';
  }

  function validateSnapshotObject(data, expectedRelease) {
    if (!data || typeof data !== 'object' || !data.meta) {
      throw new Error('快照缺少 meta 字段');
    }
    if (!Array.isArray(data.stations) || data.stations.length < 1000) {
      throw new Error('快照车站数量异常');
    }
    if (!Array.isArray(data.off) || data.off.length < 1000 || !Array.isArray(data.stops)) {
      throw new Error('快照车次索引不完整');
    }
    if (expectedRelease && data.meta.release !== expectedRelease) {
      throw new Error(`快照版本不匹配（期望 ${expectedRelease}，实际 ${data.meta.release}）`);
    }
    return data.meta;
  }

  async function fetchJsonWithTimeout(url, timeoutMs) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
      const r = await fetch(url, { cache: 'no-cache', signal: ctrl.signal });
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      return await r.json();
    } finally {
      clearTimeout(timer);
    }
  }

  async function fetchTextWithTimeout(url, timeoutMs) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
      const r = await fetch(url, { cache: 'no-cache', signal: ctrl.signal });
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      return await r.text();
    } finally {
      clearTimeout(timer);
    }
  }

  async function getBundledManifest() {
    const url = chrome.runtime.getURL('data/manifest.json');
    const r = await fetch(url);
    if (!r.ok) throw new Error(`无法读取内置清单 HTTP ${r.status}`);
    return r.json();
  }

  // 选择较新快照：如果扩展内置版本比 IndexedDB 缓存更新，直接用内置；否则用已验证缓存。
  async function resolveBootSource() {
    const bundled = await getBundledManifest();
    const bundledUrl = chrome.runtime.getURL('data/net.json');
    let cached = null;
    try {
      cached = await idbGet(KEY);
    } catch (_) {
      cached = null;
    }

    if (cached && cached.release && typeof cached.jsonText === 'string') {
      if (releaseRank(cached.release) > releaseRank(bundled.current)) {
        const blobUrl = URL.createObjectURL(new Blob([cached.jsonText], { type: 'application/json' }));
        return {
          netUrl: blobUrl,
          revokeUrl: blobUrl,
          source: 'cached',
          release: cached.release,
          bundledRelease: bundled.current,
        };
      }
    }
    return {
      netUrl: bundledUrl,
      revokeUrl: null,
      source: 'bundled',
      release: bundled.current,
      bundledRelease: bundled.current,
    };
  }

  async function checkAndDownloadUpdate(currentRelease) {
    const remoteManifest = await fetchJsonWithTimeout(`${REMOTE_BASE}/manifest.json`, 15000);
    const remoteTag = remoteManifest && remoteManifest.current;
    if (!remoteTag) throw new Error('远端清单缺少 current 版本号');
    if (releaseRank(remoteTag) <= releaseRank(currentRelease)) {
      return { updated: false, release: currentRelease, remoteRelease: remoteTag };
    }
    const jsonText = await fetchTextWithTimeout(`${REMOTE_BASE}/net.json`, 45000);
    const parsed = JSON.parse(jsonText);
    const meta = validateSnapshotObject(parsed, remoteTag);
    await idbPut(KEY, {
      release: meta.release,
      savedAt: new Date().toISOString(),
      stations: meta.stations,
      trips: meta.trips,
      jsonText,
    });
    const blobUrl = URL.createObjectURL(new Blob([jsonText], { type: 'application/json' }));
    return {
      updated: true,
      release: meta.release,
      stations: meta.stations,
      trips: meta.trips,
      netUrl: blobUrl,
      revokeUrl: blobUrl,
    };
  }

  async function resetToBundled() {
    try {
      await idbDelete(KEY);
    } catch (_) { /* ignore */ }
    return resolveBootSource();
  }

  globalScope.RailDataStore = {
    resolveBootSource,
    checkAndDownloadUpdate,
    resetToBundled,
    releaseRank,
    validateSnapshotObject,
  };
})(typeof globalThis !== 'undefined' ? globalThis : self);
