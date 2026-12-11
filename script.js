// Leafletライブラリの読み込み（CDNフォールバック付き）
(function () {
  function loadLeaflet(urls, i) {
    if (i >= urls.length) return;
    var s = document.createElement('script');
    s.src = urls[i];
    s.onload = function () {
      document.dispatchEvent(new Event('leaflet-ready'));
    };
    s.onerror = function () {
      s.remove();
      loadLeaflet(urls, i + 1);
    };
    document.head.appendChild(s);
  }
  loadLeaflet([
    'https://unpkg.com/leaflet@1.9.4/dist/leaflet.js',
    'https://cdn.jsdelivr.net/npm/leaflet@1.9.4/dist/leaflet.js'
  ], 0);
})();

// Leaflet読み込み完了後のメイン処理
document.addEventListener('leaflet-ready', () => {
  (() => {
    'use strict';
    const $ = id => document.getElementById(id);
    const msg = $('map-message');
    const map = L.map('map').setView([36.2, 138.2], 5);
    const tileSources = [
      { url: 'https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png' },
      { url: 'https://{s}.tile.openstreetmap.fr/hot/{z}/{x}/{y}.png' },
      { url: 'https://{s}.basemaps.cartocdn.com/light_all/{z}/{x}/{y}{r}.png' }
    ];
    let tileIndex = 0,
      tileLayer = null,
      tileErrors = 0;

    function useTiles(i) {
      tileIndex = i;
      tileErrors = 0;
      if (tileLayer) map.removeLayer(tileLayer);
      tileLayer = L.tileLayer(tileSources[i].url, {
        maxZoom: 19,
        attribution: '&copy; OpenStreetMap contributors'
      }).addTo(map);
      tileLayer.on('tileload', () => {
        if (msg) msg.style.display = 'none';
      });
      tileLayer.on('tileerror', () => {
        tileErrors++;
        if (tileErrors >= 3 && tileIndex < tileSources.length - 1) useTiles(tileIndex + 1);
      });
    }
    useTiles(0);
    setTimeout(() => map.invalidateSize(), 250);
    window.addEventListener('resize', () => map.invalidateSize());

    const normalStyle = {
        color: '#64748b',
        weight: 3,
        opacity: .85
      },
      rideStyle = {
        color: '#e11d48',
        weight: 6,
        opacity: .95
      };
    let lines = [],
      stations = [],
      preview = [],
      rideLayers = [],
      stationMarkers = [],
      rides = [];
    try {
      rides = JSON.parse(localStorage.getItem('railMapRides') || '[]');
    } catch {
      rides = [];
    }
    $('date').value = new Date().toLocaleDateString('sv-SE');

    function status(t) {
      $('status').textContent = t;
    }

    function esc(s) {
      return String(s ?? '').replace(/[&<>"']/g, c => ({
        '&': '&amp;',
        '<': '&lt;',
        '>': '&gt;',
        '"': '&quot;',
        "'": '&#39;'
      }[c]));
    }

    async function overpass(query) {
      if (typeof handleLocalOverpass === 'function') {
        return await handleLocalOverpass(query);
      }

      const urls = [
        'https://overpass-api.de/api/interpreter',
        'https://overpass.private.coffee/api/interpreter'
      ];
      for (const url of urls) {
        try {
          let res = await fetch(url, {
            method: 'POST',
            headers: {
              'Content-Type': 'application/x-www-form-urlencoded;charset=UTF-8'
            },
            body: 'data=' + encodeURIComponent(query)
          });
          if (res.ok) return await res.json();
        } catch (e) {}
      }
      throw Error('鉄道データの取得に失敗しました。');
    }

    function nearestPointOnSegment(p, a, b) {
      const lat0 = p[0] * Math.PI / 180,
        k = Math.cos(lat0);
      const xy = q => [q[1] * k, q[0]];
      const P = xy(p),
        A = xy(a),
        B = xy(b),
        dx = B[0] - A[0],
        dy = B[1] - A[1];
      const t = Math.max(0, Math.min(1, ((P[0] - A[0]) * dx + (P[1] - A[1]) * dy) / (dx * dx + dy * dy || 1)));
      const x = A[0] + t * dx,
        y = A[1] + t * dy;
      return {
        point: [y, x / k],
        t,
        dist: Math.hypot(P[0] - x, P[1] - y)
      };
    }

    function nearestOnPolyline(point, coords) {
      let best = {
        dist: Infinity,
        index: 0,
        t: 0,
        point: coords[0]
      };
      for (let i = 0; i < coords.length - 1; i++) {
        const c = nearestPointOnSegment(point, coords[i], coords[i + 1]);
        if (c.dist < best.dist) best = {
          ...c,
          index: i
        };
      }
      return best;
    }

    function orderStationsAlongPolylines(stList, polylines) {
      if (!polylines.length) return stList;
      const mainLine = polylines.reduce((a, b) => a.length >= b.length ? a : b, []);
      return stList.map(st => {
        const proj = nearestOnPolyline([st.lat, st.lon], mainLine);
        return {
          ...st,
          pos: proj.index + proj.t
        };
      }).sort((a, b) => a.pos - b.pos);
    }

    // ★ 画面に描かれた灰色のポリライン群から、選択駅間のコリドー（帯状範囲）内にある線分をそのまま抜き出して赤く塗り替える
    function extractGraySegmentsForStations(selectedStations, grayPolylines) {
      if (!grayPolylines.length || selectedStations.length < 2) return [];

      // 隣り合う2駅を結ぶ線分に対して、点pがどのくらい近いか判定（度単位：0.0025度 ≒ 約250m）
      function isPointNearStationLeg(pt, stA, stB) {
        const res = nearestPointOnSegment(pt, [stA.lat, stA.lon], [stB.lat, stB.lon]);
        // 駅間距離の15%（最大約450m、最小約220m）以内のブレを許容してカーブを拾う
        const legSpan = Math.hypot(stB.lat - stA.lat, (stB.lon - stA.lon) * Math.cos(stA.lat * Math.PI / 180));
        const tolerance = Math.min(0.0045, Math.max(0.0022, legSpan * 0.18));
        return res.dist <= tolerance;
      }

      const redPolylines = [];

      grayPolylines.forEach(line => {
        let currentRun = [];
        for (let i = 0; i < line.length; i++) {
          const pt = line[i];
          let matched = false;
          for (let s = 0; s < selectedStations.length - 1; s++) {
            if (isPointNearStationLeg(pt, selectedStations[s], selectedStations[s + 1])) {
              matched = true;
              break;
            }
          }

          if (matched) {
            currentRun.push(pt);
          } else {
            if (currentRun.length >= 2) {
              redPolylines.push(currentRun);
            }
            currentRun = [];
          }
        }
        if (currentRun.length >= 2) {
          redPolylines.push(currentRun);
        }
      });

      return redPolylines;
    }

    $('search').onclick = async () => {
      const q = $('route').value.trim();
      if (!q) {
        status('路線名を入力してください。');
        return;
      }
      $('search').disabled = true;
      status('路線データを検索しています…');
      try {
        const pattern = q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/線$/, '((?!新幹線).)*線');
        const b = map.getBounds();
        const bbox = `${Math.max(20, b.getSouth())},${Math.max(122, b.getWest())},${Math.min(46, b.getNorth())},${Math.min(154, b.getEast())}`;
        const data = await overpass(`[out:json][timeout:25][bbox:${bbox}];relation["route"~"^(train|subway|light_rail|tram|monorail)$"]["name"~"${pattern}"];out tags;`);
        lines = (data.elements || []).filter(e => e.tags && e.tags.name);
        const sel = $('line');
        sel.replaceChildren();
        if (!lines.length) {
          status('路線候補が見つかりません。');
          return;
        }
        lines.forEach((r, i) => {
          const o = document.createElement('option');
          o.value = i;
          o.textContent = (r.tags.operator ? r.tags.operator + ' / ' : '') + r.tags.name + (r.tags.ref ? ' (' + r.tags.ref + ')' : '');
          sel.append(o);
        });
        await loadLine();
      } catch (e) {
        status('検索失敗: ' + e.message);
      } finally {
        $('search').disabled = false;
      }
    };

    $('line').onchange = loadLine;

    async function loadLine() {
      const r = lines[Number($('line').value)];
      if (!r) return;
      $('add').disabled = true;
      $('from').disabled = true;
      $('to').disabled = true;
      $('selection-rate').style.display = 'none';
      status('路線の線形・駅を取得しています…');
      try {
        preview.forEach(l => map.removeLayer(l));
        preview = [];
        stationMarkers.forEach(m => map.removeLayer(m));
        stationMarkers = [];

        const d = await overpass(`[out:json][timeout:50];relation(${r.id});(._;>;);out body;`);
        const nodes = new Map(d.elements.filter(e => e.type === 'node').map(n => [n.id, n]));
        const ways = d.elements.filter(e => e.type === 'way' && e.nodes && e.nodes.length > 1);
        const wayLayer = L.featureGroup();
        const polyCoords = [];

        ways.forEach(w => {
          const coords = w.nodes.map(id => nodes.get(id)).filter(Boolean).map(n => [n.lat, n.lon]);
          if (coords.length > 1) {
            L.polyline(coords, normalStyle).addTo(wayLayer);
            polyCoords.push(coords);
          }
        });
        wayLayer.addTo(map);
        preview.push(wayLayer);

        const stationNodes = d.elements.filter(e => e.type === 'node' && e.tags &&
          (e.tags.public_transport === 'stop_position' || e.tags.railway === 'station' || e.tags.railway === 'halt' || e.tags.public_transport === 'station') && e.tags.name);

        let st = stationNodes.map(n => ({
          id: n.id,
          name: n.tags.name,
          lat: n.lat,
          lon: n.lon,
          seq: n.tags.seq
        }));

        if (st.length < 2) {
          const coords = ways.flatMap(w => w.nodes.map(id => nodes.get(id)).filter(Boolean));
          if (coords.length) {
            const s = Math.min(...coords.map(n => n.lat)) - .003,
              n = Math.max(...coords.map(n => n.lat)) + .003,
              w = Math.min(...coords.map(n => n.lon)) - .003,
              e = Math.max(...coords.map(n => n.lon)) + .003;
            const extra = await overpass(`[out:json][timeout:35];node["railway"~"station|halt"](${s},${w},${n},${e});out body;`);
            st = extra.elements.filter(n => n.tags && n.tags.name).map(n => ({
              id: n.id,
              name: n.tags.name,
              lat: n.lat,
              lon: n.lon
            }));
          }
        }

        if (st.every(x => typeof x.seq === 'number')) {
          st.sort((a, b) => a.seq - b.seq);
        } else {
          st = orderStationsAlongPolylines(st, polyCoords);
        }

        stations = st.map((item, idx) => ({
          ...item,
          orderIndex: idx
        }));

        fillStations();
        renderStationMarkers(r.tags.name);

        if (wayLayer.getLayers().length) {
          map.fitBounds(wayLayer.getBounds(), {
            padding: [25, 25],
            maxZoom: 13
          });
        }
        const dropdownTotal = $('from').options.length;
        status(`${r.tags.name}：プルダウンに全 ${dropdownTotal} 駅を読み込みました。`);
      } catch (e) {
        status('路線データ取得失敗: ' + e.message);
      }
    }

    function renderStationMarkers(routeName) {
      stationMarkers.forEach(m => map.removeLayer(m));
      stationMarkers = [];
      const passedSet = new Set(
        rides.filter(x => x.routeName === routeName).flatMap(x => x.passedIndices || [])
      );
      const dropdownTotal = $('from').options.length || stations.length;
      stations.forEach((st, idx) => {
        const isPassed = passedSet.has(idx);
        const marker = L.circleMarker([st.lat, st.lon], {
          radius: isPassed ? 6 : 4,
          color: isPassed ? '#be123c' : '#475569',
          fillColor: isPassed ? '#f43f5e' : '#ffffff',
          fillOpacity: 1,
          weight: 2
        }).addTo(map);
        marker.bindPopup(`<b>${esc(st.name)}駅</b> (${idx + 1} / ${dropdownTotal})<br>${isPassed ? '✅ 通過済み' : '未通過'}`);
        stationMarkers.push(marker);
      });
    }

    function updateSelectionRate() {
      const box = $('selection-rate');
      const total = $('from').options.length;
      if (total < 2) {
        box.style.display = 'none';
        return;
      }
      const idxA = $('from').selectedIndex;
      const idxB = $('to').selectedIndex;
      const passedCount = Math.abs(idxB - idxA) + 1;
      const rate = ((passedCount / total) * 100).toFixed(1);
      box.style.display = 'block';
      box.textContent = `選択区間の乗車率: ${passedCount} / ${total} 駅 (${rate}%)`;
    }

    function fillStations() {
      ['from', 'to'].forEach(id => {
        const s = $(id);
        s.replaceChildren();
        stations.forEach((st, i) => {
          const o = document.createElement('option');
          o.value = i;
          o.textContent = `${i + 1}. ${st.name}`;
          s.append(o);
        });
        s.disabled = stations.length < 2;
        s.onchange = updateSelectionRate;
      });
      $('to').selectedIndex = Math.min(1, stations.length - 1);
      $('add').disabled = stations.length < 2;
      updateSelectionRate();
    }

    $('add').onclick = async () => {
      const r = lines[Number($('line').value)],
        idxA = $('from').selectedIndex,
        idxB = $('to').selectedIndex,
        dropdownTotal = $('from').options.length,
        a = stations[idxA],
        b = stations[idxB];

      if (!r || !a || !b || idxA === idxB) {
        status('異なる乗車駅と降車駅を選んでください。');
        return;
      }

      const startIdx = Math.min(idxA, idxB);
      const endIdx = Math.max(idxA, idxB);
      const passedIndices = [];
      for (let i = startIdx; i <= endIdx; i++) passedIndices.push(i);

      const selectedStations = passedIndices.map(i => stations[i]);
      const passedStations = selectedStations.map(st => st.name);
      const passedCount = passedIndices.length;
      const totalStations = dropdownTotal;
      const segmentRate = Number(((passedCount / totalStations) * 100).toFixed(1));

      // ★ 画面に描かれた灰色のポリライン群から、該当駅間にある線分をそのまま抽出して赤く塗り替える
      const base = preview.flatMap(layer => layer.getLayers()).filter(l => l instanceof L.Polyline);
      const grayPolylines = base.map(l => l.getLatLngs().map(p => [p.lat, p.lng])).filter(c => c.length > 1);
      let paths = extractGraySegmentsForStations(selectedStations, grayPolylines);

      // 灰色線自体が存在しない場合のみのフォールバック
      if (!paths.length) {
        paths = [selectedStations.map(st => [st.lat, st.lon])];
      }

      const id = Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
      const record = {
        id,
        routeId: r.id,
        routeName: r.tags.name,
        operator: r.tags.operator || '',
        from: a.name,
        to: b.name,
        date: $('date').value,
        memo: $('memo').value,
        passedIndices,
        passedStations,
        passedCount,
        totalStations,
        rideRate: segmentRate,
        paths
      };

      rides.push(record);
      persist();
      drawRide(record);
      renderStationMarkers(r.tags.name);
      renderLineStats();
      renderRecords();
      status(`${r.tags.name}：${passedCount} / ${totalStations} 駅通過（乗車率 ${segmentRate}%）を記録しました。`);
    };

    function drawRide(r) {
      const rateText = r.rideRate !== undefined ? ` / 通過 ${r.passedCount} / ${r.totalStations} 駅 (${r.rideRate}%)` : '';
      (r.paths || []).forEach(coords => {
        const l = L.polyline(coords, rideStyle).addTo(map);
        l.bindPopup(`<b>${esc(r.routeName)}</b><br>${esc(r.from)} → ${esc(r.to)}${rateText}<br>${esc(r.date || '')}`);
        rideLayers.push({
          id: r.id,
          layer: l
        });
      });
    }

    function persist() {
      try {
        localStorage.setItem('railMapRides', JSON.stringify(rides));
      } catch (e) {}
    }

    function renderLineStats() {
      const container = $('line-stats');
      container.replaceChildren();
      if (!rides.length) {
        container.innerHTML = '<span class="small">まだ乗車記録がありません。</span>';
        return;
      }

      const routeMap = new Map();
      rides.forEach(r => {
        if (!routeMap.has(r.routeName)) {
          routeMap.set(r.routeName, {
            totalStations: r.totalStations || 0,
            passedIndexSet: new Set(),
            passedNameSet: new Set()
          });
        }
        const info = routeMap.get(r.routeName);
        if (r.totalStations) info.totalStations = r.totalStations;
        if (Array.isArray(r.passedIndices)) {
          r.passedIndices.forEach(idx => info.passedIndexSet.add(idx));
        } else {
          (r.passedStations || [r.from, r.to]).forEach(s => info.passedNameSet.add(s));
        }
      });

      const card = document.createElement('div');
      card.className = 'stats-card';

      routeMap.forEach((info, routeName) => {
        const passed = info.passedIndexSet.size || info.passedNameSet.size;
        const total = Math.max(info.totalStations, passed, 1);
        const rate = Math.min(100, Number(((passed / total) * 100).toFixed(1)));

        const row = document.createElement('div');
        row.className = 'stat-row';
        row.innerHTML = `
          <div class="stat-header">
            <span>${esc(routeName)}</span>
            <span>${passed} / ${total} 駅 (${rate}%)</span>
          </div>
          <div class="progress-bg">
            <div class="progress-bar" style="width:${rate}%"></div>
          </div>
        `;
        card.append(row);
      });

      container.append(card);
    }

    function renderRecords() {
      $('records').replaceChildren();
      if (!rides.length) {
        $('records').textContent = '記録はまだありません。';
        return;
      }
      [...rides].reverse().forEach(r => {
        const d = document.createElement('div');
        d.className = 'record';
        const rateBadge = r.rideRate !== undefined ?
          `<span class="pill rate">${r.passedCount} / ${r.totalStations} 駅 (${r.rideRate}%)</span>` : '';
        d.innerHTML = `<span class="pill">${esc(r.date || '日付なし')}</span>${rateBadge}<br><b>${esc(r.routeName)}</b><br>${esc(r.from)} → ${esc(r.to)}` +
          (r.passedStations ? `<br><span class="small">通過駅 (${r.passedCount}駅): ${esc(r.passedStations.join('・'))}</span>` : '') +
          (r.memo ? `<br><span class="small">${esc(r.memo)}</span>` : '');

        const b = document.createElement('button');
        b.className = 'secondary';
        b.textContent = '地図で表示';
        b.onclick = () => {
          const l = rideLayers.filter(x => x.id === r.id).map(x => x.layer);
          if (l.length) map.fitBounds(L.featureGroup(l).getBounds(), {
            padding: [30, 30]
          });
        };
        d.append(b);

        const del = document.createElement('button');
        del.className = 'danger';
        del.textContent = '記録を削除';
        del.onclick = () => {
          rides = rides.filter(x => x.id !== r.id);
          rideLayers.filter(x => x.id === r.id).forEach(x => map.removeLayer(x.layer));
          rideLayers = rideLayers.filter(x => x.id !== r.id);
          persist();
          const curLine = lines[Number($('line').value)];
          if (curLine) renderStationMarkers(curLine.tags.name);
          renderLineStats();
          renderRecords();
        };
        d.append(del);
        $('records').append(d);
      });
    }

    $('export').onclick = () => {
      const blob = new Blob([JSON.stringify(rides, null, 2)], {
        type: 'application/json'
      });
      const a = document.createElement('a');
      a.href = URL.createObjectURL(blob);
      a.download = 'rail-rides.json';
      a.click();
      setTimeout(() => URL.revokeObjectURL(a.href), 1000);
    };

    $('importBtn').onclick = () => $('importFile').click();
    $('importFile').onchange = async e => {
      const f = e.target.files[0];
      if (!f) return;
      try {
        const data = JSON.parse(await f.text());
        if (!Array.isArray(data)) throw Error();
        rides = data.filter(r => r && Array.isArray(r.paths));
        persist();
        rideLayers.forEach(x => map.removeLayer(x.layer));
        rideLayers = [];
        rides.forEach(drawRide);
        renderLineStats();
        renderRecords();
        status('履歴を読み込みました。');
      } catch {
        alert('JSON履歴を読み込めませんでした。');
      }
      e.target.value = '';
    };

    rides.forEach(drawRide);
    renderLineStats();
    renderRecords();

    // ハンバーガーメニューの開閉制御
    const menuToggle = $('menu-toggle');
    const menuClose = $('menu-close');
    const drawerPanel = $('drawer-panel');
    const drawerBackdrop = $('drawer-backdrop');

    function openDrawer() {
      if (!drawerPanel) return;
      drawerPanel.classList.add('open');
      if (drawerBackdrop) drawerBackdrop.classList.add('open');
      if (menuToggle) menuToggle.setAttribute('aria-expanded', 'true');
    }

    function closeDrawer() {
      if (!drawerPanel) return;
      drawerPanel.classList.remove('open');
      if (drawerBackdrop) drawerBackdrop.classList.remove('open');
      if (menuToggle) menuToggle.setAttribute('aria-expanded', 'false');
    }

    if (menuToggle) menuToggle.onclick = openDrawer;
    if (menuClose) menuClose.onclick = closeDrawer;
    if (drawerBackdrop) drawerBackdrop.onclick = closeDrawer;

    // 記録完了後や「地図で表示」押下時にスマホなら自動でメニューを閉じて地図を見せる
    const origAddClick = $('add').onclick;
    $('add').onclick = async () => {
      await origAddClick();
      if (window.innerWidth <= 768) closeDrawer();
    };

    $('records').addEventListener('click', (e) => {
      if (e.target && e.target.textContent === '地図で表示' && window.innerWidth <= 768) {
        closeDrawer();
      }
    });
  })();
});