// Role: 宿主页面 MAIN world 地图投影桥接；探测 Windy Leaflet GL 与通用 Leaflet/Mapbox/MapLibre 实例。
// 契约：docs/specs/extension.md；仅输出视口投影与 Windy 时间轴，不接触扩展存储或业务计算。
'use strict';

(function () {
  if (window.__RAIL_MAP_BRIDGE_INSTALLED__) return;
  window.__RAIL_MAP_BRIDGE_INSTALLED__ = true;

  const G = window.RailGeoMath;
  if (!G) return;

  const EVT_OUT = 'rail-map:bridge-state';
  const EVT_IN_POINTS = 'rail-map:set-active-points';
  const EVT_IN_PAN = 'rail-map:pan-to';
  const EVT_IN_PING = 'rail-map:ping';

  let adapter = null;      // { name, kind, map, store, coordSystem, project, getCenterZoom, getContainer, panTo, bind }
  let activePoints = [];   // [[id, lat, lon], ...] 仅 3D/倾斜模式用于宿主原生逐点投影
  let lastTimestampMs = null;
  let rafId = 0;
  let lastSig = '';
  let startedAt = Date.now();
  const capturedMaps = [];

  function looksLikeLeafletMap(obj) {
    return !!(obj && typeof obj === 'object'
      && typeof obj.latLngToContainerPoint === 'function'
      && typeof obj.getCenter === 'function'
      && typeof obj.getZoom === 'function'
      && typeof obj.getContainer === 'function');
  }

  function looksLikeGlMap(obj) {
    return !!(obj && typeof obj === 'object'
      && typeof obj.project === 'function'
      && typeof obj.getCenter === 'function'
      && typeof obj.getZoom === 'function'
      && typeof obj.getContainer === 'function');
  }

  // 在 document_start 温和拦截全局 Leaflet / MapLibre / Mapbox Map 实例，不破坏原行为
  function hookGlobalConstructor(globalName, kind) {
    let wrapped = false;
    function tryWrap(ns) {
      if (wrapped || !ns || typeof ns.Map !== 'function') return;
      wrapped = true;
      const OrigMap = ns.Map;
      if (kind === 'leaflet' && OrigMap.prototype && typeof OrigMap.prototype.initialize === 'function') {
        const origInit = OrigMap.prototype.initialize;
        OrigMap.prototype.initialize = function (...args) {
          const ret = origInit.apply(this, args);
          capturedMaps.push({ kind, map: this });
          scheduleDetect();
          return ret;
        };
      } else {
        const ProxyMap = new Proxy(OrigMap, {
          construct(target, args, newTarget) {
            const inst = Reflect.construct(target, args, newTarget);
            capturedMaps.push({ kind, map: inst });
            scheduleDetect();
            return inst;
          },
        });
        try { ns.Map = ProxyMap; } catch (_) { /* readonly */ }
      }
    }
    if (window[globalName]) {
      tryWrap(window[globalName]);
      return;
    }
    let current;
    try {
      Object.defineProperty(window, globalName, {
        configurable: true,
        enumerable: true,
        get() { return current; },
        set(val) {
          current = val;
          tryWrap(val);
        },
      });
    } catch (_) { /* ignore non-configurable */ }
  }

  hookGlobalConstructor('L', 'leaflet');
  hookGlobalConstructor('maplibregl', 'maplibre');
  hookGlobalConstructor('mapboxgl', 'mapbox');

  function safeWindyRequire(W, name) {
    if (!W || typeof W.require !== 'function') return null;
    try { return W.require(name); } catch (_) { return null; }
  }

  function findWindyObjects() {
    const W = window.W;
    if (!W || typeof W !== 'object') return null;

    let map = null;
    const modMap = safeWindyRequire(W, '@windy/map') || safeWindyRequire(W, 'map');
    if (looksLikeLeafletMap(modMap?.map) || looksLikeGlMap(modMap?.map)) map = modMap.map;
    else if (looksLikeLeafletMap(modMap) || looksLikeGlMap(modMap)) map = modMap;
    else if (looksLikeLeafletMap(W.map) || looksLikeGlMap(W.map)) map = W.map;

    if (!map) {
      for (const k of Object.keys(W)) {
        let v;
        try { v = W[k]; } catch (_) { continue; }
        if (looksLikeLeafletMap(v) || looksLikeGlMap(v)) { map = v; break; }
      }
    }

    const store = safeWindyRequire(W, '@windy/store') || safeWindyRequire(W, 'store') || W.store || null;
    const broadcast = safeWindyRequire(W, '@windy/broadcast') || safeWindyRequire(W, 'broadcast') || W.broadcast || null;
    return { map, store, broadcast };
  }

  function findDomMap() {
    const selectors = ['#leaflet-map', '.leaflet-container', '.maplibregl-map', '.mapboxgl-map'];
    for (const sel of selectors) {
      const el = document.querySelector(sel);
      if (!el) continue;
      for (const key of Object.keys(el)) {
        let v;
        try { v = el[key]; } catch (_) { continue; }
        if (looksLikeLeafletMap(v)) return { kind: 'leaflet', map: v };
        if (looksLikeGlMap(v)) return { kind: 'gl', map: v };
      }
    }
    return null;
  }

  function makeAdapter(name, kind, map, extras = {}) {
    const isLeaflet = looksLikeLeafletMap(map);
    const coordSystem = extras.coordSystem || 'wgs84';

    function project(lat, lon) {
      try {
        const [aLat, aLon] = G.applyCoordSystem(lat, lon, coordSystem);
        if (isLeaflet) {
          const p = map.latLngToContainerPoint([aLat, aLon]);
          return p && Number.isFinite(p.x) && Number.isFinite(p.y) ? { x: p.x, y: p.y } : null;
        }
        const p = map.project([aLon, aLat]);
        return p && Number.isFinite(p.x) && Number.isFinite(p.y) ? { x: p.x, y: p.y } : null;
      } catch (_) {
        return null;
      }
    }

    function getCenterZoom() {
      try {
        const c = map.getCenter();
        const z = Number(map.getZoom());
        const lat = Number(c?.lat ?? c?.[0]);
        const lng = Number(c?.lng ?? c?.lon ?? c?.[1]);
        if (!Number.isFinite(lat) || !Number.isFinite(lng) || !Number.isFinite(z)) return null;
        return { lat, lng, zoom: z };
      } catch (_) {
        return null;
      }
    }

    function getContainer() {
      try {
        return map.getContainer();
      } catch (_) {
        return document.querySelector('#leaflet-map, .leaflet-container, .maplibregl-map, .mapboxgl-map');
      }
    }

    function panTo(lat, lon, zoom) {
      try {
        const [aLat, aLon] = G.applyCoordSystem(lat, lon, coordSystem);
        if (isLeaflet) {
          if (zoom != null && typeof map.setView === 'function') map.setView([aLat, aLon], zoom, { animate: true });
          else if (typeof map.panTo === 'function') map.panTo([aLat, aLon], { animate: true });
        } else if (typeof map.flyTo === 'function') {
          const opt = { center: [aLon, aLat], duration: 500 };
          if (zoom != null) opt.zoom = zoom;
          map.flyTo(opt);
        } else if (typeof map.easeTo === 'function') {
          map.easeTo({ center: [aLon, aLat] });
        }
      } catch (_) { /* ignore */ }
    }

    function bind(onChange) {
      const events = ['move', 'zoom', 'moveend', 'zoomend', 'resize', 'render', 'pitch', 'rotate', 'viewreset'];
      if (typeof map.on === 'function') {
        for (const ev of events) {
          try { map.on(ev, onChange); } catch (_) { /* ignore */ }
        }
      }
      if (extras.store && typeof extras.store.on === 'function') {
        try { extras.store.on('timestamp', onChange); } catch (_) { /* ignore */ }
      }
      if (extras.broadcast && typeof extras.broadcast.on === 'function') {
        try { extras.broadcast.on('paramsChanged', onChange); } catch (_) { /* ignore */ }
        try { extras.broadcast.on('redrawFinished', onChange); } catch (_) { /* ignore */ }
      }
    }

    function readTimestamp() {
      try {
        if (extras.store && typeof extras.store.get === 'function') {
          const ts = Number(extras.store.get('timestamp'));
          if (Number.isFinite(ts) && ts > 1e11) return ts;
        }
      } catch (_) { /* ignore */ }
      return null;
    }

    return {
      name,
      kind,
      map,
      coordSystem,
      hasTimeline: Boolean(extras.store),
      project,
      getCenterZoom,
      getContainer,
      panTo,
      bind,
      readTimestamp,
    };
  }

  function makeWindyUrlFallback() {
    const container = document.querySelector('#leaflet-map, .leaflet-container, canvas');
    const view = G.parseWindyUrlView(location.href);
    if (!container || !view) return null;
    return {
      name: 'windy-url',
      kind: 'url-fallback',
      coordSystem: 'wgs84',
      hasTimeline: false,
      getContainer: () => document.querySelector('#leaflet-map, .leaflet-container') || container,
      getCenterZoom: () => G.parseWindyUrlView(location.href),
      project: null,
      panTo: () => {},
      bind: () => {},
      readTimestamp: () => null,
    };
  }

  function detectAdapter() {
    const host = location.hostname.toLowerCase();
    const isWindy = host === 'windy.com' || host.endsWith('.windy.com');

    if (isWindy) {
      const windy = findWindyObjects();
      if (windy && windy.map) {
        return makeAdapter('windy', 'windy-leaflet-gl', windy.map, windy);
      }
    }

    for (let i = capturedMaps.length - 1; i >= 0; i--) {
      const entry = capturedMaps[i];
      if (looksLikeLeafletMap(entry.map) || looksLikeGlMap(entry.map)) {
        return makeAdapter(entry.kind, entry.kind, entry.map);
      }
    }

    const domFound = findDomMap();
    if (domFound) {
      return makeAdapter(isWindy ? 'windy' : domFound.kind, domFound.kind, domFound.map);
    }

    if (isWindy && Date.now() - startedAt > 3500) {
      return makeWindyUrlFallback();
    }
    return null;
  }

  function attachAdapter(next) {
    if (!next) return;
    if (adapter && adapter.name === next.name && adapter.map === next.map) return;
    adapter = next;
    adapter.bind(() => scheduleEmit(false));
    scheduleEmit(true);
  }

  function readRect(el) {
    if (!el || typeof el.getBoundingClientRect !== 'function') return null;
    const r = el.getBoundingClientRect();
    if (!(r.width > 40) || !(r.height > 40)) return null;
    return { left: r.left, top: r.top, width: r.width, height: r.height };
  }

  function emitState(force) {
    rafId = 0;
    if (!adapter || adapter.kind === 'url-fallback') {
      const upgraded = detectAdapter();
      if (upgraded && (!adapter || upgraded.kind !== 'url-fallback')) attachAdapter(upgraded);
      else if (!adapter && upgraded) attachAdapter(upgraded);
    }

    const host = location.hostname;
    if (!adapter) {
      const sig = `none:${host}`;
      if (!force && sig === lastSig) return;
      lastSig = sig;
      window.dispatchEvent(new CustomEvent(EVT_OUT, {
        detail: { detected: false, host, adapter: null },
      }));
      return;
    }

    const container = adapter.getContainer();
    const rect = readRect(container);
    const cz = adapter.getCenterZoom();
    if (!rect || !cz) return;

    const ts = adapter.readTimestamp();
    const tsChanged = ts !== lastTimestampMs;
    if (ts != null) lastTimestampMs = ts;

    let payload;
    if (adapter.project) {
      const cal = G.calibrateMercator(adapter.project, cz.lat, cz.lng, cz.zoom);
      if (cal.ok) {
        payload = {
          detected: true,
          host,
          adapter: adapter.name,
          coordSystem: adapter.coordSystem,
          hasTimeline: adapter.hasTimeline,
          timestampMs: ts,
          mode: 'mercator',
          rect,
          zoom: cz.zoom,
          center: { lat: cz.lat, lng: cz.lng },
          mercator: { scale: cal.scale, originX: cal.originX, originY: cal.originY },
        };
      } else {
        // 3D Globe 或倾斜/旋转模式：直接用宿主原生投影批量计算当前活跃站点
        const projected = [];
        for (let i = 0; i < activePoints.length; i++) {
          const [id, lat, lon] = activePoints[i];
          const p = adapter.project(lat, lon);
          if (!p) continue;
          if (p.x < -80 || p.y < -80 || p.x > rect.width + 80 || p.y > rect.height + 80) continue;
          projected.push([id, Math.round(p.x * 10) / 10, Math.round(p.y * 10) / 10]);
        }
        payload = {
          detected: true,
          host,
          adapter: adapter.name,
          coordSystem: adapter.coordSystem,
          hasTimeline: adapter.hasTimeline,
          timestampMs: ts,
          mode: 'projected',
          rect,
          zoom: cz.zoom,
          center: { lat: cz.lat, lng: cz.lng },
          projected,
        };
      }
    } else {
      const merc = G.mercatorFromCenterZoom(cz.lat, cz.lng, cz.zoom, rect.width, rect.height, 256);
      payload = {
        detected: true,
        host,
        adapter: adapter.name,
        coordSystem: adapter.coordSystem,
        hasTimeline: false,
        timestampMs: null,
        mode: 'mercator',
        rect,
        zoom: cz.zoom,
        center: { lat: cz.lat, lng: cz.lng },
        mercator: merc,
      };
    }

    const sig = payload.mode === 'mercator'
      ? `${payload.adapter}|${rect.left.toFixed(0)},${rect.top.toFixed(0)},${rect.width.toFixed(0)},${rect.height.toFixed(0)}|${payload.mercator.scale.toFixed(2)}|${payload.mercator.originX.toFixed(2)}|${payload.mercator.originY.toFixed(2)}|${ts}`
      : `${payload.adapter}|proj|${cz.lat.toFixed(4)},${cz.lng.toFixed(4)},${cz.zoom.toFixed(3)}|${payload.projected.length}|${ts}`;

    if (!force && !tsChanged && sig === lastSig) return;
    lastSig = sig;
    window.dispatchEvent(new CustomEvent(EVT_OUT, { detail: payload }));
  }

  function scheduleEmit(force) {
    if (force) {
      if (rafId) { cancelAnimationFrame(rafId); rafId = 0; }
      emitState(true);
      return;
    }
    if (rafId) return;
    rafId = requestAnimationFrame(() => emitState(false));
  }

  function scheduleDetect() {
    setTimeout(() => {
      const found = detectAdapter();
      if (found) attachAdapter(found);
    }, 0);
  }

  window.addEventListener(EVT_IN_POINTS, (ev) => {
    const list = ev.detail && Array.isArray(ev.detail.points) ? ev.detail.points : [];
    activePoints = list;
    scheduleEmit(true);
  });

  window.addEventListener(EVT_IN_PAN, (ev) => {
    const d = ev.detail;
    if (adapter && d && Number.isFinite(d.lat) && Number.isFinite(d.lon)) {
      adapter.panTo(d.lat, d.lon, d.zoom);
    }
  });

  window.addEventListener(EVT_IN_PING, () => scheduleEmit(true));
  window.addEventListener('resize', () => scheduleEmit(false), { passive: true });
  window.addEventListener('scroll', () => scheduleEmit(false), { passive: true });

  // 启动阶段高频探测，稳定后低频对账（捕获 Windy 时间轴拖动与动画尾帧）
  let pollTicks = 0;
  const pollTimer = setInterval(() => {
    pollTicks += 1;
    if (!adapter || adapter.kind === 'url-fallback') {
      const found = detectAdapter();
      if (found) attachAdapter(found);
      if (pollTicks > 60 && !adapter) {
        emitState(false);
      }
    } else {
      emitState(false);
    }
  }, 450);

  window.addEventListener('pagehide', () => clearInterval(pollTimer), { once: true });
  scheduleDetect();
})();
