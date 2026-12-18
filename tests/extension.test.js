// Role: 验证 Chrome 扩展的投影校准、Windy 时间戳联动、渲染命中、查询视图模型与构建产物完整性。
// 契约：docs/specs/extension.md；离线运行，不依赖真实浏览器或外部网络。
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const G = require('../extension/geo-math');
const Renderer = require('../extension/overlay-renderer');
const Q = require('../extension/sidepanel-query');
const { Engine } = require('../lib/engine');
const { buildExtension } = require('../scripts/build_extension');

const ROOT = path.resolve(__dirname, '..');

test('2D Web Mercator 锚点校准可精确兼容 256px(Leaflet) 与 512px(MapLibre) 瓦片尺度', () => {
  for (const tileSize of [256, 512]) {
    const view = G.mercatorFromCenterZoom(31.23, 121.47, 6.4, 1200, 800, tileSize);
    const project = (lat, lon) => G.projectMercatorPoint(lat, lon, view, 1200);
    const cal = G.calibrateMercator(project, 31.23, 121.47, 6.4);
    assert.equal(cal.ok, true);
    assert.ok(Math.abs(cal.scale - view.scale) < 1e-3);
    const pReal = project(39.90112, 116.42101);
    const pEst = G.projectMercatorPoint(39.90112, 116.42101, cal, 1200);
    assert.ok(Math.hypot(pReal.x - pEst.x, pReal.y - pEst.y) < 0.05);
  }
});

test('3D 旋转/畸变投影时自动判定非线性并回落宿主原生逐点投影', () => {
  // 模拟旋转 20 度的非轴对齐投影（如 MapLibre 旋转或 Windy 3D Globe）
  const rad = (20 * Math.PI) / 180;
  const view = G.mercatorFromCenterZoom(31.23, 121.47, 6, 1200, 800, 256);
  const rotated = (lat, lon) => {
    const p = G.projectMercatorPoint(lat, lon, view, 1200);
    const dx = p.x - 600;
    const dy = p.y - 400;
    return {
      x: 600 + dx * Math.cos(rad) - dy * Math.sin(rad),
      y: 400 + dx * Math.sin(rad) + dy * Math.cos(rad),
    };
  };
  const cal = G.calibrateMercator(rotated, 31.23, 121.47, 6);
  assert.equal(cal.ok, false);
});

test('Windy 时间戳按北京时间映射为 14 天窗口内 dateOff，超窗清晰标明', () => {
  const anchorMs = Date.parse('2026-12-18T00:00:00+08:00');
  // 北京时间 2026-12-20 01:00（UTC 2026-12-19 17:00）应算作第 +2 天
  const ts1 = Date.parse('2026-12-19T17:00:00Z');
  const r1 = G.timestampToDateOff(ts1, anchorMs);
  assert.equal(r1.dateOff, 2);
  assert.equal(r1.inWindow, true);
  assert.equal(r1.ymd, '2026-12-20');

  // 超过 14 天窗口（+16 天）
  const tsFar = Date.parse('2027-01-03T06:00:00+08:00');
  const r2 = G.timestampToDateOff(tsFar, anchorMs);
  assert.equal(r2.dateOff, 16);
  assert.equal(r2.inWindow, false);
});

test('Windy URL 兜底解析与 WGS84->GCJ02 转换边界', () => {
  const v = G.parseWindyUrlView('https://www.windy.com/?rain,31.230,121.474,6');
  assert.deepEqual(v, { lat: 31.23, lng: 121.474, zoom: 6 });
  assert.equal(G.parseWindyUrlView('https://www.windy.com/'), null);

  const [gLat, gLon] = G.applyCoordSystem(31.23, 121.47, 'gcj02');
  assert.notEqual(gLat, 31.23);
  const [wLat, wLon] = G.applyCoordSystem(31.23, 121.47, 'wgs84');
  assert.deepEqual([wLat, wLon], [31.23, 121.47]);
});

