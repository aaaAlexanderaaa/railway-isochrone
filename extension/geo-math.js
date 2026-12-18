// Role: 纯数学投影校准、坐标转换、北京时间窗口与耗时配色工具；无 DOM 或 Chrome API 依赖。
// 契约：docs/specs/extension.md；由 page-bridge、content 与 sidepanel 共享。
'use strict';

(function (globalScope) {
  if (globalScope.RailGeoMath) return;

  const CN_TZ = 'Asia/Shanghai';
  const WEEKDAYS = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'];
  // 沿用主站已定色阶：绿快红慢
  const RAMP = ['#166534', '#15803d', '#65a30d', '#eab308', '#f97316', '#dc2626', '#7f1d1d'];
  const TRA_COLOR = ['#2563eb', '#f59e0b', '#ef4444'];

  const pad2 = (n) => String(Math.floor(Math.abs(n))).padStart(2, '0');

  function colorTyp(min) {
    const h = min / 60;
    return RAMP[h < 1 ? 0 : h < 2 ? 1 : h < 3 ? 2 : h < 4 ? 3 : h < 5 ? 4 : h < 6 ? 5 : 6];
  }

  function colorCnt(cnt) {
    return RAMP[cnt < 2 ? 0 : cnt < 5 ? 1 : cnt < 10 ? 2 : cnt < 20 ? 3 : cnt < 40 ? 4 : cnt < 80 ? 5 : 6];
  }

  function fmtDur(min) {
    const m = Math.round(min);
    if (m < 60) return `${m}分`;
    return `${Math.floor(m / 60)}h${pad2(m % 60)}`;
  }

  function fmtClock(min) {
    const norm = ((Math.round(min) % 1440) + 1440) % 1440;
    return `${pad2(Math.floor(norm / 60))}:${pad2(norm % 60)}`;
  }

  function chinaParts(date) {
    const parts = new Intl.DateTimeFormat('en-GB', {
      timeZone: CN_TZ,
      hourCycle: 'h23',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
    }).formatToParts(date || new Date());
    const get = (type) => {
      const item = parts.find((p) => p.type === type);
      return item ? Number(item.value) : 0;
    };
    return { y: get('year'), m: get('month'), d: get('day'), h: get('hour'), min: get('minute') };
  }

  function chinaYmdStr(date) {
    const p = chinaParts(date);
    return `${p.y}-${pad2(p.m)}-${pad2(p.d)}`;
  }

  function chinaMidnightMs(date) {
    return Date.parse(`${chinaYmdStr(date)}T00:00:00+08:00`);
  }

  function chinaOffParts(off, anchorMs) {
    const base = Number.isFinite(anchorMs) ? anchorMs : chinaMidnightMs();
    const p = chinaParts(new Date(base + (Number(off) || 0) * 86400000));
    p.wd = new Date(Date.UTC(p.y, p.m - 1, p.d)).getUTCDay();
    return p;
  }

  function anchorDateStr(off, anchorMs) {
    const p = chinaOffParts(off, anchorMs);
    return `${p.m}/${p.d} ${WEEKDAYS[p.wd]}`;
  }

  function fmtAbs(absMin, anchorMs) {
    const day = Math.floor(absMin / 1440);
    const p = chinaOffParts(day, anchorMs);
    return `${p.m}/${p.d}(${WEEKDAYS[p.wd]}) ${fmtClock(absMin)}`;
  }

  // 将 Windy 毫秒时间戳转为北京时间相对今日锚点的 dateOff（有效窗口 0..13）
  function timestampToDateOff(tsMs, anchorMs) {
    const num = Number(tsMs);
    if (!Number.isFinite(num) || num <= 0) return null;
    const base = Number.isFinite(anchorMs) ? anchorMs : chinaMidnightMs();
    const d = new Date(num);
    const p = chinaParts(d);
    const dayStart = chinaMidnightMs(d);
    const dateOff = Math.round((dayStart - base) / 86400000);
    return {
      dateOff,
      inWindow: dateOff >= 0 && dateOff <= 13,
      ymd: `${p.y}-${pad2(p.m)}-${pad2(p.d)}`,
      label: `${p.m}/${p.d} ${pad2(p.h)}:${pad2(p.min)}`,
      hour: p.h,
      min: p.min,
    };
  }

  function haversineKm(la1, lo1, la2, lo2) {
    const r = 6371;
    const p1 = (la1 * Math.PI) / 180;
    const p2 = (la2 * Math.PI) / 180;
    const dp = p2 - p1;
    const dl = ((lo2 - lo1) * Math.PI) / 180;
    const a = Math.sin(dp / 2) ** 2 + Math.cos(p1) * Math.cos(p2) * Math.sin(dl / 2) ** 2;
    return 2 * r * Math.asin(Math.sqrt(a));
  }

  // Web Mercator 归一化坐标 [0, 1]
  function lonToMercX(lon) {
    return (lon + 180) / 360;
  }

  function latToMercY(lat) {
    const clamped = Math.max(-85.05112878, Math.min(85.05112878, lat));
    const sin = Math.sin((clamped * Math.PI) / 180);
    return 0.5 - Math.log((1 + sin) / (1 - sin)) / (4 * Math.PI);
  }

  function mercXToLon(mx) {
    return mx * 360 - 180;
  }

  function mercYToLat(my) {
    const n = Math.PI - 2 * Math.PI * my;
    return (180 / Math.PI) * Math.atan(0.5 * (Math.exp(n) - Math.exp(-n)));
  }

  // 使用 4 个采样点校核宿主投影是否为无旋转 2D Web Mercator（自动兼容 256/512 tileSize）
  function calibrateMercator(projectFn, centerLat, centerLng, zoom) {
    if (typeof projectFn !== 'function') return { ok: false };
    const lat0 = Math.max(-70, Math.min(70, Number(centerLat) || 34.5));
    const lng0 = Number(centerLng) || 108.5;
    const step = zoom >= 9 ? 0.15 : zoom >= 6 ? 0.5 : 1.5;
    const lat1 = Math.max(-75, Math.min(75, lat0 + step));
    const lng1 = lng0 + step;

    const p0 = projectFn(lat0, lng0);
    const pLon = projectFn(lat0, lng1);
    const pLat = projectFn(lat1, lng0);
    const pDiag = projectFn(lat1, lng1);
    if (!p0 || !pLon || !pLat || !pDiag) return { ok: false };
    const vals = [p0.x, p0.y, pLon.x, pLon.y, pLat.x, pLat.y, pDiag.x, pDiag.y];
    if (vals.some((v) => !Number.isFinite(v))) return { ok: false };

    // 存在明显旋转或极小尺度时切回原生逐点投影
    if (Math.abs(pLon.y - p0.y) > 0.75 || Math.abs(pLat.x - p0.x) > 0.75) {
      return { ok: false };
    }

    const dxMerc = lonToMercX(lng1) - lonToMercX(lng0);
    const dyMerc = latToMercY(lat1) - latToMercY(lat0);
    if (Math.abs(dxMerc) < 1e-9 || Math.abs(dyMerc) < 1e-9) return { ok: false };

    const scaleX = (pLon.x - p0.x) / dxMerc;
    const scaleY = (pLat.y - p0.y) / dyMerc;
    if (!(scaleX > 32) || !(scaleY > 32)) return { ok: false };
    if (Math.abs(scaleX - scaleY) / scaleX > 0.02) return { ok: false };

    const scale = (scaleX + scaleY) / 2;
    const originX = lonToMercX(lng0) * scale - p0.x;
    const originY = latToMercY(lat0) * scale - p0.y;

    const predX = lonToMercX(lng1) * scale - originX;
    const predY = latToMercY(lat1) * scale - originY;
    const err = Math.hypot(predX - pDiag.x, predY - pDiag.y);
    if (err > 1.5) return { ok: false };

    return { ok: true, scale, originX, originY, err };
  }

  function mercatorFromCenterZoom(centerLat, centerLng, zoom, width, height, tileSize = 256) {
    const scale = tileSize * Math.pow(2, zoom);
    const originX = lonToMercX(centerLng) * scale - width / 2;
    const originY = latToMercY(centerLat) * scale - height / 2;
    return { scale, originX, originY };
  }

  function projectMercatorPoint(lat, lon, view, width) {
    let x = lonToMercX(lon) * view.scale - view.originX;
    const y = latToMercY(lat) * view.scale - view.originY;
    // 处理跨越 ±180° 经线时的最靠近视口副本
    if (Number.isFinite(width) && view.scale > 0) {
      const halfW = width / 2;
      while (x - halfW > view.scale / 2) x -= view.scale;
      while (x - halfW < -view.scale / 2) x += view.scale;
    }
    return { x, y };
  }

  // WGS-84 -> GCJ-02（保留给后续高德/腾讯适配器，Windy 等默认不调用）
  const EA = 6378245.0;
  const EE = 0.00669342162296594323;
  function tLat(x, y) {
    let r = -100 + 2 * x + 3 * y + 0.2 * y * y + 0.1 * x * y + 0.2 * Math.sqrt(Math.abs(x));
    r += ((20 * Math.sin(6 * x * Math.PI) + 20 * Math.sin(2 * x * Math.PI)) * 2) / 3;
    r += ((20 * Math.sin(y * Math.PI) + 40 * Math.sin((y / 3) * Math.PI)) * 2) / 3;
    r += ((160 * Math.sin((y / 12) * Math.PI) + 320 * Math.sin((y * Math.PI) / 30)) * 2) / 3;
    return r;
  }
  function tLng(x, y) {
    let r = 300 + x + 2 * y + 0.1 * x * x + 0.1 * x * y + 0.1 * Math.sqrt(Math.abs(x));
    r += ((20 * Math.sin(6 * x * Math.PI) + 20 * Math.sin(2 * x * Math.PI)) * 2) / 3;
    r += ((20 * Math.sin(x * Math.PI) + 40 * Math.sin((x / 3) * Math.PI)) * 2) / 3;
    r += ((150 * Math.sin((x / 12) * Math.PI) + 300 * Math.sin((x / 30) * Math.PI)) * 2) / 3;
    return r;
  }
  function wgs2gcj(lat, lng) {
    if (lng < 72.004 || lng > 137.8347 || lat < 0.8293 || lat > 55.8271) return [lat, lng];
    let dLat = tLat(lng - 105, lat - 35);
    let dLng = tLng(lng - 105, lat - 35);
    const radLat = (lat / 180) * Math.PI;
    let magic = Math.sin(radLat);
    magic = 1 - EE * magic * magic;
    const sq = Math.sqrt(magic);
    dLat = (dLat * 180) / (((EA * (1 - EE)) / (magic * sq)) * Math.PI);
    dLng = (dLng * 180) / ((EA / sq) * Math.cos(radLat) * Math.PI);
    return [lat + dLat, lng + dLng];
  }

  function applyCoordSystem(lat, lon, coordSystem) {
    if (coordSystem === 'gcj02') return wgs2gcj(lat, lon);
    return [lat, lon];
  }

  // 解析 Windy URL 中的视图坐标（仅当内部实例不可访问时作降级兜底）
  function parseWindyUrlView(href) {
    if (!href) return null;
    const q = String(href).match(/[?#&](?:[^=&]*,)?(-?\d+(?:\.\d+)?),(-?\d+(?:\.\d+)?),(\d+(?:\.\d+)?)/);
    if (q) {
      const lat = Number(q[1]);
      const lng = Number(q[2]);
      const zoom = Number(q[3]);
      if (Math.abs(lat) <= 85 && Math.abs(lng) <= 180 && zoom >= 1 && zoom <= 20) {
        return { lat, lng, zoom };
      }
    }
    return null;
  }

  const api = {
    CN_TZ,
    WEEKDAYS,
    RAMP,
    TRA_COLOR,
    pad2,
    colorTyp,
    colorCnt,
    fmtDur,
    fmtClock,
    chinaParts,
    chinaYmdStr,
    chinaMidnightMs,
    chinaOffParts,
    anchorDateStr,
    fmtAbs,
    timestampToDateOff,
    haversineKm,
    lonToMercX,
    latToMercY,
    mercXToLon,
    mercYToLat,
    calibrateMercator,
    mercatorFromCenterZoom,
    projectMercatorPoint,
    wgs2gcj,
    applyCoordSystem,
    parseWindyUrlView,
  };

  globalScope.RailGeoMath = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof globalThis !== 'undefined' ? globalThis : self);
