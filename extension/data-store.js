// Role: 扩展时刻表快照加载、IndexedDB 缓存、多源检查与在线更新校验。
// 契约：docs/specs/extension.md；在线拉取失败绝不破坏已验证的内置或缓存快照。
'use strict';

(function (globalScope) {
  const DB_NAME = 'rail-map-extension-db';
  const STORE = 'snapshots';
  const KEY = 'latest';
  const DEFAULT_REMOTE_BASE = 'https://raw.githubusercontent.com/aaaAlexanderaaa/railway-isochrone/main/public/data';
  const UPDATE_META_KEY = 'railExtUpdateMeta';
  const CURRENT_RELEASE_KEY = 'railExtCurrentRelease';
  const CHECK_INTERVAL_MS = 24 * 60 * 60 * 1000;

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

  function normalizeBaseUrl(raw) {
    const s = String(raw || '').trim().replace(/\/+$/, '');
    if (!s) return '';
    try {
      const u = new URL(s);
      if (u.protocol !== 'https:' && u.protocol !== 'http:') return '';
      return u.href.replace(/\/+$/, '');
    } catch (_) {
      return '';
    }
  }

  function buildSourceList(customBaseUrl) {
    const list = [];
    const custom = normalizeBaseUrl(customBaseUrl);
    if (custom) list.push(custom);
    if (!list.includes(DEFAULT_REMOTE_BASE)) list.push(DEFAULT_REMOTE_BASE);
    return list;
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
    if (data.dow !== undefined) {
      if (!Array.isArray(data.dow) || data.dow.length !== data.names.length) {
        throw new Error('快照星期掩码长度不匹配');
      }
    }
    if (expectedRelease && data.meta.release !== expectedRelease) {
      throw new Error(`快照版本不匹配（期望 ${expectedRelease}，实际 ${data.meta.release}）`);
    }
    return data.meta;
  }

  async function fetchWithTimeout(url, timeoutMs, asJson) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
      const r = await fetch(url, { cache: 'no-cache', signal: ctrl.signal });
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      return asJson ? await r.json() : await r.text();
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

  async function loadUpdateMeta() {
    const defaults = {
      autoCheck: true,
      autoUpdate: false,
      customBaseUrl: '',
      lastCheckAt: 0,
      availableRelease: null,
      availableSource: null,
    };
    if (!chrome.storage || !chrome.storage.local) return defaults;
    const got = await chrome.storage.local.get(UPDATE_META_KEY).catch(() => ({}));
    return { ...defaults, ...(got && got[UPDATE_META_KEY] ? got[UPDATE_META_KEY] : {}) };
  }

  async function saveUpdateMeta(patch) {
    const cur = await loadUpdateMeta();
    const next = { ...cur, ...patch };
    if (chrome.storage && chrome.storage.local) {
      await chrome.storage.local.set({ [UPDATE_META_KEY]: next }).catch(() => {});
    }
    return next;
  }

  async function recordCurrentRelease(release) {
    if (!release || !chrome.storage || !chrome.storage.local) return;
    await chrome.storage.local.set({ [CURRENT_RELEASE_KEY]: release }).catch(() => {});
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
        await recordCurrentRelease(cached.release);
        return {
          netUrl: blobUrl,
          revokeUrl: blobUrl,
          source: 'cached',
          release: cached.release,
          bundledRelease: bundled.current,
        };
      }
    }
    await recordCurrentRelease(bundled.current);
    return {
      netUrl: bundledUrl,
      revokeUrl: null,
      source: 'bundled',
      release: bundled.current,
      bundledRelease: bundled.current,
    };
  }

  async function checkRemoteVersion(currentRelease, customBaseUrl) {
    const sources = buildSourceList(customBaseUrl);
    let lastErr = null;
    for (const base of sources) {
      try {
        const remote = await fetchWithTimeout(`${base}/manifest.json`, 12000, true);
        const remoteTag = remote && remote.current;
        if (!remoteTag) throw new Error('远端清单缺少 current 版本号');
        const hasUpdate = releaseRank(remoteTag) > releaseRank(currentRelease);
        const checkedAt = Date.now();
        await saveUpdateMeta({
          lastCheckAt: checkedAt,
          availableRelease: hasUpdate ? remoteTag : null,
          availableSource: hasUpdate ? base : null,
        });
        return { hasUpdate, currentRelease, remoteRelease: remoteTag, sourceBase: base, checkedAt };
      } catch (err) {
        lastErr = err;
      }
    }
    throw lastErr || new Error('无法连接更新源');
  }

  async function downloadAndCacheRelease(remoteRelease, sourceBase) {
    const base = normalizeBaseUrl(sourceBase) || DEFAULT_REMOTE_BASE;
    const jsonText = await fetchWithTimeout(`${base}/net.json`, 45000, false);
    const parsed = JSON.parse(jsonText);
    const meta = validateSnapshotObject(parsed, remoteRelease);
    await idbPut(KEY, {
      release: meta.release,
      savedAt: new Date().toISOString(),
      stations: meta.stations,
      trips: meta.trips,
      jsonText,
    });
    await recordCurrentRelease(meta.release);
    await saveUpdateMeta({ availableRelease: null, availableSource: null, lastCheckAt: Date.now() });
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

  async function checkAndDownloadUpdate(currentRelease, customBaseUrl) {
    const check = await checkRemoteVersion(currentRelease, customBaseUrl);
    if (!check.hasUpdate) {
      return { updated: false, release: currentRelease, remoteRelease: check.remoteRelease };
    }
    return downloadAndCacheRelease(check.remoteRelease, check.sourceBase);
  }

  async function resetToBundled() {
    try {
      await idbDelete(KEY);
    } catch (_) { /* ignore */ }
    return resolveBootSource();
  }

  const api = {
    DEFAULT_REMOTE_BASE,
    CHECK_INTERVAL_MS,
    resolveBootSource,
    loadUpdateMeta,
    saveUpdateMeta,
    checkRemoteVersion,
    downloadAndCacheRelease,
    checkAndDownloadUpdate,
    resetToBundled,
    releaseRank,
    normalizeBaseUrl,
    buildSourceList,
    validateSnapshotObject,
  };

  globalScope.RailDataStore = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof globalThis !== 'undefined' ? globalThis : self);