test('OverlayRenderer 双模坐标生成与选点命中检测优先返回预算内/交集站点', () => {
  const view = G.mercatorFromCenterZoom(31.23, 121.47, 7, 1000, 700, 256);
  const viewport = { detected: true, mode: 'mercator', coordSystem: 'wgs84', zoom: 7, mercator: view };
  const payload = {
    points: [
      { id: 1, kind: 'backdrop', name: '背站点', la: 31.23, lo: 121.47, deg: 100 },
      { id: 2, kind: 'band', name: '上海虹桥', la: 31.196, lo: 121.316, deg: 694, typ: 60 },
      { id: 3, kind: 'intersect', name: '杭州东', la: 30.291, lo: 120.213, deg: 520, typ: 50 },
    ],
  };
  const screen = Renderer.buildScreenPoints(payload, viewport, 1000, 700);
  assert.equal(screen.length, 3);
  const pBand = screen.find((p) => p.id === 2);
  // 点击附近 10px 应命中 band 站，绝不命中 backdrop
  const hit = Renderer.hitTest(screen, pBand.x + 8, pBand.y - 6, 24);
  assert.ok(hit);
  assert.equal(hit.point.id, 2);
  // 远离所有站点返回 null（透传给原地图）
  assert.equal(Renderer.hitTest(screen, 5, 5, 24), null);

  // 3D projected 模式
  const viewport3d = {
    detected: true,
    mode: 'projected',
    zoom: 5,
    projected: [[2, 420.5, 310.2], [3, 412, 315]],
  };
  const screen3d = Renderer.buildScreenPoints(payload, viewport3d, 1000, 700);
  assert.equal(screen3d.length, 2);
  // 两点接近时交集点享有更高命中优先级
  const hit3d = Renderer.hitTest(screen3d, 416, 313, 24);
  assert.equal(hit3d.point.id, 3);
});

test('SidePanelQuery 可聚合真实引擎正向可达与反向返程交集并产出地图载荷', () => {
  const miniNet = {
    meta: { release: 'gtfs-20261216-154649', stations: 3, trips: 2 },
    stations: [
      { n: '出发站', la: 31.2, lo: 121.4, c: '出发城', d: 200, p: '上海' },
      { n: '目标站A', la: 30.3, lo: 120.2, c: '目标城A', d: 180, p: '浙江' },
      { n: '目标站B', la: 32.0, lo: 118.8, c: '目标城B', d: 150, p: '江苏' },
    ],
    names: ['G1', 'G2'],
    cls: ['G', 'G'],
    off: [0, 3, 5],
    stops: [0, 1, 2, 1, 0],
    dep: [480, 545, 620, 1020, 1085],
    arr: [480, 540, 620, 1020, 1085],
    dist: [0, 160, 340, 0, 160],
    stOff: [0, 2, 4, 5],
    stTrips: [0, 1, 0, 1, 0],
  };
  const eng = new Engine(miniNet);
  const reach = eng.reach([0], 480, 1200, 'all');
  const mainStats = Q.summarizeReach([...reach.journeys.entries()], {
    dateOff: 0,
    fromMin: 480,
    untilMin: 1200,
    bmax: 180,
    maxTra: 2,
    arriveBy: null,
    nowAbs: 0,
    originStops: [0],
  });

  // 反向返程圈：仅目标城A有返程 G2（17:00->18:05），目标城B无返程
  const con = eng.constraint([0], 1200, 900, 'all', 2, 180, 1200);
  const retView = { id: 1, dir: 'arr', name: '出发城', stops: [0], dateOff: 0, fromMin: 900, untilMin: 1200, bmax: 180, maxTra: 2, arrBy: 1200 };
  const retRes = Q.computeExtraViewSummary(retView, { latest: Array.from(con.latest), arrAt: Array.from(con.arrAt) }, miniNet.stations, 0);

  const agg = Q.aggregateCityRows({
    stations: miniNet.stations,
    origin: { type: 'city', name: '出发城', city: '出发城', stops: [0] },
    mainStats,
    bmin: 0,
    bmax: 180,
    extraViews: [retView],
    extraResults: new Map([[1, retRes]]),
    intersectOnly: true,
    anchorMs: Date.parse('2026-12-18T00:00:00+08:00'),
  });

  assert.equal(agg.totalBandCities, 2);
  assert.equal(agg.rows.length, 1);
  assert.equal(agg.rows[0].city, '目标城A');
  assert.equal(agg.rows[0].inIntersect, true);

  const overlay = Q.buildOverlayPayload({
    stations: miniNet.stations,
    origin: { type: 'city', name: '出发城', city: '出发城', stops: [0] },
    mainStats,
    rows: agg.rows,
    bmin: 0,
    bmax: 180,
    showFaster: false,
    dateLabel: '12/18 周五 08:00–20:00',
    intersectSet: agg.intersectSet,
  });
  assert.ok(overlay.points.some((p) => p.kind === 'origin' && p.id === 0));
  assert.ok(overlay.points.some((p) => p.kind === 'intersect' && p.id === 1));
  assert.match(overlay.summary, /交集 1 城/);
});

