import { createHash } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { parseCsv, validateGtfsDirectory } from "./validate-feed.mjs";

const ALLOWED_MODES = new Set(["bus", "tram", "trolleybus", "minibus", "metro", "mcc", "mcd"]);
const DEFAULT_ROUTE_TYPES = { "0": "tram", "1": "metro", "3": "bus", "11": "trolleybus" };
const MODE_INFO = {
  bus: { name: "Автобус / электробус", color: "#1d9a64" },
  tram: { name: "Трамвай", color: "#df3c42" },
  trolleybus: { name: "Троллейбус", color: "#2875cf" },
  minibus: { name: "Маршрутное такси", color: "#8353c7" },
  metro: { name: "Метро", color: "#d21f3c" },
  mcc: { name: "МЦК", color: "#df1f78" },
  mcd: { name: "МЦД", color: "#168b64" }
};
const WEEKDAYS = [
  ["monday", "mon"], ["tuesday", "tue"], ["wednesday", "wed"],
  ["thursday", "thu"], ["friday", "fri"], ["saturday", "sat"], ["sunday", "sun"]
];

function stableId(prefix, ...parts) {
  const digest = createHash("sha256").update(parts.join("\u0000")).digest("hex").slice(0, 24);
  return prefix + "-" + digest;
}

function parseGtfsDate(value) {
  if (!/^\d{8}$/.test(value ?? "")) return null;
  return value.slice(0, 4) + "-" + value.slice(4, 6) + "-" + value.slice(6, 8);
}

function parseGtfsTime(value) {
  const match = /^(\d{1,}):([0-5]\d):([0-5]\d)$/.exec(value ?? "");
  if (!match) return null;
  return Number(match[1]) * 3600 + Number(match[2]) * 60 + Number(match[3]);
}

function formatGtfsTime(seconds) {
  const hours = Math.floor(seconds / 3600);
  const minutes = Math.floor((seconds % 3600) / 60);
  const remainder = seconds % 60;
  return String(hours).padStart(2, "0") + ":" + String(minutes).padStart(2, "0") + ":" + String(remainder).padStart(2, "0");
}

function requireApprovedSource(catalog, sourceId) {
  if (!catalog || !Array.isArray(catalog.sources)) {
    throw new Error("Не удалось прочитать каталог источников: ожидается массив sources.");
  }
  const record = catalog.sources.find((source) => source.id === sourceId);
  if (!record) throw new Error("Источник " + sourceId + " отсутствует в каталоге data-sources/catalog.json.");
  const reasons = [];
  if (record.authority !== "official") reasons.push("издатель не подтверждён как официальный");
  if (record.import?.status !== "eligible") reasons.push("статус импорта должен быть eligible");
  if (record.licence?.status !== "verified" || !record.licence?.name) reasons.push("лицензия на повторное использование не подтверждена");
  if (record.structuredDataStatus !== "yes") reasons.push("машиночитаемый формат не подтверждён");
  for (const field of catalog.importPolicy?.requiredCoverage ?? []) {
    if (record.coverage?.[field] !== true) reasons.push("не подтверждено обязательное покрытие " + field);
  }
  let sourceUrl;
  try {
    sourceUrl = new URL(record.url);
    if (sourceUrl.protocol !== "https:") reasons.push("URL источника должен использовать HTTPS");
    if (!/(^|\.)mos\.ru$/i.test(sourceUrl.hostname)) reasons.push("URL официального источника должен относиться к домену mos.ru");
  } catch {
    reasons.push("URL первоисточника некорректен");
  }
  const dataDate = record.documentDate ?? record.lastKnownUpdate;
  const parsedDate = parseGtfsDate(dataDate?.replaceAll("-", ""));
  if (!parsedDate) reasons.push("в каталоге не указана подтверждённая дата документа или набора данных");
  if (reasons.length) {
    throw new Error("Источник " + sourceId + " не допущен к конвертации: " + reasons.join("; ") + ".");
  }

  return {
    id: record.id,
    name: record.title,
    url: record.url,
    license: record.licence.name,
    official: true,
    updatedAt: parsedDate + "T00:00:00Z",
    metadata: {
      publisher: record.publisher,
      checkedAt: record.reviewedAt,
      catalogSourceId: record.id,
      evidenceUrl: record.evidenceUrl ?? record.url,
      sourceFormat: record.format
    }
  };
}

