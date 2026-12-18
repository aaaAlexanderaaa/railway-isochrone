// Role: Side Panel 列表渲染、地点联想下拉、出发多站复选、附加圈卡片与快照底栏。
// 契约：docs/specs/extension.md；仅负责 DOM 视图渲染，不直接持有 Worker 或存储状态。
'use strict';

(function (globalScope) {
  const G = globalScope.RailGeoMath;
  const Q = globalScope.RailSidePanelQuery;

  function esc(s) {
    return String(s == null ? '' : s)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  function minToTimeStr(min) {
    const m = Math.max(0, Math.min(1439, Math.round(min)));
    return `${G.pad2(Math.floor(m / 60))}:${G.pad2(m % 60)}`;
  }

  function timeStrToMin(val) {
    if (!val || !/^\d{2}:\d{2}$/.test(val)) return null;
    const [h, m] = val.split(':').map(Number);
    return h * 60 + m;
  }

  function createPanelUI(deps) {
    const $ = (id) => document.getElementById(id);

    function attachPlaceCombo(inputEl, dropEl, onSelect) {
      let items = [];
      let activeIdx = -1;
      function renderDrop() {
        if (!items.length) { dropEl.classList.add('hidden'); return; }
        dropEl.innerHTML = items.map((it, idx) => `<div class="drop-item${idx === activeIdx ? ' active' : ''}" data-idx="${idx}">
          <span class="drop-nm">${esc(it.name)}</span>
          <span class="mini">${it.type === 'city' ? `${it.stops.length}站 · ${it.degree}班/日` : `车站 · ${it.degree}班/日`}</span>
        </div>`).join('');
        dropEl.classList.remove('hidden');
        dropEl.querySelectorAll('.drop-item').forEach((el) => {
          el.addEventListener('mousedown', (e) => {
            e.preventDefault();
            choose(Number(el.dataset.idx));
          });
        });
      }
      function choose(idx) {
        const it = items[idx];
        dropEl.classList.add('hidden');
        if (!it) return;
        inputEl.value = it.name;
        onSelect(it);
      }
      function refresh() {
        const { stations, cityIndex } = deps.getNetwork();
        items = Q.searchPlaces(inputEl.value, stations, cityIndex);
        activeIdx = items.length ? 0 : -1;
        renderDrop();
      }
      inputEl.addEventListener('input', refresh);
      inputEl.addEventListener('focus', refresh);
      inputEl.addEventListener('keydown', (e) => {
        if (dropEl.classList.contains('hidden')) return;
        if (e.key === 'ArrowDown') { activeIdx = Math.min(items.length - 1, activeIdx + 1); renderDrop(); e.preventDefault(); }
        else if (e.key === 'ArrowUp') { activeIdx = Math.max(0, activeIdx - 1); renderDrop(); e.preventDefault(); }
        else if (e.key === 'Enter' && activeIdx >= 0) { choose(activeIdx); e.preventDefault(); }
        else if (e.key === 'Escape') { dropEl.classList.add('hidden'); }
      });
      inputEl.addEventListener('blur', () => setTimeout(() => dropEl.classList.add('hidden'), 150));
    }

    function renderOriginStations(state) {
      const { stations } = deps.getNetwork();
      const box = $('origin-stns');
      if (!state.origin || !state.origin.allStops || state.origin.allStops.length <= 1) {
        box.classList.add('hidden');
        box.innerHTML = '';
        return;
      }
      box.classList.remove('hidden');
      const selectedSet = new Set(state.origin.stops);
      box.innerHTML = state.origin.allStops.slice(0, 10).map((si) => {
        const checked = selectedSet.has(si) ? 'checked' : '';
        return `<label><input type="checkbox" data-osi="${si}" ${checked}>${esc(stations[si]?.n || '')}</label>`;
      }).join('');
      box.querySelectorAll('input[type="checkbox"]').forEach((cb) => {
        cb.addEventListener('change', () => {
          const picked = [...box.querySelectorAll('input:checked')].map((x) => Number(x.dataset.osi));
          if (!picked.length) { cb.checked = true; return; }
          deps.onOriginStopsChanged(picked);
        });
      });
    }

    function renderExtraViews(state) {
      const wrap = $('views-wrap');
      const interWrap = $('inter-only-wrap');
      const anchorMs = deps.getAnchorMs();
      interWrap.classList.toggle('hidden', state.extraViews.length === 0);
      wrap.innerHTML = '';

      const dateOptsHtml = Array.from({ length: 14 }, (_, d) => `<option value="${d}">${G.anchorDateStr(d, anchorMs)}</option>`).join('');
      for (const v of state.extraViews) {
        const card = document.createElement('div');
        card.className = 'view-card';
        card.innerHTML = `
          <div class="vc-top">
            <span class="vc-dot" style="background:${v.color}"></span>
            <span class="mini" style="font-weight:600;color:var(--sp-ink)">${v.dir === 'arr' ? '必须抵达' : '朋友出发'}</span>
            <div class="combobox" style="flex:1">
              <input type="text" class="vc-place" placeholder="输入城市或车站" value="${esc(v.name || '')}" autocomplete="off">
              <div class="drop hidden vc-drop"></div>
            </div>
            <button type="button" class="btn-ghost vc-del">删</button>
          </div>
          <div class="vc-grid">
            <select class="vc-date">${dateOptsHtml}</select>
            <input type="time" class="vc-arrby" value="${v.arrBy != null ? minToTimeStr(v.arrBy) : ''}" title="${v.dir === 'arr' ? '最晚抵达时刻' : '最晚到站时刻'}">
          </div>
        `;
        card.querySelector('.vc-date').value = String(v.dateOff);
        attachPlaceCombo(card.querySelector('.vc-place'), card.querySelector('.vc-drop'), (it) => {
          v.type = it.type;
          v.name = it.name;
          v.city = it.city;
          v.stops = it.stops.slice();
          deps.onViewsMutated();
        });
        card.querySelector('.vc-date').addEventListener('change', (e) => {
          v.dateOff = Math.max(state.dateOff, Number(e.target.value));
          e.target.value = String(v.dateOff);
          deps.onViewsMutated();
        });
        card.querySelector('.vc-arrby').addEventListener('change', (e) => {
          v.arrBy = timeStrToMin(e.target.value);
          deps.onViewsMutated();
        });
        card.querySelector('.vc-del').addEventListener('click', () => {
          deps.onDeleteView(v.id);
        });
        wrap.appendChild(card);
      }
    }

    function renderDestList(state) {
      const wrap = $('dest-list');
      $('tab-list').textContent = state.queried ? `可达目的地 (${state.rows.length})` : '可达目的地';
      if (!state.queried) return;

      const kw = ($('list-filter').value || '').trim();
      const region = $('region-sel').value;
      const sortBy = $('sort-sel').value;
      let list = state.rows.slice();
      if (kw) list = list.filter((r) => r.city.includes(kw) || r.name.includes(kw) || r.prov.includes(kw));
      if (region === 'prov') list = list.filter((r) => r.sameProv);
      if (region === 'out') list = list.filter((r) => !r.sameProv);

      const sorters = {
        typ: (a, b) => a.typ - b.typ || b.cnt - a.cnt,
        fast: (a, b) => a.fast - b.fast || a.typ - b.typ,
        cnt: (a, b) => b.cnt - a.cnt || a.typ - b.typ,
        dir: (a, b) => b.dir - a.dir || a.typ - b.typ,
        dist: (a, b) => a.distKm - b.distKm || a.typ - b.typ,
      };
      list.sort(sorters[sortBy] || sorters.typ);

      if (!list.length) {
        wrap.innerHTML = '<p class="mini">当前过滤条件下暂无匹配城市，可适当放宽预算或筛选条件。</p>';
        return;
      }

      wrap.innerHTML = list.map((r) => {
        const sel = state.selectedStop === r.stopI ? ' selected' : '';
        const badge = r.hasIntersectMode && r.inIntersect ? '<span class="tag-pill inter">⊕ 交集</span>' : '';
        const extra = r.extraText ? ` · ${esc(r.extraText)}` : '';
        return `<div class="dest-row${sel}" data-stop="${r.stopI}">
          <span class="dest-sw" style="background:${r.color}"></span>
          <div class="dest-main">
            <div class="dest-name"><span>${esc(r.city)}</span><span class="mini">${esc(r.prov)} · ${r.distKm}km</span>${badge}</div>
            <div class="dest-sub">最快 ${G.fmtDur(r.fast)} · ${r.dir}直达/${r.cnt}方案${extra}</div>
          </div>
          <div class="dest-right">
            <div class="dest-typ">${G.fmtDur(r.typ)}</div>
            <div class="dest-cnt">${esc(r.name)}</div>
          </div>
        </div>`;
      }).join('');

      wrap.querySelectorAll('.dest-row').forEach((row) => {
        row.addEventListener('click', () => deps.onSelectRow(Number(row.dataset.stop)));
      });
    }

    function renderDataFooter(meta, dataSource) {
      const anchorMs = deps.getAnchorMs();
      const rel = meta.release || '未知';
      const built = meta.builtAt || '';
      const wkCnt = meta.quality && meta.quality.weekdayScopedTrips;
      const cycleTxt = wkCnt ? ` · 含 ${wkCnt} 趟周末/星期线` : '';
      $('data-info').textContent = `快照 ${rel}（${meta.stations || 0} 站 · ${meta.trips || 0} 车次${cycleTxt}）`;
      const badge = $('data-src-badge');
      badge.textContent = dataSource === 'cached' ? '已缓存新版' : '内置离线';
      badge.className = 'pill-badge ' + (dataSource === 'cached' ? 'ok' : '');
      $('btn-reset-bundled').classList.toggle('hidden', dataSource !== 'cached');

      const m = String(rel).match(/gtfs-(\d{4})(\d{2})(\d{2})/);
      const warnEl = $('data-warn');
      if (m) {
        const snapMs = Date.parse(`${m[1]}-${m[2]}-${m[3]}T00:00:00+08:00`);
        const ageDays = Math.floor((anchorMs - snapMs) / 86400000);
        if (ageDays > 14) {
          warnEl.textContent = `当前快照已距今 ${ageDays} 天（${built}），建议点击「检查在线更新」拉取最新时刻表。`;
          warnEl.classList.remove('hidden');
        } else {
          warnEl.classList.add('hidden');
        }
      }
    }

    function syncForm(state) {
      const anchorMs = deps.getAnchorMs();
      const sel = $('date-sel');
      sel.innerHTML = Array.from({ length: 14 }, (_, d) => `<option value="${d}">${G.anchorDateStr(d, anchorMs)}</option>`).join('');
      sel.value = String(state.dateOff);
      $('from-time').value = minToTimeStr(state.fromMin);
      $('until-time').value = minToTimeStr(state.untilMin);
      $('bmin').value = String(state.bmin);
      $('bmax').value = String(state.bmax);
      $('budget-lbl').textContent = state.bmin > 0 ? `${G.fmtDur(state.bmin)} – ${G.fmtDur(state.bmax)}` : `≤ ${G.fmtDur(state.bmax)}`;
      $('arrive-by').value = state.arriveBy != null ? minToTimeStr(state.arriveBy) : '';
      $('chk-faster').checked = state.showFaster;
      $('chk-weekday').checked = state.useWeekday !== false;
      $('chk-windy-date').checked = state.followWindyDate;
      $('chk-inter-only').checked = state.intersectOnly;
      if (state.origin) $('origin-input').value = state.origin.name;
      renderOriginStations(state);
      renderExtraViews(state);
      $('seg-cls').querySelectorAll('button').forEach((b) => b.classList.toggle('active', b.dataset.val === state.cls));
      $('seg-tra').querySelectorAll('button').forEach((b) => b.classList.toggle('active', Number(b.dataset.val) === state.maxTra));
    }

    return {
      attachPlaceCombo,
      renderOriginStations,
      renderExtraViews,
      renderDestList,
      renderDataFooter,
      syncForm,
      minToTimeStr,
      timeStrToMin,
    };
  }

  globalScope.RailSidePanelUI = { createPanelUI };
})(typeof globalThis !== 'undefined' ? globalThis : self);
