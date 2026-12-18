// Role: MV3 Service Worker；管理 Side Panel 入口、按需注入及每 24 小时后台静默检查时刻表更新。
// 契约：docs/specs/extension.md；不长期持有业务查询状态，后台检查失败静默跳过。
'use strict';

const ALARM_CHECK = 'rail-map-check-dataset';
const DEFAULT_REMOTE_BASE = 'https://raw.githubusercontent.com/aaaAlexanderaaa/railway-isochrone/main/public/data';
const UPDATE_KEY = 'railExtUpdateMeta';

function configureSidePanel() {
  if (chrome.sidePanel && chrome.sidePanel.setPanelBehavior) {
    chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true }).catch(() => {});
  }
}

function scheduleDailyCheck() {
  if (!chrome.alarms) return;
  chrome.alarms.get(ALARM_CHECK, (existing) => {
    if (!existing) {
      chrome.alarms.create(ALARM_CHECK, { delayInMinutes: 15, periodInMinutes: 24 * 60 });
    }
  });
}

function releaseRank(tag) {
  const m = String(tag || '').match(/gtfs-(\d{8})-(\d{6})/);
  return m ? `${m[1]}${m[2]}` : '';
}

function normalizeBase(url) {
  return String(url || '').trim().replace(/\/+$/, '');
}

async function setActionBadge(hasUpdate) {
  if (!chrome.action || !chrome.action.setBadgeText) return;
  try {
    await chrome.action.setBadgeText({ text: hasUpdate ? '新' : '' });
    if (hasUpdate && chrome.action.setBadgeBackgroundColor) {
      await chrome.action.setBadgeBackgroundColor({ color: '#0071e3' });
    }
  } catch (_) { /* ignore */ }
}

async function runBackgroundVersionCheck() {
  try {
    const got = await chrome.storage.local.get([UPDATE_KEY, 'railExtCurrentRelease']);
    const meta = { autoCheck: true, autoUpdate: false, customBaseUrl: '', ...(got[UPDATE_KEY] || {}) };
    if (!meta.autoCheck) return;

    let currentRelease = got.railExtCurrentRelease || '';
    if (!currentRelease) {
      const r = await fetch(chrome.runtime.getURL('data/manifest.json'));
      if (r.ok) currentRelease = (await r.json()).current || '';
    }

    const sources = [];
    const custom = normalizeBase(meta.customBaseUrl);
    if (custom) sources.push(custom);
    sources.push(DEFAULT_REMOTE_BASE);

    for (const base of sources) {
      try {
        const ctrl = new AbortController();
        const timer = setTimeout(() => ctrl.abort(), 12000);
        const resp = await fetch(`${base}/manifest.json`, { cache: 'no-cache', signal: ctrl.signal });
        clearTimeout(timer);
        if (!resp.ok) continue;
        const remote = await resp.json();
        const remoteTag = remote && remote.current;
        if (!remoteTag) continue;
        const hasNew = releaseRank(remoteTag) > releaseRank(currentRelease);
        await chrome.storage.local.set({
          [UPDATE_KEY]: {
            ...meta,
            lastCheckAt: Date.now(),
            availableRelease: hasNew ? remoteTag : null,
            availableSource: hasNew ? base : null,
          },
        });
        await setActionBadge(hasNew);
        return;
      } catch (_) {
        // 单源不可达时尝试下一源，全部不可达静默退出
      }
    }
  } catch (_) { /* silent background check */ }
}

chrome.runtime.onInstalled.addListener(() => {
  configureSidePanel();
  scheduleDailyCheck();
});
chrome.runtime.onStartup.addListener(() => {
  configureSidePanel();
  scheduleDailyCheck();
});
if (chrome.alarms) {
  chrome.alarms.onAlarm.addListener((alarm) => {
    if (alarm && alarm.name === ALARM_CHECK) runBackgroundVersionCheck();
  });
}

configureSidePanel();
scheduleDailyCheck();

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg || typeof msg !== 'object') return undefined;

  if (msg.type === 'SET_UPDATE_BADGE') {
    setActionBadge(Boolean(msg.hasUpdate)).then(() => sendResponse({ ok: true }));
    return true;
  }

  if (msg.type === 'OPEN_SIDE_PANEL') {
    const tab = sender.tab;
    if (!tab || !chrome.sidePanel || !chrome.sidePanel.open) {
      sendResponse({ ok: false, reason: '当前浏览器不支持脚本触发侧边栏，请点右上角扩展图标' });
      return false;
    }
    const target = tab.id != null ? { tabId: tab.id } : { windowId: tab.windowId };
    chrome.sidePanel.open(target)
      .then(() => sendResponse({ ok: true }))
      .catch((err) => sendResponse({
        ok: false,
        reason: `请点击浏览器右上角的铁路可达圈图标打开侧边栏（${String(err?.message || err)}）`,
      }));
    return true;
  }

  if (msg.type === 'ATTACH_TAB') {
    const tabId = msg.tabId;
    if (tabId == null) {
      sendResponse({ ok: false, error: '未获取到目标标签页' });
      return false;
    }
    (async () => {
      try {
        await chrome.scripting.executeScript({
          target: { tabId },
          world: 'MAIN',
          files: ['geo-math.js', 'page-bridge.js'],
        });
        await chrome.scripting.executeScript({
          target: { tabId },
          world: 'ISOLATED',
          files: ['geo-math.js', 'overlay-renderer.js', 'overlay-capsule.js', 'content.js'],
        });
        sendResponse({ ok: true });
      } catch (err) {
        sendResponse({ ok: false, error: String(err?.message || err) });
      }
    })();
    return true;
  }

  return undefined;
});
