// rail_api.js
const KSJ_GEOJSON_URL = "./N02-23_RailroadSection.geojson"; // ★実際のGeoJSONファイル名に変更

let KSJ_GLOBAL_GRAPH = null; // { coordsMap, adj, grid }
let KSJ_LOAD_PROMISE = null;
let WEB_LINES = null;
const ROUTES_MAP = new Map();
const STATIONS_CACHE = new Map();

// MinHeap (Pythonの heapq 代替)
class MinHeap {
  constructor() { this.data = []; }
  push(item) {
    this.data.push(item);
    let i = this.data.length - 1;
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (this.data[p][0] <= this.data[i][0]) break;
      [this.data[p], this.data[i]] = [this.data[i], this.data[p]];
      i = p;
    }
  }
  pop() {
    if (this.data.length === 0) return null;
    const top = this.data[0];
    const bottom = this.data.pop();
    if (this.data.length > 0) {
      this.data[0] = bottom;
      let i = 0;
      while (true) {
        let l = (i << 1) + 1, r = l + 1, smallest = i;
        if (l < this.data.length && this.data[l][0] < this.data[smallest][0]) smallest = l;
        if (r < this.data.length && this.data[r][0] < this.data[smallest][0]) smallest = r;
        if (smallest === i) break;
        [this.data[i], this.data[smallest]] = [this.data[smallest], this.data[i]];
        i = smallest;
      }
    }
    return top;
  }
  get size() { return this.data.length; }
}

// 国土数値情報 GeoJSON の読み込みとグラフ構築
async function loadKsjRailGeometry() {
  if (KSJ_GLOBAL_GRAPH) return KSJ_GLOBAL_GRAPH;
  if (KSJ_LOAD_PROMISE) return KSJ_LOAD_PROMISE;

  KSJ_LOAD_PROMISE = (async () => {
    try {
      const resp = await fetch(KSJ_GEOJSON_URL);
      if (!resp.ok) throw new Error("GeoJSON load failed");
      const secData = await resp.json();

      const ptKey = (lat, lon) => `${lat.toFixed(5)},${lon.toFixed(5)}`;
      const coordsMap = new Map();
      const adj = new Map();

      const addEdge = (k1, k2, d) => {
        if (!adj.has(k1)) adj.set(k1, []);
        if (!adj.has(k2)) adj.set(k2, []);
        adj.get(k1).push([k2, d]);
        adj.get(k2).push([k1, d]);
      };

      for (const feat of (secData.features || [])) {
        const geom = feat.geometry || {};
        const coords = geom.coordinates || [];
        const lines = [];
        if (geom.type === "LineString") {
          lines.push(coords.map(c => [c[1], c[0]]));
        } else if (geom.type === "MultiLineString") {
          for (const line of coords) {
            lines.push(line.map(c => [c[1], c[0]]));
          }
        }

        for (const w of lines) {
          for (let i = 0; i < w.length - 1; i++) {
            const p1 = w[i], p2 = w[i + 1];
            const k1 = ptKey(p1[0], p1[1]), k2 = ptKey(p2[0], p2[1]);
            if (k1 === k2) continue;
            coordsMap.set(k1, p1);
            coordsMap.set(k2, p2);
            const d = Math.hypot(p1[0] - p2[0], p1[1] - p2[1]);
            addEdge(k1, k2, d);
          }
        }
      }

      const CELL = 0.003;
      const grid = new Map();
      for (const [k, [lat, lon]] of coordsMap.entries()) {
        const ck = `${Math.floor(lat / CELL)},${Math.floor(lon / CELL)}`;
        if (!grid.has(ck)) grid.set(ck, []);
        grid.get(ck).push(k);
      }

      for (const [k1, [lat1, lon1]] of coordsMap.entries()) {
        const cx = Math.floor(lat1 / CELL);
        const cy = Math.floor(lon1 / CELL);
        for (let dx = -1; dx <= 1; dx++) {
          for (let dy = -1; dy <= 1; dy++) {
            const list = grid.get(`${cx + dx},${cy + dy}`);
            if (!list) continue;
            for (const k2 of list) {
              if (k1 >= k2) continue;
              const [lat2, lon2] = coordsMap.get(k2);
              const d = Math.hypot(lat1 - lat2, lon1 - lon2);
              if (d > 0 && d < 0.0022) {
                addEdge(k1, k2, d * 2.5);
              }
            }
          }
        }
      }

      KSJ_GLOBAL_GRAPH = { coordsMap, adj, grid };
      return KSJ_GLOBAL_GRAPH;
    } catch (e) {
      console.warn("KSJ GeoJSON読み込み失敗:", e);
      KSJ_GLOBAL_GRAPH = { coordsMap: new Map(), adj: new Map(), grid: new Map() };
      return KSJ_GLOBAL_GRAPH;
    }
  })();

  return KSJ_LOAD_PROMISE;
}

