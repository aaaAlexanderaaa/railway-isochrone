// Role: Chrome Side Panel 主控制器；协调离线 Worker、状态持久化、Windy 时间轴联动与活跃标签页同步。
// 契约：docs/specs/extension.md；跨快照仅持久化站名，不保存数组下标。
'use strict';

(function () {
  const G = window.RailGeoMath;
  const Q = window.RailSidePanelQuery;
  const Store = window.RailDataStore;
  const $ = (id) => document.getElementById(id);

  let stations = [];
  let names = [];
  let meta = {};
  let cityIndex = [];
  let activeTabId = null;
  let queryGen = 0;
  let activeTabName = 'list';
  let anchorMs = G.chinaMidnightMs();
  let lastSyncedWindyTs = null;
  let nextViewId = 1;
  const VIEW_COLORS = ['#7c3aed', '#0891b2', '#e11d48', '#059669'];

  let pageStatus = {
    detected: false, host: '', adapter: null, hasTimeline: false, timestampMs: null,
    visible: true, pickMode: false, showLabels: true, showBackdrop: false,
  };

  let state = {
    origin: null,
    dateOff: 0,
    fromMin: 8 * 60,
    untilMin: 22 * 60,
    bmin: 0,
    bmax: 240,
    cls: 'all',
    maxTra: 2,
    arriveBy: null,
    showFaster: false,
    followWindyDate: true,
    intersectOnly: true,
    extraViews: [],
    rawMainJourneys: [],
    mainStats: new Map(),
    extraResults: new Map(),
    rows: [],
    intersectSet: null,
    selectedStop: null,
    dataSource: 'bundled',
    queried: false,
  };

  function setStatus(text, isErr) {
    const el = $('status-bar');
    el.textContent = text || '';
    el.classList.toggle('err', Boolean(isErr));
  }

  const nowAbs = () => Math.floor((Date.now() - anchorMs) / 60000);

  /* ---------- Worker 通信 ---------- */
  const engineClient = window.RailWorkerClient.createWorkerClient((msg) => setStatus(msg, true));
  const workerCall = (method, args) => engineClient.call(method, args);

  async function bootEngine(bootInfo) {
    const res = await engineClient.boot(bootInfo);
    meta = res.meta || {};
    stations = res.stations || [];
    names = res.names || [];
    cityIndex = Q.buildCityIndex(stations);
    state.dataSource = bootInfo.source;
    ui.renderDataFooter(meta, state.dataSource);
    $('btn-query').disabled = false;
    $('btn-query').textContent = '查询并叠加到地图';
  }

  /* ---------- 持久化（按稳定站名） ---------- */
  function encodeViews() {
    return state.extraViews.map((v) => ({
      ...Places.encode(v, stations),
      id: v.id, dir: v.dir, dateOff: v.dateOff, fromMin: v.fromMin, untilMin: v.untilMin,
      bmax: v.bmax, cls: v.cls, maxTra: v.maxTra, arrBy: v.arrBy, color: v.color,
    }));
  }

  function persistPrefs() {
    if (!chrome.storage || !chrome.storage.local) return;
    chrome.storage.local.set({
      railExtPrefs: {
        origin: state.origin ? Places.encode(state.origin, stations) : null,
        dateOff: state.dateOff, fromMin: state.fromMin, untilMin: state.untilMin,
        bmin: state.bmin, bmax: state.bmax, cls: state.cls, maxTra: state.maxTra,
        arriveBy: state.arriveBy, showFaster: state.showFaster,
        followWindyDate: state.followWindyDate, intersectOnly: state.intersectOnly,
        extraViews: encodeViews(),
      },
    }).catch(() => {});
  }

  function resolveOriginEntry(saved) {
    if (!saved) return null;
    const resolved = Places.resolve(saved, stations);
    if (!resolved) return null;
    const cityEntry = cityIndex.find((c) => c.name === resolved.city);
    resolved.allStops = resolved.type === 'city' && cityEntry ? cityEntry.stops.slice() : resolved.stops.slice();
    return resolved;
  }

  async function loadPrefs() {
    if (!chrome.storage || !chrome.storage.local) return;
    const got = await chrome.storage.local.get('railExtPrefs').catch(() => ({}));
    const p = got && got.railExtPrefs;
    if (!p) return;
    state.dateOff = Math.max(0, Math.min(13, Number(p.dateOff) || 0));
    state.fromMin = Number.isFinite(p.fromMin) ? p.fromMin : 8 * 60;
    state.untilMin = Number.isFinite(p.untilMin) ? p.untilMin : 22 * 60;
    state.bmin = Number.isFinite(p.bmin) ? p.bmin : 0;
    state.bmax = Number.isFinite(p.bmax) ? p.bmax : 240;
    state.cls = p.cls || 'all';
    state.maxTra = Number.isFinite(p.maxTra) ? p.maxTra : 2;
    state.arriveBy = Number.isFinite(p.arriveBy) ? p.arriveBy : null;
    state.showFaster = Boolean(p.showFaster);
    state.followWindyDate = p.followWindyDate !== false;
    state.intersectOnly = p.intersectOnly !== false;
    if (p.origin) {
      state.origin = resolveOriginEntry(p.origin);
      if (!state.origin) setStatus('上次保存的出发地不在新时刻表中，请重新选择。', true);
    }
    if (Array.isArray(p.extraViews)) {
      state.extraViews = p.extraViews.map((v) => Places.resolve(v, stations)).filter(Boolean).slice(0, 3);
      state.extraViews.forEach((v) => {
        v.id = Number(v.id) || nextViewId++;
        nextViewId = Math.max(nextViewId, v.id + 1);
      });
    }
  }

  /* ---------- 活跃标签页同步 ---------- */
  async function getActiveTab() {
    const tabs = await chrome.tabs.query({ active: true, currentWindow: true });
    return tabs[0] || null;
  }

  function sendToActiveTab(msg) {
    if (activeTabId == null) return Promise.resolve(null);
    return new Promise((resolve) => {
      chrome.tabs.sendMessage(activeTabId, msg, (resp) => {
        resolve(chrome.runtime.lastError ? null : (resp || null));
      });
    });
  }

  async function pushOverlayToPage() {
    const payload = state.queried && state.origin
      ? Q.buildOverlayPayload({
        stations, origin: state.origin, mainStats: state.mainStats, rows: state.rows,
        bmin: state.bmin, bmax: state.bmax, showFaster: state.showFaster,
        dateLabel: `${G.anchorDateStr(state.dateOff, anchorMs)} ${ui.minToTimeStr(state.fromMin)}–${ui.minToTimeStr(state.untilMin)}`,
        intersectSet: state.intersectSet,
      })
      : null;
    await sendToActiveTab({ type: 'SET_OVERLAY_DATA', payload, selectedId: state.selectedStop });
  }

  function applyPageStatus(status, fromEvent) {
    pageStatus = status ? { ...pageStatus, ...status } : { ...pageStatus, detected: false, adapter: null, hasTimeline: false, timestampMs: null };
    const badge = $('map-badge');
    const txt = $('map-badge-txt');
    const attachBtn = $('btn-attach');
    if (pageStatus.detected) {
      badge.className = 'pill-badge ok';
      txt.textContent = pageStatus.adapter === 'windy'
        ? (pageStatus.mode === 'projected' ? 'Windy 3D 已连接' : 'Windy 已连接')
        : pageStatus.adapter === 'windy-url' ? 'Windy URL 同步' : `${pageStatus.adapter || '地图'} 已连接`;
      attachBtn.classList.add('hidden');
    } else {
      badge.className = 'pill-badge';
      txt.textContent = status ? '未检测到地图' : '未挂载当前页';
      attachBtn.classList.toggle('hidden', Boolean(status));
    }

    $('tog-vis').classList.toggle('on', Boolean(pageStatus.visible));
    $('tog-pick').classList.toggle('on', Boolean(pageStatus.pickMode));
    $('tog-labels').classList.toggle('on', pageStatus.showLabels !== false);
    $('tog-backdrop').classList.toggle('on', Boolean(pageStatus.showBackdrop));

    const windyBar = $('windy-sync-bar');
    if (pageStatus.hasTimeline && pageStatus.timestampMs) {
      windyBar.classList.remove('hidden');
      const info = G.timestampToDateOff(pageStatus.timestampMs, anchorMs);
      $('windy-time-lbl').textContent = info ? `Windy ${info.label}` : '—';
      const tsChanged = pageStatus.timestampMs !== lastSyncedWindyTs;
      if (state.followWindyDate && info && (fromEvent ? tsChanged : lastSyncedWindyTs === null)) {
        lastSyncedWindyTs = pageStatus.timestampMs;
        if (info.inWindow && info.dateOff !== state.dateOff) {
          state.dateOff = info.dateOff;
          $('date-sel').value = String(state.dateOff);
          persistPrefs();
          if (state.origin) runQuery();
        } else if (!info.inWindow) {
          setStatus(`Windy 当前日期（${info.ymd}）超出 14 天查询窗，暂保留当前日期。`);
        }
      }
    } else {
      windyBar.classList.add('hidden');
    }
  }

  async function syncWithActiveTab() {
    const tab = await getActiveTab();
    activeTabId = tab ? tab.id : null;
    if (activeTabId == null) { applyPageStatus(null, false); return; }
    const resp = await sendToActiveTab({ type: 'GET_PAGE_STATUS' });
    applyPageStatus(resp && resp.ok ? resp.status : null, false);
    if (resp && resp.ok && state.queried) await pushOverlayToPage();
  }

  /* ---------- 查询编排 ---------- */
  function recomputeFromRaw() {
    if (!state.origin || !state.queried) return;
    state.mainStats = Q.summarizeReach(state.rawMainJourneys, {
      dateOff: state.dateOff, fromMin: state.fromMin, untilMin: state.untilMin,
      bmax: state.bmax, maxTra: state.maxTra, arriveBy: state.arriveBy,
      nowAbs: nowAbs(), originStops: state.origin.stops,
    });
    const agg = Q.aggregateCityRows({
      stations, origin: state.origin, mainStats: state.mainStats,
      bmin: state.bmin, bmax: state.bmax, extraViews: state.extraViews,
      extraResults: state.extraResults, intersectOnly: state.intersectOnly, anchorMs,
    });
    state.rows = agg.rows;
    state.intersectSet = agg.intersectSet;
    ui.renderDestList(state);
    if (state.selectedStop != null && activeTabName === 'detail') {
      detailCtrl.render($('detail-body'), state.selectedStop, state);
    }
    pushOverlayToPage();
    const interTxt = state.intersectSet ? ` · 满足全部条件 ${state.intersectSet.size} 城` : '';
    setStatus(`预算内可达 ${agg.totalBandCities} 城${interTxt}（耗时口径：典型中位数）`);
  }

  async function runQuery() {
    if (!state.origin || !state.origin.stops.length) { setStatus('请先输入并选择出发城市或车站。', true); return; }
    if (state.untilMin <= state.fromMin) { setStatus('出发时段无效：结束时间需晚于开始时间。', true); return; }
    const gen = ++queryGen;
    setStatus('正在计算铁路可达圈…');
    try {
      const f = state.dateOff * 1440 + state.fromMin;
      const t = state.dateOff * 1440 + state.untilMin;
      const res = await workerCall('reach', { o: state.origin.stops.join(','), f, t, cls: state.cls });
      if (gen !== queryGen) return;
      state.rawMainJourneys = res.journeys || [];
      state.queried = true;

      state.extraResults = new Map();
      for (const v of state.extraViews.filter((x) => x.name && x.stops && x.stops.length)) {
        const raw = v.dir === 'dep'
          ? await workerCall('reach', { o: v.stops.join(','), f: v.dateOff * 1440 + v.fromMin, t: v.dateOff * 1440 + v.untilMin, cls: v.cls || 'all' })
          : await workerCall('constraint', {
            d: v.stops.join(','), T: v.dateOff * 1440 + (v.arrBy == null ? 1439 : v.arrBy),
            floor: v.dateOff * 1440 + v.fromMin, until: v.dateOff * 1440 + v.untilMin,
            xf: v.maxTra, dur: v.bmax >= 1440 ? 0 : v.bmax, cls: v.cls || 'all',
          });
        if (gen !== queryGen) return;
        state.extraResults.set(v.id, Q.computeExtraViewSummary(v, raw, stations, nowAbs()));
      }
      persistPrefs();
      recomputeFromRaw();
    } catch (err) {
      if (gen !== queryGen) return;
      setStatus(`查询失败：${err.message || err}`, true);
    }
  }

  function switchPane(name) {
    activeTabName = name;
    $('tab-list').classList.toggle('active', name === 'list');
    $('tab-detail').classList.toggle('active', name === 'detail');
    $('pane-list').classList.toggle('hidden', name !== 'list');
    $('pane-detail').classList.toggle('hidden', name !== 'detail');
  }

  function selectStation(stopI, panMap) {
    state.selectedStop = stopI;
    switchPane('detail');
    detailCtrl.render($('detail-body'), stopI, state);
    ui.renderDestList(state);
    sendToActiveTab({ type: 'SET_UI_FLAGS', selectedId: stopI });
    if (panMap && stations[stopI]) sendToActiveTab({ type: 'PAN_TO', lat: stations[stopI].la, lon: stations[stopI].lo });
  }

  const ui = window.RailSidePanelUI.createPanelUI({
    getNetwork: () => ({ stations, cityIndex }),
    getAnchorMs: () => anchorMs,
    onOriginStopsChanged(picked) { state.origin.stops = picked; persistPrefs(); runQuery(); },
    onViewsMutated() { persistPrefs(); if (state.origin) runQuery(); },
    onDeleteView(id) {
      state.extraViews = state.extraViews.filter((x) => x.id !== id);
      ui.renderExtraViews(state);
      persistPrefs();
      if (state.origin) runQuery();
    },
    onSelectRow: (stopI) => selectStation(stopI, true),
  });

  const detailCtrl = window.RailSidePanelDetail.createDetailController({
    workerCall,
    getNetwork: () => ({ stations, names, meta }),
    getAnchorMs: () => anchorMs,
    getNowAbs: nowAbs,
    onSelectStop: (stopI) => selectStation(stopI, true),
    onPanTo: (la, lo) => sendToActiveTab({ type: 'PAN_TO', lat: la, lon: lo }),
  });

  function addExtraView(dir, presetOrigin) {
    if (state.extraViews.length >= 3) { setStatus('最多叠加 3 个附加圈。', true); return; }
    const id = nextViewId++;
    state.extraViews.push({
      id, dir,
      type: presetOrigin ? presetOrigin.type : 'city',
      name: presetOrigin ? presetOrigin.name : '',
      city: presetOrigin ? presetOrigin.city : '',
      stops: presetOrigin ? presetOrigin.stops.slice() : [],
      dateOff: dir === 'arr' ? Math.min(13, state.dateOff + 1) : state.dateOff,
      fromMin: dir === 'arr' ? 6 * 60 : state.fromMin,
      untilMin: 23 * 60 + 59,
      bmax: dir === 'arr' ? 0 : state.bmax,
      cls: state.cls, maxTra: state.maxTra,
      arrBy: dir === 'arr' ? 22 * 60 : null,
      color: VIEW_COLORS[(id - 1) % VIEW_COLORS.length],
    });
    ui.renderExtraViews(state);
    persistPrefs();
    if (presetOrigin && state.origin) runQuery();
  }

  async function reloadWithSnapshot(bootInfo) {
    const prevOrigin = state.origin ? Places.encode(state.origin, stations) : null;
    const prevViews = encodeViews();
    await bootEngine(bootInfo);
    state.selectedStop = null;
    state.origin = resolveOriginEntry(prevOrigin);
    state.extraViews = prevViews.map((v) => Places.resolve(v, stations)).filter(Boolean);
    ui.syncForm(state);
    if (state.origin) await runQuery();
  }

  /* ---------- 事件绑定 ---------- */
  function bindEvents() {
    ui.attachPlaceCombo($('origin-input'), $('origin-drop'), (it) => {
      state.origin = { ...it, allStops: it.stops.slice() };
      ui.renderOriginStations(state);
      persistPrefs();
      runQuery();
    });

    $('btn-demo').addEventListener('click', () => {
      const sh = cityIndex.find((c) => c.name === '上海') || cityIndex[0];
      if (!sh) return;
      state.origin = { type: 'city', name: sh.name, city: sh.name, stops: sh.stops.slice(), allStops: sh.stops.slice() };
      state.bmin = 0; state.bmax = 240; state.fromMin = 7 * 60; state.untilMin = 22 * 60;
      ui.syncForm(state);
      runQuery();
      const s0 = stations[sh.stops[0]];
      if (s0) sendToActiveTab({ type: 'PAN_TO', lat: s0.la, lon: s0.lo, zoom: 6 });
    });

    $('date-sel').addEventListener('change', (e) => { state.dateOff = Number(e.target.value); persistPrefs(); if (state.origin) runQuery(); });
    $('from-time').addEventListener('change', (e) => { const m = ui.timeStrToMin(e.target.value); if (m != null) { state.fromMin = m; persistPrefs(); if (state.origin) runQuery(); } });
    $('until-time').addEventListener('change', (e) => { const m = ui.timeStrToMin(e.target.value); if (m != null) { state.untilMin = m; persistPrefs(); if (state.origin) runQuery(); } });

    $('time-presets').addEventListener('click', (e) => {
      const btn = e.target.closest('[data-tpreset]');
      if (!btn) return;
      const k = btn.dataset.tpreset;
      if (k === 'now') { state.dateOff = 0; const p = G.chinaParts(); state.fromMin = Math.floor((p.h * 60 + p.min) / 5) * 5; state.untilMin = 23 * 60 + 55; }
      else if (k === 'allday') { state.fromMin = 6 * 60; state.untilMin = 23 * 60 + 55; }
      else if (k === 'morning') { state.fromMin = 6 * 60; state.untilMin = 12 * 60; }
      else if (k === 'evening') { state.fromMin = 17 * 60; state.untilMin = 23 * 60 + 55; }
      ui.syncForm(state); persistPrefs(); if (state.origin) runQuery();
    });

    function onBudgetChange() {
      let lo = Number($('bmin').value);
      let hi = Number($('bmax').value);
      if (lo >= hi) { lo = Math.max(0, hi - 30); $('bmin').value = String(lo); }
      state.bmin = lo; state.bmax = hi;
      $('budget-lbl').textContent = lo > 0 ? `${G.fmtDur(lo)} – ${G.fmtDur(hi)}` : `≤ ${G.fmtDur(hi)}`;
      persistPrefs();
      recomputeFromRaw();
    }
    $('bmin').addEventListener('input', onBudgetChange);
    $('bmax').addEventListener('input', onBudgetChange);
    $('budget-presets').addEventListener('click', (e) => {
      const btn = e.target.closest('[data-budget]');
      if (!btn) return;
      const [lo, hi] = btn.dataset.budget.split(',').map(Number);
      $('bmin').value = String(lo); $('bmax').value = String(hi);
      $('budget-presets').querySelectorAll('.chip').forEach((c) => c.classList.toggle('active', c === btn));
      onBudgetChange();
    });

    $('seg-cls').addEventListener('click', (e) => {
      const btn = e.target.closest('button[data-val]');
      if (!btn) return;
      state.cls = btn.dataset.val;
      $('seg-cls').querySelectorAll('button').forEach((b) => b.classList.toggle('active', b === btn));
      persistPrefs(); if (state.origin) runQuery();
    });
    $('seg-tra').addEventListener('click', (e) => {
      const btn = e.target.closest('button[data-val]');
      if (!btn) return;
      state.maxTra = Number(btn.dataset.val);
      $('seg-tra').querySelectorAll('button').forEach((b) => b.classList.toggle('active', b === btn));
      persistPrefs(); recomputeFromRaw();
    });

    $('arrive-by').addEventListener('change', (e) => { state.arriveBy = ui.timeStrToMin(e.target.value); persistPrefs(); recomputeFromRaw(); });
    $('chk-faster').addEventListener('change', (e) => { state.showFaster = e.target.checked; persistPrefs(); recomputeFromRaw(); });
    $('chk-inter-only').addEventListener('change', (e) => { state.intersectOnly = e.target.checked; persistPrefs(); recomputeFromRaw(); });
    $('chk-windy-date').addEventListener('change', (e) => {
      state.followWindyDate = e.target.checked; persistPrefs();
      if (state.followWindyDate && pageStatus.timestampMs) { lastSyncedWindyTs = null; applyPageStatus(pageStatus, true); }
    });

    $('btn-add-ret').addEventListener('click', () => { if (!state.origin) setStatus('请先选定出发地再添加返程条件。', true); else addExtraView('arr', state.origin); });
    $('btn-add-arr').addEventListener('click', () => addExtraView('arr', null));
    $('btn-add-dep').addEventListener('click', () => addExtraView('dep', null));
    $('btn-query').addEventListener('click', runQuery);
    $('tab-list').addEventListener('click', () => switchPane('list'));
    $('tab-detail').addEventListener('click', () => switchPane('detail'));
    $('list-filter').addEventListener('input', () => ui.renderDestList(state));
    $('region-sel').addEventListener('change', () => ui.renderDestList(state));
    $('sort-sel').addEventListener('change', () => ui.renderDestList(state));

    const toggleFlag = async (patch) => {
      const resp = await sendToActiveTab({ type: 'SET_UI_FLAGS', ...patch });
      if (resp && resp.status) applyPageStatus(resp.status, false);
    };
    $('tog-vis').addEventListener('click', () => toggleFlag({ visible: !pageStatus.visible }));
    $('tog-pick').addEventListener('click', () => toggleFlag({ pickMode: !pageStatus.pickMode }));
    $('tog-labels').addEventListener('click', () => toggleFlag({ showLabels: pageStatus.showLabels === false }));
    $('tog-backdrop').addEventListener('click', () => toggleFlag({ showBackdrop: !pageStatus.showBackdrop }));

    $('btn-attach').addEventListener('click', async () => {
      const tab = await getActiveTab();
      if (!tab) return;
      chrome.runtime.sendMessage({ type: 'ATTACH_TAB', tabId: tab.id }, (resp) => {
        if (chrome.runtime.lastError || !resp || !resp.ok) {
          setStatus(`挂载失败：${(resp && resp.error) || '当前页面不支持脚本注入'}`, true);
          return;
        }
        setTimeout(syncWithActiveTab, 300);
      });
    });

    $('btn-check-update').addEventListener('click', async () => {
      const btn = $('btn-check-update');
      btn.disabled = true; btn.textContent = '检查更新中…';
      try {
        const res = await Store.checkAndDownloadUpdate(meta.release);
        if (!res.updated) setStatus(`当前已是最新快照（${res.release}）。`);
        else {
          await reloadWithSnapshot({ netUrl: res.netUrl, revokeUrl: res.revokeUrl, source: 'cached', release: res.release });
          setStatus(`已更新至 ${res.release}（${res.stations} 站 · ${res.trips} 车次）。`);
        }
      } catch (err) {
        setStatus(`在线更新失败，继续沿用当前快照：${err.message || err}`, true);
      } finally {
        btn.disabled = false; btn.textContent = '检查在线更新';
      }
    });

    $('btn-reset-bundled').addEventListener('click', async () => {
      const info = await Store.resetToBundled();
      await reloadWithSnapshot(info);
      setStatus(`已恢复扩展内置快照（${meta.release}）。`);
    });

    chrome.runtime.onMessage.addListener((msg, sender) => {
      if (!msg || !sender || !sender.tab || sender.tab.id !== activeTabId) return;
      if (msg.type === 'PAGE_STATUS_CHANGED') applyPageStatus(msg.status, true);
      if (msg.type === 'STATION_SELECTED' && Number.isInteger(msg.stopI)) selectStation(msg.stopI, false);
    });
    chrome.tabs.onActivated.addListener(() => syncWithActiveTab());
    chrome.tabs.onUpdated.addListener((tabId, changeInfo) => {
      if (tabId === activeTabId && changeInfo.status === 'complete') syncWithActiveTab();
    });
  }

  async function init() {
    bindEvents();
    try {
      const bootInfo = await Store.resolveBootSource();
      await bootEngine(bootInfo);
      await loadPrefs();
      ui.syncForm(state);
      await syncWithActiveTab();
      if (state.origin) await runQuery();
    } catch (err) {
      setStatus(`初始化失败：${err.message || err}`, true);
    }
  }

  init();
})();
