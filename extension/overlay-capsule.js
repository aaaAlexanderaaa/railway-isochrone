// Role: 宿主地图上的 Shadow DOM 迷你控制胶囊与选点悬浮车站气泡。
// 契约：docs/specs/extension.md；独立 Shadow DOM 零宿主样式污染，默认不遮挡地图核心控件。
'use strict';

(function (globalScope) {
  if (globalScope.RailOverlayCapsule) return;

  const STYLE = `
    :host {
      all: initial;
      font-family: -apple-system, BlinkMacSystemFont, "SF Pro Text", "PingFang SC", "Hiragino Sans GB", sans-serif;
    }
    .capsule {
      position: fixed;
      top: 12px;
      left: 50%;
      transform: translateX(-50%);
      z-index: 2147483600;
      display: inline-flex;
      align-items: center;
      gap: 6px;
      padding: 5px 8px 5px 10px;
      border-radius: 999px;
      background: rgba(255, 255, 255, 0.90);
      backdrop-filter: blur(14px) saturate(160%);
      -webkit-backdrop-filter: blur(14px) saturate(160%);
      border: 1px solid rgba(15, 23, 42, 0.12);
      box-shadow: 0 6px 20px rgba(15, 23, 42, 0.14), 0 1px 2px rgba(15, 23, 42, 0.08);
      color: #0f172a;
      font-size: 12px;
      line-height: 1;
      user-select: none;
      pointer-events: auto;
    }
    .drag {
      display: inline-flex;
      align-items: center;
      gap: 6px;
      cursor: grab;
      padding-right: 4px;
    }
    .drag:active { cursor: grabbing; }
    .dot {
      width: 8px;
      height: 8px;
      border-radius: 50%;
      background: #94a3b8;
      flex-shrink: 0;
    }
    .dot.ok { background: #16a34a; }
    .dot.pick { background: #0071e3; box-shadow: 0 0 0 3px rgba(0, 113, 227, 0.22); }
    .summary {
      font-weight: 600;
      color: #0f172a;
      max-width: 240px;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }
    .sep {
      width: 1px;
      height: 14px;
      background: rgba(15, 23, 42, 0.12);
    }
    .btn {
      appearance: none;
      border: 1px solid rgba(15, 23, 42, 0.10);
      background: rgba(248, 250, 252, 0.9);
      color: #334155;
      border-radius: 999px;
      padding: 5px 10px;
      font-size: 12px;
      font-weight: 500;
      cursor: pointer;
      transition: background 120ms ease, color 120ms ease, border-color 120ms ease;
    }
    .btn:hover { background: #eef2f7; color: #0f172a; }
    .btn:focus-visible { outline: 2px solid #0071e3; outline-offset: 1px; }
    .btn.on {
      background: #0071e3;
      border-color: #0071e3;
      color: #ffffff;
    }
    .btn.on:hover { background: #0062c4; }
    .btn.muted {
      background: rgba(241, 245, 249, 0.85);
      color: #64748b;
    }
    .notice {
      position: fixed;
      top: 52px;
      left: 50%;
      transform: translateX(-50%);
      z-index: 2147483601;
      background: rgba(15, 23, 42, 0.90);
      color: #f8fafc;
      font-size: 12px;
      padding: 7px 12px;
      border-radius: 10px;
      box-shadow: 0 6px 18px rgba(15, 23, 42, 0.25);
      pointer-events: none;
      opacity: 0;
      transition: opacity 150ms ease;
    }
    .notice.show { opacity: 1; }
    .tip {
      position: fixed;
      z-index: 2147483602;
      pointer-events: none;
      display: none;
      min-width: 170px;
      max-width: 260px;
      padding: 8px 10px;
      border-radius: 12px;
      background: rgba(255, 255, 255, 0.96);
      backdrop-filter: blur(12px);
      border: 1px solid rgba(15, 23, 42, 0.12);
      box-shadow: 0 8px 24px rgba(15, 23, 42, 0.18);
      color: #0f172a;
      font-size: 12px;
      line-height: 1.45;
    }
    .tip.show { display: block; }
    .tip-title {
      display: flex;
      align-items: center;
      gap: 6px;
      font-weight: 600;
      font-size: 13px;
      margin-bottom: 3px;
    }
    .tip-sw {
      width: 8px;
      height: 8px;
      border-radius: 50%;
      flex-shrink: 0;
    }
    .tip-meta { color: #334155; font-size: 12px; }
    .tip-extra { color: #0071e3; font-size: 11.5px; margin-top: 3px; }
    .tip-hint { color: #64748b; font-size: 11px; margin-top: 4px; }
    @media (prefers-reduced-motion: reduce) {
      .btn, .notice { transition: none; }
    }
  `;

  function createCapsule(handlers) {
    const host = document.createElement('div');
    host.id = 'rail-map-capsule-host';
    host.style.cssText = 'position:fixed;inset:0;pointer-events:none;z-index:2147483600;';
    const shadow = host.attachShadow({ mode: 'open' });
    shadow.innerHTML = `
      <style>${STYLE}</style>
      <div class="capsule" part="capsule">
        <span class="drag" title="拖动调整胶囊位置">
          <span class="dot" id="dot"></span>
          <span class="summary" id="summary">铁路可达圈</span>
        </span>
        <span class="sep"></span>
        <button type="button" class="btn on" id="btn-vis" title="显示或隐藏铁路可达叠加层">图层</button>
        <button type="button" class="btn" id="btn-pick" title="开启后点击地图圆点查看车次；平时也可直接按住 Alt 临时选点">选点</button>
        <button type="button" class="btn" id="btn-panel" title="打开右侧控制与车次详情栏">面板</button>
      </div>
      <div class="notice" id="notice"></div>
      <div class="tip" id="tip">
        <div class="tip-title"><span class="tip-sw" id="tip-sw"></span><span id="tip-name"></span></div>
        <div class="tip-meta" id="tip-meta"></div>
        <div class="tip-extra" id="tip-extra"></div>
        <div class="tip-hint">点击查看车次与换乘详情</div>
      </div>
    `;

    const capsuleEl = shadow.querySelector('.capsule');
    const dragEl = shadow.querySelector('.drag');
    const dotEl = shadow.getElementById('dot');
    const summaryEl = shadow.getElementById('summary');
    const btnVis = shadow.getElementById('btn-vis');
    const btnPick = shadow.getElementById('btn-pick');
    const btnPanel = shadow.getElementById('btn-panel');
    const noticeEl = shadow.getElementById('notice');
    const tipEl = shadow.getElementById('tip');
    const tipSw = shadow.getElementById('tip-sw');
    const tipName = shadow.getElementById('tip-name');
    const tipMeta = shadow.getElementById('tip-meta');
    const tipExtra = shadow.getElementById('tip-extra');

    btnVis.addEventListener('click', (e) => {
      e.stopPropagation();
      handlers.onToggleVisible();
    });
    btnPick.addEventListener('click', (e) => {
      e.stopPropagation();
      handlers.onTogglePick();
    });
    btnPanel.addEventListener('click', (e) => {
      e.stopPropagation();
      handlers.onOpenPanel();
    });

    // 允许轻拖胶囊避免遮挡局部区域
    let dragState = null;
    dragEl.addEventListener('pointerdown', (e) => {
      e.stopPropagation();
      const r = capsuleEl.getBoundingClientRect();
      dragState = { dx: e.clientX - r.left, dy: e.clientY - r.top };
      dragEl.setPointerCapture(e.pointerId);
    });
    dragEl.addEventListener('pointermove', (e) => {
      if (!dragState) return;
      const x = Math.max(8, Math.min(window.innerWidth - capsuleEl.offsetWidth - 8, e.clientX - dragState.dx));
      const y = Math.max(8, Math.min(window.innerHeight - capsuleEl.offsetHeight - 8, e.clientY - dragState.dy));
      capsuleEl.style.left = `${x}px`;
      capsuleEl.style.top = `${y}px`;
      capsuleEl.style.transform = 'none';
    });
    dragEl.addEventListener('pointerup', (e) => {
      if (!dragState) return;
      dragState = null;
      try { dragEl.releasePointerCapture(e.pointerId); } catch (_) { /* ignore */ }
    });

    let noticeTimer = 0;
    function flashNotice(text, ms = 3200) {
      noticeEl.textContent = text;
      noticeEl.classList.add('show');
      clearTimeout(noticeTimer);
      noticeTimer = setTimeout(() => noticeEl.classList.remove('show'), ms);
    }

    function update(state) {
      summaryEl.textContent = state.summary || '铁路可达圈';
      dotEl.className = 'dot' + (state.pickActive ? ' pick' : state.detected ? ' ok' : '');
      btnVis.className = 'btn ' + (state.visible ? 'on' : 'muted');
      btnVis.textContent = state.visible ? '图层开' : '图层关';
      btnPick.className = 'btn' + (state.pickActive ? ' on' : '');
      btnPick.textContent = state.altPressed && !state.pickMode ? '选点(Alt)' : (state.pickMode ? '选点中' : '选点');
    }

    function showTooltip(pt, clientX, clientY) {
      if (!pt) {
        tipEl.classList.remove('show');
        return;
      }
      tipSw.style.background = pt.kind === 'origin' ? '#0071e3' : (pt.color || '#15803d');
      tipName.textContent = pt.city && pt.city !== pt.name ? `${pt.city} · ${pt.name}` : pt.name;
      tipMeta.textContent = pt.tipMeta || '';
      tipExtra.textContent = pt.tipExtra || '';
      tipExtra.style.display = pt.tipExtra ? '' : 'none';
      tipEl.classList.add('show');

      const w = tipEl.offsetWidth || 200;
      const h = tipEl.offsetHeight || 72;
      let left = clientX + 14;
      let top = clientY - h - 12;
      if (left + w > window.innerWidth - 10) left = clientX - w - 14;
      if (top < 10) top = clientY + 16;
      tipEl.style.left = `${Math.max(8, left)}px`;
      tipEl.style.top = `${Math.max(8, top)}px`;
    }

    function containsTarget(target) {
      return target === host || host.contains(target);
    }

    document.documentElement.appendChild(host);

    return {
      host,
      update,
      showTooltip,
      flashNotice,
      containsTarget,
    };
  }

  globalScope.RailOverlayCapsule = { createCapsule };
})(typeof globalThis !== 'undefined' ? globalThis : self);