async function readTable(directory, filename, optional = false) {
  try {
    return parseCsv(await readFile(resolve(directory, filename), "utf8"), filename);
  } catch (error) {
    if (optional && error.code === "ENOENT") return [];
    throw error;
  }
}

function normalizeModeMap(modeMap = {}) {
  const routeTypes = { ...DEFAULT_ROUTE_TYPES, ...(modeMap.routeTypes ?? {}) };
  const routeOverrides = { ...(modeMap.routeOverrides ?? {}) };
  for (const [label, mode] of Object.entries({ ...routeTypes, ...routeOverrides })) {
    if (!ALLOWED_MODES.has(mode)) throw new Error("Неизвестный тип транспорта " + mode + " в настройке " + label + ".");
  }
  return { routeTypes, routeOverrides };
}

function resolveRouteMode(route, modeMap) {
  const mode = modeMap.routeOverrides[route.route_id] ?? modeMap.routeTypes[route.route_type];
  if (!mode) {
    throw new Error("Для GTFS route_id=" + route.route_id + " route_type=" + route.route_type +
      " нет однозначного соответствия. Добавьте routeOverrides или routeTypes в mode-map.json.");
  }
  return mode;
}

function buildServiceCalendars(calendarRows, exceptionRows) {
  const calendars = new Map();
  for (const row of calendarRows) {
    const days = WEEKDAYS.filter(([field]) => row[field] === "1").map(([, short]) => short);
    calendars.set(row.service_id, {
      days,
      startDate: parseGtfsDate(row.start_date),
      endDate: parseGtfsDate(row.end_date),
      addedDates: [],
      removedDates: []
    });
  }
  for (const row of exceptionRows) {
    const date = parseGtfsDate(row.date);
    const value = calendars.get(row.service_id) ?? {
      days: [], startDate: date, endDate: date, addedDates: [], removedDates: []
    };
    if (!value.startDate || date < value.startDate) value.startDate = date;
    if (!value.endDate || date > value.endDate) value.endDate = date;
    if (row.exception_type === "1") value.addedDates.push(date);
    if (row.exception_type === "2") value.removedDates.push(date);
    calendars.set(row.service_id, value);
  }
  for (const calendar of calendars.values()) {
    calendar.addedDates = [...new Set(calendar.addedDates)].sort();
    calendar.removedDates = [...new Set(calendar.removedDates)].sort();
  }
  return calendars;
}

function haversineDistanceM(a, b) {
  const radians = (degrees) => degrees * Math.PI / 180;
  const earthRadiusM = 6371008.8;
  const lat1 = radians(a.lat);
  const lat2 = radians(b.lat);
  const deltaLat = lat2 - lat1;
  const deltaLon = radians(b.lon - a.lon);
  const term = Math.sin(deltaLat / 2) ** 2 +
    Math.cos(lat1) * Math.cos(lat2) * Math.sin(deltaLon / 2) ** 2;
  return 2 * earthRadiusM * Math.asin(Math.sqrt(Math.min(1, term)));
}

function transferTypeName(type) {
  return ({ "0": "recommended", "1": "timed", "2": "minimum_time" })[type] ?? null;
}

function serviceRange(calendar) {
  if (!calendar) return { start: null, end: null };
  return { start: calendar.startDate, end: calendar.endDate };
}

