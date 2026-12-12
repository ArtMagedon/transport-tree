import http from 'node:http';
import { URL } from 'node:url';
import { createDatabase } from './database.js';
import { importDataset } from './importer.js';

const DEFAULT_MODES = [
  { id: 'bus', name: 'Автобус / электробус', color: '#1d9a64' },
  { id: 'tram', name: 'Трамвай', color: '#df3c42' },
  { id: 'trolleybus', name: 'Троллейбус', color: '#2875cf' },
  { id: 'minibus', name: 'Маршрутное такси', color: '#8353c7' },
  { id: 'metro', name: 'Метро', color: '#d21f3c' },
  { id: 'mcc', name: 'МЦК', color: '#df1f78' },
  { id: 'mcd', name: 'МЦД', color: '#168b64' }
];
const geocodeCache = new Map();
let lastGeocodeAt = 0;
let geocodeQueue = Promise.resolve();

function send(response, status, body) {
  response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  response.end(JSON.stringify(body));
}

function parseCoordinate(value, min, max) {
  const number = Number(value);
  return Number.isFinite(number) && number >= min && number <= max ? number : null;
}

function getBBox(value) {
  if (!value) return null;
  const numbers = value.split(',').map(Number);
  if (numbers.length !== 4 || numbers.some((n) => !Number.isFinite(n))) return null;
  const [west, south, east, north] = numbers;
  if (west < -180 || east > 180 || south < -90 || north > 90 || west >= east || south >= north) return null;
  return numbers;
}

function createGeocoder(contact) {
  return (query) => {
    const task = geocodeQueue.then(async () => {
      if (!contact) {
        const error = new Error('Поиск адресов отключён: задайте GEOCODER_CONTACT в конфигурации сервера.');
        error.statusCode = 503;
        throw error;
      }
      const cacheKey = query.trim().toLowerCase();
      if (geocodeCache.has(cacheKey)) return geocodeCache.get(cacheKey);
      const wait = 1100 - (Date.now() - lastGeocodeAt);
      if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait));
      lastGeocodeAt = Date.now();
      const url = new URL('https://nominatim.openstreetmap.org/search');
      url.search = new URLSearchParams({ q: query, format: 'jsonv2', limit: '5', countrycodes: 'ru' }).toString();
      const response = await fetch(url, { headers: { 'User-Agent': `TransportTree/0.1 (${contact})`, 'Accept-Language': 'ru' }, signal: AbortSignal.timeout(10_000) });
      if (!response.ok) {
        const error = new Error(`Сервис геокодирования вернул HTTP ${response.status}.`);
        error.statusCode = 502;
        throw error;
      }
      const results = await response.json();
      const normalized = results.map((item) => ({
        displayName: item.display_name,
        lon: Number(item.lon),
        lat: Number(item.lat),
        type: item.type,
        source: 'OpenStreetMap Nominatim'
      })).filter((item) => Number.isFinite(item.lon) && Number.isFinite(item.lat));
      geocodeCache.set(cacheKey, normalized);
      if (geocodeCache.size > 200) geocodeCache.delete(geocodeCache.keys().next().value);
      return normalized;
    });
    geocodeQueue = task.catch(() => undefined);
    return task;
  };
}

