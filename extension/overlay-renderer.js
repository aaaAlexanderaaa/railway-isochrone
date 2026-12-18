// Role: 高 DPI 透明 Canvas 铁路可达圈渲染器、防重叠标签布局与车站命中检测。
// 契约：docs/specs/extension.md；纯渲染逻辑，不依赖 Chrome 扩展 API，可直接离线单测。
'use strict';

(function (globalScope) {
  const G = globalScope.RailGeoMath || (typeof require === 'function' ? require('./geo-math') : null);

  function projectToScreen(lat, lon, id, viewport, width, projectedLookup) {
    if (viewport.mode === 'projected') {
      const hit = projectedLookup.get(id);
      return hit ? { x: hit[0], y: hit[1] } : null;
    }
    if (!viewport.mercator) return null;
    const [aLat, aLon] = G.applyCoordSystem(lat, lon, viewport.coordSystem);
    return G.projectMercatorPoint(aLat, aLon, viewport.mercator, width);
  }

  function buildScreenPoints(payload, viewport, width, height) {
    if (!payload || !viewport || !viewport.detected) return [];
    const projectedLookup = new Map();
    if (viewport.mode === 'projected' && Array.isArray(viewport.projected)) {
      for (const [id, x, y] of viewport.projected) projectedLookup.set(id, [x, y]);
    }
    const pad = 40;
    const out = [];
    const list = Array.isArray(payload.points) ? payload.points : [];
    for (let i = 0; i < list.length; i++) {
      const pt = list[i];
      const pos = projectToScreen(pt.la, pt.lo, pt.id, viewport, width, projectedLookup);
      if (!pos) continue;
      if (pos.x < -pad || pos.y < -pad || pos.x > width + pad || pos.y > height + pad) continue;
      out.push({ ...pt, x: pos.x, y: pos.y });
    }
    return out;
  }

  function boxesOverlap(a, b) {
    return !(a.x2 < b.x1 || a.x1 > b.x2 || a.y2 < b.y1 || a.y1 > b.y2);
  }

  function drawRoundedRect(ctx, x, y, w, h, r) {
    const rr = Math.min(r, w / 2, h / 2);
    ctx.beginPath();
    ctx.moveTo(x + rr, y);
    ctx.arcTo(x + w, y, x + w, y + h, rr);
    ctx.arcTo(x + w, y + h, x, y + h, rr);
    ctx.arcTo(x, y + h, x, y, rr);
    ctx.arcTo(x, y, x + w, y, rr);
    ctx.closePath();
  }

  function pointRadius(pt, zoom) {
    const zBoost = zoom >= 8 ? 1.6 : zoom >= 6 ? 0.8 : 0;
    if (pt.kind === 'origin') return 8 + zBoost;
    if (pt.kind === 'intersect') return 7.5 + zBoost;
    if (pt.kind === 'backdrop') return 2.4 + zBoost * 0.4;
    if (pt.kind === 'near') return 4.2 + zBoost * 0.6;
    const deg = pt.deg || 20;
    const base = deg >= 300 ? 6.8 : deg >= 100 ? 5.6 : deg >= 30 ? 4.8 : 4.0;
    return base + zBoost;
  }

  function renderOverlay(ctx, width, height, viewport, payload, ui) {
    ctx.clearRect(0, 0, width, height);
    if (!ui || !ui.visible || !payload || !viewport || !viewport.detected) return [];

    const screenPoints = buildScreenPoints(payload, viewport, width, height);
    const zoom = Number(viewport.zoom) || 5;
    const hoverId = ui.hoverId;
    const selectedId = ui.selectedId;
    const pickActive = Boolean(ui.pickActive);

    // 1. 背景非可达/次要大站（缩放较近且开启时低透明度呈现）
    if (ui.showBackdrop && zoom >= 5.2) {
      ctx.save();
      ctx.fillStyle = 'rgba(100, 116, 139, 0.36)';
      for (const pt of screenPoints) {
        if (pt.kind !== 'backdrop') continue;
        const r = pointRadius(pt, zoom);
        ctx.beginPath();
        ctx.arc(pt.x, pt.y, r, 0, Math.PI * 2);
        ctx.fill();
      }
      ctx.restore();
    }

    // 2. 低于预算下限的近途站（仅用户开启显示近途时传入）
    for (const pt of screenPoints) {
      if (pt.kind !== 'near') continue;
      const r = pointRadius(pt, zoom);
      ctx.save();
      ctx.beginPath();
      ctx.arc(pt.x, pt.y, r, 0, Math.PI * 2);
      ctx.fillStyle = pt.color || '#15803d';
      ctx.globalAlpha = 0.55;
      ctx.fill();
      ctx.globalAlpha = 0.9;
      ctx.lineWidth = 1.25;
      ctx.strokeStyle = 'rgba(255,255,255,0.92)';
      ctx.stroke();
      ctx.restore();
    }

    // 3. 预算带内可达站点（绿快红慢 + 白色锐利描边 + 轻阴影，在深浅天气底图都清晰）
    for (const pt of screenPoints) {
      if (pt.kind !== 'band') continue;
      const r = pointRadius(pt, zoom);
      ctx.save();
      ctx.shadowColor = 'rgba(15, 23, 42, 0.34)';
      ctx.shadowBlur = 4;
      ctx.shadowOffsetY = 1;
      ctx.beginPath();
      ctx.arc(pt.x, pt.y, r, 0, Math.PI * 2);
      ctx.fillStyle = pt.color || '#15803d';
      ctx.fill();
      ctx.shadowColor = 'transparent';
      ctx.lineWidth = 1.6;
      ctx.strokeStyle = '#ffffff';
      ctx.stroke();
      ctx.restore();
    }

    // 4. 多圈交集标记（白底深框 + 十字准心）
    for (const pt of screenPoints) {
      if (pt.kind !== 'intersect') continue;
      const r = pointRadius(pt, zoom);
      ctx.save();
      ctx.shadowColor = 'rgba(15, 23, 42, 0.38)';
      ctx.shadowBlur = 5;
      ctx.beginPath();
      ctx.arc(pt.x, pt.y, r, 0, Math.PI * 2);
      ctx.fillStyle = '#ffffff';
      ctx.fill();
      ctx.shadowColor = 'transparent';
      ctx.lineWidth = 2.2;
      ctx.strokeStyle = '#0f172a';
      ctx.stroke();
      ctx.beginPath();
      ctx.moveTo(pt.x - r * 0.48, pt.y);
      ctx.lineTo(pt.x + r * 0.48, pt.y);
      ctx.moveTo(pt.x, pt.y - r * 0.48);
      ctx.lineTo(pt.x, pt.y + r * 0.48);
      ctx.lineWidth = 1.4;
      ctx.strokeStyle = '#0f172a';
      ctx.stroke();
      ctx.restore();
    }

    // 5. 出发地蓝靶心（Apple Blue）
    for (const pt of screenPoints) {
      if (pt.kind !== 'origin') continue;
      const r = pointRadius(pt, zoom);
      ctx.save();
      ctx.beginPath();
      ctx.arc(pt.x, pt.y, r + 6, 0, Math.PI * 2);
      ctx.fillStyle = 'rgba(0, 113, 227, 0.20)';
      ctx.fill();
      ctx.beginPath();
      ctx.arc(pt.x, pt.y, r, 0, Math.PI * 2);
      ctx.fillStyle = '#0071e3';
      ctx.fill();
      ctx.lineWidth = 2.2;
      ctx.strokeStyle = '#ffffff';
      ctx.stroke();
      ctx.beginPath();
      ctx.arc(pt.x, pt.y, Math.max(2.4, r * 0.36), 0, Math.PI * 2);
      ctx.fillStyle = '#ffffff';
      ctx.fill();
      ctx.restore();
    }

    // 6. 选中环与选点悬停高亮环
    for (const pt of screenPoints) {
      if (pt.id === selectedId) {
        const r = pointRadius(pt, zoom) + 6;
        ctx.save();
        ctx.beginPath();
        ctx.arc(pt.x, pt.y, r, 0, Math.PI * 2);
        ctx.setLineDash([4, 3]);
        ctx.lineWidth = 2.4;
        ctx.strokeStyle = '#0f172a';
        ctx.stroke();
        ctx.restore();
      }
      if (pickActive && pt.id === hoverId) {
        const r = pointRadius(pt, zoom) + 4.5;
        ctx.save();
        ctx.beginPath();
        ctx.arc(pt.x, pt.y, r, 0, Math.PI * 2);
        ctx.lineWidth = 2.2;
        ctx.strokeStyle = '#0071e3';
        ctx.stroke();
        ctx.restore();
      }
    }

    // 7. 防重叠城市耗时胶囊标签
    if (ui.showLabels !== false) {
      const candidates = screenPoints
        .filter((pt) => pt.label && (pt.kind === 'origin' || pt.kind === 'intersect' || pt.kind === 'band' || pt.id === selectedId))
        .sort((a, b) => {
          const prio = (p) => (p.id === selectedId ? 4 : p.kind === 'origin' ? 3 : p.kind === 'intersect' ? 2 : 1);
          const dp = prio(b) - prio(a);
          if (dp !== 0) return dp;
          return (b.deg || 0) - (a.deg || 0) || (a.typ || 9999) - (b.typ || 9999);
        });

      const maxLabels = zoom >= 8 ? 48 : zoom >= 6.5 ? 28 : zoom >= 5.2 ? 18 : 11;
      const placed = [];
      ctx.save();
      ctx.font = '600 11px -apple-system, BlinkMacSystemFont, "SF Pro Text", "PingFang SC", sans-serif';
      ctx.textBaseline = 'middle';

      for (const pt of candidates) {
        if (placed.length >= maxLabels && pt.kind !== 'origin' && pt.id !== selectedId) break;
        const text = pt.label;
        const tw = ctx.measureText(text).width;
        const padX = 6;
        const dotSpace = pt.kind === 'origin' ? 0 : 9;
        const boxW = Math.ceil(tw + padX * 2 + dotSpace);
        const boxH = 20;
        const r = pointRadius(pt, zoom);
        const bx = Math.round(pt.x + r + 5);
        const by = Math.round(pt.y - boxH / 2);
        const box = { x1: bx - 2, y1: by - 2, x2: bx + boxW + 2, y2: by + boxH + 2 };
        if (box.x2 > width - 6 || box.y1 < 6 || box.y2 > height - 6) continue;
        if (placed.some((p) => boxesOverlap(p, box))) continue;
        placed.push(box);

        drawRoundedRect(ctx, bx, by, boxW, boxH, 10);
        ctx.fillStyle = pt.kind === 'origin' ? 'rgba(0, 113, 227, 0.94)' : 'rgba(255, 255, 255, 0.92)';
        ctx.shadowColor = 'rgba(15, 23, 42, 0.22)';
        ctx.shadowBlur = 4;
        ctx.shadowOffsetY = 1;
        ctx.fill();
        ctx.shadowColor = 'transparent';
        ctx.lineWidth = 1;
        ctx.strokeStyle = pt.kind === 'origin' ? 'rgba(255,255,255,0.65)' : 'rgba(15, 23, 42, 0.14)';
        ctx.stroke();

        if (pt.kind !== 'origin') {
          ctx.beginPath();
          ctx.arc(bx + padX + 3, by + boxH / 2, 3.2, 0, Math.PI * 2);
          ctx.fillStyle = pt.color || '#15803d';
          ctx.fill();
        }
        ctx.fillStyle = pt.kind === 'origin' ? '#ffffff' : '#0f172a';
        ctx.fillText(text, bx + padX + dotSpace, by + boxH / 2 + 0.5);
      }
      ctx.restore();
    }

    return screenPoints;
  }

  function hitTest(screenPoints, x, y, maxRadius = 24) {
    let best = null;
    let bestScore = Infinity;
    for (let i = 0; i < screenPoints.length; i++) {
      const pt = screenPoints[i];
      if (pt.kind === 'backdrop') continue;
      const d = Math.hypot(pt.x - x, pt.y - y);
      if (d > maxRadius) continue;
      // 同距离优先预算内/交集/出发地
      const bonus = pt.kind === 'intersect' ? -4 : pt.kind === 'band' ? -2 : pt.kind === 'origin' ? -1 : 2;
      const score = d + bonus;
      if (score < bestScore) {
        bestScore = score;
        best = { point: pt, distance: d };
      }
    }
    return best;
  }

  const api = {
    buildScreenPoints,
    renderOverlay,
    hitTest,
    pointRadius,
  };

  globalScope.RailOverlayRenderer = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof globalThis !== 'undefined' ? globalThis : self);