// HeartRails API から全路線取得
async function getWebRailLines() {
  if (WEB_LINES) return WEB_LINES;
  const areas = ["北海道", "東北", "関東", "中部", "近畿", "中国", "四国", "九州"];
  const lines = [];
  const seen = new Set();

  await Promise.all(areas.map(async (area) => {
    const url = `https://express.heartrails.com/api/json?method=getLines&area=${encodeURIComponent(area)}`;
    try {
      const resp = await fetch(url);
      const data = await resp.json();
      for (const l of (data?.response?.line || [])) {
        if (!seen.has(l)) {
          seen.add(l);
          lines.push(l);
        }
      }
    } catch (_) {}
  }));

  WEB_LINES = lines;
  return WEB_LINES;
}

// HeartRails API から駅一覧取得
async function getLineStations(lineName) {
  if (STATIONS_CACHE.has(lineName)) return STATIONS_CACHE.get(lineName);
  const url = `https://express.heartrails.com/api/json?method=getStations&line=${encodeURIComponent(lineName)}`;
  let stations = [];
  try {
    const resp = await fetch(url);
    const data = await resp.json();
    stations = data?.response?.station || [];
  } catch (_) {}
  STATIONS_CACHE.set(lineName, stations);
  return stations;
}

// 2点間の鉄道線形探索 (ダイクストラ法)
async function findKsjPath(fromLat, fromLon, toLat, toLon) {
  const { coordsMap, adj, grid } = await loadKsjRailGeometry();
  if (coordsMap.size === 0) return [[fromLat, fromLon], [toLat, toLon]];

  const CELL = 0.003;
  const nearestNode = (lat, lon) => {
    const cx0 = Math.floor(lat / CELL);
    const cy0 = Math.floor(lon / CELL);
    let bestK = null;
    let bestD = 999.0;
    for (let r = 1; r < 8; r++) {
      for (let dx = -r; dx <= r; dx++) {
        for (let dy = -r; dy <= r; dy++) {
          const list = grid.get(`${cx0 + dx},${cy0 + dy}`);
          if (!list) continue;
          for (const k of list) {
            const [plat, plon] = coordsMap.get(k);
            const d = Math.hypot(lat - plat, lon - plon);
            if (d < bestD) {
              bestD = d;
              bestK = k;
            }
          }
        }
      }
      if (bestK !== null) return bestK;
    }
    return null;
  };

  const startK = nearestNode(fromLat, fromLon);
  const goalK = nearestNode(toLat, toLon);
  if (!startK || !goalK || startK === goalK) {
    return [[fromLat, fromLon], [toLat, toLon]];
  }

  const pad = Math.max(0.08, Math.hypot(fromLat - toLat, fromLon - toLon) * 0.7);
  const minLat = Math.min(fromLat, toLat) - pad;
  const maxLat = Math.max(fromLat, toLat) + pad;
  const minLon = Math.min(fromLon, toLon) - pad;
  const maxLon = Math.max(fromLon, toLon) + pad;

  const pq = new MinHeap();
  pq.push([0.0, startK]);
  const distMap = new Map([[startK, 0.0]]);
  const prevMap = new Map();
  const visited = new Set();

  while (pq.size > 0) {
    const [cost, u] = pq.pop();
    if (u === goalK) {
      const path = [];
      let cur = goalK;
      while (prevMap.has(cur)) {
        const pt = coordsMap.get(cur);
        path.push([pt[0], pt[1]]);
        cur = prevMap.get(cur);
      }
      const pt0 = coordsMap.get(startK);
      path.push([pt0[0], pt0[1]]);
      path.reverse();
      return path;
    }
    if (visited.has(u)) continue;
    visited.add(u);

    for (const [v, w] of (adj.get(u) || [])) {
      if (visited.has(v)) continue;
      const [vlat, vlon] = coordsMap.get(v);
      if (vlat < minLat || vlat > maxLat || vlon < minLon || vlon > maxLon) continue;
      const nc = cost + w;
      if (nc < (distMap.get(v) ?? 999999.0)) {
        distMap.set(v, nc);
        prevMap.set(v, u);
        pq.push([nc, v]);
      }
    }
  }

  return [[fromLat, fromLon], [toLat, toLon]];
}

