// Role: MV3 Service Worker；配置点击图标打开 Side Panel，支持按需挂载其他地图标签页。
// 契约：docs/specs/extension.md；不长期持有业务查询状态，随时可安全挂起重启。
'use strict';

function configureSidePanel() {
  if (chrome.sidePanel && chrome.sidePanel.setPanelBehavior) {
    chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true }).catch(() => {});
  }
}

chrome.runtime.onInstalled.addListener(configureSidePanel);
chrome.runtime.onStartup.addListener(configureSidePanel);
configureSidePanel();

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg || typeof msg !== 'object') return undefined;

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
