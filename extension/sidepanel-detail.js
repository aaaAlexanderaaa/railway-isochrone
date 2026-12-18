// Role: Side Panel 目的地车次详情、SVG 时间轴、完整行程重构与返程衔接渲染。
// 契约：docs/specs/extension.md；维护异步有效期，旧请求响应不覆盖新选中站点。
'use strict';

(function (globalScope) {
  const G = globalScope.RailGeoMath;
  const Stats = (typeof JourneyStats !== 'undefined' ? JourneyStats : null) || globalScope.JourneyStats;

  function createDetailController(deps) {
    let detailSeq = 0;
    let journeySeq = 0;
    let returnSeq = 0;

    function esc(s) {
      return String(s == null ? '' : s)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;');
    }

    function renderStripSvg(container, journeys, opts) {
      if (!journeys || !journeys.length) {
        container.innerHTML = '<p class="mini">当前条件下无可行班次</p>';
        return;
      }
      const W = 330;
      const padL = 6;
      const padR = 6;
      const dayStart = opts.dayStart;
      const coreCut = opts.coreCut;
      const coreJs = coreCut != null ? journeys.filter((j) => j[1] - j[0] <= coreCut) : journeys;
      const refJs = coreJs.length ? coreJs : journeys;
      let d0 = Math.floor(Math.min(refJs[0][0], dayStart) / 60) * 60;
      let d1 = Math.ceil(Math.max(refJs[refJs.length - 1][1], d0 + 360) / 60) * 60;

      const lanes = [];
      const bars = [];
      for (const [idx, j] of journeys.entries()) {
        if (j[0] >= d1) continue;
        let li = lanes.findIndex((end) => end + 5 <= j[0]);
        if (li < 0) { lanes.push(j[1]); li = lanes.length - 1; } else lanes[li] = j[1];
        bars.push({ j, li, idx });
      }

      const H = 24 + Math.max(1, lanes.length) * 15 + 6;
      const x = (t) => padL + ((t - d0) / Math.max(60, d1 - d0)) * (W - padL - padR);
      const day0 = Math.floor(dayStart / 1440) * 1440;
      const midnight = day0 + 1440;

      let grid = '';
      for (let t = d0; t <= d1; t += 180) {
        const lbl = t >= midnight ? `次${G.fmtClock(t)}` : G.fmtClock(t);
        grid += `<line x1="${x(t)}" y1="18" x2="${x(t)}" y2="${H - 4}" stroke="#e2e8f0" stroke-width="1"/>`
          + `<text x="${x(t)}" y="13" font-size="9.5" fill="#64748b" text-anchor="middle">${lbl}</text>`;
      }

      const { names, stations } = deps.getNetwork();
      const anchorMs = deps.getAnchorMs();
      const rects = bars.map((b, bi) => {
        const [dep, arr, legs, ft, _st, os] = b.j;
        const w = Math.max(Math.min(x(arr), W - padR) - x(dep), 4);
        const y = 22 + b.li * 15;
        const slow = coreCut != null && arr - dep > coreCut;
        const fill = G.TRA_COLOR[Math.min(legs, 3) - 1];
        const trip = names[ft] || '';
        const pre = os != null && stations[os] ? `自${stations[os].n} ` : '';
        return `<g>
          <rect class="bar" data-bi="${bi}" x="${x(dep) - 2}" y="${y - 2}" width="${Math.max(w, 12) + 4}" height="16" fill="transparent" style="cursor:pointer">
            <title>${esc(pre + trip)} ${G.fmtAbs(dep, anchorMs)}→${G.fmtAbs(arr, anchorMs)} · ${G.fmtDur(arr - dep)}</title>
          </rect>
          <rect x="${x(dep)}" y="${y}" width="${w}" height="11" rx="3" fill="${fill}" fill-opacity="${slow ? 0.28 : 0.9}" pointer-events="none"/>
        </g>`;
      }).join('');

      const listHtml = bars.map((b, bi) => {
        const [dep, arr, legs, ft, _st, os] = b.j;
        const trip = names[ft] || '';
        const fromN = os != null && stations[os] ? stations[os].n : '';
        const arrN = opts.arrNameAt ? opts.arrNameAt(b.idx) : (opts.arrStation || '');
        return `<div class="jrow" data-bi="${bi}"><b>${esc(trip)}</b> ${G.fmtClock(dep)}→${G.fmtClock(arr)} · ${G.fmtDur(arr - dep)} · ${legs === 1 ? '直达' : `换乘${legs - 1}次`}<span class="mini"> ${esc(fromN ? `自${fromN}` : '')}${esc(arrN ? ` 到${arrN}` : '')}</span></div>`;
      }).join('');

      container.innerHTML = `
        <div class="strip-wrap">
          <div style="max-height:170px;overflow:auto"><svg viewBox="0 0 ${W} ${H}" width="100%" height="${H}">${grid}${rects}</svg></div>
          <div class="mini" style="margin-top:4px;display:flex;gap:10px">
            <span><b style="color:#2563eb">●</b> 直达</span>
            <span><b style="color:#f59e0b">●</b> 换乘1次</span>
            <span><b style="color:#ef4444">●</b> 换乘2次</span>
          </div>
          <div class="jrows">${listHtml}</div>
        </div>`;

      const handlePick = (bi) => {
        container.querySelectorAll('.jrow').forEach((r) => r.classList.toggle('active', Number(r.dataset.bi) === bi));
        const item = bars[bi];
        if (item && opts.onPick) opts.onPick(journeys[item.idx], item.idx);
      };
      container.querySelectorAll('.bar, .jrow').forEach((el) => {
        el.addEventListener('click', () => handlePick(Number(el.dataset.bi)));
      });
    }

    async function loadItinerary(holder, journey, targetStopI, ctx) {
      const token = ++journeySeq;
      const [_dep, _arr, legs, _ft, st] = journey;
      holder.innerHTML = '<p class="mini">正在重构完整行程…</p>';
      try {
        const res = await deps.workerCall('itinerary', {
          o: ctx.o.join(','),
          f: ctx.f,
          t: ctx.t,
          cls: ctx.cls || 'all',
          st,
          s: targetStopI,
          j: legs,
          dow: ctx.dow != null ? ctx.dow : -1,
        });
        if (token !== journeySeq) return;
        if (!res || !res.legs || !res.legs.length) {
          holder.innerHTML = '<p class="mini">行程重构失败</p>';
          return;
        }
        const { stations } = deps.getNetwork();
        const anchorMs = deps.getAnchorMs();
        const totalMin = res.legs[res.legs.length - 1].arr - res.legs[0].dep;
        const fareTxt = res.kmTotal > 0 ? `${Math.round(res.kmTotal)} km · 估 ¥${res.fareEst}（二等座/硬座参考）` : '暂无里程，票价以 12306 为准';
        let html = `<div class="sec-lbl" style="margin-top:8px"><span>行程详情 · 共 ${G.fmtDur(totalMin)}</span><span class="mini">${esc(fareTxt)}</span></div>`;
        res.legs.forEach((leg, i) => {
          if (i > 0) {
            const wait = leg.dep - res.legs[i - 1].arr;
            html += `<div class="transfer-row">在 ${esc(stations[leg.from].n)} 换乘 · 停留 ${G.fmtDur(wait)}</div>`;
          }
          const mids = leg.mids && leg.mids.length > 2
            ? `<details style="margin-top:4px"><summary class="mini" style="cursor:pointer">经停 ${leg.mids.length - 2} 站</summary><div class="mini" style="margin-top:3px">${leg.mids.slice(1, -1).map((m) => `${esc(stations[m.s].n)} ${G.fmtClock(m.a)}`).join(' · ')}</div></details>`
            : '';
          html += `<div class="leg-card">
            <div class="leg-top">
              <span class="trip-no cls-${esc(leg.cls)}">${esc(leg.trip)}</span>
              <span class="mini">${G.fmtDur(leg.arr - leg.dep)}</span>
            </div>
            <div><b>${G.fmtAbs(leg.dep, anchorMs)}</b> ${esc(stations[leg.from].n)} → <b>${G.fmtAbs(leg.arr, anchorMs)}</b> ${esc(stations[leg.to].n)}</div>
            ${mids}
          </div>`;
        });
        holder.innerHTML = html;
      } catch (err) {
        if (token !== journeySeq) return;
        holder.innerHTML = `<p class="mini" style="color:var(--sp-bad)">行程加载失败：${esc(err.message || err)}</p>`;
      }
    }

    async function loadReturnJourneys(holder, city, view, ctxState) {
      const token = ++returnSeq;
      holder.innerHTML = '<p class="mini">正在检索返程/后续车次…</p>';
      try {
        const { stations } = deps.getNetwork();
        const origins = [];
        for (let i = 0; i < stations.length; i++) {
          if (stations[i].c === city && ctxState.mainStats.has(i)) origins.push(i);
        }
        if (!origins.length) {
          holder.innerHTML = '<p class="mini">未找到同城可用出发站</p>';
          return;
        }
        const f = view.dateOff * 1440 + view.fromMin;
        const T = view.dateOff * 1440 + (view.arrBy == null ? 1439 : view.arrBy);
        const t = Math.min(T, view.dateOff * 1440 + view.untilMin);
        const dow = ctxState.useWeekday ? G.chinaOffParts(0, deps.getAnchorMs()).wd : -1;
        const data = await deps.workerCall('reach', {
          o: origins.join(','),
          f,
          t,
          cls: view.cls || 'all',
          dow,
        });
        if (token !== returnSeq) return;
        const rows = [];
        for (const [destStop, list] of data.journeys || []) {
          if (!view.stops.includes(destStop)) continue;
          const filtered = Stats.filter(list, {
            from: f,
            until: t,
            maxTra: view.maxTra,
            arriveBy: T,
            bmax: view.bmax,
            enforceBudget: view.bmax > 0,
            now: view.dateOff === 0 ? deps.getNowAbs() : null,
          });
          for (const j of filtered) {
            const firstArr = ctxState.mainStats.get(j[5])?.firstArr;
            if (firstArr != null && j[0] <= firstArr) continue;
            rows.push({ j, destStop });
          }
        }
        rows.sort((a, b) => a.j[0] - b.j[0]);
        if (!rows.length) {
          holder.innerHTML = '<p class="mini">该时段内没有满足截止与换乘要求的返程班次。</p>';
          return;
        }
        const ctx = { o: origins, f, t, cls: view.cls || 'all', dow };
        const itinBox = document.createElement('div');
        const stripBox = document.createElement('div');
        holder.innerHTML = `<div class="sec-lbl" style="margin-top:8px"><span>${esc(city)} → ${esc(view.name)} 可行班次（${rows.length} 班）</span></div>`;
        holder.appendChild(stripBox);
        holder.appendChild(itinBox);
        renderStripSvg(stripBox, rows.map((r) => r.j), {
          dayStart: f,
          coreCut: null,
          arrNameAt: (idx) => stations[rows[idx].destStop]?.n || '',
          onPick: (j, idx) => loadItinerary(itinBox, j, rows[idx].destStop, ctx),
        });
        loadItinerary(itinBox, rows[0].j, rows[0].destStop, ctx);
      } catch (err) {
        if (token !== returnSeq) return;
        holder.innerHTML = `<p class="mini" style="color:var(--sp-bad)">返程查询失败：${esc(err.message || err)}</p>`;
      }
    }

    function render(container, stopI, ctxState) {
      detailSeq += 1;
      journeySeq += 1;
      returnSeq += 1;
      const { stations } = deps.getNetwork();
      const s = stations[stopI];
      if (!s) {
        container.innerHTML = '<p class="mini">点击左侧列表城市，或开启地图「选点模式」后点任意彩点查看车次详情。</p>';
        return;
      }
      const st = ctxState.mainStats ? ctxState.mainStats.get(stopI) : null;
      const anchorMs = deps.getAnchorMs();

      // 同城其他可达车站切换
      const siblings = [];
      for (let i = 0; i < stations.length; i++) {
        if (i !== stopI && stations[i].c === s.c && ctxState.mainStats && ctxState.mainStats.has(i)) siblings.push(i);
      }

      const sibHtml = siblings.length
        ? `<div class="chips">${siblings.slice(0, 8).map((i) => `<button type="button" class="chip" data-sib="${i}">${esc(stations[i].n)} ${G.fmtDur(ctxState.mainStats.get(i).typ)}</button>`).join('')}</div>`
        : '';

      if (!st) {
        container.innerHTML = `
          <div class="detail-head">
            <div><div class="detail-title">${esc(s.c)} · ${esc(s.n)}</div><div class="mini">${esc(s.p || '')} · 当前条件下不可达</div></div>
            <button type="button" class="btn-ghost" id="btn-pan-station">地图定位</button>
          </div>${sibHtml}`;
        container.querySelector('#btn-pan-station')?.addEventListener('click', () => deps.onPanTo(s.la, s.lo));
        container.querySelectorAll('[data-sib]').forEach((b) => b.addEventListener('click', () => deps.onSelectStop(Number(b.dataset.sib))));
        return;
      }

      const activeViews = (ctxState.extraViews || []).filter((v) => v.name && v.stops && v.stops.length);
      let extraHtml = '';
      if (activeViews.length) {
        const blocks = activeViews.map((v) => {
          const res = ctxState.extraResults && ctxState.extraResults.get(v.id);
          if (!res || !res.ok) return `<div class="con-box bad"><b>${esc(v.name)}</b>：未算成</div>`;
          if (!res.cities.has(s.c)) return `<div class="con-box bad"><b>${v.dir === 'arr' ? '必须抵达 ' : '自 '}${esc(v.name)}</b>：${esc(s.c)} 不在该圈内</div>`;
          if (res.kind === 'dep') {
            let best = null;
            for (const [si, st2] of res.byStop) {
              if (stations[si].c === s.c && (!best || st2.typ < best.st2.typ)) best = { si, st2 };
            }
            return `<div class="con-box ok"><b>自 ${esc(v.name)} 出发</b>：到 ${esc(stations[best.si].n)} 典型 ${G.fmtDur(best.st2.typ)} · ${best.st2.cnt} 方案</div>`;
          }
          let bestArr = null;
          for (const [si, info] of res.byStop) {
            if (stations[si].c === s.c && (!bestArr || info.latest > bestArr.info.latest)) bestArr = { si, info };
          }
          return `<div class="con-box ok">
            <div><b>赶到 ${esc(v.name)}</b>：最晚 <b>${G.fmtAbs(bestArr.info.latest, anchorMs)}</b> 从 ${esc(stations[bestArr.si].n)} 出发（${G.fmtDur(bestArr.info.dur)} 抵达）</div>
            <div style="margin-top:6px"><button type="button" class="btn-ghost" data-ret-view="${v.id}">查看 ${esc(s.c)} → ${esc(v.name)} 车次</button></div>
            <div data-ret-out="${v.id}"></div>
          </div>`;
        }).join('');
        extraHtml = blocks;
      }

      container.innerHTML = `
        <div class="detail-head">
          <div>
            <div class="detail-title">${esc(s.c)} · ${esc(s.n)}</div>
            <div class="mini">${esc(s.p || '')} · 典型 ${G.fmtDur(st.typ)} · ${st.local ? '出发地所在城' : `${st.cnt} 个主档方案`}</div>
          </div>
          <button type="button" class="btn-ghost" id="btn-pan-station">地图定位</button>
        </div>
        ${sibHtml}
        <div class="stat-grid">
          <div class="stat-cell"><div class="stat-k">最快</div><div class="stat-v">${G.fmtDur(st.fast)}</div></div>
          <div class="stat-cell"><div class="stat-k">典型</div><div class="stat-v">${G.fmtDur(st.typ)}</div></div>
          <div class="stat-cell"><div class="stat-k">方案</div><div class="stat-v">${st.cnt}</div></div>
          <div class="stat-cell"><div class="stat-k">直达</div><div class="stat-v">${st.dir}</div></div>
        </div>
        ${extraHtml}
        <div class="sec-lbl"><span>去程车次（点击查完整行程）</span><span class="mini">${st.eligible.length} 班</span></div>
        <div id="sp-detail-strip"></div>
        <div id="sp-detail-itin"></div>
      `;

      container.querySelector('#btn-pan-station')?.addEventListener('click', () => deps.onPanTo(s.la, s.lo));
      container.querySelectorAll('[data-sib]').forEach((b) => b.addEventListener('click', () => deps.onSelectStop(Number(b.dataset.sib))));
      container.querySelectorAll('[data-ret-view]').forEach((b) => {
        b.addEventListener('click', () => {
          const vid = Number(b.dataset.retView);
          const view = activeViews.find((x) => x.id === vid);
          const out = container.querySelector(`[data-ret-out="${vid}"]`);
          if (view && out) loadReturnJourneys(out, s.c, view, ctxState);
        });
      });

      const stripEl = container.querySelector('#sp-detail-strip');
      const itinEl = container.querySelector('#sp-detail-itin');
      const mainCtx = {
        o: ctxState.origin.stops,
        f: ctxState.dateOff * 1440 + ctxState.fromMin,
        t: ctxState.dateOff * 1440 + ctxState.untilMin,
        cls: ctxState.cls,
        dow: ctxState.useWeekday ? G.chinaOffParts(0, anchorMs).wd : -1,
      };
      renderStripSvg(stripEl, st.eligible, {
        dayStart: mainCtx.f,
        coreCut: st.coreCut,
        arrStation: s.n,
        onPick: (j) => loadItinerary(itinEl, j, stopI, mainCtx),
      });
      if (st.eligible && st.eligible.length) {
        loadItinerary(itinEl, st.eligible[0], stopI, mainCtx);
      } else {
        itinEl.innerHTML = `<p class="mini">${st.local ? '当前已在出发城市，无需乘车。' : '当前预算上限内无可行车次。'}</p>`;
      }
    }

    return { render };
  }

  globalScope.RailSidePanelDetail = { createDetailController };
})(typeof globalThis !== 'undefined' ? globalThis : self);