export function createHandler({ database = null, adminToken = '', webOrigin = '*', geocode = async () => [] } = {}) {
  return async (request, response) => {
    const origin = request.headers.origin;
    response.setHeader('Access-Control-Allow-Origin', webOrigin === '*' ? '*' : (origin === webOrigin ? webOrigin : 'null'));
    response.setHeader('Vary', 'Origin');
    response.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
    response.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    if (request.method === 'OPTIONS') { response.writeHead(204); response.end(); return; }

    const url = new URL(request.url, 'http://localhost');
    try {
      if (request.method === 'GET' && url.pathname === '/api/health') {
        let databaseStatus = 'not-configured';
        if (database) {
          try { await database.query('SELECT 1'); databaseStatus = 'ok'; }
          catch { databaseStatus = 'unavailable'; }
        }
        return send(response, databaseStatus === 'unavailable' ? 503 : 200, { status: databaseStatus === 'ok' ? 'ok' : databaseStatus, database: databaseStatus, service: 'transport-tree-api' });
      }
      if (request.method === 'GET' && url.pathname === '/api/transport-modes') {
        if (!database) return send(response, 200, { items: DEFAULT_MODES });
        const result = await database.query('SELECT id,name,color FROM transport_modes WHERE enabled=true ORDER BY id');
        return send(response, 200, { items: result.rows });
      }
      if (request.method === 'GET' && url.pathname === '/api/data/status') {
        if (!database) return send(response, 200, { configured: false, sources: [], message: 'База данных не подключена.' });
        const result = await database.query(`SELECT id,name,source_url AS url,license,dataset_updated_at,imported_at,status,record_count
          FROM data_sources ORDER BY imported_at DESC`);
        return send(response, 200, { configured: true, sources: result.rows });
      }
      if (request.method === 'GET' && url.pathname === '/api/geocode') {
        const query = (url.searchParams.get('q') ?? '').trim();
        if (query.length < 3 || query.length > 200) return send(response, 400, { error: 'Введите адрес длиной от 3 до 200 символов.' });
        return send(response, 200, { items: await geocode(query) });
      }
      if (request.method === 'GET' && url.pathname === '/api/stops/nearby') {
        if (!database) return send(response, 503, { error: 'База транспортных данных не подключена.' });
        const lon = parseCoordinate(url.searchParams.get('lon'), -180, 180);
        const lat = parseCoordinate(url.searchParams.get('lat'), -90, 90);
        const radius = Number(url.searchParams.get('radius') ?? 150);
        if (lon === null || lat === null || !Number.isFinite(radius) || radius < 0 || radius > 500) return send(response, 400, { error: 'Ожидаются корректные lon/lat и radius в диапазоне 0–500 м.' });
        const result = await database.query(`WITH p AS (SELECT ST_SetSRID(ST_MakePoint($1,$2),4326)::geography AS point)
          SELECT s.id,s.name,ST_Y(s.geom) AS lat,ST_X(s.geom) AS lon,round(ST_Distance(s.geom::geography,p.point)::numeric,1) AS distance_m
          FROM stops s,p WHERE ST_DWithin(s.geom::geography,p.point,$3) ORDER BY ST_Distance(s.geom::geography,p.point)`, [lon, lat, radius]);
        const routeResult = await database.query(`WITH p AS (SELECT ST_SetSRID(ST_MakePoint($1,$2),4326)::geography AS point)
          SELECT r.id,r.short_name AS "shortName",r.long_name AS "longName",r.mode_id AS "modeId",
          COALESCE(r.official_color,m.color) AS color,
          round(MIN(ST_Distance(s.geom::geography,p.point))::numeric,1) AS "nearestDistanceM"
          FROM stops s JOIN route_stops rs ON rs.stop_id=s.id
          JOIN route_patterns rp ON rp.id=rs.pattern_id JOIN routes r ON r.id=rp.route_id
          JOIN transport_modes m ON m.id=r.mode_id CROSS JOIN p
          WHERE ST_DWithin(s.geom::geography,p.point,$3)
          GROUP BY r.id,r.short_name,r.long_name,r.mode_id,r.official_color,m.color
          ORDER BY MIN(ST_Distance(s.geom::geography,p.point)),r.short_name`, [lon, lat, radius]);
        return send(response, 200, { radius, stops: result.rows, routes: routeResult.rows });
      }
      if (request.method === 'GET' && url.pathname === '/api/map/routes') {
        if (!database) return send(response, 503, { error: 'База транспортных данных не подключена.' });
        const bbox = getBBox(url.searchParams.get('bbox'));
        if (!bbox) return send(response, 400, { error: 'bbox должен иметь формат west,south,east,north.' });
        const modes = (url.searchParams.get('modes') ?? '').split(',').filter(Boolean);
        const result = await database.query(`SELECT r.id AS "routeId",r.short_name AS "shortName",r.mode_id AS "modeId",
          COALESCE(r.official_color,m.color) AS color,rp.id AS "patternId",ST_AsGeoJSON(rp.geom)::json AS geometry,
          rp.service_calendar AS "serviceCalendar",rp.service_start AS "serviceStart",rp.service_end AS "serviceEnd"
          FROM route_patterns rp JOIN routes r ON r.id=rp.route_id JOIN transport_modes m ON m.id=r.mode_id
          WHERE rp.geom && ST_MakeEnvelope($1,$2,$3,$4,4326) AND ST_Intersects(rp.geom,ST_MakeEnvelope($1,$2,$3,$4,4326))
          AND (cardinality($5::text[])=0 OR r.mode_id=ANY($5::text[])) LIMIT 5000`, [...bbox, modes]);
        const features = result.rows.filter((row) => row.geometry).map((row) => ({ type: 'Feature', id: row.patternId, geometry: row.geometry,
          properties: { routeId: row.routeId, shortName: row.shortName, modeId: row.modeId, color: row.color,
            serviceCalendar: row.serviceCalendar, serviceStart: row.serviceStart, serviceEnd: row.serviceEnd } }));
        return send(response, 200, { type: 'FeatureCollection', features });
      }
      const connectionMatch = url.pathname.match(/^\/api\/routes\/([^/]+)\/connections$/);
      if (request.method === 'GET' && connectionMatch) {
        if (!database) return send(response, 503, { error: 'База транспортных данных не подключена.' });
        const routeId = decodeURIComponent(connectionMatch[1]);
        const maxDistance = Number(url.searchParams.get('maxDistance') ?? 300);
        if (!Number.isFinite(maxDistance) || maxDistance < 0 || maxDistance > 1000) return send(response, 400, { error: 'maxDistance должен быть в диапазоне 0–1000 м.' });
        const result = await database.query(`WITH source_stops AS (
          SELECT DISTINCT rs.stop_id FROM route_patterns rp JOIN route_stops rs ON rs.pattern_id=rp.id WHERE rp.route_id=$1
        ), links AS (
          SELECT source.stop_id AS from_stop_id,target.stop_id AS to_stop_id,0::numeric AS distance_m,'same_stop'::text AS transfer_type
          FROM source_stops source JOIN route_stops target ON target.stop_id=source.stop_id
          UNION
          SELECT t.from_stop_id,t.to_stop_id,t.distance_m,t.transfer_type FROM transfers t
          WHERE t.distance_m <= $2 AND t.from_stop_id IN (SELECT stop_id FROM source_stops)
          UNION
          SELECT t.to_stop_id AS from_stop_id,t.from_stop_id AS to_stop_id,t.distance_m,t.transfer_type FROM transfers t
          WHERE t.distance_m <= $2 AND t.to_stop_id IN (SELECT stop_id FROM source_stops)
        )
        SELECT DISTINCT r.id AS "routeId",r.short_name AS "shortName",r.long_name AS "longName",r.mode_id AS "modeId",
          COALESCE(r.official_color,m.color) AS color,source_pattern.id AS "sourcePatternId",target_pattern.id AS "targetPatternId",
          links.from_stop_id AS "fromStopId",links.to_stop_id AS "toStopId",links.distance_m AS "distanceM",links.transfer_type AS "transferType",
          source_pattern.service_calendar AS "sourceCalendar",target_pattern.service_calendar AS "targetCalendar",
          source_pattern.service_start AS "sourceStart",source_pattern.service_end AS "sourceEnd",
          target_pattern.service_start AS "targetStart",target_pattern.service_end AS "targetEnd"
        FROM links JOIN route_stops source_rs ON source_rs.stop_id=links.from_stop_id
        JOIN route_patterns source_pattern ON source_pattern.id=source_rs.pattern_id AND source_pattern.route_id=$1
        JOIN route_stops target_rs ON target_rs.stop_id=links.to_stop_id
        JOIN route_patterns target_pattern ON target_pattern.id=target_rs.pattern_id
        JOIN routes r ON r.id=target_pattern.route_id JOIN transport_modes m ON m.id=r.mode_id
        WHERE r.id<>$1 ORDER BY r.short_name LIMIT 1000`, [routeId, maxDistance]);
        const connections = result.rows.filter((row) => {
          if (!schedulesOverlap(row.sourceCalendar, row.sourceStart, row.sourceEnd, row.targetCalendar, row.targetStart, row.targetEnd)) return false;
          return true;
        }).map((row) => ({ route: { routeId: row.routeId, shortName: row.shortName, longName: row.longName, modeId: row.modeId, color: row.color },
          edge: { sourceRouteId: routeId, targetRouteId: row.routeId,
            transferId: `${row.fromStopId}:${row.toStopId}:${row.transferType}`, fromStopId: row.fromStopId, toStopId: row.toStopId,
            distanceM: Number(row.distanceM), transferType: row.transferType } }));
        return send(response, 200, { routeId, connections });
      }
      if (request.method === 'POST' && url.pathname === '/api/admin/import') {
        if (!adminToken || request.headers.authorization !== `Bearer ${adminToken}`) return send(response, 401, { error: 'Недостаточно прав для импорта.' });
        if (!database) return send(response, 503, { error: 'База данных не подключена.' });
        const body = await readJson(request, 30 * 1024 * 1024);
        return send(response, 200, await importDataset(database, body));
      }
      return send(response, 404, { error: 'Маршрут API не найден.' });
    } catch (error) {
      const status = Number.isInteger(error.statusCode) ? error.statusCode : 500;
      if (status >= 500) console.error('[api]', error);
      return send(response, status, { error: error.message || 'Внутренняя ошибка сервера.', details: error.details });
    }
  };
}

