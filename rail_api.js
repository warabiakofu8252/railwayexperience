// rail_api.js（JSONP対応・完全オンライン通信 ＋ 支線分割 ＋ 生OSM線路取得版）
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

  async function fetchOverpassWays(query) {
    const urls = [
      'https://overpass-api.de/api/interpreter',
      'https://overpass.private.coffee/api/interpreter',
      'https://lz4.overpass-api.de/api/interpreter'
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

  window.handleLocalOverpass = async function (query) {
    // 1. 路線検索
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

    // 2. 路線選択時の駅リスト＆生OSM線路取得
    const relMatch = query.match(/relation\(([^)]+)\)/);
    if (relMatch) {
      const vId = relMatch[1];
      const info = virtualLineMap.get(vId);
      if (!info) return { elements: [] };

      const stData = await fetchHeartRailsJSONP('getStations', { line: info.rawName });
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

      const lineStations = rawStations.map((st, idx) => ({
        id: 100000 + idx,
        name: st.name,
        lat: Number(st.y),
        lon: Number(st.x),
        seq: idx
      }));

      const elements = lineStations.map(st => ({
        type: 'node',
        id: st.id,
        lat: st.lat,
        lon: st.lon,
        tags: { name: st.name, railway: 'station', seq: st.seq }
      }));

      if (lineStations.length >= 2) {
        const lats = lineStations.map(e => e.lat);
        const lons = lineStations.map(e => e.lon);
        const pad = 0.015;
        const railQuery = `[out:json][timeout:25];way["railway"~"^(rail|subway|light_rail|monorail|tram)$"]["service"!~"^(yard|siding|spur)$"](${Math.min(...lats) - pad},${Math.min(...lons) - pad},${Math.max(...lats) + pad},${Math.max(...lons) + pad});(._;>;);out body;`;
        const railData = await fetchOverpassWays(railQuery);
        if (railData && Array.isArray(railData.elements)) {
          elements.push(...railData.elements);
        }
      }

      return { elements };
    }

    return { elements: [] };
  };
})();