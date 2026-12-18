// Role: ISOLATED world 协调器；挂载透明固定 Canvas、管理默认透传与选点模式，并与 Side Panel 同步。
// 契约：docs/specs/extension.md；默认 pointer-events:none 绝不阻塞宿主地图操作。
'use strict';

(function () {
  if (window.__RAIL_MAP_CONTENT_INSTALLED__) return;
  window.__RAIL_MAP_CONTENT_INSTALLED__ = true;

  const Renderer = window.RailOverlayRenderer;
  const CapsuleAPI = window.RailOverlayCapsule;
  if (!Renderer || !CapsuleAPI) return;

  const EVT_BRIDGE_IN = 'rail-map:bridge-state';
  const EVT_BRIDGE_POINTS = 'rail-map:set-active-points';
  const EVT_BRIDGE_PAN = 'rail-map:pan-to';
  const EVT_BRIDGE_PING = 'rail-map:ping';

  let viewport = { detected: false, host: location.hostname, adapter: null };
  let overlayPayload = null;
  let screenPoints = [];
  let ui = {
    visible: true,
    pickMode: false,
    altPressed: false,
    showLabels: true,
    showBackdrop: false,
    hoverId: null,
    selectedId: null,
  };
  let pointerDownPos = null;
  let lastNotifiedStatusSig = '';

  // 独立固定定位透明 Canvas，跟随地图容器 rect 裁剪，不改动宿主 DOM 树
  const canvas = document.createElement('canvas');
  canvas.id = 'rail-map-overlay-canvas';
  canvas.style.cssText = 'position:fixed;left:0;top:0;width:0;height:0;pointer-events:none;z-index:2147483000;';
  document.documentElement.appendChild(canvas);
  const ctx = canvas.getContext('2d');

  const capsule = CapsuleAPI.createCapsule({
    onToggleVisible() {
      ui.visible = !ui.visible;
      if (!ui.visible) {
        ui.hoverId = null;
        capsule.showTooltip(null);
      }
      redraw();
      notifyPanelStatus(true);
    },
    onTogglePick() {
      ui.pickMode = !ui.pickMode;
      if (!effectivePick()) {
        ui.hoverId = null;
        capsule.showTooltip(null);
      }
      redraw();
      notifyPanelStatus(true);
    },
    onOpenPanel() {
      chrome.runtime.sendMessage({ type: 'OPEN_SIDE_PANEL' }, (resp) => {
        if (chrome.runtime.lastError || !resp || !resp.ok) {
          capsule.flashNotice((resp && resp.reason) || '请点击浏览器右上角的铁路可达圈图标打开侧边栏', 3600);
        }
      });
    },
  });

  function effectivePick() {
    return ui.visible && (ui.pickMode || ui.altPressed);
  }

  function capsuleSummary() {
    if (!viewport.detected) return '铁路可达圈 · 等待地图';
    if (!overlayPayload || !overlayPayload.summary) return '铁路可达圈 · 点面板选出发地';
    return overlayPayload.summary;
  }

  function syncCanvasRect() {
    if (!viewport.detected || !viewport.rect || !ui.visible) {
      canvas.style.width = '0px';
      canvas.style.height = '0px';
      if (canvas.width !== 0 || canvas.height !== 0) {
        canvas.width = 0;
        canvas.height = 0;
      }
      return null;
    }
    const r = viewport.rect;
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const cssW = Math.max(1, Math.round(r.width));
    const cssH = Math.max(1, Math.round(r.height));
    canvas.style.left = `${Math.round(r.left)}px`;
    canvas.style.top = `${Math.round(r.top)}px`;
    canvas.style.width = `${cssW}px`;
    canvas.style.height = `${cssH}px`;
    const pxW = Math.round(cssW * dpr);
    const pxH = Math.round(cssH * dpr);
    if (canvas.width !== pxW || canvas.height !== pxH) {
      canvas.width = pxW;
      canvas.height = pxH;
    }
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    return { width: cssW, height: cssH };
  }

  function redraw() {
    capsule.update({
      summary: capsuleSummary(),
      detected: viewport.detected,
      visible: ui.visible,
      pickMode: ui.pickMode,
      altPressed: ui.altPressed,
      pickActive: effectivePick(),
    });
    const box = syncCanvasRect();
    if (!box) {
      screenPoints = [];
      return;
    }
    screenPoints = Renderer.renderOverlay(ctx, box.width, box.height, viewport, overlayPayload, {
      visible: ui.visible,
      pickActive: effectivePick(),
      hoverId: ui.hoverId,
      selectedId: ui.selectedId,
      showLabels: ui.showLabels,
      showBackdrop: ui.showBackdrop,
    });
  }

  function syncPointsToBridge() {
    const pts = overlayPayload && Array.isArray(overlayPayload.points)
      ? overlayPayload.points.filter((p) => p.kind !== 'backdrop').map((p) => [p.id, p.la, p.lo])
      : [];
    window.dispatchEvent(new CustomEvent(EVT_BRIDGE_POINTS, { detail: { points: pts } }));
  }

  function pageStatusSnapshot() {
    return {
      detected: Boolean(viewport.detected),
      host: viewport.host || location.hostname,
      adapter: viewport.adapter || null,
      mode: viewport.mode || null,
      hasTimeline: Boolean(viewport.hasTimeline),
      timestampMs: viewport.timestampMs ?? null,
      visible: ui.visible,
      pickMode: ui.pickMode,
      showLabels: ui.showLabels,
      showBackdrop: ui.showBackdrop,
    };
  }

  function notifyPanelStatus(force) {
    const snap = pageStatusSnapshot();
    const sig = `${snap.detected}|${snap.adapter}|${snap.mode}|${snap.timestampMs}|${snap.visible}|${snap.pickMode}`;
    if (!force && sig === lastNotifiedStatusSig) return;
    lastNotifiedStatusSig = sig;
    try {
      chrome.runtime.sendMessage({ type: 'PAGE_STATUS_CHANGED', status: snap }, () => {
        void chrome.runtime.lastError;
      });
    } catch (_) { /* extension context reloaded */ }
  }

  // 接收 MAIN world 视口帧
  window.addEventListener(EVT_BRIDGE_IN, (ev) => {
    const detail = ev.detail;
    if (!detail) return;
    const prevAdapter = viewport.adapter;
    const prevTs = viewport.timestampMs;
    viewport = detail;
    redraw();
    if (prevAdapter !== viewport.adapter || prevTs !== viewport.timestampMs) {
      notifyPanelStatus(false);
    }
  });

  // 按住 Alt 临时激活选点模式，松开自动恢复 100% 透传
  window.addEventListener('keydown', (e) => {
    if (e.key === 'Alt' && !ui.altPressed) {
      ui.altPressed = true;
      redraw();
    }
  }, true);
  window.addEventListener('keyup', (e) => {
    if (e.key === 'Alt' && ui.altPressed) {
      ui.altPressed = false;
      if (!effectivePick()) {
        ui.hoverId = null;
        capsule.showTooltip(null);
      }
      redraw();
    }
  }, true);
  window.addEventListener('blur', () => {
    if (ui.altPressed) {
      ui.altPressed = false;
      if (!effectivePick()) {
        ui.hoverId = null;
        capsule.showTooltip(null);
      }
      redraw();
    }
  });

  function inMapRect(clientX, clientY) {
    const r = viewport.rect;
    if (!r) return false;
    return clientX >= r.left && clientX <= r.left + r.width && clientY >= r.top && clientY <= r.top + r.height;
  }

  // 选点悬停：只读探测，永不阻止原地图鼠标事件
  window.addEventListener('pointermove', (e) => {
    if (!effectivePick() || !viewport.rect || capsule.containsTarget(e.target)) {
      if (ui.hoverId != null) {
        ui.hoverId = null;
        capsule.showTooltip(null);
        redraw();
      }
      return;
    }
    if (!inMapRect(e.clientX, e.clientY)) {
      if (ui.hoverId != null) {
        ui.hoverId = null;
        capsule.showTooltip(null);
        redraw();
      }
      return;
    }
    const localX = e.clientX - viewport.rect.left;
    const localY = e.clientY - viewport.rect.top;
    const hit = Renderer.hitTest(screenPoints, localX, localY, 24);
    const nextId = hit ? hit.point.id : null;
    if (nextId !== ui.hoverId) {
      ui.hoverId = nextId;
      redraw();
    }
    capsule.showTooltip(hit ? hit.point : null, e.clientX, e.clientY);
  }, true);

  window.addEventListener('pointerdown', (e) => {
    pointerDownPos = { x: e.clientX, y: e.clientY };
  }, true);

  // 仅当选点模式开启、非拖动点击且命中车站圆点时拦截事件，其余全部透传给原地图
  window.addEventListener('click', (e) => {
    if (!effectivePick() || !viewport.rect || capsule.containsTarget(e.target)) return;
    if (pointerDownPos && Math.hypot(e.clientX - pointerDownPos.x, e.clientY - pointerDownPos.y) > 6) return;
    if (!inMapRect(e.clientX, e.clientY)) return;

    const localX = e.clientX - viewport.rect.left;
    const localY = e.clientY - viewport.rect.top;
    const hit = Renderer.hitTest(screenPoints, localX, localY, 24);
    if (!hit) return;

    e.preventDefault();
    e.stopPropagation();
    e.stopImmediatePropagation();

    ui.selectedId = hit.point.id;
    redraw();
    try {
      chrome.runtime.sendMessage({ type: 'STATION_SELECTED', stopI: hit.point.id }, () => {
        void chrome.runtime.lastError;
      });
    } catch (_) { /* ignore */ }
  }, true);

  // 接收 Side Panel 指令
  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    if (!msg || typeof msg !== 'object') return undefined;
    if (msg.type === 'GET_PAGE_STATUS') {
      window.dispatchEvent(new CustomEvent(EVT_BRIDGE_PING));
      sendResponse({ ok: true, status: pageStatusSnapshot() });
      return false;
    }
    if (msg.type === 'SET_OVERLAY_DATA') {
      overlayPayload = msg.payload || null;
      if (msg.selectedId !== undefined) ui.selectedId = msg.selectedId;
      syncPointsToBridge();
      redraw();
      sendResponse({ ok: true });
      return false;
    }
    if (msg.type === 'SET_UI_FLAGS') {
      if (typeof msg.visible === 'boolean') ui.visible = msg.visible;
      if (typeof msg.pickMode === 'boolean') ui.pickMode = msg.pickMode;
      if (typeof msg.showLabels === 'boolean') ui.showLabels = msg.showLabels;
      if (typeof msg.showBackdrop === 'boolean') ui.showBackdrop = msg.showBackdrop;
      if (msg.selectedId !== undefined) ui.selectedId = msg.selectedId;
      if (!effectivePick()) {
        ui.hoverId = null;
        capsule.showTooltip(null);
      }
      redraw();
      sendResponse({ ok: true, status: pageStatusSnapshot() });
      return false;
    }
    if (msg.type === 'PAN_TO') {
      window.dispatchEvent(new CustomEvent(EVT_BRIDGE_PAN, {
        detail: { lat: msg.lat, lon: msg.lon, zoom: msg.zoom },
      }));
      sendResponse({ ok: true });
      return false;
    }
    return undefined;
  });

  // 启动时主动握手桥接与侧边栏
  window.dispatchEvent(new CustomEvent(EVT_BRIDGE_PING));
  redraw();
  notifyPanelStatus(true);
})();