// 路線形状データの組み立て
async function buildRouteResponse(lineName) {
  const stations = await getLineStations(lineName);
  const elements = stations.map((st, idx) => ({
    type: "node",
    id: 1000000 + idx,
    lat: parseFloat(st.y),
    lon: parseFloat(st.x),
    tags: {
      name: st.name,
      railway: "station",
      public_transport: "station",
      seq: idx
    }
  }));

  const fullCurve = [];
  for (let i = 0; i < stations.length - 1; i++) {
    const s1 = stations[i], s2 = stations[i + 1];
    const seg = await findKsjPath(parseFloat(s1.y), parseFloat(s1.x), parseFloat(s2.y), parseFloat(s2.x));
    if (fullCurve.length > 0) {
      fullCurve.push(...seg.slice(1));
    } else {
      fullCurve.push(...seg);
    }
  }

  let nodeSeq = 2000000;
  const wayNids = [];
  for (const [lat, lon] of fullCurve) {
    const nid = nodeSeq++;
    elements.push({ type: "node", id: nid, lat, lon });
    wayNids.push(nid);
  }

  if (wayNids.length >= 2) {
    elements.push({
      type: "way",
      id: 5000001,
      nodes: wayNids,
      tags: { railway: "rail", name: lineName }
    });
  }

  return { elements, totalStations: stations.length };
}

// Pythonの /api/overpass 代替関数
async function handleLocalOverpass(query) {
  await loadKsjRailGeometry();

  const mSearch = query.match(/\["name"~"([^"]+)"/);
  if (mSearch && query.includes("out tags;")) {
    const rawKw = mSearch[1];
    const kw = rawKw.replace("((?!新幹線).)*線", "線").replace(/\\/g, "").trim();
    const kwBase = (kw.endsWith("線") && kw.length > 1) ? kw.slice(0, -1) : kw;

    const lines = await getWebRailLines();
    const matched = [];
    lines.forEach((lineName, idx) => {
      if (lineName.includes(kw) || (kwBase && lineName.includes(kwBase))) {
        const rid = 800000 + idx;
        ROUTES_MAP.set(rid, lineName);
        matched.push({
          type: "relation",
          id: rid,
          tags: { name: lineName, route: "train" }
        });
      }
    });
    return { elements: matched };
  }

  const mRel = query.match(/relation\((\d+)\)/);
  if (mRel) {
    const relId = parseInt(mRel[1], 10);
    if (!ROUTES_MAP.has(relId)) {
      const lines = await getWebRailLines();
      const idx = relId - 800000;
      if (idx >= 0 && idx < lines.length) {
        ROUTES_MAP.set(relId, lines[idx]);
      }
    }
    if (ROUTES_MAP.has(relId)) {
      return await buildRouteResponse(ROUTES_MAP.get(relId));
    }
  }

  return { elements: [] };
}