export async function convertGtfsDirectory(directory, options = {}) {
  const { catalog, sourceId, modeMap: rawModeMap = {} } = options;
  if (!sourceId) throw new Error("Необходимо указать sourceId из каталога официальных источников.");
  const approvedSource = requireApprovedSource(catalog, sourceId);
  const modeMap = normalizeModeMap(rawModeMap);

  const report = await validateGtfsDirectory(directory);
  if (!report.readyForTransportTreeMap) {
    throw new Error("GTFS не готов к отображению на карте: " + report.errors.concat(report.warnings).join("; "));
  }

  const [agencies, routeRows, stopRows, tripRows, stopTimeRows, calendarRows, exceptionRows, shapeRows, transferRows] =
    await Promise.all([
      readTable(directory, "agency.txt"),
      readTable(directory, "routes.txt"),
      readTable(directory, "stops.txt"),
      readTable(directory, "trips.txt"),
      readTable(directory, "stop_times.txt"),
      readTable(directory, "calendar.txt", true),
      readTable(directory, "calendar_dates.txt", true),
      readTable(directory, "shapes.txt", true),
      readTable(directory, "transfers.txt", true)
    ]);

  const agencyTimeZones = [...new Set(agencies.map((agency) => agency.agency_timezone).filter(Boolean))];
  if (agencyTimeZones.length !== 1) {
    throw new Error("Для конвертации требуется единая часовая зона agency_timezone; получено: " + (agencyTimeZones.join(", ") || "значение отсутствует") + ".");
  }
  if (agencyTimeZones[0] !== "Europe/Moscow") {
    throw new Error("Для данных транспортной сети Москвы требуется agency_timezone=Europe/Moscow; получено: " + agencyTimeZones[0] + ".");
  }
  const source = {
    ...approvedSource,
    metadata: { ...approvedSource.metadata, agencyTimezone: agencyTimeZones[0] }
  };
  const agencyById = new Map(agencies.filter((agency) => agency.agency_id).map((agency) => [agency.agency_id, agency]));
  const defaultAgency = agencies.length === 1 ? agencies[0] : null;
  const stopByExternalId = new Map(stopRows.map((stop) => [stop.stop_id, stop]));
  const calendars = buildServiceCalendars(calendarRows, exceptionRows);
  const shapePoints = new Map();
  for (const row of shapeRows) {
    const points = shapePoints.get(row.shape_id) ?? [];
    points.push({
      sequence: Number(row.shape_pt_sequence),
      coordinates: [Number(row.shape_pt_lon), Number(row.shape_pt_lat)]
    });
    shapePoints.set(row.shape_id, points);
  }
  const shapes = new Map([...shapePoints.entries()].map(([id, points]) => [
    id,
    points.sort((a, b) => a.sequence - b.sequence).map((point) => point.coordinates)
  ]));

  const usedStopIds = new Set(stopTimeRows.map((row) => row.stop_id));
  for (const row of transferRows) {
    usedStopIds.add(row.from_stop_id);
    usedStopIds.add(row.to_stop_id);
  }
  for (const externalId of [...usedStopIds]) {
    const stop = stopByExternalId.get(externalId);
    if (stop?.parent_station) usedStopIds.add(stop.parent_station);
  }

  const stopsByExternalId = new Map();
  const stops = [];
  for (const externalId of [...usedStopIds].sort()) {
    const stop = stopByExternalId.get(externalId);
    if (!stop) continue;
    if (!["0", "1"].includes(stop.location_type || "0")) continue;
    const lat = Number(stop.stop_lat);
    const lon = Number(stop.stop_lon);
    if (!Number.isFinite(lat) || !Number.isFinite(lon)) continue;
    const id = stableId("stop", source.id, externalId);
    stopsByExternalId.set(externalId, { id, lat, lon, name: stop.stop_name || externalId });
    const parentStationId = stop.parent_station ? stableId("stop", source.id, stop.parent_station) : null;
    stops.push({
      id,
      name: stop.stop_name || externalId,
      lon,
      lat,
      parentStationId,
      metadata: {
        gtfsStopId: externalId,
        locationType: Number(stop.location_type || 0),
        ...(stop.platform_code ? { platformCode: stop.platform_code } : {}),
        ...(stop.wheelchair_boarding ? { wheelchairBoarding: stop.wheelchair_boarding } : {})
      }
    });
  }

  const routeModeById = new Map();
  const usedModeIds = new Set();
  for (const route of routeRows) {
    const modeId = resolveRouteMode(route, modeMap);
    routeModeById.set(route.route_id, modeId);
    usedModeIds.add(modeId);
  }
  const modes = [...usedModeIds].sort().map((id) => ({ id, ...MODE_INFO[id] }));

  const routeServiceRanges = new Map();
  for (const trip of tripRows) {
    const calendar = calendars.get(trip.service_id);
    if (!calendar) continue;
    const range = routeServiceRanges.get(trip.route_id) ?? { start: null, end: null };
    if (calendar.startDate && (!range.start || calendar.startDate < range.start)) range.start = calendar.startDate;
    if (calendar.endDate && (!range.end || calendar.endDate > range.end)) range.end = calendar.endDate;
    routeServiceRanges.set(trip.route_id, range);
  }

  const routes = routeRows.map((route) => {
    const modeId = routeModeById.get(route.route_id);
    const agency = route.agency_id ? agencyById.get(route.agency_id) : defaultAgency;
    if (route.agency_id && !agency) {
      throw new Error("GTFS route_id=" + route.route_id + " ссылается на неизвестный agency_id=" + route.agency_id + ".");
    }
    if (agencies.length > 1 && !route.agency_id) {
      throw new Error("GTFS route_id=" + route.route_id + " не задаёт agency_id при нескольких перевозчиках.");
    }
    const range = routeServiceRanges.get(route.route_id) ?? { start: null, end: null };
    const color = /^[0-9a-f]{6}$/i.test(route.route_color ?? "") ? "#" + route.route_color : null;
    return {
      id: stableId("route", source.id, route.route_id),
      externalId: route.route_id,
      shortName: route.route_short_name || route.route_long_name || route.route_id,
      longName: route.route_long_name || null,
      modeId,
      operator: agency?.agency_name || null,
      ...(color ? { officialColor: color } : {}),
      activeFrom: range.start,
      activeTo: range.end,
      metadata: {
        gtfsRouteType: Number(route.route_type),
        ...(route.route_desc ? { description: route.route_desc } : {}),
        ...(route.route_url ? { url: route.route_url } : {})
      }
    };
  });

  const timesByTrip = new Map();
  for (const row of stopTimeRows) {
    const rows = timesByTrip.get(row.trip_id) ?? [];
    rows.push(row);
    timesByTrip.set(row.trip_id, rows);
  }

  const patternGroups = new Map();
  for (const trip of tripRows) {
    const rows = (timesByTrip.get(trip.trip_id) ?? []).slice().sort((a, b) => Number(a.stop_sequence) - Number(b.stop_sequence));
    const shapeId = trip.shape_id || "";
    const geometry = shapes.get(shapeId);
    if (!geometry || geometry.length < 2) {
      throw new Error("Поездка " + trip.trip_id + " не имеет корректной геометрии shape_id=" + shapeId + ".");
    }
    const stopIds = rows.map((row) => {
      const stop = stopsByExternalId.get(row.stop_id);
      if (!stop) throw new Error("Остановка " + row.stop_id + " не имеет координат или не является платформой.");
      return stop.id;
    });
    const keyObject = {
      routeId: trip.route_id,
      serviceId: trip.service_id,
      directionId: trip.direction_id ?? "",
      headsign: trip.trip_headsign ?? "",
      shapeId,
      stopIds
    };
    const key = JSON.stringify(keyObject);
    const group = patternGroups.get(key) ?? {
      keyObject,
      routeId: trip.route_id,
      serviceId: trip.service_id,
      shapeId,
      geometry,
      stopIds,
      trips: [],
      starts: [],
      ends: []
    };
    const first = rows[0];
    const last = rows.at(-1);
    const startTime = parseGtfsTime(first.departure_time || first.arrival_time);
    const endTime = parseGtfsTime(last.arrival_time || last.departure_time);
    if (startTime !== null) group.starts.push(startTime);
    if (endTime !== null) group.ends.push(endTime);
    group.trips.push(trip);
    patternGroups.set(key, group);
  }

  const patterns = [];
  const routeStops = [];
  const patternIdByTripId = new Map();
  for (const group of patternGroups.values()) {
    const calendar = calendars.get(group.serviceId);
    if (!calendar) throw new Error("Для service_id=" + group.serviceId + " отсутствует календарь обслуживания.");
    const patternId = stableId("pattern", source.id, JSON.stringify(group.keyObject));
    const routeId = stableId("route", source.id, group.routeId);
    const headsign = group.keyObject.headsign;
    const directionId = group.keyObject.directionId;
    patterns.push({
      id: patternId,
      routeId,
      direction: headsign || (directionId === "" ? "Направление не указано" : "Направление " + directionId),
      geometry: { type: "LineString", coordinates: group.geometry },
      serviceCalendar: {
        days: calendar.days,
        startDate: calendar.startDate,
        endDate: calendar.endDate,
        addedDates: calendar.addedDates,
        removedDates: calendar.removedDates
      },
      serviceStart: group.starts.length ? formatGtfsTime(Math.min(...group.starts)) : null,
      serviceEnd: group.ends.length ? formatGtfsTime(Math.max(...group.ends)) : null,
      metadata: {
        gtfsRouteId: group.routeId,
        gtfsServiceId: group.serviceId,
        gtfsShapeId: group.shapeId,
        directionId,
        headsign,
        tripCount: group.trips.length,
        patternAggregation: "route+service+direction+headsign+shape+ordered-stops"
      }
    });
    group.trips.forEach((trip) => patternIdByTripId.set(trip.trip_id, patternId));
    group.stopIds.forEach((stopId, index) => {
      routeStops.push({ patternId, stopId, sequence: index });
    });
  }

  // Keep the original GTFS trip and stop-time records; patterns are only a spatial grouping.
  const trips = [];
  for (const trip of tripRows) {
    const rows = (timesByTrip.get(trip.trip_id) ?? []).slice()
      .sort((a, b) => Number(a.stop_sequence) - Number(b.stop_sequence));
    const first = rows[0];
    const last = rows.at(-1);
    const startSeconds = parseGtfsTime(first.departure_time || first.arrival_time);
    const endSeconds = parseGtfsTime(last.arrival_time || last.departure_time);
    const agency = trip.route_id ? routes.find((route) => route.externalId === trip.route_id)?.operator : null;
    trips.push({
      id: stableId("trip", source.id, trip.trip_id),
      routeId: stableId("route", source.id, trip.route_id),
      patternId: patternIdByTripId.get(trip.trip_id),
      serviceId: trip.service_id,
      startTime: startSeconds === null ? null : formatGtfsTime(startSeconds),
      endTime: endSeconds === null ? null : formatGtfsTime(endSeconds),
      metadata: {
        gtfsTripId: trip.trip_id,
        gtfsRouteId: trip.route_id,
        gtfsServiceId: trip.service_id,
        gtfsShapeId: trip.shape_id || null,
        directionId: trip.direction_id ?? null,
        headsign: trip.trip_headsign || null,
        blockId: trip.block_id || null,
        wheelchairAccessible: trip.wheelchair_accessible ? Number(trip.wheelchair_accessible) : null,
        bikesAllowed: trip.bikes_allowed ? Number(trip.bikes_allowed) : null,
        agency: agency || null
      }
    });
  }
  const tripIdByExternalId = new Map(tripRows.map((trip) => [
    trip.trip_id,
    stableId("trip", source.id, trip.trip_id)
  ]));
  const tripStopTimes = stopTimeRows.map((row) => ({
    tripId: tripIdByExternalId.get(row.trip_id),
    stopId: stopsByExternalId.get(row.stop_id)?.id,
    sequence: Number(row.stop_sequence),
    arrivalTime: row.arrival_time || null,
    departureTime: row.departure_time || null,
    pickupType: row.pickup_type === "" || row.pickup_type === undefined ? 0 : Number(row.pickup_type),
    dropOffType: row.drop_off_type === "" || row.drop_off_type === undefined ? 0 : Number(row.drop_off_type),
    timepoint: row.timepoint === "" || row.timepoint === undefined ? true : row.timepoint !== "0"
  }));

  const warnings = [...report.warnings];
  const transfers = [];
  for (const transfer of transferRows) {
    const from = stopsByExternalId.get(transfer.from_stop_id);
    const to = stopsByExternalId.get(transfer.to_stop_id);
    if (!from || !to || from.id === to.id) continue;
    const type = transfer.transfer_type;
    const normalizedType = transferTypeName(type);
    if (!normalizedType) {
      warnings.push("Пересадка " + transfer.from_stop_id + " → " + transfer.to_stop_id +
        " типа " + type + " пропущена: она запрещена или описывает пересадку без выхода из транспорта.");
      continue;
    }
    if (transfer.from_route_id || transfer.to_route_id || transfer.from_trip_id || transfer.to_trip_id) {
      warnings.push("Пересадка " + transfer.from_stop_id + " → " + transfer.to_stop_id +
        " пропущена: ограничения по route_id/trip_id нельзя сохранить в текущей модели.");
      continue;
    }
    const distanceM = Math.round(haversineDistanceM(from, to) * 10) / 10;
    transfers.push({
      id: stableId("transfer", source.id, transfer.from_stop_id, transfer.to_stop_id, type),
      fromStopId: from.id,
      toStopId: to.id,
      type: normalizedType,
      distanceM,
      ...(transfer.min_transfer_time !== "" ? { durationSeconds: Number(transfer.min_transfer_time) } : {}),
      metadata: {
        gtfsTransferType: Number(type),
        distanceMethod: "haversine-straight-line",
        note: "Прямая геодезическая дистанция; не является длиной пешеходного маршрута."
      }
    });
  }

  return {
    source,
    modes,
    routes,
    stops,
    patterns,
    routeStops,
    trips,
    tripStopTimes,
    transfers,
    metadata: {
      converter: "Transport Tree GTFS Schedule adapter",
      converterVersion: 1,
      generatedAt: new Date().toISOString(),
      warningCount: warnings.length,
      warnings
    }
  };
}

