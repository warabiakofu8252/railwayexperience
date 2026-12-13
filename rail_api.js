// rail_api.js（JSONP対応 ＋ 支線分割 ＋ 国土数値情報GeoJSON高速ローカル描画版）
(function () {
  'use strict';

  // ★ 検索時に自動分割する路線マスタ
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

  // ★ GeoJSONファイルパス（必要に応じてファイル名を変更してください）
  const GEOJSON_PATH = './N02-20_RailroadSection.geojson';

  const virtualLineMap = new Map();
  let currentLineStations = [];

  // CORS制限を回避してHeartRails Express APIを叩くJSONPヘルパー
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

  // 全国9エリアから全路線一覧を一括取得してキャッシュ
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

  // ★ 国土数値情報GeoJSONを1度だけ読み込んでキャッシュ
  let cachedGeoJsonPromise = null;
  function getRailGeoJson() {
    if (!cachedGeoJsonPromise) {
      cachedGeoJsonPromise = fetch(GEOJSON_PATH)
        .then(res => {
          if (!res.ok) throw new Error('GeoJSONの読み込みに失敗しました');
          return res.json();
        })
        .catch(err => {
          console.error(err);
          cachedGeoJsonPromise = null;
          return { features: [] };
        });
    }
    return cachedGeoJsonPromise;
  }

  // ページ読み込みと同時にバックグラウンドでGeoJSONを先読み開始
  getRailGeoJson();

  function sqDist(lat1, lon1, lat2, lon2) {
    const dLat = lat1 - lat2;
    const dLon = (lon1 - lon2) * Math.cos(lat1 * Math.PI / 180);
    return dLat * dLat + dLon * dLon;
  }

  // HeartRailsの路線名（「JR総武線」「東武伊勢崎線」など）からGeoJSON用の路線名を抽出
  function normalizeLineName(rawName) {
    return rawName
      .replace(/^JR/, '')
      .replace(/（.*?）/g, '')
      .trim();
  }

  // ★ 国土数値情報GeoJSONのFeature配列から線路ネットワークを構築して最短経路をトレース
  function traceGeoJsonPath(features, targetStations, rawLineName) {
    if (!features || !features.length || targetStations.length < 2) return null;

    // 対象路線のバウンディングボックス（検索範囲の高速絞り込み用）
    const lats = targetStations.map(s => s.lat);
    const lons = targetStations.map(s => s.lon);
    const pad = 0.05;
    const minLat = Math.min(...lats) - pad;
    const maxLat = Math.max(...lats) + pad;
    const minLon = Math.min(...lons) - pad;
    const maxLon = Math.max(...lons) + pad;

    const cleanName = normalizeLineName(rawLineName);

    // 1. まずは路線名（N02_003）が一致＆範囲内のFeatureを抽出
    let matchedFeatures = features.filter(f => {
      const propName = (f.properties && f.properties.N02_003) || '';
      if (!propName) return false;
      const isNameMatch = propName === cleanName || propName.includes(cleanName) || cleanName.includes(propName);
      if (!isNameMatch) return false;

      const coords = f.geometry && f.geometry.coordinates;
      if (!coords || !coords[0] || !coords[0][0]) return false;
      const [lon, lat] = coords[0][0];
      return lat >= minLat && lat <= maxLat && lon >= minLon && lon <= maxLon;
    });

    // 2. 路線名の表記ゆれ等でヒットしない場合は、対象エリア内の全線路から探索（フォールバック）
    if (matchedFeatures.length === 0) {
      matchedFeatures = features.filter(f => {
        const coords = f.geometry && f.geometry.coordinates;
        if (!coords || !coords[0] || !coords[0][0]) return false;
        const [lon, lat] = coords[0][0];
        return lat >= minLat && lat <= maxLat && lon >= minLon && lon <= maxLon;
      });
    }

    if (matchedFeatures.length === 0) return null;

    // 座標キーでノードを統合し隣接リスト（グラフ）を構築
    const nodes = new Map();
    const adj = new Map();

    function getOrAddNode(lon, lat) {
      // 小数点第5位（約1m精度）で丸めて端点同士を確実に接続
      const key = `${lon.toFixed(5)},${lat.toFixed(5)}`;
      if (!nodes.has(key)) {
        nodes.set(key, [lat, lon]);
        adj.set(key, []);
      }
      return key;
    }

    matchedFeatures.forEach(f => {
      const geom = f.geometry;
      if (!geom) return;
      const lines = geom.type === 'MultiLineString' ? geom.coordinates :
                    geom.type === 'LineString' ? [geom.coordinates] : [];

      lines.forEach(line => {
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
    });

    if (adj.size === 0) return null;

    function nearestRailNode(lat, lon) {
      let bestId = null;
      let bestD = 0.015 * 0.015; // 約1.5km以内
      for (const [id, p] of nodes.entries()) {
        const d = sqDist(lat, lon, p[0], p[1]);
        if (d < bestD) {
          bestD = d;
          bestId = id;
        }
      }
      return bestId;
    }

    function shortestPath(startId, goalId) {
      if (!startId || !goalId) return null;
      if (startId === goalId) return [nodes.get(startId)];
      const dist = new Map([[startId, 0]]);
      const prev = new Map();
      const visited = new Set();
      const pq = [{ id: startId, d: 0 }];

      while (pq.length > 0) {
        pq.sort((a, b) => a.d - b.d);
        const { id: u, d } = pq.shift();
        if (visited.has(u)) continue;
        visited.add(u);
        if (u === goalId) break;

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

      if (!prev.has(goalId)) return null;
      const path = [];
      let curr = goalId;
      while (curr !== undefined) {
        path.push(nodes.get(curr));
        curr = prev.get(curr);
      }
      return path.reverse();
    }

    const fullCoords = [];
    for (let i = 0; i < targetStations.length - 1; i++) {
      const stA = targetStations[i];
      const stB = targetStations[i + 1];
      const nA = nearestRailNode(stA.lat, stA.lon);
      const nB = nearestRailNode(stB.lat, stB.lon);
      const seg = shortestPath(nA, nB);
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
    // 1. 路線検索クエリ判定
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

    // 2. 路線選択時の駅リスト＆線形取得
    const relMatch = query.match(/relation\(([^)]+)\)/);
    if (relMatch) {
      const vId = relMatch[1];
      const info = virtualLineMap.get(vId);
      if (!info) return { elements: [] };

      const [stData, geoJson] = await Promise.all([
        fetchHeartRailsJSONP('getStations', { line: info.rawName }),
        getRailGeoJson()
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
        const traced = traceGeoJsonPath(geoJson.features || [], currentLineStations, info.rawName);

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