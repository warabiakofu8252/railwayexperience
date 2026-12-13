// rail_api.js（JSONP対応 ＋ 支線分割 ＋ N02優先＆欠損区間Overpass自動補完版）
(function () {
  'use strict';

  const BRANCH_SPLIT_RULES = {
    'JR成田線': [
      {
        suffix: '（本線：佐倉〜松岸）',
        stations: ['佐倉', '酒々井', '成田', '久住', '滑河', '下総神崎', '大戸', '佐原', '香取', '水郷', '小見川', '笹川', '下総橘', '下総豊里', '椎柴', '松岸']
      },
      {
        suffix: '（我孫子支線：我孫子〜成田）',
        stations: ['我孫子', '東我孫子', '湖北', '新木', '布佐', '木下', '小林', '安食', '下総松崎', '成田']
      },
      {
        suffix: '（空港支線：成田〜成田空港）',
        stations: ['成田', '空港第２ビル', '成田空港']
      }
    ],
    'JR南武線': [
      {
        suffix: '（本線：川崎〜立川）',
        stations: ['川崎', '尻手', '矢向', '鹿島田', '平間', '向河原', '武蔵小杉', '武蔵中原', '武蔵新城', '武蔵溝ノ口', '津田山', '久地', '宿河原', '登戸', '中野島', '稲田堤', '矢野口', '稲城長沼', '南多摩', '府中本町', '分倍河原', '西府', '谷保', '矢川', '西国立', '立川']
      },
      {
        suffix: '（浜川崎支線：尻手〜浜川崎）',
        stations: ['尻手', '八丁畷', '川崎新町', '小田栄', '浜川崎']
      }
    ],
    'JR鶴見線': [
      {
        suffix: '（本線：鶴見〜扇町）',
        stations: ['鶴見', '国道', '鶴見小野', '弁天橋', '浅野', '安善', '武蔵白石', '浜川崎', '昭和', '扇町']
      },
      {
        suffix: '（海芝浦支線：浅野〜海芝浦）',
        stations: ['浅野', '新芝浦', '海芝浦']
      },
      {
        suffix: '（大川支線：安善〜大川）',
        stations: ['安善', '武蔵白石', '大川']
      }
    ]
  };

  const MINI_SHINKANSEN_LINES = {
    '山形新幹線': ['奥羽本線'],
    '秋田新幹線': ['田沢湖線', '奥羽本線']
  };

  const GEOJSON_PATH = './N02-20_RailroadSection.geojson';

  const virtualLineMap = new Map();
  let currentLineStations = [];

  function fetchHeartRailsJSONP(method, params = {}) {
    return new Promise((resolve, reject) => {
      const cbName = 'hr_cb_' + Date.now() + '_' + Math.floor(Math.random() * 100000);
      const url = new URL('https://express.heartrails.com/api/json');
      url.searchParams.set('method', method);
      url.searchParams.set('jsonp', cbName);
      for (const [k, v] of Object.entries(params)) {
        url.searchParams.set(k, v);
      }

      const script = document.createElement('script');
      const timer = setTimeout(() => {
        cleanup();
        reject(new Error('HeartRails API タイムアウト'));
      }, 10000);

      function cleanup() {
        clearTimeout(timer);
        delete window[cbName];
        if (script.parentNode) script.parentNode.removeChild(script);
      }

      window[cbName] = function (data) {
        cleanup();
        resolve(data);
      };

      script.onerror = function () {
        cleanup();
        reject(new Error('HeartRails API 読み込み失敗'));
      };

      script.src = url.toString();
      document.head.appendChild(script);
    });
  }

  let cachedAllLines = null;
  async function getAllLines() {
    if (cachedAllLines) return cachedAllLines;
    const areas = ['北海道', '東北', '関東', '中部', '近畿', '中国', '四国', '九州', '沖縄'];
    const results = await Promise.all(
      areas.map(area => fetchHeartRailsJSONP('getLines', { area }).catch(() => null))
    );
    const lineSet = new Set();
    results.forEach(data => {
      const list = data && data.response && data.response.line;
      if (Array.isArray(list)) {
        list.forEach(name => lineSet.add(name));
      }
    });
    cachedAllLines = Array.from(lineSet);
    return cachedAllLines;
  }

  let cachedCurvesPromise = null;
  function getAllRailCurves() {
    if (!cachedCurvesPromise) {
      cachedCurvesPromise = fetch(GEOJSON_PATH)
        .then(res => {
          if (!res.ok) throw new Error('GeoJSON読み込み失敗');
          return res.json();
        })
        .then(data => {
          const curves = [];
          (data.features || []).forEach(f => {
            const geom = f.geometry;
            if (!geom) return;
            const props = f.properties || {};
            const lineName = props.N02_003 || '';
            const company = props.N02_004 || '';
            const railType = props.N02_002 || '';

            const lines = geom.type === 'MultiLineString' ? geom.coordinates :
                          geom.type === 'LineString' ? [geom.coordinates] : [];
            lines.forEach(line => {
              if (line.length >= 2) {
                let minLat = Infinity, maxLat = -Infinity, minLon = Infinity, maxLon = -Infinity;
                for (const [lon, lat] of line) {
                  if (lat < minLat) minLat = lat;
                  if (lat > maxLat) maxLat = lat;
                  if (lon < minLon) minLon = lon;
                  if (lon > maxLon) maxLon = lon;
                }
                curves.push({ line, lineName, company, railType, minLat, maxLat, minLon, maxLon });
              }
            });
          });
          return curves;
        })
        .catch(err => {
          console.error(err);
          cachedCurvesPromise = null;
          return [];
        });
    }
    return cachedCurvesPromise;
  }

  getAllRailCurves();

  function sqDist(lat1, lon1, lat2, lon2) {
    const dLat = lat1 - lat2;
    const dLon = (lon1 - lon2) * Math.cos(lat1 * Math.PI / 180);
    return dLat * dLat + dLon * dLon;
  }

  function normalizeLineName(rawName) {
    return rawName
      .replace(/^JR/, '')
      .replace(/（.*?）/g, '')
      .replace(/\(.*?\)/g, '')
      .trim();
  }

  function isSameCompany(curve, rawLineName) {
    const isJR = rawLineName.startsWith('JR');
    const cleanName = normalizeLineName(rawLineName);

    if (MINI_SHINKANSEN_LINES[cleanName]) {
      return curve.railType === '2';
    }

    const isShinkansen = rawLineName.includes('新幹線');
    if (isShinkansen) {
      // N02上で新幹線はrailType==='1'だが、データ不備でrailType==='2'になっている路線名一致も許容
      return curve.railType === '1' || curve.lineName.includes('新幹線');
    }

    if (isJR) {
      return curve.railType === '2' || (curve.company && curve.company.includes('旅客鉄道') && curve.railType !== '1');
    }

    if (rawLineName.startsWith('東京メトロ')) return curve.company.includes('東京地下鉄');
    if (rawLineName.startsWith('都営')) return curve.company.includes('東京都');
    if (rawLineName.startsWith('横浜市営')) return curve.company.includes('横浜市');
    if (rawLineName.startsWith('大阪市営') || rawLineName.startsWith('Osaka Metro')) return curve.company.includes('大阪市');
    if (rawLineName.startsWith('名古屋市営')) return curve.company.includes('名古屋市');
    if (rawLineName.startsWith('京都市営')) return curve.company.includes('京都市');
    if (rawLineName.startsWith('福岡市営')) return curve.company.includes('福岡市');
    if (rawLineName.startsWith('札幌市営')) return curve.company.includes('札幌市');
    if (rawLineName.startsWith('仙台市営')) return curve.company.includes('仙台市');
    if (rawLineName.startsWith('神戸市営')) return curve.company.includes('神戸市');

    const prefixes = [
      'つくばエクスプレス', 'ゆりかもめ', 'りんかい', '北総', '新京成', '東葉高速', '埼玉高速',
      '秩父', '関東鉄道', 'いすみ', '小湊', '銚子', '流鉄', '江ノ島', '湘南モノレール',
      '箱根登山', '伊豆急行', '伊豆箱根', '富士急行', 'しなの鉄道', 'えちぜん', 'のと鉄道',
      'わたらせ', '阿武隈', '愛知環状', '伊勢鉄道', '一畑電車', '伊予鉄道', '井原鉄道', 'くま川'
    ];
    for (const p of prefixes) {
      if (rawLineName.includes(p)) {
        return curve.company.includes(p);
      }
    }

    const head2 = rawLineName.slice(0, 2);
    return head2.length === 2 && curve.company.includes(head2);
  }

  function buildGraph(curveList, gapBridgeDist = 0) {
    const nodes = new Map();
    const adj = new Map();

    function getOrAddNode(lon, lat) {
      const key = `${lon.toFixed(4)},${lat.toFixed(4)}`;
      if (!nodes.has(key)) {
        nodes.set(key, [lat, lon]);
        adj.set(key, []);
      }
      return key;
    }

    curveList.forEach(({ line }) => {
      for (let i = 0; i < line.length - 1; i++) {
        const [lon1, lat1] = line[i];
        const [lon2, lat2] = line[i + 1];
        const u = getOrAddNode(lon1, lat1);
        const v = getOrAddNode(lon2, lat2);
        if (u === v) continue;
        const w = Math.sqrt(sqDist(lat1, lon1, lat2, lon2));
        adj.get(u).push({ to: v, w });
        adj.get(v).push({ to: u, w });
      }
    });

    if (gapBridgeDist > 0 && nodes.size > 1) {
      const allIds = Array.from(nodes.keys());
      const compId = new Map();
      let numComps = 0;

      for (const startId of allIds) {
        if (compId.has(startId)) continue;
        const stack = [startId];
        compId.set(startId, numComps);
        while (stack.length > 0) {
          const curr = stack.pop();
          for (const edge of (adj.get(curr) || [])) {
            if (!compId.has(edge.to)) {
              compId.set(edge.to, numComps);
              stack.push(edge.to);
            }
          }
        }
        numComps++;
      }

      if (numComps > 1) {
        const bridges = [];
        const maxSq = gapBridgeDist * gapBridgeDist;
        for (let i = 0; i < allIds.length; i++) {
          const idA = allIds[i];
          const cA = compId.get(idA);
          const pA = nodes.get(idA);
          for (let j = i + 1; j < allIds.length; j++) {
            const idB = allIds[j];
            if (cA === compId.get(idB)) continue;
            const pB = nodes.get(idB);
            const dSq = sqDist(pA[0], pA[1], pB[0], pB[1]);
            if (dSq <= maxSq) {
              bridges.push({ u: idA, v: idB, cA, cB: compId.get(idB), d: Math.sqrt(dSq) });
            }
          }
        }

        bridges.sort((a, b) => a.d - b.d);
        const parent = Array.from({ length: numComps }, (_, i) => i);
        const find = x => (parent[x] === x ? x : (parent[x] = find(parent[x])));

        for (const b of bridges) {
          const rA = find(b.cA);
          const rB = find(b.cB);
          if (rA !== rB) {
            parent[rA] = rB;
            const w = b.d * 1.5;
            adj.get(b.u).push({ to: b.v, w });
            adj.get(b.v).push({ to: b.u, w });
          }
        }
      }
    }

    return { nodes, adj };
  }

  function findSegmentInGraph(graph, stA, stB, isShinkansen = false) {
    const { nodes, adj } = graph;
    if (adj.size === 0) return null;

    const snapRadius = isShinkansen ? 0.012 : 0.0035;
    const maxSnapRadius = isShinkansen ? 0.025 : 0.012;
    const maxSearchDist = isShinkansen ? 3.0 : 0.5;

    function candidateNodesNear(lat, lon) {
      const rSq = snapRadius * snapRadius;
      const cands = [];
      for (const [id, p] of nodes.entries()) {
        const d = sqDist(lat, lon, p[0], p[1]);
        if (d < rSq) {
          cands.push({ id, d: Math.sqrt(d) });
        }
      }
      if (cands.length === 0) {
        let bestId = null, bestD = maxSnapRadius * maxSnapRadius;
        for (const [id, p] of nodes.entries()) {
          const d = sqDist(lat, lon, p[0], p[1]);
          if (d < bestD) { bestD = d; bestId = id; }
        }
        if (bestId) cands.push({ id: bestId, d: Math.sqrt(bestD) });
      }
      return cands;
    }

    const candsA = candidateNodesNear(stA.lat, stA.lon);
    const candsB = candidateNodesNear(stB.lat, stB.lon);
    if (!candsA.length || !candsB.length) return null;

    const goalMap = new Map(candsB.map(c => [c.id, c.d]));
    const dist = new Map();
    const prev = new Map();
    const visited = new Set();
    const pq = [];

    candsA.forEach(c => {
      dist.set(c.id, c.d);
      pq.push({ id: c.id, d: c.d });
    });

    let bestGoal = null;
    let bestTotal = Infinity;

    while (pq.length > 0) {
      pq.sort((a, b) => a.d - b.d);
      const { id: u, d } = pq.shift();
      if (visited.has(u)) continue;
      visited.add(u);

      if (goalMap.has(u)) {
        const total = d + goalMap.get(u);
        if (total < bestTotal) {
          bestTotal = total;
          bestGoal = u;
        }
        if (d > bestTotal) break;
      }

      if (d > maxSearchDist) continue;

      for (const edge of (adj.get(u) || [])) {
        if (visited.has(edge.to)) continue;
        const nd = d + edge.w;
        if (nd < (dist.get(edge.to) ?? Infinity)) {
          dist.set(edge.to, nd);
          prev.set(edge.to, u);
          pq.push({ id: edge.to, d: nd });
        }
      }
    }

    if (!bestGoal) return null;
    const path = [];
    let curr = bestGoal;
    while (curr !== undefined) {
      path.push(nodes.get(curr));
      curr = prev.get(curr);
    }
    return path.reverse();
  }

  // ★ N02にデータが無い区間（例：京都〜米原間など）だけOverpass APIからピンポイントで線形を取得
  async function fetchOsmGapSegment(stA, stB, isShinkansen) {
    const pad = 0.08;
    const s = Math.min(stA.lat, stB.lat) - pad;
    const n = Math.max(stA.lat, stB.lat) + pad;
    const w = Math.min(stA.lon, stB.lon) - pad;
    const e = Math.max(stA.lon, stB.lon) + pad;

    const filter = isShinkansen
      ? `way["railway"="rail"]["highspeed"="yes"](${s},${w},${n},${e});`
      : `way["railway"="rail"](${s},${w},${n},${e});`;
    const query = `[out:json][timeout:20];(${filter});out body;>;out skel qt;`;

    const urls = [
      'https://overpass-api.de/api/interpreter',
      'https://overpass.private.coffee/api/interpreter'
    ];

    for (const url of urls) {
      try {
        const res = await fetch(url, {
          method: 'POST',
          headers: { 'Content-Type': 'application/x-www-form-urlencoded;charset=UTF-8' },
          body: 'data=' + encodeURIComponent(query)
        });
        if (!res.ok) continue;
        const data = await res.json();
        const nodeMap = new Map();
        const osmCurves = [];

        (data.elements || []).forEach(el => {
          if (el.type === 'node') nodeMap.set(el.id, [el.lon, el.lat]);
        });
        (data.elements || []).forEach(el => {
          if (el.type === 'way' && Array.isArray(el.nodes)) {
            const line = el.nodes.map(id => nodeMap.get(id)).filter(Boolean);
            if (line.length >= 2) osmCurves.push({ line });
          }
        });

        if (osmCurves.length > 0) {
          const g = buildGraph(osmCurves, 0.005);
          const seg = findSegmentInGraph(g, stA, stB, isShinkansen);
          if (seg && seg.length >= 2) return seg;
        }
      } catch (err) {
        console.warn('OSM補完スキップ:', err);
      }
    }
    return null;
  }

  async function traceLineWithCompanyFallback(curves, targetStations, rawLineName) {
    if (!curves || !curves.length || targetStations.length < 2) return null;

    const lats = targetStations.map(s => s.lat);
    const lons = targetStations.map(s => s.lon);
    const pad = 0.12;
    const qMinLat = Math.min(...lats) - pad;
    const qMaxLat = Math.max(...lats) + pad;
    const qMinLon = Math.min(...lons) - pad;
    const qMaxLon = Math.max(...lons) + pad;

    const cleanName = normalizeLineName(rawLineName);
    const isShinkansen = rawLineName.includes('新幹線');
    const miniTargetLines = MINI_SHINKANSEN_LINES[cleanName] || null;

    const sameCompanyCurves = curves.filter(c => {
      if (c.maxLat < qMinLat || c.minLat > qMaxLat || c.maxLon < qMinLon || c.minLon > qMaxLon) {
        return false;
      }
      return isSameCompany(c, rawLineName);
    });

    const ownLineCurves = sameCompanyCurves.filter(c => {
      if (!c.lineName) return false;
      if (miniTargetLines) {
        return miniTargetLines.some(name => c.lineName === name || c.lineName.includes(name));
      }
      if (rawLineName.includes('ガーラ湯沢') && c.lineName.includes('上越')) {
        return true;
      }
      if (isShinkansen) {
        return c.lineName === cleanName;
      }
      return c.lineName === cleanName || c.lineName.includes(cleanName) || cleanName.includes(c.lineName);
    });

    const gapBridge = isShinkansen ? 0.015 : 0.002;
    const ownGraph = buildGraph(ownLineCurves, gapBridge);
    let companyGraph = null;

    const fullCoords = [];
    for (let i = 0; i < targetStations.length - 1; i++) {
      const stA = targetStations[i];
      const stB = targetStations[i + 1];

      let seg = findSegmentInGraph(ownGraph, stA, stB, isShinkansen);

      if (!seg || seg.length < 2) {
        if (!companyGraph) {
          companyGraph = buildGraph(sameCompanyCurves, gapBridge);
        }
        seg = findSegmentInGraph(companyGraph, stA, stB, isShinkansen);
      }

      // ★ N02にデータが無い区間（または2点だけの直線になった場合）はOverpass APIから線形を取得
      if (!seg || seg.length <= 2) {
        const osmSeg = await fetchOsmGapSegment(stA, stB, isShinkansen);
        if (osmSeg && osmSeg.length > 2) {
          seg = osmSeg;
        }
      }

      if (seg && seg.length > 0) {
        if (fullCoords.length > 0) seg.shift();
        fullCoords.push(...seg);
      } else {
        if (fullCoords.length === 0) fullCoords.push([stA.lat, stA.lon]);
        fullCoords.push([stB.lat, stB.lon]);
      }
    }

    return fullCoords.length > 1 ? fullCoords : null;
  }

  window.handleLocalOverpass = async function (query) {
    if (query.includes('out tags;')) {
      const inputEl = document.getElementById('route');
      let keyword = inputEl ? inputEl.value.trim() : '';
      if (!keyword) {
        const nameMatch = query.match(/\["name"~"([^"]+)"\]/);
        if (nameMatch) {
          keyword = nameMatch[1].replace(/\(\(\?!新幹線\)\.\)\*線$/, '線').replace(/\\/g, '');
        }
      }

      const allLines = await getAllLines();
      const matched = allLines.filter(name => name.includes(keyword));

      const elements = [];
      matched.forEach((rawName, idx) => {
        const rules = BRANCH_SPLIT_RULES[rawName];
        if (rules) {
          rules.forEach((rule, rIdx) => {
            const vId = `v_${idx}_${rIdx}_${rawName}`;
            const displayName = rawName + rule.suffix;
            virtualLineMap.set(vId, { rawName, displayName, stationOrder: rule.stations });
            elements.push({ type: 'relation', id: vId, tags: { name: displayName } });
          });
        } else {
          const vId = `v_${idx}_0_${rawName}`;
          virtualLineMap.set(vId, { rawName, displayName: rawName, stationOrder: null });
          elements.push({ type: 'relation', id: vId, tags: { name: rawName } });
        }
      });
      return { elements };
    }

    const relMatch = query.match(/relation\(([^)]+)\)/);
    if (relMatch) {
      const vId = relMatch[1];
      const info = virtualLineMap.get(vId);
      if (!info) return { elements: [] };

      const [stData, curves] = await Promise.all([
        fetchHeartRailsJSONP('getStations', { line: info.rawName }),
        getAllRailCurves()
      ]);

      let rawStations = (stData.response && stData.response.station) || [];

      if (info.stationOrder) {
        const ordered = [];
        info.stationOrder.forEach(targetName => {
          const norm = s => s.replace(/２/g, '2');
          const found = rawStations.find(s => norm(s.name) === norm(targetName));
          if (found) ordered.push(found);
        });
        rawStations = ordered;
      }

      currentLineStations = rawStations.map((st, idx) => ({
        id: 100000 + idx,
        name: st.name,
        lat: Number(st.y),
        lon: Number(st.x),
        seq: idx
      }));

      const elements = currentLineStations.map(st => ({
        type: 'node',
        id: st.id,
        lat: st.lat,
        lon: st.lon,
        tags: { name: st.name, railway: 'station', seq: st.seq }
      }));

      if (currentLineStations.length >= 2) {
        const traced = await traceLineWithCompanyFallback(curves, currentLineStations, info.rawName);

        if (traced) {
          const fakeNodeIds = traced.map((_, i) => 900000 + i);
          traced.forEach((pt, i) => {
            elements.push({ type: 'node', id: fakeNodeIds[i], lat: pt[0], lon: pt[1] });
          });
          elements.push({ type: 'way', id: 888888, nodes: fakeNodeIds });
        }
      }

      return { elements };
    }

    return { elements: [] };
  };

  window.findKsjPath = async function () {
    return null;
  };
})();