function parseArguments(argv) {
  const positional = [];
  const flags = {};
  for (let index = 0; index < argv.length; index += 1) {
    const value = argv[index];
    if (!value.startsWith("--")) {
      positional.push(value);
      continue;
    }
    const key = value.slice(2);
    const next = argv[index + 1];
    if (!next || next.startsWith("--")) throw new Error("Для параметра --" + key + " требуется значение.");
    flags[key] = next;
    index += 1;
  }
  return { positional, flags };
}

async function main() {
  const { positional, flags } = parseArguments(process.argv.slice(2));
  const [directory] = positional;
  if (!directory || !flags.catalog || !flags["source-id"] || !flags.output) {
    console.error("Использование: node tools/gtfs/convert-feed.mjs <gtfs-dir> --catalog <catalog.json> --source-id <id> --output <dataset.json> [--mode-map <mapping.json>]");
    process.exitCode = 2;
    return;
  }
  const catalog = JSON.parse(await readFile(resolve(flags.catalog), "utf8"));
  const modeMap = flags["mode-map"] ? JSON.parse(await readFile(resolve(flags["mode-map"]), "utf8")) : {};
  const dataset = await convertGtfsDirectory(directory, {
    catalog,
    sourceId: flags["source-id"],
    modeMap
  });
  await writeFile(resolve(flags.output), JSON.stringify(dataset, null, 2) + "\n", "utf8");
  console.log("Создан нормализованный набор: " + resolve(flags.output));
  console.log("Маршрутов: " + dataset.routes.length + "; остановок: " + dataset.stops.length +
    "; вариантов движения: " + dataset.patterns.length + "; пересадок: " + dataset.transfers.length);
  for (const warning of dataset.metadata.warnings) console.warn("Предупреждение: " + warning);
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(new URL(import.meta.url).pathname)) {
  await main().catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
