const allowedModes = new Set(['bus', 'tram', 'trolleybus', 'minibus', 'metro', 'mcc', 'mcd']);
const fixedModeColors = { bus: '#1d9a64', tram: '#df3c42', trolleybus: '#2875cf', minibus: '#8353c7' };
const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

export function validateDataset(dataset) {
  const errors = [];
  if (!isObject(dataset)) return { valid: false, errors: ['Документ должен быть JSON-объектом.'] };
  if (!isObject(dataset.source) || !dataset.source.id || !dataset.source.name || !dataset.source.url) {
    errors.push('Не заполнены source.id, source.name или source.url.');
  } else {
    try { if (new URL(dataset.source.url).protocol !== 'https:') errors.push('Официальный источник должен использовать HTTPS.'); }
    catch { errors.push('source.url должен быть корректным HTTPS-адресом.'); }
    if (dataset.source.official !== true) errors.push('Импорт разрешён только для источников, явно отмеченных source.official=true.');
    if (typeof dataset.source.license !== 'string' || !dataset.source.license.trim()) errors.push('Не указаны условия лицензии/использования source.license.');
    if (!dataset.source.updatedAt && !dataset.source.metadata?.checkedAt) errors.push('Не указана дата актуальности source.updatedAt или metadata.checkedAt.');
  }
  for (const field of ['trips', 'tripStopTimes']) {
    if (dataset[field] !== undefined && !Array.isArray(dataset[field])) {
      errors.push(`Поле ${field} должно быть массивом, если оно указано.`);
    }
  }
  const trips = Array.isArray(dataset.trips) ? dataset.trips : [];
  const tripStopTimes = Array.isArray(dataset.tripStopTimes) ? dataset.tripStopTimes : [];
  const collectionFields = ['modes', 'routes', 'stops', 'patterns', 'routeStops', 'transfers'];
  for (const field of collectionFields) {
    if (!Array.isArray(dataset[field])) errors.push(`Поле ${field} должно быть массивом.`);
  }
  if (collectionFields.some((field) => !Array.isArray(dataset[field]))) return { valid: false, errors };

  const modeIds = new Set();
  for (const mode of dataset.modes) {
    if (!isObject(mode) || !mode.id || !mode.name || !/^#[0-9a-f]{6}$/i.test(mode.color || '')) errors.push('Каждый тип транспорта должен иметь id, name и цвет #RRGGBB.');
    else if (!allowedModes.has(mode.id)) errors.push(`Неизвестный тип транспорта: ${mode.id}.`);
    else if (modeIds.has(mode.id)) errors.push(`Дублируется тип транспорта ${mode.id}.`);
    else if (fixedModeColors[mode.id] && mode.color.toLowerCase() !== fixedModeColors[mode.id]) errors.push(`Цвет типа ${mode.id} фиксирован: ${fixedModeColors[mode.id]}.`);
    else modeIds.add(mode.id);
  }

  const routeIds = new Set();
  for (const route of dataset.routes) {
    if (!route?.id || !route.shortName || !route.modeId) errors.push('У каждого маршрута обязательны id, shortName и modeId.');
    else {
      if (routeIds.has(route.id)) errors.push(`Дублируется маршрут ${route.id}.`);
      routeIds.add(route.id);
      if (!modeIds.has(route.modeId) && !allowedModes.has(route.modeId)) errors.push(`Маршрут ${route.id} использует неизвестный тип ${route.modeId}.`);
    }
  }

  const stopIds = new Set();
  for (const stop of dataset.stops) {
    if (!stop?.id || !stop.name || !Number.isFinite(stop.lon) || !Number.isFinite(stop.lat) || stop.lon < -180 || stop.lon > 180 || stop.lat < -90 || stop.lat > 90) {
      errors.push(`Некорректная остановка ${stop?.id ?? '(без id)'}.`);
    } else if (stopIds.has(stop.id)) errors.push(`Дублируется остановка ${stop.id}.`);
    else stopIds.add(stop.id);
  }

  const patternIds = new Set();
  for (const pattern of dataset.patterns) {
    if (!pattern?.id || !routeIds.has(pattern.routeId)) errors.push(`Вариант движения ${pattern?.id ?? '(без id)'} ссылается на отсутствующий маршрут.`);
    else if (patternIds.has(pattern.id)) errors.push(`Дублируется вариант движения ${pattern.id}.`);
    else patternIds.add(pattern.id);
    if (pattern.geometry && !isObject(pattern.geometry)) errors.push(`Геометрия ${pattern.id} должна быть GeoJSON geometry.`);
    if (pattern.geometry && !['LineString', 'MultiLineString'].includes(pattern.geometry.type)) errors.push(`Геометрия ${pattern.id} должна быть LineString или MultiLineString.`);
    if (pattern.geometry && ['LineString', 'MultiLineString'].includes(pattern.geometry.type) && !validLineGeometry(pattern.geometry)) errors.push(`Геометрия ${pattern.id} содержит некорректные координаты.`);
  }

  const routeStopKeys = new Set();
  for (const item of dataset.routeStops) {
    if (!patternIds.has(item?.patternId) || !stopIds.has(item?.stopId) || !Number.isInteger(item?.sequence) || item.sequence < 0) {
      errors.push('Связь routeStops содержит неизвестный patternId/stopId или некорректный sequence.');
    } else {
      const key = `${item.patternId}:${item.sequence}`;
      if (routeStopKeys.has(key)) errors.push(`Дублируется позиция ${key} в последовательности остановок.`);
      routeStopKeys.add(key);
    }
  }
  if (trips.length > 0 && tripStopTimes.length === 0) {
    errors.push('Для наборов с рейсами требуется сохранить tripStopTimes.');
  }
  const tripIds = new Set();
  const tripExternalIds = new Set();
  for (const trip of trips) {
    if (!trip?.id || !trip.externalId || !trip.serviceId || !patternIds.has(trip.patternId)) {
      errors.push(`Рейс ${trip?.id ?? '(без id)'} должен ссылаться на существующий pattern и иметь externalId/serviceId.`);
      continue;
    }
    if (tripIds.has(trip.id)) errors.push(`Дублируется рейс ${trip.id}.`);
    tripIds.add(trip.id);
    if (tripExternalIds.has(trip.externalId)) errors.push(`Дублируется внешний GTFS trip_id ${trip.externalId}.`);
    tripExternalIds.add(trip.externalId);
    for (const [field, label] of [['wheelchairAccessible', 'wheelchairAccessible'], ['bikesAllowed', 'bikesAllowed']]) {
      if (trip[field] !== undefined && (!Number.isInteger(trip[field]) || trip[field] < 0 || trip[field] > 2)) {
        errors.push(`Рейс ${trip.id}: поле ${label} должно быть целым числом 0, 1 или 2.`);
      }
    }
    for (const [field, label] of [['startTimeSeconds', 'startTimeSeconds'], ['endTimeSeconds', 'endTimeSeconds']]) {
      if (trip[field] !== undefined && trip[field] !== null && (!Number.isInteger(trip[field]) || trip[field] < 0)) {
        errors.push(`Рейс ${trip.id}: поле ${label} должно быть неотрицательным целым числом.`);
      }
    }
  }

  const tripStopKeys = new Set();
  const tripStopCounts = new Map();
  const gtfsTimePattern = /^\d{1,}:[0-5]\d:[0-5]\d$/;
  for (const item of tripStopTimes) {
    if (!tripIds.has(item?.tripId) || !stopIds.has(item?.stopId) || !Number.isInteger(item?.sequence) || item.sequence < 0) {
      errors.push('Запись tripStopTimes содержит неизвестный tripId/stopId или некорректный sequence.');
      continue;
    }
    const key = `${item.tripId}:${item.sequence}`;
    if (tripStopKeys.has(key)) errors.push(`Дублируется позиция ${key} в tripStopTimes.`);
    tripStopKeys.add(key);
    tripStopCounts.set(item.tripId, (tripStopCounts.get(item.tripId) ?? 0) + 1);
    for (const field of ['arrivalTime', 'departureTime']) {
      if (item[field] !== undefined && item[field] !== null && item[field] !== '' && !gtfsTimePattern.test(item[field])) {
        errors.push(`Запись ${key}: некорректное время ${field}.`);
      }
    }
    for (const field of ['pickupType', 'dropOffType']) {
      if (item[field] !== undefined && (!Number.isInteger(item[field]) || item[field] < 0 || item[field] > 3)) {
        errors.push(`Запись ${key}: ${field} должно быть целым числом 0–3.`);
      }
    }
    if (item.timepoint !== undefined && typeof item.timepoint !== 'boolean') {
      errors.push(`Запись ${key}: timepoint должно быть логическим значением.`);
    }
    if (item.shapeDistTraveled !== undefined && item.shapeDistTraveled !== null &&
        (!Number.isFinite(item.shapeDistTraveled) || item.shapeDistTraveled < 0)) {
      errors.push(`Запись ${key}: shapeDistTraveled должно быть неотрицательным числом.`);
    }
  }
  for (const trip of trips) {
    if ((tripStopCounts.get(trip.id) ?? 0) < 2) {
      errors.push(`Рейс ${trip.id} должен содержать не менее двух остановок в tripStopTimes.`);
    }
  }

  const transferIds = new Set();
  for (const transfer of dataset.transfers) {
    if (!transfer?.id || !stopIds.has(transfer.fromStopId) || !stopIds.has(transfer.toStopId) || transfer.fromStopId === transfer.toStopId || !Number.isFinite(transfer.distanceM) || transfer.distanceM < 0) {
      errors.push(`Некорректная пересадка ${transfer?.id ?? '(без id)'}.`);
    } else if (transferIds.has(transfer.id)) errors.push(`Дублируется пересадка ${transfer.id}.`);
    else transferIds.add(transfer.id);
  }
  return { valid: errors.length === 0, errors };
}

function validLineGeometry(geometry) {
  const lines = geometry.type === 'LineString' ? [geometry.coordinates] : geometry.coordinates;
  if (!Array.isArray(lines) || lines.length === 0) return false;
  return lines.every((line) => Array.isArray(line) && line.length >= 2 && line.every((position) =>
    Array.isArray(position) && position.length >= 2 && Number.isFinite(position[0]) && Number.isFinite(position[1]) &&
    position[0] >= -180 && position[0] <= 180 && position[1] >= -90 && position[1] <= 90));
}

export async function importDataset(database, dataset) {
  const validation = validateDataset(dataset);
  if (!validation.valid) {
    const error = new Error('Проверка набора данных не пройдена.');
    error.statusCode = 400;
    error.details = validation.errors;
    throw error;
  }
  const client = await database.connect();
  const counts = { modes: dataset.modes.length, routes: dataset.routes.length, stops: dataset.stops.length, patterns: dataset.patterns.length, routeStops: dataset.routeStops.length, trips: trips.length, tripStopTimes: tripStopTimes.length, transfers: dataset.transfers.length };
  try {
    await client.query('BEGIN');
    await client.query(
      `INSERT INTO data_sources(id, name, source_url, license, dataset_updated_at, status, record_count, metadata)
       VALUES($1,$2,$3,$4,$5,'importing',$6,$7::jsonb)
       ON CONFLICT(id) DO UPDATE SET name=EXCLUDED.name, source_url=EXCLUDED.source_url, license=EXCLUDED.license,
       dataset_updated_at=EXCLUDED.dataset_updated_at, status='importing', metadata=EXCLUDED.metadata`,
      [dataset.source.id, dataset.source.name, dataset.source.url, dataset.source.license ?? null, dataset.source.updatedAt ?? null,
       Object.values(counts).reduce((a,b) => a+b, 0), JSON.stringify({ official: dataset.source.official, ...(dataset.source.metadata ?? {}) })]
    );
    // Remove records owned by this source before reloading it; the transaction prevents partial visibility.
    await client.query('DELETE FROM routes WHERE source_id=$1', [dataset.source.id]);
    await client.query('DELETE FROM transfers WHERE source_id=$1', [dataset.source.id]);
    await client.query(`DELETE FROM stops s WHERE s.source_id=$1
      AND NOT EXISTS (SELECT 1 FROM route_stops rs WHERE rs.stop_id=s.id)
      AND NOT EXISTS (SELECT 1 FROM transfers t WHERE t.from_stop_id=s.id OR t.to_stop_id=s.id)`, [dataset.source.id]);
    if (dataset.modes.length) await client.query(`INSERT INTO transport_modes(id,name,color,metadata)
      SELECT x.id,x.name,x.color,COALESCE(x.metadata,'{}'::jsonb) FROM jsonb_to_recordset($1::jsonb) AS x(id text,name text,color text,metadata jsonb)
      ON CONFLICT(id) DO UPDATE SET name=EXCLUDED.name,color=EXCLUDED.color,metadata=EXCLUDED.metadata`, [JSON.stringify(dataset.modes)]);
    if (dataset.routes.length) await client.query(`INSERT INTO routes(id,source_id,external_id,short_name,long_name,mode_id,operator,official_color,active_from,active_to,metadata,updated_at)
      SELECT x.id,$2,x."externalId",x."shortName",x."longName",x."modeId",x.operator,COALESCE(x."officialColor",x.color),x."activeFrom"::date,x."activeTo"::date,COALESCE(x.metadata,'{}'::jsonb),now()
      FROM jsonb_to_recordset($1::jsonb) AS x(id text,"externalId" text,"shortName" text,"longName" text,"modeId" text,operator text,color text,"officialColor" text,"activeFrom" text,"activeTo" text,metadata jsonb)
      ON CONFLICT(id) DO UPDATE SET source_id=EXCLUDED.source_id,external_id=EXCLUDED.external_id,short_name=EXCLUDED.short_name,
      long_name=EXCLUDED.long_name,mode_id=EXCLUDED.mode_id,operator=EXCLUDED.operator,official_color=EXCLUDED.official_color,
      active_from=EXCLUDED.active_from,active_to=EXCLUDED.active_to,metadata=EXCLUDED.metadata,updated_at=now()`, [JSON.stringify(dataset.routes), dataset.source.id]);
    if (dataset.stops.length) await client.query(`INSERT INTO stops(id,source_id,name,geom,parent_station_id,metadata,updated_at)
      SELECT x.id,$2,x.name,ST_SetSRID(ST_MakePoint(x.lon,x.lat),4326),x."parentStationId",COALESCE(x.metadata,'{}'::jsonb),now()
      FROM jsonb_to_recordset($1::jsonb) AS x(id text,name text,lon double precision,lat double precision,"parentStationId" text,metadata jsonb)
      ON CONFLICT(id) DO UPDATE SET source_id=EXCLUDED.source_id,name=EXCLUDED.name,geom=EXCLUDED.geom,
      parent_station_id=EXCLUDED.parent_station_id,metadata=EXCLUDED.metadata,updated_at=now()`, [JSON.stringify(dataset.stops), dataset.source.id]);
    if (dataset.patterns.length) await client.query(`INSERT INTO route_patterns(id,route_id,direction_name,geom,service_calendar,service_start,service_end,metadata)
      SELECT x.id,x."routeId",x.direction,
        CASE WHEN x.geometry IS NULL THEN NULL ELSE ST_Multi(ST_SetSRID(ST_GeomFromGeoJSON(x.geometry::text),4326)) END,
        COALESCE(x."serviceCalendar",'{}'::jsonb),x."serviceStart",x."serviceEnd",COALESCE(x.metadata,'{}'::jsonb)
      FROM jsonb_to_recordset($1::jsonb) AS x(id text,"routeId" text,direction text,geometry jsonb,"serviceCalendar" jsonb,"serviceStart" text,"serviceEnd" text,metadata jsonb)
      ON CONFLICT(id) DO UPDATE SET route_id=EXCLUDED.route_id,direction_name=EXCLUDED.direction_name,geom=EXCLUDED.geom,
      service_calendar=EXCLUDED.service_calendar,service_start=EXCLUDED.service_start,service_end=EXCLUDED.service_end,metadata=EXCLUDED.metadata`, [JSON.stringify(dataset.patterns)]);
    if (dataset.routeStops.length) await client.query(`INSERT INTO route_stops(pattern_id,stop_id,stop_sequence,arrival_time,departure_time)
      SELECT x."patternId",x."stopId",x.sequence,x."arrivalTime",x."departureTime"
      FROM jsonb_to_recordset($1::jsonb) AS x("patternId" text,"stopId" text,sequence integer,"arrivalTime" text,"departureTime" text)
      ON CONFLICT(pattern_id,stop_sequence) DO UPDATE SET stop_id=EXCLUDED.stop_id,
      arrival_time=EXCLUDED.arrival_time,departure_time=EXCLUDED.departure_time`, [JSON.stringify(dataset.routeStops)]);
    if (trips.length) await client.query(`INSERT INTO route_trips(
      id,source_id,pattern_id,external_id,service_id,trip_headsign,trip_short_name,direction_id,block_id,
      wheelchair_accessible,bikes_allowed,start_time,end_time,start_time_seconds,end_time_seconds,metadata
    )
    SELECT x.id,$2,x."patternId",x."externalId",x."serviceId",x.headsign,x."shortName",x."directionId",x."blockId",
      COALESCE(x."wheelchairAccessible",0),COALESCE(x."bikesAllowed",0),x."startTime",x."endTime",
      x."startTimeSeconds",x."endTimeSeconds",COALESCE(x.metadata,'{}'::jsonb)
    FROM jsonb_to_recordset($1::jsonb) AS x(
      id text,"patternId" text,"externalId" text,"serviceId" text,headsign text,"shortName" text,
      "directionId" text,"blockId" text,"wheelchairAccessible" smallint,"bikesAllowed" smallint,
      "startTime" text,"endTime" text,"startTimeSeconds" integer,"endTimeSeconds" integer,metadata jsonb
    )
    ON CONFLICT(id) DO UPDATE SET pattern_id=EXCLUDED.pattern_id,external_id=EXCLUDED.external_id,
      service_id=EXCLUDED.service_id,trip_headsign=EXCLUDED.trip_headsign,trip_short_name=EXCLUDED.trip_short_name,
      direction_id=EXCLUDED.direction_id,block_id=EXCLUDED.block_id,wheelchair_accessible=EXCLUDED.wheelchair_accessible,
      bikes_allowed=EXCLUDED.bikes_allowed,start_time=EXCLUDED.start_time,end_time=EXCLUDED.end_time,
      start_time_seconds=EXCLUDED.start_time_seconds,end_time_seconds=EXCLUDED.end_time_seconds,metadata=EXCLUDED.metadata`,
    [JSON.stringify(trips), dataset.source.id]);
    if (tripStopTimes.length) await client.query(`INSERT INTO trip_stop_times(
      trip_id,stop_sequence,stop_id,arrival_time,departure_time,pickup_type,drop_off_type,stop_headsign,shape_dist_traveled,timepoint,metadata
    )
    SELECT x."tripId",x.sequence,x."stopId",x."arrivalTime",x."departureTime",COALESCE(x."pickupType",0),
      COALESCE(x."dropOffType",0),x."stopHeadsign",x."shapeDistTraveled",COALESCE(x.timepoint,true),
      COALESCE(x.metadata,'{}'::jsonb)
    FROM jsonb_to_recordset($1::jsonb) AS x(
      "tripId" text,sequence integer,"stopId" text,"arrivalTime" text,"departureTime" text,
      "pickupType" smallint,"dropOffType" smallint,"stopHeadsign" text,"shapeDistTraveled" double precision,
      timepoint boolean,metadata jsonb
    )
    ON CONFLICT(trip_id,stop_sequence) DO UPDATE SET stop_id=EXCLUDED.stop_id,
      arrival_time=EXCLUDED.arrival_time,departure_time=EXCLUDED.departure_time,pickup_type=EXCLUDED.pickup_type,
      drop_off_type=EXCLUDED.drop_off_type,stop_headsign=EXCLUDED.stop_headsign,
      shape_dist_traveled=EXCLUDED.shape_dist_traveled,timepoint=EXCLUDED.timepoint,metadata=EXCLUDED.metadata`,
    [JSON.stringify(tripStopTimes)]);
    if (dataset.transfers.length) await client.query(`INSERT INTO transfers(id,source_id,from_stop_id,to_stop_id,transfer_type,distance_m,duration_s,metadata)
      SELECT x.id,$2,x."fromStopId",x."toStopId",COALESCE(x.type,'walking'),x."distanceM",x."durationSeconds",COALESCE(x.metadata,'{}'::jsonb)
      FROM jsonb_to_recordset($1::jsonb) AS x(id text,"fromStopId" text,"toStopId" text,type text,"distanceM" numeric,"durationSeconds" integer,metadata jsonb)
      ON CONFLICT(id) DO UPDATE SET source_id=EXCLUDED.source_id,from_stop_id=EXCLUDED.from_stop_id,to_stop_id=EXCLUDED.to_stop_id,
      transfer_type=EXCLUDED.transfer_type,distance_m=EXCLUDED.distance_m,duration_s=EXCLUDED.duration_s,metadata=EXCLUDED.metadata`, [JSON.stringify(dataset.transfers), dataset.source.id]);
    await client.query(`UPDATE data_sources SET status='imported', imported_at=now(), record_count=$2 WHERE id=$1`,
      [dataset.source.id, Object.values(counts).reduce((a,b) => a+b, 0)]);
    await client.query(`INSERT INTO import_history(source_id,finished_at,status,records) VALUES($1,now(),'success',$2::jsonb)`,
      [dataset.source.id, JSON.stringify(counts)]);
    await client.query('COMMIT');
    return { sourceId: dataset.source.id, counts };
  } catch (error) {
    await client.query('ROLLBACK');
    try {
      await database.query(`INSERT INTO import_history(source_id,finished_at,status,errors) VALUES($1,now(),'failed',$2::jsonb)`,
        [dataset.source?.id ?? 'unknown', JSON.stringify([error.message])]);
    } catch { /* The failed transaction may indicate an unavailable database. */ }
    throw error;
  } finally {
    client.release();
  }
}
