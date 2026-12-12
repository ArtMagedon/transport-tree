import http from 'node:http';
import { URL } from 'node:url';
import { createDatabase } from './database.js';
import { importDataset } from './importer.js';
import { findScheduledTransfers } from '../../../packages/graph-engine/src/index.js';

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

export function createHandler({ database = null, adminToken = '', webOrigin = '*', geocode = async () => [], allowTestDatasets = false } = {}) {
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
      const patternTripsMatch = url.pathname.match(/^\/api\/patterns\/([^/]+)\/trips$/);
      if (request.method === 'GET' && patternTripsMatch) {
        if (!database) return send(response, 503, { error: 'База транспортных данных не подключена.' });
        const serviceDate = url.searchParams.get('date') ?? '';
        if (!/^\d{4}-\d{2}-\d{2}$/.test(serviceDate)) {
          return send(response, 400, { error: 'Параметр date обязателен и должен иметь формат YYYY-MM-DD.' });
        }
        const parsedDate = new Date(serviceDate + 'T00:00:00Z');
        if (Number.isNaN(parsedDate.getTime()) || parsedDate.toISOString().slice(0, 10) !== serviceDate) {
          return send(response, 400, { error: 'Параметр date содержит некорректную календарную дату.' });
        }
        const weekdays = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];
        const weekday = weekdays[parsedDate.getUTCDay()];
        const patternId = decodeURIComponent(patternTripsMatch[1]);
        const result = await database.query(`SELECT t.id AS "tripId",t.service_id AS "serviceId",
          t.start_time AS "startTime",t.end_time AS "endTime",t.metadata,
          COALESCE(jsonb_agg(jsonb_build_object(
            'stopId',st.stop_id,'sequence',st.stop_sequence,'arrivalTime',st.arrival_time,
            'departureTime',st.departure_time,'pickupType',st.pickup_type,
            'dropOffType',st.drop_off_type,'timepoint',st.timepoint
          ) ORDER BY st.stop_sequence) FILTER (WHERE st.trip_id IS NOT NULL),'[]'::jsonb) AS "stopTimes"
          FROM service_trips t
          JOIN route_patterns p ON p.id=t.pattern_id
          LEFT JOIN trip_stop_times st ON st.trip_id=t.id
          WHERE t.pattern_id=$1 AND (
            COALESCE(p.service_calendar->'addedDates','[]'::jsonb) ? $2
            OR (
              NOT (COALESCE(p.service_calendar->'removedDates','[]'::jsonb) ? $2)
              AND (p.service_calendar->>'startDate' IS NULL OR p.service_calendar->>'startDate' <= $2)
              AND (p.service_calendar->>'endDate' IS NULL OR p.service_calendar->>'endDate' >= $2)
              AND (
                p.service_calendar->'days' IS NULL
                OR p.service_calendar->'days' @> to_jsonb(ARRAY[$3::text])
              )
            )
          )
          GROUP BY t.id
          ORDER BY t.start_time NULLS LAST,t.id`, [patternId, serviceDate, weekday]);
        return send(response, 200, { patternId, serviceDate, items: result.rows });
      }

      const patternConnectionsMatch = url.pathname.match(/^\/api\/patterns\/([^/]+)\/scheduled-connections$/);
      if (request.method === 'GET' && patternConnectionsMatch) {
        if (!database) return send(response, 503, { error: 'База транспортных данных не подключена.' });
        const fromPatternId = decodeURIComponent(patternConnectionsMatch[1]);
        const toPatternId = url.searchParams.get('toPatternId') ?? '';
        if (!toPatternId) return send(response, 400, { error: 'Параметр toPatternId обязателен.' });
        const serviceDate = url.searchParams.get('date') ?? '';
        if (!/^\\d{4}-\\d{2}-\\d{2}$/.test(serviceDate)) {
          return send(response, 400, { error: 'Параметр date обязателен и должен иметь формат YYYY-MM-DD.' });
        }
        const parsedDate = new Date(serviceDate + 'T00:00:00Z');
        if (Number.isNaN(parsedDate.getTime()) || parsedDate.toISOString().slice(0, 10) !== serviceDate) {
          return send(response, 400, { error: 'Параметр date содержит некорректную календарную дату.' });
        }
        const maxWaitSeconds = Number(url.searchParams.get('maxWaitSeconds') ?? 3600);
        const minimumConnectionSeconds = Number(url.searchParams.get('minimumConnectionSeconds') ?? 0);
        const sameStopBufferParam = url.searchParams.get('sameStopBufferSeconds');
        const sameStopBufferSeconds = sameStopBufferParam === null ? null : Number(sameStopBufferParam);
        const maxResults = Number(url.searchParams.get('maxResults') ?? 500);
        const allowApproximateTimes = url.searchParams.get('allowApproximateTimes') === 'true';
        const isUnsignedInteger = (value) => Number.isSafeInteger(value) && value >= 0;
        if (!isUnsignedInteger(maxWaitSeconds) || maxWaitSeconds > 86400 ||
            !isUnsignedInteger(minimumConnectionSeconds) || minimumConnectionSeconds > 3600 ||
            (sameStopBufferSeconds !== null && (!isUnsignedInteger(sameStopBufferSeconds) || sameStopBufferSeconds > 3600)) ||
            !isUnsignedInteger(maxResults) || maxResults < 1 || maxResults > 5000) {
          return send(response, 400, { error: 'Параметры ожидания, времени пересадки или количества результатов выходят за допустимые пределы.' });
        }

        const weekdays = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];
        const weekday = weekdays[parsedDate.getUTCDay()];
        const loadPatternTrips = async (patternId) => {
          const result = await database.query(`SELECT t.id AS "tripId",t.route_id AS "routeId",t.service_id AS "serviceId",
            t.start_time AS "startTime",t.end_time AS "endTime",t.metadata,
            COALESCE(jsonb_agg(jsonb_build_object(
              'stopId',st.stop_id,'sequence',st.stop_sequence,'arrivalTime',st.arrival_time,
              'departureTime',st.departure_time,'pickupType',st.pickup_type,
              'dropOffType',st.drop_off_type,'timepoint',st.timepoint
            ) ORDER BY st.stop_sequence) FILTER (WHERE st.trip_id IS NOT NULL),'[]'::jsonb) AS "stopTimes"
            FROM service_trips t
            JOIN route_patterns p ON p.id=t.pattern_id
            LEFT JOIN trip_stop_times st ON st.trip_id=t.id
            WHERE t.pattern_id=$1 AND (
              COALESCE(p.service_calendar->'addedDates','[]'::jsonb) ? $2
              OR (
                NOT (COALESCE(p.service_calendar->'removedDates','[]'::jsonb) ? $2)
                AND (p.service_calendar->>'startDate' IS NULL OR p.service_calendar->>'startDate' <= $2)
                AND (p.service_calendar->>'endDate' IS NULL OR p.service_calendar->>'endDate' >= $2)
                AND (
                  p.service_calendar->'days' IS NULL
                  OR p.service_calendar->'days' @> to_jsonb(ARRAY[$3::text])
                )
              )
            )
            GROUP BY t.id
            ORDER BY t.start_time NULLS LAST,t.id`, [patternId, serviceDate, weekday]);
          return result.rows;
        };
        const [fromTrips, toTrips] = await Promise.all([
          loadPatternTrips(fromPatternId),
          loadPatternTrips(toPatternId)
        ]);
        const fromStopIds = [...new Set(fromTrips.flatMap((trip) => (trip.stopTimes ?? []).map((item) => item.stopId)).filter(Boolean))];
        const toStopIds = [...new Set(toTrips.flatMap((trip) => (trip.stopTimes ?? []).map((item) => item.stopId)).filter(Boolean))];
        let transferRows = [];
        if (fromStopIds.length && toStopIds.length) {
          const transferResult = await database.query(`SELECT id,from_stop_id AS "fromStopId",to_stop_id AS "toStopId",
            duration_s AS "durationSeconds",transfer_type AS type,distance_m AS "distanceM"
            FROM transfers
            WHERE from_stop_id=ANY($1::text[]) AND to_stop_id=ANY($2::text[])`, [fromStopIds, toStopIds]);
          transferRows = transferResult.rows;
        }
        const result = findScheduledTransfers({
          fromTrips,
          toTrips,
          transfers: transferRows,
          maxWaitSeconds,
          minimumConnectionSeconds,
          sameStopBufferSeconds,
          allowApproximateTimes,
          maxResults
        });
        return send(response, 200, {
          fromPatternId,
          toPatternId,
          serviceDate,
          items: result.connections,
          truncated: result.truncated,
          assumptions: {
            allowApproximateTimes,
            sameStopBufferSeconds,
            minimumConnectionSeconds,
            distanceIsNotConvertedToWalkingTime: true
          }
        });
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
            sourcePatternId: row.sourcePatternId, targetPatternId: row.targetPatternId,
            distanceM: Number(row.distanceM), transferType: row.transferType } }));
        return send(response, 200, { routeId, connections });
      }
      if (request.method === 'POST' && url.pathname === '/api/admin/import') {
        if (!adminToken || request.headers.authorization !== `Bearer ${adminToken}`) return send(response, 401, { error: 'Недостаточно прав для импорта.' });
        if (!database) return send(response, 503, { error: 'База данных не подключена.' });
        const body = await readJson(request, 30 * 1024 * 1024);
        return send(response, 200, await importDataset(database, body, { allowTestDatasets }));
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
  const allDays = [0, 1, 2, 3, 4, 5, 6];
  const parseTime = (value, fallback) => {
    if (!value || !/^\d{1,}:[0-5]\d(?::[0-5]\d)?$/.test(value)) return fallback;
    const [hour, minute, second = 0] = value.split(":").map(Number);
    return hour * 3600 + minute * 60 + second;
  };
  const daysFor = (calendar) => {
    if (!Array.isArray(calendar?.days)) return allDays;
    return calendar.days.map((day) => dayIndexes[String(day).toLowerCase()]).filter(Number.isInteger);
  };
  const parseDate = (value) => {
    if (typeof value !== "string") return null;
    const normalized = /^\d{8}$/.test(value)
      ? value.slice(0, 4) + "-" + value.slice(4, 6) + "-" + value.slice(6, 8)
      : value;
    if (!/^\d{4}-\d{2}-\d{2}$/.test(normalized)) return null;
    const date = new Date(normalized + "T00:00:00Z");
    return Number.isNaN(date.getTime()) || date.toISOString().slice(0, 10) !== normalized ? null : date;
  };
  const isoDate = (date) => date.toISOString().slice(0, 10);
  const addDays = (date, amount) => new Date(date.getTime() + amount * 86400000);
  const activeOn = (calendar, date) => {
    if (!calendar || typeof calendar !== "object") return true;
    const key = isoDate(date);
    const added = new Set((calendar.addedDates ?? []).map((value) => {
      const parsed = parseDate(value);
      return parsed ? isoDate(parsed) : null;
    }).filter(Boolean));
    const removed = new Set((calendar.removedDates ?? []).map((value) => {
      const parsed = parseDate(value);
      return parsed ? isoDate(parsed) : null;
    }).filter(Boolean));
    if (added.has(key)) return true;
    if (removed.has(key)) return false;
    const start = parseDate(calendar.startDate);
    const end = parseDate(calendar.endDate);
    if (start && date < start) return false;
    if (end && date > end) return false;
    return daysFor(calendar).includes((date.getUTCDay() + 6) % 7);
  };
  const dateMetadata = (calendar) => Boolean(
    parseDate(calendar?.startDate) || parseDate(calendar?.endDate) ||
    (Array.isArray(calendar?.addedDates) && calendar.addedDates.length) ||
    (Array.isArray(calendar?.removedDates) && calendar.removedDates.length)
  );
  const begin = parseTime(startA, 0);
  let finish = parseTime(endA, 24 * 3600);
  if (finish < begin) finish += 24 * 3600;
  const beginB = parseTime(startB, 0);
  let finishB = parseTime(endB, 24 * 3600);
  if (finishB < beginB) finishB += 24 * 3600;

  if (!dateMetadata(calendarA) && !dateMetadata(calendarB)) {
    const makeWeeklyWindows = (calendar, from, to) => daysFor(calendar).flatMap((day) => {
      const start = day * 86400 + from;
      const end = day * 86400 + to;
      const week = 7 * 86400;
      return [[start - week, end - week], [start, end], [start + week, end + week]];
    });
    const windowsA = makeWeeklyWindows(calendarA, begin, finish);
    const windowsB = makeWeeklyWindows(calendarB, beginB, finishB);
    return windowsA.some(([aStart, aEnd]) =>
      windowsB.some(([bStart, bEnd]) => Math.max(aStart, bStart) < Math.min(aEnd, bEnd))
    );
  }

  const calendars = [calendarA, calendarB];
  const explicitStarts = [];
  const explicitEnds = [];
  for (const calendar of calendars) {
    const startDate = parseDate(calendar?.startDate);
    const endDate = parseDate(calendar?.endDate);
    if (startDate) explicitStarts.push(startDate);
    if (endDate) explicitEnds.push(endDate);
    for (const value of [...(calendar?.addedDates ?? []), ...(calendar?.removedDates ?? [])]) {
      const date = parseDate(value);
      if (date) {
        explicitStarts.push(date);
        explicitEnds.push(date);
      }
    }
  }
  if (explicitStarts.length === 0 || explicitEnds.length === 0) return false;
  const earliest = new Date(Math.min(...explicitStarts.map((date) => date.getTime())));
  const latest = new Date(Math.max(...explicitEnds.map((date) => date.getTime())));
  const firstDay = addDays(earliest, -5);
  const lastDay = addDays(latest, 5);
  const windowsFor = (calendar, from, to) => {
    const windows = [];
    for (let date = firstDay; date <= lastDay; date = addDays(date, 1)) {
      if (!activeOn(calendar, date)) continue;
      const dayStart = Math.floor(date.getTime() / 1000);
      windows.push([dayStart + from, dayStart + to]);
    }
    return windows;
  };
  const windowsA = windowsFor(calendarA, begin, finish).sort((a, b) => a[0] - b[0]);
  const windowsB = windowsFor(calendarB, beginB, finishB).sort((a, b) => a[0] - b[0]);
  let indexA = 0;
  let indexB = 0;
  while (indexA < windowsA.length && indexB < windowsB.length) {
    const a = windowsA[indexA];
    const b = windowsB[indexB];
    if (Math.max(a[0], b[0]) < Math.min(a[1], b[1])) return true;
    if (a[1] <= b[1]) indexA += 1;
    else indexB += 1;
  }
  return false;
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
  const handler = createHandler({ database, adminToken: process.env.ADMIN_TOKEN ?? '', webOrigin: process.env.WEB_ORIGIN ?? '*', geocode: createGeocoder(process.env.GEOCODER_CONTACT ?? ''), allowTestDatasets: process.env.ALLOW_TEST_DATASETS === 'true' });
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