test('buildExtension 可装配完整 dist/extension/ 且与唯一源码和快照一致', () => {
  const res = buildExtension({ zip: false });
  const outDir = res.outDir;
  const manifest = JSON.parse(fs.readFileSync(path.join(outDir, 'manifest.json'), 'utf8'));
  assert.equal(manifest.manifest_version, 3);
  assert.equal(manifest.side_panel.default_path, 'sidepanel.html');

  // 确认唯一源码逐字节同步
  assert.equal(
    fs.readFileSync(path.join(ROOT, 'lib', 'engine.js'), 'utf8'),
    fs.readFileSync(path.join(outDir, 'engine.js'), 'utf8')
  );
  assert.equal(
    fs.readFileSync(path.join(ROOT, 'public', 'journey-stats.js'), 'utf8'),
    fs.readFileSync(path.join(outDir, 'journey-stats.js'), 'utf8')
  );
  // 确认图标与快照齐全
  for (const rel of ['icons/icon-16.png', 'icons/icon-128.png', 'data/net.json', 'data/manifest.json', 'engine-worker.js']) {
    const st = fs.statSync(path.join(outDir, rel));
    assert.ok(st.size > 0, `文件为空：${rel}`);
  }
});

test('浏览器脚本上下文加载（顶级 const JourneyStats/Places 不挂 window）时查询与详情均可运行', () => {
  const vm = require('node:vm');
  const outDir = buildExtension({ zip: false }).outDir;
  const sandbox = { console, Intl, Date, Math, Map, Set, Array, Object, Number, String, Boolean, JSON };
  sandbox.window = sandbox;
  sandbox.self = sandbox;
  sandbox.globalThis = sandbox;
  const ctx = vm.createContext(sandbox);

  for (const rel of ['geo-math.js', 'journey-stats.js', 'places.js', 'data-store.js', 'sidepanel-query.js', 'sidepanel-detail.js', 'sidepanel-updater.js']) {
    vm.runInContext(fs.readFileSync(path.join(outDir, rel), 'utf8'), ctx, { filename: rel });
  }
  assert.equal(sandbox.JourneyStats, undefined); // 模拟真实浏览器顶级 const 不挂 window 的行为
  const stats = sandbox.RailSidePanelQuery.summarizeReach([[1, [[1920, 1980, 1, 0, 1920, 0]]]], {
    dateOff: 1, fromMin: 480, untilMin: 1200, bmax: 180, maxTra: 2, arriveBy: null, nowAbs: 0, originStops: [0],
  });
  assert.equal(stats.get(1).typ, 60);
  assert.equal(typeof sandbox.RailSidePanelDetail.createDetailController, 'function');
  assert.equal(typeof sandbox.RailSidePanelUpdater.createUpdaterController, 'function');
});

test('DataStore 更新源规范化、版本排序与星期掩码校验', () => {
  const Store = require('../extension/data-store');
  assert.equal(Store.normalizeBaseUrl('https://railway-map.pages.dev/data///'), 'https://railway-map.pages.dev/data');
  assert.equal(Store.normalizeBaseUrl('javascript:alert(1)'), '');
  assert.deepEqual(Store.buildSourceList('https://railway-map.pages.dev/data/'), [
    'https://railway-map.pages.dev/data',
    Store.DEFAULT_REMOTE_BASE,
  ]);
  assert.ok(Store.releaseRank('gtfs-20261220-090000') > Store.releaseRank('gtfs-20261216-154649'));

  // 北京时间 2026-12-18 为周五(wd=5)，确保不因 UTC 时差偏移成周四
  const anchorMs = Date.parse('2026-12-18T00:00:00+08:00');
  assert.equal(G.chinaOffParts(0, anchorMs).wd, 5);
  assert.equal(G.chinaOffParts(1, anchorMs).wd, 6);
  assert.equal(G.chinaOffParts(2, anchorMs).wd, 0);
});
