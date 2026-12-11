// rail_api.js（完全オンライン通信 ＋ 支線分割 ＋ 線路カーブ自動トレース版）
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

  const virtualLineMap = new Map();
  let currentLineStations = []; // 現在選択中の路線の駅リスト（途中駅経由の探索用）

  async function fetchHeartRails(method, params = {}) {
    const url = new URL('https://express.heartrails.com/api/json');
    url.searchParams.set('method', method);
    for (const [k, v] of Object.entries(params)) {
      url.searchParams.set(k, v);
    }
    const res = await fetch(url.toString());
    if (!res.ok) throw new Error('HeartRails API 通信エラー');
    return await res.json();
  }

  let cachedAllLines = null;
  async function getAllLines() {
    if (cachedAllLines) return cachedAllLines;
    const data = await fetchHeartRails('getLines');
    cachedAllLines = (data.response && data.response.line) || [];
    return cachedAllLines;
  }

  async function fetchOverpassWays(query) {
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
        if (res.ok) return await res.json();
      } catch (e) {}
    }
    return { elements: [] };
  }

  // 2点間の概算距離（度単位）
  function sqDist(lat1, lon1, lat2, lon2) {
    const dLat = lat1 - lat2;
    const dLon = (lon1 - lon2) * Math.cos(lat1 * Math.PI / 180);
    return dLat * dLat + dLon * dLon;
  }

  // Overpassのブツ切りway群からグラフを構築し、指定された駅順に沿って線路ポリラインを繋ぐ
  function traceRailwayPath(elements, targetStations) {
    const nodes = new Map();
    const adj = new Map();

    elements.forEach(el => {
      if (el.type === 'node') {
        nodes.set(el.id, [el.lat, el.lon]);
      }
    });

    elements.forEach(el => {
      if (el.type === 'way' && Array.isArray(el.nodes)) {
        for (let i = 0; i < el.nodes.length - 1; i++) {
          const u = el.nodes[i];
          const v = el.nodes[i + 1];
          const pu = nodes.get(u);
          const pv = nodes.get(v);
          if (!pu || !pv) continue;
          const w = Math.sqrt(sqDist(pu[0], pu[1], pv[0], pv[1]));
          if (!adj.has(u)) adj.set(u, []);
          if (!adj.has(v)) adj.set(v, []);
          adj.get(u).push({ to: v, w });
          adj.get(v).push({ to: u, w });
        }
      }
    });

    if (adj.size === 0) return null;

    // 各駅に最も近い線路ノードを特定（半径約500m以内）
    function nearestRailNode(lat, lon) {
      let bestId = null;
      let bestD = 0.005 * 0.005; // 約500m上限
      for (const id of adj.keys()) {
        const p = nodes.get(id);
        const d = sqDist(lat, lon, p[0], p[1]);
        if (d < bestD) {
          bestD = d;
          bestId = id;
        }
      }
      return bestId;
    }

    // ダイクストラ法で2ノード間の最短線路経路を探索
    function shortestPath(startId, goalId) {
      if (!startId || !goalId) return null;
      if (startId === goalId) return [nodes.get(startId)];
      const dist = new Map([[startId, 0]]);
      const prev = new Map();
      const visited = new Set();
      // シンプルな優先度付きキュー代替
      const pq = [{ id: startId, d: 0 }];

      while (pq.length > 0) {
        pq.sort((a, b) => a.d - b.d);
        const { id: u, d } = pq.shift();
        if (visited.has(u)) continue;
        visited.add(u);
        if (u === goalId) break;

        const neighbors = adj.get(u) || [];
        for (const edge of neighbors) {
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

    // 通過駅リストを1駅ずつ順番に繋ぐ（分岐駅でのショートカット防止）
    const fullCoords = [];
    for (let i = 0; i < targetStations.length - 1; i++) {
      const stA = targetStations[i];
      const stB = targetStations[i + 1];
      const nA = nearestRailNode(stA.lat, stA.lon);
      const nB = nearestRailNode(stB.lat, stB.lon);
      const seg = shortestPath(nA, nB);
      if (seg && seg.length > 0) {
        if (fullCoords.length > 0) seg.shift(); // 重複ノード除去
        fullCoords.push(...seg);
      } else {
        // 該当駅間のみ線路が途切れている場合は駅座標で補完
        if (fullCoords.length === 0) fullCoords.push([stA.lat, stA.lon]);
        fullCoords.push([stB.lat, stB.lon]);
      }
    }

    return fullCoords.length > 1 ? fullCoords : null;
  }

  window.handleLocalOverpass = async function (query) {
    // 1. 路線検索
    const nameMatch = query.match(/\["name"~"([^"]+)"\]/);
    if (nameMatch) {
      let keyword = nameMatch[1]
        .replace(/\(\(\?!新幹線\)\.\)\*線$/, '線')
        .replace(/\\/g, '');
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

      const stData = await fetchHeartRails('getStations', { line: info.rawName });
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

      // 路線全体のグレー線形もトレースして1本の綺麗なポリラインとして返す
      if (currentLineStations.length >= 2) {
        const lats = currentLineStations.map(e => e.lat);
        const lons = currentLineStations.map(e => e.lon);
        const pad = 0.02;
        const railQuery = `[out:json][timeout:20];way["railway"~"^(rail|subway|light_rail|monorail|tram)$"](${Math.min(...lats) - pad},${Math.min(...lons) - pad},${Math.max(...lats) + pad},${Math.max(...lons) + pad});(._;>;);out body;`;
        const railData = await fetchOverpassWays(railQuery);
        const traced = traceRailwayPath(railData.elements || [], currentLineStations);

        if (traced) {
          // 1本の綺麗なwayとしてscript.jsに渡す（これで灰色の路線全体も綺麗になり、赤い区間切り出しも1発で動く）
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

  // フォールバック経路探索
  window.findKsjPath = async function (lat1, lon1, lat2, lon2) {
    return null;
  };
})();