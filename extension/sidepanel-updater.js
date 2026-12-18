// Role: Side Panel 自动检查/自动更新调度、顶栏更新条与自定义镜像源授权。
// 契约：docs/specs/extension.md；无网络或权限被拒时静默保底，不干扰当前查询。
'use strict';

(function (globalScope) {
  const Store = globalScope.RailDataStore;

  function createUpdaterController(deps) {
    const $ = (id) => document.getElementById(id);
    let updateMeta = {
      autoCheck: true,
      autoUpdate: false,
      customBaseUrl: '',
      lastCheckAt: 0,
      availableRelease: null,
      availableSource: null,
    };
    let dismissedRelease = null;

    function syncBadge(hasUpdate) {
      if (!chrome.runtime || !chrome.runtime.sendMessage) return;
      try {
        chrome.runtime.sendMessage({ type: 'SET_UPDATE_BADGE', hasUpdate: Boolean(hasUpdate) }, () => {
          void chrome.runtime.lastError;
        });
      } catch (_) { /* ignore */ }
    }

    function fmtLastCheck(ts) {
      if (!ts) return '尚未在线检查';
      const mins = Math.max(0, Math.floor((Date.now() - ts) / 60000));
      if (mins < 2) return '刚刚检查过';
      if (mins < 60) return `${mins} 分钟前检查`;
      const hrs = Math.floor(mins / 60);
      if (hrs < 48) return `${hrs} 小时前检查`;
      return `${Math.floor(hrs / 24)} 天前检查`;
    }

    function renderBanner() {
      const bar = $('update-banner');
      const rel = updateMeta.availableRelease;
      const cur = deps.getCurrentRelease();
      const show = Boolean(rel && Store.releaseRank(rel) > Store.releaseRank(cur) && rel !== dismissedRelease);
      bar.classList.toggle('hidden', !show);
      if (show) {
        $('update-banner-txt').textContent = `发现新时刻表 ${rel}`;
      }
      syncBadge(show);
    }

    function renderSettings() {
      $('chk-auto-check').checked = updateMeta.autoCheck !== false;
      $('chk-auto-update').checked = Boolean(updateMeta.autoUpdate);
      $('custom-mirror-input').value = updateMeta.customBaseUrl || '';
      $('last-check-lbl').textContent = fmtLastCheck(updateMeta.lastCheckAt);
      renderBanner();
    }

    async function ensureCustomOriginPermission(rawUrl) {
      const base = Store.normalizeBaseUrl(rawUrl);
      if (!base) return '';
      if (base.startsWith('https://raw.githubusercontent.com/aaaAlexanderaaa/railway-isochrone')) {
        return base;
      }
      if (!chrome.permissions || !chrome.permissions.request) return base;
      const origin = `${new URL(base).origin}/*`;
      const has = await chrome.permissions.contains({ origins: [origin] }).catch(() => false);
      if (has) return base;
      const granted = await chrome.permissions.request({ origins: [origin] }).catch(() => false);
      if (!granted) throw new Error(`未授予自定义更新源 ${origin} 的网络访问权限`);
      return base;
    }

    async function applyDownloaded(res, quiet) {
      await deps.onReloadSnapshot({
        netUrl: res.netUrl,
        revokeUrl: res.revokeUrl,
        source: 'cached',
        release: res.release,
      });
      updateMeta = await Store.loadUpdateMeta();
      renderSettings();
      deps.setStatus(
        quiet
          ? `已自动更新至最新时刻表 ${res.release}（${res.stations} 站 · ${res.trips} 车次）。`
          : `已更新至 ${res.release}（${res.stations} 站 · ${res.trips} 车次）。`
      );
    }

    async function applyPendingUpdate() {
      const rel = updateMeta.availableRelease;
      if (!rel) return;
      const btn = $('btn-banner-apply');
      btn.disabled = true;
      btn.textContent = '更新中…';
      try {
        const res = await Store.downloadAndCacheRelease(rel, updateMeta.availableSource || updateMeta.customBaseUrl);
        await applyDownloaded(res, false);
      } catch (err) {
        deps.setStatus(`下载新快照失败，继续沿用当前快照：${err.message || err}`, true);
      } finally {
        btn.disabled = false;
        btn.textContent = '立即更新';
      }
    }

    async function manualCheckAndUpdate() {
      const btn = $('btn-check-update');
      btn.disabled = true;
      btn.textContent = '检查更新中…';
      try {
        const res = await Store.checkAndDownloadUpdate(deps.getCurrentRelease(), updateMeta.customBaseUrl);
        updateMeta = await Store.loadUpdateMeta();
        renderSettings();
        if (!res.updated) {
          deps.setStatus(`当前已是最新快照（${res.release}）。`);
        } else {
          await applyDownloaded(res, false);
        }
      } catch (err) {
        deps.setStatus(`在线更新失败，继续沿用当前快照：${err.message || err}`, true);
      } finally {
        btn.disabled = false;
        btn.textContent = '检查在线更新';
      }
    }

    async function maybeAutoCheckOnOpen() {
      updateMeta = await Store.loadUpdateMeta();
      renderSettings();
      const cur = deps.getCurrentRelease();
      // 如果后台闹钟已查到新版，且用户开启了自动静默更新，直接下载应用
      if (updateMeta.availableRelease && Store.releaseRank(updateMeta.availableRelease) > Store.releaseRank(cur)) {
        if (updateMeta.autoUpdate) {
          try {
            const res = await Store.downloadAndCacheRelease(updateMeta.availableRelease, updateMeta.availableSource);
            await applyDownloaded(res, true);
            return;
          } catch (_) { /* 静默保留提示条 */ }
        }
        renderBanner();
        return;
      }
      if (!updateMeta.autoCheck) return;
      if (Date.now() - (updateMeta.lastCheckAt || 0) < Store.CHECK_INTERVAL_MS) return;

      try {
        const check = await Store.checkRemoteVersion(cur, updateMeta.customBaseUrl);
        updateMeta = await Store.loadUpdateMeta();
        if (check.hasUpdate && updateMeta.autoUpdate) {
          const res = await Store.downloadAndCacheRelease(check.remoteRelease, check.sourceBase);
          await applyDownloaded(res, true);
        } else {
          renderSettings();
        }
      } catch (_) {
        // 无代理或断网时静默跳过，不打扰地图查看
      }
    }

    function bind() {
      $('btn-banner-apply').addEventListener('click', applyPendingUpdate);
      $('btn-banner-dismiss').addEventListener('click', () => {
        dismissedRelease = updateMeta.availableRelease;
        renderBanner();
      });
      $('btn-check-update').addEventListener('click', manualCheckAndUpdate);
      $('btn-reset-bundled').addEventListener('click', async () => {
        const info = await Store.resetToBundled();
        await deps.onReloadSnapshot(info);
        updateMeta = await Store.loadUpdateMeta();
        renderSettings();
        deps.setStatus(`已恢复扩展内置快照（${deps.getCurrentRelease()}）。`);
      });
      $('chk-auto-check').addEventListener('change', async (e) => {
        updateMeta = await Store.saveUpdateMeta({ autoCheck: e.target.checked });
        renderSettings();
      });
      $('chk-auto-update').addEventListener('change', async (e) => {
        updateMeta = await Store.saveUpdateMeta({ autoUpdate: e.target.checked });
        renderSettings();
        if (e.target.checked && updateMeta.availableRelease) applyPendingUpdate();
      });
      $('btn-save-mirror').addEventListener('click', async () => {
        const raw = $('custom-mirror-input').value.trim();
        try {
          const base = raw ? await ensureCustomOriginPermission(raw) : '';
          if (raw && !base) throw new Error('请输入有效的 http(s) 目录地址，如 https://example.pages.dev/data');
          updateMeta = await Store.saveUpdateMeta({ customBaseUrl: base });
          renderSettings();
          deps.setStatus(base ? `已保存优先更新源：${base}` : '已清空自定义源，默认使用 GitHub 仓库源。');
        } catch (err) {
          deps.setStatus(String(err.message || err), true);
        }
      });
    }

    return { bind, maybeAutoCheckOnOpen, renderSettings };
  }

  globalScope.RailSidePanelUpdater = { createUpdaterController };
})(typeof globalThis !== 'undefined' ? globalThis : self);