export function schedulesOverlap(calendarA, startA, endA, calendarB, startB, endB) {
  const dayIndexes = { mon: 0, tue: 1, wed: 2, thu: 3, fri: 4, sat: 5, sun: 6 };
  const days = (calendar) => {
    if (!Array.isArray(calendar?.days) || calendar.days.length === 0) return [0, 1, 2, 3, 4, 5, 6];
    return calendar.days.map((day) => dayIndexes[String(day).toLowerCase()]).filter((day) => Number.isInteger(day));
  };
  const parse = (value, fallback) => {
    if (!value || !/^\d{1,2}:\d{2}(:\d{2})?$/.test(value)) return fallback;
    const [hour, minute] = value.split(':').map(Number);
    if (minute > 59) return fallback;
    return hour * 60 + minute;
  };
  const makeWindows = (calendar, start, end) => {
    const begin = parse(start, 0);
    let finish = parse(end, 24 * 60);
    if (finish < begin) finish += 24 * 60;
    const week = 7 * 24 * 60;
    return days(calendar).flatMap((day) => {
      const a = day * 24 * 60 + begin;
      const b = day * 24 * 60 + finish;
      return [[a - week, b - week], [a, b], [a + week, b + week]];
    });
  };
  const windowsA = makeWindows(calendarA, startA, endA);
  const windowsB = makeWindows(calendarB, startB, endB);
  return windowsA.some(([aStart, aEnd]) => windowsB.some(([bStart, bEnd]) => Math.max(aStart, bStart) < Math.min(aEnd, bEnd)));
}

async function readJson(request, maxBytes) {
  const chunks = [];
  let length = 0;
  for await (const chunk of request) {
    length += chunk.length;
    if (length > maxBytes) {
      const error = new Error(`Тело запроса превышает ${maxBytes} байт.`);
      error.statusCode = 413;
      throw error;
    }
    chunks.push(chunk);
  }
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8')); }
  catch {
    const error = new Error('Тело запроса должно содержать корректный JSON.');
    error.statusCode = 400;
    throw error;
  }
}

if (process.env.NODE_ENV !== 'test') {
  const port = Number(process.env.PORT ?? 3001);
  const database = await createDatabase(process.env.DATABASE_URL);
  const handler = createHandler({ database, adminToken: process.env.ADMIN_TOKEN ?? '', webOrigin: process.env.WEB_ORIGIN ?? '*', geocode: createGeocoder(process.env.GEOCODER_CONTACT ?? '') });
  const server = http.createServer(handler);
  server.listen(port, '0.0.0.0', () => console.log(`Transport Tree API listening on ${port}`));

  for (const signal of ['SIGINT', 'SIGTERM']) {
    process.on(signal, async () => {
      server.close();
      await database?.close();
      process.exit(0);
    });
  }
}
