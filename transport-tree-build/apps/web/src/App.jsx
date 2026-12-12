import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import maplibregl from 'maplibre-gl';
import { createGraph, addRoute, addParents, removeRoute, validateGraph } from '@transport-tree/graph-engine';
import { api } from './api.js';

const MODE_FALLBACK = [
  { id: 'bus', name: 'Автобус / электробус', color: '#1d9a64' },
  { id: 'tram', name: 'Трамвай', color: '#df3c42' },
  { id: 'trolleybus', name: 'Троллейбус', color: '#2875cf' },
  { id: 'minibus', name: 'Маршрутное такси', color: '#8353c7' },
  { id: 'metro', name: 'Метро', color: '#d21f3c' },
  { id: 'mcc', name: 'МЦК', color: '#df1f78' },
  { id: 'mcd', name: 'МЦД', color: '#168b64' }
];
function getMoscowServiceDate() {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Europe/Moscow', year: 'numeric', month: '2-digit', day: '2-digit'
  }).formatToParts(new Date());
  const values = Object.fromEntries(parts.map((part) => [part.type, part.value]));
  return `${values.year}-${values.month}-${values.day}`;
}

function isValidServiceDate(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const date = new Date(`${value}T00:00:00Z`);
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

async function mapWithConcurrency(items, limit, mapper) {
  const output = new Array(items.length);
  let nextIndex = 0;
  const workerCount = Math.min(items.length, limit);
  await Promise.all(Array.from({ length: workerCount }, async () => {
    while (true) {
      const index = nextIndex++;
      if (index >= items.length) return;
      output[index] = await mapper(items[index], index);
    }
  }));
  return output;
}

function formatDuration(seconds) {
  if (!Number.isFinite(seconds)) return 'неизвестно';
  const minutes = Math.floor(seconds / 60);
  const remainingSeconds = seconds % 60;
  if (minutes && remainingSeconds) return `${minutes} мин ${remainingSeconds} с`;
  if (minutes) return `${minutes} мин`;
  return `${remainingSeconds} с`;
}

function timingSummary(timing) {
  const first = timing.matches?.[0];
  const sample = first ? `${first.arrivalTime} → ${first.departureTime}` : '';
  const count = timing.matchCount ?? timing.matches?.length ?? 0;
  if (timing.status === 'incomplete') return 'Проверка расписания неполная: достигнут лимит результатов.';
  if (timing.status === 'estimated') return `Есть совпадения с приблизительным временем (${count}; ${sample}).`;
  if (timing.status === 'verified') {
    return `Минимум GTFS: ${formatDuration(first?.requiredTransferSeconds)}; запас по расписанию: ${formatDuration(first?.connectionSlackSeconds)} (${count} пар; ${sample}).`;
  }
  return `Рейсы совпадают по времени, но длительность перехода не подтверждена (${count}; ${sample}).`;
}

const INITIAL_SETTINGS = {
  diameter: 300, maxWalk: 300, opacity: 30, leftWidth: 292, rightWidth: 310,
  serviceDate: getMoscowServiceDate(),
  showLeft: true, showRight: true,
  modes: Object.fromEntries(MODE_FALLBACK.map((mode) => [mode.id, true]))
};

function circleFeature(lon, lat, diameter) {
  const radius = diameter / 2;
  const coordinates = [];
  const earth = 6371008.8;
  const angular = radius / earth;
  const lat1 = lat * Math.PI / 180;
  const lon1 = lon * Math.PI / 180;
  for (let i = 0; i <= 64; i += 1) {
    const bearing = 2 * Math.PI * i / 64;
    const lat2 = Math.asin(Math.sin(lat1) * Math.cos(angular) + Math.cos(lat1) * Math.sin(angular) * Math.cos(bearing));
    const lon2 = lon1 + Math.atan2(Math.sin(bearing) * Math.sin(angular) * Math.cos(lat1), Math.cos(angular) - Math.sin(lat1) * Math.sin(lat2));
    coordinates.push([lon2 * 180 / Math.PI, lat2 * 180 / Math.PI]);
  }
  return { type: 'FeatureCollection', features: [
    { type: 'Feature', geometry: { type: 'Polygon', coordinates: [coordinates] }, properties: { kind: 'search-zone' } },
    { type: 'Feature', geometry: { type: 'Point', coordinates: [lon, lat] }, properties: { kind: 'origin' } }
  ] };
}

function buildRouteData(collection, graph, candidateEdges, settings) {
  const selectedIds = new Set(graph?.nodes.map((node) => node.routeId) ?? []);
  const availableIds = new Set(Object.keys(candidateEdges));
  return { ...collection, features: collection.features.map((feature) => {
    const routeId = feature.properties.routeId;
    const selected = selectedIds.has(routeId);
    const available = !selected && availableIds.has(routeId);
    return { ...feature, properties: { ...feature.properties, state: selected ? 'selected' : available ? 'available' : 'normal',
      opacity: selected ? 1 : available ? settings.opacity / 100 : 0.55 } };
  }) };
}

function saveFile(filename, content) {
  const blob = new Blob([content], { type: 'application/json;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = filename;
  anchor.click();
  URL.revokeObjectURL(url);
}

export default function App() {
  const mapContainer = useRef(null);
  const mapRef = useRef(null);
  const pickModeRef = useRef(false);
  const originRef = useRef(null);
  const routeDataRef = useRef({ type: 'FeatureCollection', features: [] });
  const graphRef = useRef(null);
  const selectedRoutesRef = useRef(new Map());
  const candidateEdgesRef = useRef({});
  const connectionRefreshIdRef = useRef(0);
  const rootCandidatesRef = useRef(new Map());
  const [settings, setSettings] = useState(INITIAL_SETTINGS);
  const settingsRef = useRef(settings);
  const [modes, setModes] = useState(MODE_FALLBACK);
  const [graph, setGraph] = useState(null);
  const [rootCandidates, setRootCandidates] = useState([]);
  const [origin, setOrigin] = useState(null);
  const [candidateEdges, setCandidateEdges] = useState({});
  const [routeData, setRouteData] = useState({ type: 'FeatureCollection', features: [] });
  const [status, setStatus] = useState('Загрузка карты…');
  const [dataStatus, setDataStatus] = useState(null);
  const [address, setAddress] = useState('');
  const [searchResults, setSearchResults] = useState([]);
  const [pickMode, setPickMode] = useState(false);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState('');

  const commitGraph = useCallback((next) => {
    const check = next?.nodes.length ? validateGraph(next) : { valid: true };
    if (!check.valid) { setNotice(`Ошибка структуры дерева: ${check.error}`); return; }
    graphRef.current = next;
    setGraph(next);
  }, []);

  const loadViewportRoutes = useCallback(async () => {
    const map = mapRef.current;
    if (!map) return;
    const bounds = map.getBounds();
    const bbox = [bounds.getWest(), bounds.getSouth(), bounds.getEast(), bounds.getNorth()].join(',');
    const activeModes = Object.entries(settingsRef.current.modes).filter(([, enabled]) => enabled).map(([id]) => id);
    try {
      const collection = await api(`/api/map/routes?bbox=${encodeURIComponent(bbox)}&modes=${encodeURIComponent(activeModes.join(','))}`);
      routeDataRef.current = collection;
      const styled = buildRouteData(collection, graphRef.current, candidateEdgesRef.current, settingsRef.current);
      setRouteData(styled);
      mapRef.current?.getSource('routes')?.setData(styled);
      setStatus(collection.features.length ? `На карте: ${new Set(collection.features.map((feature) => feature.properties.routeId)).size} маршрутов` : 'В этой области нет загруженных маршрутов.');
    } catch (error) {
      routeDataRef.current = { type: 'FeatureCollection', features: [] };
      setRouteData(routeDataRef.current);
      mapRef.current?.getSource('routes')?.setData(routeDataRef.current);
      setStatus(error.message);
    }
  }, []);

  const refreshConnections = useCallback(async (currentGraph) => {
    const refreshId = ++connectionRefreshIdRef.current;
    candidateEdgesRef.current = {};
    setCandidateEdges({});
    const map = mapRef.current;
    if (map) {
      map.getSource('routes')?.setData(buildRouteData(routeDataRef.current, currentGraph, {}, settingsRef.current));
    }
    if (!currentGraph?.nodes.length) return;

    const modeSet = new Set(Object.entries(settingsRef.current.modes).filter(([, enabled]) => enabled).map(([id]) => id));
    const groups = new Map();
    const patternPairs = new Map();
    const selected = new Set(currentGraph.nodes.map((node) => node.routeId));
    const serviceDate = settingsRef.current.serviceDate;

    const routeResults = await mapWithConcurrency(currentGraph.nodes, 4, async (node) => {
      try {
        const response = await api(`/api/routes/${encodeURIComponent(node.routeId)}/connections?maxDistance=${settingsRef.current.maxWalk}`);
        return { node, connections: response.connections ?? [] };
      } catch (error) {
        return { node, connections: [], error };
      }
    });

    if (refreshId !== connectionRefreshIdRef.current) return;

    for (const { node, connections, error } of routeResults) {
      if (error) {
        setNotice(`Не удалось обновить пересадки для ${node.shortName ?? node.routeId}: ${error.message}`);
        continue;
      }
      for (const item of connections) {
        if (!modeSet.has(item.route.modeId)) continue;
        const edge = item.edge;
        if (!edge.sourcePatternId || !edge.targetPatternId) continue;
        const groupKey = [
          edge.sourceRouteId, item.route.routeId, edge.fromStopId, edge.toStopId, edge.transferType ?? 'same_stop'
        ].join('|');
        if (!groups.has(groupKey)) {
          groups.set(groupKey, {
            route: item.route,
            edge: { ...edge },
            patternPairs: new Set(),
            matches: new Map(),
            truncated: false
          });
        }
        const group = groups.get(groupKey);
        const pairKey = `${edge.sourcePatternId}|${edge.targetPatternId}`;
        group.patternPairs.add(pairKey);
        if (!patternPairs.has(pairKey)) {
          patternPairs.set(pairKey, {
            sourcePatternId: edge.sourcePatternId,
            targetPatternId: edge.targetPatternId,
            groups: new Set()
          });
        }
        patternPairs.get(pairKey).groups.add(groupKey);
      }
    }

    const pairTasks = [...patternPairs.values()];
    const pairErrors = [];
    await mapWithConcurrency(pairTasks, 4, async (pair) => {
      const query = new URLSearchParams({
        toPatternId: pair.targetPatternId,
        date: serviceDate,
        maxWaitSeconds: '3600',
        maxResults: '500'
      });
      try {
        const response = await api(`/api/patterns/${encodeURIComponent(pair.sourcePatternId)}/scheduled-connections?${query}`);
        for (const groupKey of pair.groups) {
          const group = groups.get(groupKey);
          if (!group) continue;
          const matchingItems = (response.items ?? []).filter((match) =>
            match.fromStopId === group.edge.fromStopId &&
            match.toStopId === group.edge.toStopId &&
            (match.transferType ?? 'same_stop') === (group.edge.transferType ?? 'same_stop')
          );
          for (const match of matchingItems) {
            const key = `${match.transferId ?? 'same-stop'}|${match.requiredTransferSeconds ?? 'unknown'}|${match.fromTripId}|${match.toTripId}|${match.fromStopId}|${match.toStopId}`;
            group.matches.set(key, {
              ...match,
              fromPatternId: pair.sourcePatternId,
              toPatternId: pair.targetPatternId
            });
          }
          group.truncated ||= response.truncated === true;
        }
      } catch (error) {
        pairErrors.push(error.message);
        for (const groupKey of pair.groups) {
          const group = groups.get(groupKey);
          if (group) group.error = error.message;
        }
      }
    });

    if (refreshId !== connectionRefreshIdRef.current) return;
    if (pairErrors.length) {
      setNotice(`Не удалось проверить расписание для ${pairErrors.length} сочетаний вариантов движения: ${pairErrors[0]}`);
    }

    const result = {};
    for (const group of groups.values()) {
      const matches = [...group.matches.values()].sort((a, b) =>
        a.waitSeconds - b.waitSeconds || a.fromTripId.localeCompare(b.fromTripId) || a.toTripId.localeCompare(b.toTripId)
      );
      if (!matches.length && !group.truncated) continue;
      const approximate = matches.some((item) => item.approximate);
      const transferTimeKnown = matches.length > 0 && matches.every((item) => item.transferTimeKnown);
      const status = group.truncated ? 'incomplete' : approximate ? 'estimated' : transferTimeKnown ? 'verified' : 'unknown';
      const edge = {
        ...group.edge,
        timing: {
          serviceDate,
          status,
          transferTimeKnown,
          matchCount: matches.length,
          matches: matches.slice(0, 5),
          truncated: group.truncated
        }
      };
      const routeId = group.route.routeId;
      if (!result[routeId]) result[routeId] = { route: group.route, edges: [] };
      if (!result[routeId].edges.some((existing) => existing.transferId === edge.transferId && existing.sourceRouteId === edge.sourceRouteId)) {
        result[routeId].edges.push(edge);
      }
    }

    // Selected routes can receive another parent (Shift-click), so retain those connections too.
    for (const routeId of Object.keys(result)) if (selected.has(routeId)) result[routeId].selected = true;
    candidateEdgesRef.current = result;
    setCandidateEdges(result);
    const map = mapRef.current;
    if (map) {
      map.getSource('routes')?.setData(buildRouteData(routeDataRef.current, graphRef.current, result, settingsRef.current));
    }
  }, []);

  const setNewOrigin = useCallback((point, label = 'Точка на карте') => {
    connectionRefreshIdRef.current += 1;
    const nextOrigin = { ...point, label };
    originRef.current = nextOrigin;
    setOrigin(nextOrigin);
    setPickMode(false);
    setNotice('');
    commitGraph(null);
    rootCandidatesRef.current = new Map();
    setRootCandidates([]);
    candidateEdgesRef.current = {};
    setCandidateEdges({});
  }, [commitGraph]);

  const selectRoute = useCallback(async (routeId, shiftKey = false) => {
    const selected = graphRef.current?.nodes.some((node) => node.routeId === routeId) ?? false;
    if (selected) {
      if (shiftKey) {
        const extra = (candidateEdgesRef.current[routeId]?.edges ?? []).filter((edge) => !graphRef.current.edges.some((item) => item.transferId === edge.transferId && item.sourceRouteId === edge.sourceRouteId));
        if (extra.length) commitGraph(addParents(graphRef.current, routeId, extra));
        else setNotice('Для этого маршрута не найдено дополнительной связи.');
      } else commitGraph(removeRoute(graphRef.current, routeId));
    } else if (graphRef.current?.nodes.length) {
      const item = candidateEdgesRef.current[routeId];
      if (!item) return;
      try { commitGraph(addRoute(graphRef.current, item.route, item.edges)); }
      catch (error) { setNotice(error.message); return; }
    } else {
      const root = rootCandidatesRef.current.get(routeId);
      if (!root) return;
      commitGraph(createGraph(root));
    }
    const next = graphRef.current;
    await refreshConnections(next);
    const map = mapRef.current;
    if (map) map.getSource('routes')?.setData(buildRouteData(routeDataRef.current, graphRef.current, candidateEdgesRef.current, settingsRef.current));
  }, [commitGraph, refreshConnections]);

  useEffect(() => {
    let disposed = false;
    api('/api/transport-modes').then((result) => { if (!disposed && result.items?.length) setModes(result.items); }).catch(() => {});
    api('/api/data/status').then((result) => { if (!disposed) setDataStatus(result); }).catch(() => {});
    const map = new maplibregl.Map({
      container: mapContainer.current,
      center: [37.6173, 55.7558],
      zoom: 10,
      style: {
        version: 8,
        sources: { osm: { type: 'raster', tiles: ['https://tile.openstreetmap.org/{z}/{x}/{y}.png'], tileSize: 256,
          attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap contributors</a>' } },
        layers: [{ id: 'osm', type: 'raster', source: 'osm', minzoom: 0, maxzoom: 19 }]
      }
    });
    mapRef.current = map;
    map.addControl(new maplibregl.NavigationControl({ visualizePitch: true }), 'top-right');
    map.addControl(new maplibregl.AttributionControl({ compact: true }), 'bottom-right');
    map.on('load', () => {
      map.addSource('origin', { type: 'geojson', data: { type: 'FeatureCollection', features: [] } });
      map.addLayer({ id: 'search-zone', type: 'fill', source: 'origin', filter: ['==', ['get', 'kind'], 'search-zone'], paint: { 'fill-color': '#3787d8', 'fill-opacity': 0.12 } });
      map.addLayer({ id: 'search-zone-border', type: 'line', source: 'origin', filter: ['==', ['get', 'kind'], 'search-zone'], paint: { 'line-color': '#3787d8', 'line-width': 2, 'line-dasharray': [2, 2] } });
      map.addLayer({ id: 'origin-marker', type: 'circle', source: 'origin', filter: ['==', ['get', 'kind'], 'origin'], paint: { 'circle-radius': 7, 'circle-color': '#176bc0', 'circle-stroke-width': 3, 'circle-stroke-color': '#ffffff' } });
      map.addSource('routes', { type: 'geojson', data: routeDataRef.current, lineMetrics: true });
      map.addLayer({ id: 'route-lines', type: 'line', source: 'routes', paint: {
        'line-color': ['case', ['==', ['get', 'state'], 'selected'], ['get', 'color'], ['==', ['get', 'state'], 'available'], ['get', 'color'], '#a8afb8'],
        'line-width': ['case', ['==', ['get', 'state'], 'selected'], 5, ['==', ['get', 'state'], 'available'], 3.5, 1.5],
        'line-opacity': ['get', 'opacity'], 'line-cap': 'round', 'line-join': 'round'
      } });
      map.on('click', (event) => {
        if (pickModeRef.current) { void setNewOrigin({ lon: event.lngLat.lng, lat: event.lngLat.lat }); return; }
        const marker = map.queryRenderedFeatures(event.point, { layers: ['origin-marker'] })[0];
        if (marker && originRef.current) { map.getSource('origin')?.setData(circleFeature(originRef.current.lon, originRef.current.lat, settingsRef.current.diameter)); return; }
        const feature = map.queryRenderedFeatures(event.point, { layers: ['route-lines'] })[0];
        if (feature?.properties?.routeId) void selectRoute(feature.properties.routeId, event.originalEvent.shiftKey);
      });
      map.on('moveend', () => { void loadViewportRoutes(); });
      void loadViewportRoutes();
    });
    return () => { disposed = true; map.remove(); mapRef.current = null; };
  }, [loadViewportRoutes, selectRoute, setNewOrigin]);

  useEffect(() => { pickModeRef.current = pickMode; }, [pickMode]);
  useEffect(() => { originRef.current = origin; }, [origin]);

  useEffect(() => {
    settingsRef.current = settings;
    if (mapRef.current?.isStyleLoaded()) {
      mapRef.current.getSource('routes')?.setData(buildRouteData(routeDataRef.current, graphRef.current, candidateEdgesRef.current, settings));
      if (origin) mapRef.current.getSource('origin')?.setData(circleFeature(origin.lon, origin.lat, settings.diameter));
    }
  }, [settings, origin]);

  useEffect(() => {
    if (graphRef.current) void refreshConnections(graphRef.current);
  }, [settings.maxWalk, settings.modes, settings.serviceDate, refreshConnections]);

  useEffect(() => {
    if (!origin) return undefined;
    let cancelled = false;
    setBusy(true);
    api(`/api/stops/nearby?lon=${origin.lon}&lat=${origin.lat}&radius=500`).then((data) => {
      if (cancelled) return;
      const modeSet = new Set(Object.entries(settings.modes).filter(([, enabled]) => enabled).map(([id]) => id));
      const nearestRoutes = [...(data.routes ?? [])].filter((route) => modeSet.has(route.modeId)).sort((a, b) => Number(a.nearestDistanceM) - Number(b.nearestDistanceM));
      if (!nearestRoutes.length) {
        rootCandidatesRef.current = new Map();
        setRootCandidates([]);
        setNotice('В пределах 500 м от точки не найдено остановок с маршрутами в загруженной базе.');
        return;
      }
      let diameter = settings.diameter;
      if (!nearestRoutes.some((route) => Number(route.nearestDistanceM) <= diameter / 2)) {
        diameter = Math.ceil((Number(nearestRoutes[0].nearestDistanceM) * 2) / 5) * 5;
      }
      if (diameter > 1000) {
        rootCandidatesRef.current = new Map();
        setRootCandidates([]);
        setNotice('Не найдено ни одного маршрута в пределах максимального диаметра 1000 м.');
        return;
      }
      if (diameter !== settings.diameter) {
        settingsRef.current = { ...settingsRef.current, diameter };
        setSettings((current) => ({ ...current, diameter }));
      }
      const roots = nearestRoutes.filter((route) => Number(route.nearestDistanceM) <= diameter / 2);
      const rootNodes = roots.map((route) => ({ routeId: route.id, shortName: route.shortName, longName: route.longName, modeId: route.modeId, color: route.color }));
      rootCandidatesRef.current = new Map(rootNodes.map((route) => [route.routeId, route]));
      setRootCandidates(rootNodes);
      setNotice(`Найдено начальных маршрутов: ${roots.length}. Диаметр зоны: ${diameter} м. Выберите маршрут на карте или в списке.`);
    }).catch((error) => { if (!cancelled) setNotice(error.message); })
      .finally(() => { if (!cancelled) setBusy(false); });
    return () => { cancelled = true; };
  }, [origin, settings.diameter, settings.modes]);

  useEffect(() => {
    if (mapRef.current) void loadViewportRoutes();
  }, [settings.modes, loadViewportRoutes]);

  useEffect(() => {
    if (!mapRef.current || !origin) return;
    const map = mapRef.current;
    if (map.isStyleLoaded()) map.getSource('origin')?.setData(circleFeature(origin.lon, origin.lat, settings.diameter));
  }, [origin, settings.diameter]);

  useEffect(() => {
    const routeMap = new Map();
    for (const node of graph?.nodes ?? []) routeMap.set(node.routeId, node);
    selectedRoutesRef.current = routeMap;
  }, [graph]);

  const handleSearch = async (event) => {
    event.preventDefault();
    if (address.trim().length < 3) return;
    setBusy(true);
    try {
      const result = await api(`/api/geocode?q=${encodeURIComponent(address.trim())}`);
      setSearchResults(result.items ?? []);
      if (!result.items?.length) setNotice('Адрес не найден. Можно выбрать точку непосредственно на карте.');
    } catch (error) { setNotice(error.message); }
    finally { setBusy(false); }
  };

  const chooseSearchResult = (item) => {
    const point = { lon: item.lon, lat: item.lat };
    setSearchResults([]);
    mapRef.current?.flyTo({ center: [point.lon, point.lat], zoom: 15 });
    void setNewOrigin(point, item.displayName);
  };

  const changeSettings = (patch) => setSettings((current) => ({ ...current, ...patch }));
  const changeMode = (modeId, enabled) => setSettings((current) => ({ ...current, modes: { ...current.modes, [modeId]: enabled } }));

  const exportProject = () => {
    const project = { format: 'transport-tree-project', schemaVersion: 1, exportedAt: new Date().toISOString(), origin,
      settings, graph: graphRef.current };
    saveFile('transport-tree-project.ttr', JSON.stringify(project, null, 2));
  };

  const importProject = async (event) => {
    const file = event.target.files?.[0];
    if (!file) return;
    try {
      const project = JSON.parse(await file.text());
      if (project.format !== 'transport-tree-project' || project.schemaVersion !== 1) throw new Error('Неизвестный формат или версия файла .ttr.');
      if (project.graph?.nodes?.length) {
        const validation = validateGraph(project.graph);
        if (!validation.valid) throw new Error(validation.error);
      }
      if (project.origin && (!Number.isFinite(project.origin.lon) || !Number.isFinite(project.origin.lat) || project.origin.lon < -180 || project.origin.lon > 180 || project.origin.lat < -90 || project.origin.lat > 90)) throw new Error('В файле указаны некорректные координаты точки.');
      if (project.settings) {
        const importedSettings = { ...INITIAL_SETTINGS, ...project.settings };
        if (!Number.isInteger(importedSettings.diameter) || importedSettings.diameter < 0 || importedSettings.diameter > 1000 || importedSettings.diameter % 5 !== 0) throw new Error('Некорректный диаметр зоны поиска в проекте.');
        if (!Number.isFinite(importedSettings.maxWalk) || importedSettings.maxWalk < 0 || importedSettings.maxWalk > 1000 || !Number.isFinite(importedSettings.opacity) || importedSettings.opacity < 10 || importedSettings.opacity > 80) throw new Error('Некорректные настройки пересадок или прозрачности.');
        if (!isValidServiceDate(importedSettings.serviceDate)) throw new Error('Некорректная дата поездки в файле проекта.');
        setSettings(importedSettings); settingsRef.current = importedSettings;
      }
      originRef.current = project.origin ?? null;
      setOrigin(project.origin ?? null);
      commitGraph(project.graph ?? null);
      rootCandidatesRef.current = new Map();
      setRootCandidates([]);
      await refreshConnections(project.graph ?? null);
      if (project.origin) mapRef.current?.flyTo({ center: [project.origin.lon, project.origin.lat], zoom: 15 });
      setNotice('Проект успешно импортирован.');
    } catch (error) { setNotice(`Не удалось импортировать проект: ${error.message}`); }
    event.target.value = '';
  };

  const clearProject = () => {
    connectionRefreshIdRef.current += 1;
    commitGraph(null);
    rootCandidatesRef.current = new Map();
    setRootCandidates([]);
    candidateEdgesRef.current = {};
    setCandidateEdges({});
    originRef.current = null;
    setOrigin(null);
    setNotice('Выбранные маршруты и точка поиска очищены.');
    mapRef.current?.getSource('origin')?.setData({ type: 'FeatureCollection', features: [] });
    mapRef.current?.getSource('routes')?.setData(buildRouteData(routeDataRef.current, null, {}, settingsRef.current));
  };

  const treeNodes = graph?.nodes ?? [];
  const statusText = useMemo(() => dataStatus?.sources?.length
    ? `Источников данных: ${dataStatus.sources.length}. Последний импорт: ${new Date(dataStatus.sources[0].imported_at).toLocaleString('ru-RU')}`
    : 'В базе пока нет импортированной транспортной сети.', [dataStatus]);

  return <div className="app-shell" style={{ '--left-width': `${settings.leftWidth}px`, '--right-width': `${settings.rightWidth}px` }}>
    <header className="topbar">
      <div className="brand"><div className="brand-mark">T</div><div><strong>Transport Tree</strong><span>Транспортная доступность Москвы</span></div></div>
      <form className="address-search" onSubmit={handleSearch}>
        <input value={address} onChange={(event) => setAddress(event.target.value)} placeholder="Введите адрес или объект в Москве" aria-label="Поиск адреса" />
        <button type="submit" disabled={busy}>Найти</button>
      </form>
      <div className="toolbar">
        <button className={pickMode ? 'tool-button active' : 'tool-button'} onClick={() => setPickMode((value) => !value)} title="Выбрать точку на карте">⌖ <span>Точка</span></button>
        <button className="tool-button" onClick={exportProject} title="Экспорт .ttr">⇩ <span>Экспорт</span></button>
        <label className="tool-button file-button" title="Импорт .ttr">⇧ <span>Импорт</span><input type="file" accept=".ttr,.json,application/json" onChange={importProject} /></label>
        <button className="tool-button danger" onClick={clearProject} title="Очистить проект">⌫ <span>Очистить</span></button>
      </div>
    </header>

    {searchResults.length > 0 && <div className="search-results">{searchResults.map((item, index) => <button key={`${item.lat}-${item.lon}-${index}`} onClick={() => chooseSearchResult(item)}>{item.displayName}</button>)}</div>}

    <main className="workspace">
      {settings.showLeft && <aside className="settings-panel panel">
        <div className="panel-heading"><div><span className="eyebrow">ПАРАМЕТРЫ</span><h2>Настройки карты</h2></div><button className="icon-button" onClick={() => changeSettings({ showLeft: false })} title="Скрыть панель">‹</button></div>
        <section className="setting-section">
          <h3>Зона поиска</h3>
          <div className="setting-value">Диаметр зоны <strong>{settings.diameter} м</strong></div>
          <input type="range" min="0" max="1000" step="5" value={settings.diameter} onChange={(event) => changeSettings({ diameter: Number(event.target.value) })} />
          <div className="range-labels"><span>0 м</span><span>1000 м</span></div>
          <p className="hint">При отсутствии маршрутов зона автоматически расширяется до ближайшей остановки, но не более 1000 м.</p>
        </section>
        <section className="setting-section">
          <h3>Виды транспорта</h3>
          <div className="check-list">{modes.map((mode) => <label key={mode.id} className="check-row"><input type="checkbox" checked={settings.modes[mode.id] ?? true} onChange={(event) => changeMode(mode.id, event.target.checked)} /><span className="mode-dot" style={{ background: mode.color }}></span><span>{mode.name}</span></label>)}</div>
          <p className="hint">Цвета фиксированы для наземного транспорта. Для метро и МЦД используются цвета, поступившие с данными линии.</p>
        </section>
        <section className="setting-section">
          <h3>Пересадки</h3>
          <label className="service-date"><span>Дата поездки</span><input type="date" value={settings.serviceDate} onChange={(event) => {
            if (isValidServiceDate(event.target.value)) changeSettings({ serviceDate: event.target.value });
          }} /></label>
          <div className="setting-value">Максимальная дистанция пересадки <strong>{settings.maxWalk} м</strong></div>
          <input type="range" min="0" max="1000" step="10" value={settings.maxWalk} onChange={(event) => changeSettings({ maxWalk: Number(event.target.value) })} />
          <div className="range-labels"><span>0 м</span><span>1000 м</span></div>
          <p className="hint">Дистанция используется для отбора кандидатов и не является длиной или временем пешеходного маршрута.</p>
          <div className="setting-value mt"><span>Прозрачность доступных маршрутов</span><strong>{settings.opacity}%</strong></div>
          <input type="range" min="10" max="80" step="5" value={settings.opacity} onChange={(event) => changeSettings({ opacity: Number(event.target.value) })} />
        </section>
        <section className="setting-section">
          <h3>Панели</h3>
          <label className="compact-check"><input type="checkbox" checked={settings.showRight} onChange={(event) => changeSettings({ showRight: event.target.checked })} />Показывать дерево</label>
          <div className="setting-value mt"><span>Ширина левой панели</span><strong>{settings.leftWidth}px</strong></div>
          <input type="range" min="250" max="420" step="10" value={settings.leftWidth} onChange={(event) => changeSettings({ leftWidth: Number(event.target.value) })} />
          <div className="setting-value mt"><span>Ширина правой панели</span><strong>{settings.rightWidth}px</strong></div>
          <input type="range" min="260" max="460" step="10" value={settings.rightWidth} onChange={(event) => changeSettings({ rightWidth: Number(event.target.value) })} />
        </section>
        <div className="panel-footer"><span className="data-indicator"></span><span>{dataStatus?.configured ? statusText : 'Нет подключения к базе транспортных данных.'}</span></div>
      </aside>}

      <section className="map-area">
        {!settings.showLeft && <button className="floating-panel-toggle left-toggle" onClick={() => changeSettings({ showLeft: true })}>Настройки ›</button>}
        <div className="map-hint">{pickMode ? 'Нажмите на карту, чтобы выбрать точку назначения' : 'Выберите точку назначения или найдите адрес'}</div>
        <div ref={mapContainer} className="map-container" />
        {!graph?.nodes.length && rootCandidates.length > 0 && <div className="root-choices"><div><strong>Начальные маршруты</strong><span>Выберите, с какого маршрута начать</span></div>{rootCandidates.map((route) => <button key={route.routeId} onClick={() => void selectRoute(route.routeId)} style={{ '--route-color': route.color || '#64748b' }}><i></i>{route.shortName}</button>)}</div>}
        <div className="map-status">{status}</div>
        {notice && <div className="notice" role="status"><span>{notice}</span><button onClick={() => setNotice('')} aria-label="Закрыть">×</button></div>}
      </section>

      {settings.showRight && <aside className="tree-panel panel">
        <div className="panel-heading"><div><span className="eyebrow">СХЕМА МАРШРУТОВ</span><h2>Дерево маршрутов</h2></div><button className="icon-button" onClick={() => changeSettings({ showRight: false })} title="Скрыть панель">›</button></div>
        <div className="tree-summary"><span>Выбрано маршрутов</span><strong>{treeNodes.length}</strong></div>
        {treeNodes.length ? <div className="tree-list">
          {treeNodes.map((node, index) => {
            const parents = graph.edges.filter((edge) => edge.targetRouteId === node.routeId);
            const mode = modes.find((item) => item.id === node.modeId);
            return <div className="tree-node-wrap" key={node.routeId}>
              {index > 0 && <div className="tree-connector" />}
              <div className="tree-node" style={{ '--route-color': node.color || mode?.color || '#64748b' }}>
                <div className="tree-node-icon">{node.modeId === 'metro' ? 'М' : node.modeId === 'mcd' ? 'D' : node.modeId === 'mcc' ? 'К' : node.shortName?.slice(0, 1) || '•'}</div>
                <div className="tree-node-content">
                  <strong>{node.shortName ?? node.routeId}</strong>
                  <span>{node.longName || mode?.name || node.modeId}</span>
                  {parents.length > 1 && <small>Связей с родителями: {parents.length}</small>}
                  {parents.map((edge) => edge.timing && <small key={`${edge.sourceRouteId}:${edge.transferId}`} className={`transfer-timing ${edge.timing.status}`}>{timingSummary(edge.timing)}</small>)}
                </div>
                <button className="remove-node" onClick={() => void selectRoute(node.routeId)} title="Убрать маршрут">×</button>
              </div>
            </div>;
          })}
        </div> : <div className="empty-tree"><div className="empty-icon">⌘</div><strong>Дерево пока пустое</strong><p>Выберите начальный маршрут в зоне поиска. Затем карта покажет маршруты, доступные через пересадки.</p></div>}
        <div className="tree-help"><span className="legend-line selected"></span>Выбранный маршрут<span className="legend-line available"></span>Кандидат по расписанию<span className="legend-line normal"></span>Остальные маршруты</div>
        <div className="panel-footer">Shift + нажатие по выбранному маршруту — добавить альтернативную родительскую связь.</div>
      </aside>}
      {!settings.showRight && <button className="floating-panel-toggle right-toggle" onClick={() => changeSettings({ showRight: true })}>‹ Дерево</button>}
    </main>
  </div>;
}
