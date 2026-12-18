// Role: Side Panel 查询数据建模、多圈交集计算与地图覆盖层载荷生成；无 DOM 依赖，可单测。
// 契约：docs/specs/extension.md；复用 JourneyStats 口径，保持与主站一致。
'use strict';

(function (globalScope) {
  const G = globalScope.RailGeoMath || (typeof require === 'function' ? require('./geo-math') : null);
  const Stats = (typeof JourneyStats !== 'undefined' ? JourneyStats : null)
    || globalScope.JourneyStats
    || (typeof require === 'function' ? require('../public/journey-stats') : null);

  function buildCityIndex(stations) {
    const map = new Map();
    for (let i = 0; i < stations.length; i++) {
      const s = stations[i];
      if (!s || !s.d) continue;
      if (!map.has(s.c)) map.set(s.c, { name: s.c, stops: [], degree: 0, prov: s.p || '' });
      const entry = map.get(s.c);
      entry.stops.push(i);
      entry.degree += s.d;
    }
    const list = Array.from(map.values());
    list.forEach((c) => c.stops.sort((a, b) => (stations[b].d || 0) - (stations[a].d || 0)));
    list.sort((a, b) => b.degree - a.degree);
    return list;
  }

  function searchPlaces(query, stations, cityIndex) {
    const q = String(query || '').trim();
    if (!q) {
      return cityIndex.slice(0, 8).map((c) => ({
        type: 'city', name: c.name, stops: c.stops.slice(), city: c.name, degree: c.degree,
      }));
    }
    const rank = (name) => (name === q ? 0 : name.startsWith(q) ? 1 : name.includes(q) ? 2 : 9);
    const cs = cityIndex
      .filter((c) => c.name.includes(q))
      .sort((a, b) => rank(a.name) - rank(b.name) || b.degree - a.degree)
      .slice(0, 6)
      .map((c) => ({ type: 'city', name: c.name, stops: c.stops.slice(), city: c.name, degree: c.degree }));
    const ss = [];
    for (let i = 0; i < stations.length; i++) {
      const s = stations[i];
      if (s && s.d > 0 && s.n.includes(q)) ss.push({ i, ...s });
    }
    ss.sort((a, b) => rank(a.n) - rank(b.n) || b.d - a.d);
    const picked = ss.slice(0, Math.max(4, 10 - cs.length)).map((s) => ({
      type: 'stn', name: s.n, stops: [s.i], city: s.c, degree: s.d,
    }));
    return [...cs, ...picked];
  }

  function summarizeReach(journeysList, opt) {
    const out = new Map();
    const conditions = {
      from: opt.dateOff * 1440 + opt.fromMin,
      until: opt.dateOff * 1440 + opt.untilMin,
      bmax: opt.bmax,
      maxTra: opt.maxTra,
      arriveBy: opt.arriveBy == null ? null : opt.dateOff * 1440 + opt.arriveBy,
      now: opt.dateOff === 0 ? opt.nowAbs : null,
    };
    for (const [stopI, js] of journeysList) {
      const st = Stats.summarize(js, conditions);
      if (st) out.set(stopI, st);
    }
    if (Array.isArray(opt.originStops)) {
      for (const s of opt.originStops) {
        out.set(s, Stats.atOrigin(conditions.from));
      }
    }
    return out;
  }

  function inBudgetBand(st, bmin, bmax) {
    if (!st || st.local) return false;
    if (bmax > 0 && st.typ > bmax) return false;
    if (bmin > 0 && st.typ < bmin) return false;
    return true;
  }

  function computeExtraViewSummary(view, rawResult, stations, nowAbs) {
    if (!rawResult) return { ok: false, error: '未计算' };
    if (view.dir === 'dep') {
      const stats = summarizeReach(rawResult.journeys || [], {
        dateOff: view.dateOff,
        fromMin: view.fromMin,
        untilMin: view.untilMin,
        bmax: view.bmax,
        maxTra: view.maxTra,
        arriveBy: view.arrBy,
        nowAbs,
        originStops: view.stops,
      });
      const cities = new Set();
      const byStop = new Map();
      for (const [stopI, st] of stats) {
        if (!st.local && view.bmax > 0 && st.typ > view.bmax) continue;
        cities.add(stations[stopI].c);
        byStop.set(stopI, st);
      }
      return { kind: 'dep', ok: true, stats, cities, byStop };
    }
    // 抵达 / 返程圈
    const floor = view.dateOff * 1440 + view.fromMin;
    const cities = new Set();
    const byStop = new Map();
    const latestArr = rawResult.latest || [];
    const arrAtArr = rawResult.arrAt || [];
    for (let s = 0; s < latestArr.length; s++) {
      const latest = latestArr[s];
      if (latest == null || latest < floor || latest < 0) continue;
      const dur = arrAtArr[s] - latest;
      if (dur < 30) continue;
      if (view.bmax > 0 && dur > view.bmax + 30) continue;
      cities.add(stations[s].c);
      byStop.set(s, { latest, arrAt: arrAtArr[s], dur });
    }
    return { kind: 'arr', ok: true, latest: latestArr, arrAt: arrAtArr, cities, byStop };
  }

  // 按城市聚合最佳车站行（用于侧边栏列表和地图去重代表点）
  function aggregateCityRows(params) {
    const { stations, origin, mainStats, bmin, bmax, extraViews, extraResults, intersectOnly, anchorMs } = params;
    const originStop = origin && origin.stops.length ? stations[origin.stops[0]] : null;
    const originProv = originStop ? originStop.p : '';

    // 1. 计算城市代表站（预算内优先方案数最多，其次典型耗时最短）
    const byCity = new Map();
    for (const [stopI, st] of mainStats) {
      if (!inBudgetBand(st, bmin, bmax)) continue;
      const s = stations[stopI];
      if (!s || (origin && s.c === origin.city)) continue;
      const prev = byCity.get(s.c);
      if (!prev || st.typ < prev.st.typ || (st.typ === prev.st.typ && st.cnt > prev.st.cnt)) {
        byCity.set(s.c, { stopI, st, station: s });
      }
    }

    // 2. 计算交集城市集合
    const activeViews = (extraViews || []).filter((v) => v.name && v.stops && v.stops.length);
    let intersectSet = null;
    if (activeViews.length) {
      intersectSet = new Set(byCity.keys());
      for (const v of activeViews) {
        const res = extraResults && extraResults.get(v.id);
        if (!res || !res.ok) {
          intersectSet = new Set();
          break;
        }
        intersectSet = new Set([...intersectSet].filter((c) => res.cities.has(c)));
      }
    }

    const rows = [];
    for (const [city, item] of byCity) {
      const inIntersect = !intersectSet || intersectSet.has(city);
      if (intersectOnly && intersectSet && !inIntersect) continue;
      const s = item.station;
      const distKm = originStop ? Math.round(G.haversineKm(originStop.la, originStop.lo, s.la, s.lo)) : 0;

      // 整理附加圈摘要标签（返程最晚出发 / 朋友出发典型耗时）
      let extraText = '';
      let latestReturn = null;
      if (activeViews.length) {
        const parts = [];
        for (const v of activeViews) {
          const res = extraResults && extraResults.get(v.id);
          if (!res || !res.ok || !res.cities.has(city)) continue;
          if (res.kind === 'dep') {
            let bestTyp = Infinity;
            for (const [si, st2] of res.byStop) {
              if (stations[si].c === city && st2.typ < bestTyp) bestTyp = st2.typ;
            }
            if (Number.isFinite(bestTyp)) parts.push(`${v.name} ${G.fmtDur(bestTyp)}`);
          } else {
            let maxLatest = -1;
            for (const [si, info] of res.byStop) {
              if (stations[si].c === city && info.latest > maxLatest) maxLatest = info.latest;
            }
            if (maxLatest >= 0) {
              latestReturn = maxLatest;
              parts.push(`最晚${G.fmtClock(maxLatest)}赴${v.name}`);
            }
          }
        }
        extraText = parts.join(' · ');
      }

      rows.push({
        city,
        stopI: item.stopI,
        name: s.n,
        prov: s.p || '',
        sameProv: Boolean(originProv && s.p === originProv),
        la: s.la,
        lo: s.lo,
        deg: s.d || 0,
        distKm,
        typ: item.st.typ,
        fast: item.st.fast,
        cnt: item.st.cnt,
        dir: item.st.dir,
        firstArr: item.st.firstArr,
        inIntersect,
        hasIntersectMode: Boolean(intersectSet),
        extraText,
        latestReturn,
        color: G.colorTyp(item.st.typ),
      });
    }

    rows.sort((a, b) => a.typ - b.typ || b.cnt - a.cnt);
    return { rows, intersectSet, totalBandCities: byCity.size, anchorMs };
  }

  // 生成发送给 content.js 渲染的精简地图点载荷
  function buildOverlayPayload(params) {
    const { stations, origin, mainStats, rows, bmin, bmax, showFaster, dateLabel, intersectSet } = params;
    const points = [];
    const includedStops = new Set();

    // 1. 出发地
    if (origin && origin.stops && origin.stops.length) {
      const s0 = stations[origin.stops[0]];
      if (s0) {
        includedStops.add(origin.stops[0]);
        points.push({
          id: origin.stops[0],
          kind: 'origin',
          name: s0.n,
          city: origin.name,
          la: s0.la,
          lo: s0.lo,
          deg: s0.d || 500,
          label: `出发 · ${origin.name}`,
          tipMeta: `出发地（含 ${origin.stops.length} 个车站）`,
          tipExtra: dateLabel || '',
        });
      }
    }

    // 2. 预算带内（或交集过滤后）代表城市点
    for (const row of rows) {
      includedStops.add(row.stopI);
      const isInter = row.hasIntersectMode && row.inIntersect;
      points.push({
        id: row.stopI,
        kind: isInter ? 'intersect' : 'band',
        name: row.name,
        city: row.city,
        la: row.la,
        lo: row.lo,
        deg: row.deg,
        typ: row.typ,
        color: row.color,
        label: `${row.city} ${G.fmtDur(row.typ)}`,
        tipMeta: `典型 ${G.fmtDur(row.typ)} · 最快 ${G.fmtDur(row.fast)} · ${row.cnt} 方案（${row.dir} 直达）`,
        tipExtra: isInter
          ? `满足全部条件${row.extraText ? ' · ' + row.extraText : ''}`
          : (row.extraText || `${row.prov ? row.prov + ' · ' : ''}直线约 ${row.distKm} km`),
      });
    }

    // 3. 低于预算下限的近途城市（用户显式勾选时加入）
    if (showFaster && bmin > 0 && mainStats) {
      const nearByCity = new Map();
      for (const [stopI, st] of mainStats) {
        if (st.local || st.typ >= bmin) continue;
        const s = stations[stopI];
        if (!s || (origin && s.c === origin.city)) continue;
        const prev = nearByCity.get(s.c);
        if (!prev || st.typ < prev.st.typ) nearByCity.set(s.c, { stopI, st, s });
      }
      for (const [city, item] of nearByCity) {
        if (includedStops.has(item.stopI)) continue;
        includedStops.add(item.stopI);
        points.push({
          id: item.stopI,
          kind: 'near',
          name: item.s.n,
          city,
          la: item.s.la,
          lo: item.s.lo,
          deg: item.s.d || 0,
          typ: item.st.typ,
          color: G.colorTyp(item.st.typ),
          label: '',
          tipMeta: `近途 · 典型 ${G.fmtDur(item.st.typ)} · 最快 ${G.fmtDur(item.st.fast)}`,
          tipExtra: '低于当前预算下限',
        });
      }
    }

    // 4. 背景大站（日班次 >= 80，供用户放大对照路网分布，数量克制）
    for (let i = 0; i < stations.length; i++) {
      const s = stations[i];
      if (!s || s.d < 80 || includedStops.has(i)) continue;
      points.push({
        id: i,
        kind: 'backdrop',
        name: s.n,
        city: s.c,
        la: s.la,
        lo: s.lo,
        deg: s.d,
      });
    }

    const budgetTxt = bmin > 0 ? `${G.fmtDur(bmin)}–${G.fmtDur(bmax)}` : (bmax > 0 ? `≤${G.fmtDur(bmax)}` : '不限');
    const countTxt = intersectSet ? `交集 ${rows.length} 城` : `${rows.length} 城`;
    const summary = origin
      ? `${origin.name} · ${budgetTxt} · ${countTxt}`
      : '铁路可达圈 · 请选出发地';

    return {
      summary,
      dateLabel: dateLabel || '',
      count: rows.length,
      points,
    };
  }

  const api = {
    buildCityIndex,
    searchPlaces,
    summarizeReach,
    inBudgetBand,
    computeExtraViewSummary,
    aggregateCityRows,
    buildOverlayPayload,
  };

  globalScope.RailSidePanelQuery = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof globalThis !== 'undefined' ? globalThis : self);
