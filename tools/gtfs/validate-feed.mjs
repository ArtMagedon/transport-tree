import { readFile } from "node:fs/promises";
import { resolve } from "node:path";

const REQUIRED_FILES = ["agency.txt", "routes.txt", "stops.txt", "trips.txt", "stop_times.txt"];
const REQUIRED_COLUMNS = {
  "agency.txt": ["agency_name", "agency_url", "agency_timezone"],
  "routes.txt": ["route_id", "route_type"],
  "stops.txt": ["stop_id", "stop_name", "stop_lat", "stop_lon"],
  "trips.txt": ["route_id", "service_id", "trip_id"],
  "stop_times.txt": ["trip_id", "arrival_time", "departure_time", "stop_id", "stop_sequence"],
  "shapes.txt": ["shape_id", "shape_pt_lat", "shape_pt_lon", "shape_pt_sequence"],
  "calendar.txt": ["service_id", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday", "sunday", "start_date", "end_date"],
  "calendar_dates.txt": ["service_id", "date", "exception_type"],
  "transfers.txt": ["from_stop_id", "to_stop_id", "transfer_type"]
};

export function parseCsv(text, filename = "GTFS table") {
  const rows = [];
  let row = [];
  let field = "";
  let quoted = false;

  for (let index = 0; index < text.length; index += 1) {
    const char = text[index];
    if (quoted) {
      if (char === '"' && text[index + 1] === '"') {
        field += '"';
        index += 1;
      } else if (char === '"') {
        quoted = false;
      } else {
        field += char;
      }
      continue;
    }

    if (char === '"') {
      if (field.length !== 0) throw new Error(filename + ": quote inside an unquoted field");
      quoted = true;
    } else if (char === ",") {
      row.push(field);
      field = "";
    } else if (char === "\n" || char === "\r") {
      if (char === "\r" && text[index + 1] === "\n") index += 1;
      row.push(field);
      if (!(row.length === 1 && row[0] === "")) rows.push(row);
      row = [];
      field = "";
    } else {
      field += char;
    }
  }

  if (quoted) throw new Error(filename + ": unterminated quoted field");
  if (field.length > 0 || row.length > 0) {
    row.push(field);
    if (!(row.length === 1 && row[0] === "")) rows.push(row);
  }
  if (rows.length === 0) throw new Error(filename + ": table is empty");

  const headers = rows.shift().map((value, index) => index === 0 ? value.replace(/^\uFEFF/, "") : value);
  if (headers.some((value) => value.trim() === "")) throw new Error(filename + ": empty column name");
  if (new Set(headers).size !== headers.length) throw new Error(filename + ": duplicate column name");

  return rows.map((values, rowIndex) => {
    if (values.length !== headers.length) {
      throw new Error(filename + ": row " + (rowIndex + 2) + " has " + values.length + " fields; expected " + headers.length);
    }
    return Object.fromEntries(headers.map((header, index) => [header, values[index]]));
  });
}

function isGtfsDate(value) {
  if (!/^\d{8}$/.test(value ?? "")) return false;
  const year = Number(value.slice(0, 4));
  const month = Number(value.slice(4, 6));
  const day = Number(value.slice(6, 8));
  const date = new Date(Date.UTC(year, month - 1, day));
  return date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day;
}

function isGtfsTime(value) {
  return /^\d{1,}:[0-5]\d:[0-5]\d$/.test(value ?? "");
}

function addUniqueIds(rows, field, label, errors) {
  const ids = new Set();
  for (const [index, row] of rows.entries()) {
    const id = row[field];
    if (!id) {
      errors.push(label + " row " + (index + 2) + " has an empty " + field);
    } else if (ids.has(id)) {
      errors.push(label + " contains duplicate " + field + ": " + id);
    } else {
      ids.add(id);
    }
  }
  return ids;
}

export async function validateGtfsDirectory(directory) {
  const errors = [];
  const warnings = [];
  const tables = {};
  const root = resolve(directory);

  async function loadTable(filename, options = {}) {
    const required = options.required ?? true;
    const requiredColumns = options.requiredColumns ?? [];
    let content;
    try {
      content = await readFile(resolve(root, filename), "utf8");
    } catch (error) {
      if (error.code === "ENOENT") {
        if (required) errors.push("Missing required file: " + filename);
        return null;
      }
      errors.push("Cannot read " + filename + ": " + error.message);
      return null;
    }
    try {
      const rows = parseCsv(content, filename);
      const headers = new Set(content.replace(/^\uFEFF/, "").split(/\r?\n/, 1)[0].split(","));
      for (const column of requiredColumns) {
        if (!headers.has(column)) errors.push(filename + " is missing required column: " + column);
      }
      tables[filename] = rows;
      return rows;
    } catch (error) {
      errors.push(error.message);
      return null;
    }
  }

  for (const filename of REQUIRED_FILES) {
    await loadTable(filename, { requiredColumns: REQUIRED_COLUMNS[filename] });
  }
  const calendar = await loadTable("calendar.txt", { required: false, requiredColumns: REQUIRED_COLUMNS["calendar.txt"] });
  const calendarDates = await loadTable("calendar_dates.txt", { required: false, requiredColumns: REQUIRED_COLUMNS["calendar_dates.txt"] });
  const shapes = await loadTable("shapes.txt", { required: false, requiredColumns: REQUIRED_COLUMNS["shapes.txt"] });
  const transfers = await loadTable("transfers.txt", { required: false, requiredColumns: REQUIRED_COLUMNS["transfers.txt"] });

  if ((!calendar || calendar.length === 0) && (!calendarDates || calendarDates.length === 0)) {
    errors.push("At least one of calendar.txt or calendar_dates.txt must contain service dates");
  }

  const agencies = tables["agency.txt"] ?? [];
  const routes = tables["routes.txt"] ?? [];
  const stops = tables["stops.txt"] ?? [];
  const trips = tables["trips.txt"] ?? [];
  const stopTimes = tables["stop_times.txt"] ?? [];

  if (agencies.length === 0) errors.push("agency.txt must contain at least one agency");
  for (const [index, agency] of agencies.entries()) {
    if (!agency.agency_timezone) {
      errors.push("agency.txt row " + (index + 2) + " has an empty agency_timezone");
    } else {
      try {
        new Intl.DateTimeFormat("en-US", { timeZone: agency.agency_timezone }).format(0);
      } catch {
        errors.push("agency.txt row " + (index + 2) + " has an invalid IANA agency_timezone");
      }
    }
  }
  const routeHeaders = new Set(Object.keys(routes[0] ?? {}));
  if (!routeHeaders.has("route_short_name") && !routeHeaders.has("route_long_name")) {
    errors.push("routes.txt must contain route_short_name or route_long_name");
  }

  const routeIds = addUniqueIds(routes, "route_id", "routes.txt", errors);
  const stopIds = addUniqueIds(stops, "stop_id", "stops.txt", errors);
  const tripIds = addUniqueIds(trips, "trip_id", "trips.txt", errors);

  for (const [index, route] of routes.entries()) {
    if (!/^\d+$/.test(route.route_type ?? "")) errors.push("routes.txt row " + (index + 2) + " has an invalid route_type");
  }

  const stopById = new Map(stops.map((stop) => [stop.stop_id, stop]));
  for (const [index, stop] of stops.entries()) {
    if (stop.parent_station) {
      const parent = stopById.get(stop.parent_station);
      if (!parent) {
        errors.push("stops.txt row " + (index + 2) + " references unknown parent_station " + stop.parent_station);
      } else if (parent.location_type !== "1") {
        errors.push("stops.txt row " + (index + 2) + " parent_station must reference a station with location_type 1");
      }
    }
    const locationType = stop.location_type || "0";
    if (!["0", "1", "2", "3", "4"].includes(locationType)) {
      errors.push("stops.txt row " + (index + 2) + " has an invalid location_type");
    }
    const hasLat = stop.stop_lat !== "";
    const hasLon = stop.stop_lon !== "";
    if (hasLat !== hasLon) {
      errors.push("stops.txt row " + (index + 2) + " must provide both stop_lat and stop_lon or neither");
      continue;
    }
    if (locationType !== "3" && locationType !== "4" && !hasLat) {
      errors.push("stops.txt row " + (index + 2) + " requires coordinates for location_type " + locationType);
      continue;
    }
    if (hasLat) {
      const lat = Number(stop.stop_lat);
      const lon = Number(stop.stop_lon);
      if (!Number.isFinite(lat) || lat < -90 || lat > 90) {
        errors.push("stops.txt row " + (index + 2) + " has an invalid stop_lat");
      }
      if (!Number.isFinite(lon) || lon < -180 || lon > 180) {
        errors.push("stops.txt row " + (index + 2) + " has an invalid stop_lon");
      }
    }
  }

  const serviceIds = new Set();
  for (const [index, service] of (calendar ?? []).entries()) {
    if (!service.service_id) errors.push("calendar.txt row " + (index + 2) + " has an empty service_id");
    if (serviceIds.has(service.service_id)) errors.push("calendar.txt contains duplicate service_id " + service.service_id);
    serviceIds.add(service.service_id);
    for (const day of ["monday", "tuesday", "wednesday", "thursday", "friday", "saturday", "sunday"]) {
      if (service[day] !== "0" && service[day] !== "1") {
        errors.push("calendar.txt row " + (index + 2) + " has an invalid " + day + " flag");
      }
    }
    if (!isGtfsDate(service.start_date) || !isGtfsDate(service.end_date) || service.start_date > service.end_date) {
      errors.push("calendar.txt row " + (index + 2) + " has an invalid date range");
    }
  }
  const calendarServiceIds = new Set(serviceIds);
  const weeklyServiceIds = new Set((calendar ?? []).filter((service) =>
    ["monday", "tuesday", "wednesday", "thursday", "friday", "saturday", "sunday"].some((day) => service[day] === "1")
  ).map((service) => service.service_id));
  const includedExceptionServiceIds = new Set();

  const exceptions = new Set();
  for (const [index, service] of (calendarDates ?? []).entries()) {
    if (!service.service_id) errors.push("calendar_dates.txt row " + (index + 2) + " has an empty service_id");
    serviceIds.add(service.service_id);
    if (!isGtfsDate(service.date)) errors.push("calendar_dates.txt row " + (index + 2) + " has an invalid date");
    if (service.exception_type !== "1" && service.exception_type !== "2") {
      errors.push("calendar_dates.txt row " + (index + 2) + " has an invalid exception_type");
    }
    if (service.exception_type === "1") includedExceptionServiceIds.add(service.service_id);
    const key = service.service_id + ":" + service.date;
    if (exceptions.has(key)) errors.push("calendar_dates.txt contains a duplicate service/date pair: " + key);
    exceptions.add(key);
  }

  const tripShapeIds = new Map();
  for (const [index, trip] of trips.entries()) {
    if (!routeIds.has(trip.route_id)) errors.push("trips.txt row " + (index + 2) + " references unknown route_id " + trip.route_id);
    if (!serviceIds.has(trip.service_id)) {
      errors.push("trips.txt row " + (index + 2) + " references unknown service_id " + trip.service_id);
    } else if (!weeklyServiceIds.has(trip.service_id) && !includedExceptionServiceIds.has(trip.service_id)) {
      errors.push("trips.txt row " + (index + 2) + " references service_id " + trip.service_id + " with no active service dates");
    }
    tripShapeIds.set(trip.trip_id, trip.shape_id || "");
  }

  const stopSequencesByTrip = new Map();
  const stopTimesByTrip = new Map();
  for (const [index, stopTime] of stopTimes.entries()) {
    if (!tripIds.has(stopTime.trip_id)) errors.push("stop_times.txt row " + (index + 2) + " references unknown trip_id " + stopTime.trip_id);
    const referencedStop = stopById.get(stopTime.stop_id);
    if (!referencedStop) {
      errors.push("stop_times.txt row " + (index + 2) + " references unknown stop_id " + stopTime.stop_id);
    } else if (referencedStop.location_type && referencedStop.location_type !== "0") {
      errors.push("stop_times.txt row " + (index + 2) + " references a non-platform stop_id " + stopTime.stop_id);
    }

    const hasArrival = stopTime.arrival_time !== "";
    const hasDeparture = stopTime.departure_time !== "";
    if (hasArrival && !isGtfsTime(stopTime.arrival_time)) {
      errors.push("stop_times.txt row " + (index + 2) + " has an invalid arrival_time");
    }
    if (hasDeparture && !isGtfsTime(stopTime.departure_time)) {
      errors.push("stop_times.txt row " + (index + 2) + " has an invalid departure_time");
    }
    const timepoint = stopTime.timepoint === "" || stopTime.timepoint === undefined ? "1" : stopTime.timepoint;
    if (timepoint !== "0" && timepoint !== "1") {
      errors.push("stop_times.txt row " + (index + 2) + " has an invalid timepoint");
    } else if (timepoint === "1" && (!hasArrival || !hasDeparture)) {
      errors.push("stop_times.txt row " + (index + 2) + " requires both times for an exact timepoint");
    }

    const sequence = Number(stopTime.stop_sequence);
    if (!Number.isInteger(sequence) || sequence < 0) {
      errors.push("stop_times.txt row " + (index + 2) + " has an invalid stop_sequence");
    } else {
      const sequenceSet = stopSequencesByTrip.get(stopTime.trip_id) ?? new Set();
      if (sequenceSet.has(sequence)) {
        errors.push("stop_times.txt contains duplicate stop_sequence " + sequence + " for trip " + stopTime.trip_id);
      }
      sequenceSet.add(sequence);
      stopSequencesByTrip.set(stopTime.trip_id, sequenceSet);
    }
    const tripRows = stopTimesByTrip.get(stopTime.trip_id) ?? [];
    tripRows.push({ ...stopTime, _sequence: sequence });
    stopTimesByTrip.set(stopTime.trip_id, tripRows);
  }
  for (const [tripId, rows] of stopTimesByTrip.entries()) {
    rows.sort((a, b) => a._sequence - b._sequence);
    if (rows.length < 2) errors.push("Trip " + tripId + " has fewer than two stop_times rows");
    if (rows.length > 0) {
      const first = rows[0];
      const last = rows.at(-1);
      if (!first.arrival_time) errors.push("Trip " + tripId + " has no arrival_time at its first stop");
      if (!last.arrival_time) errors.push("Trip " + tripId + " has no arrival_time at its last stop");
      for (const [index, row] of rows.entries()) {
        if (!row.arrival_time && !row.departure_time && (index === 0 || index === rows.length - 1)) {
          errors.push("Trip " + tripId + " has missing endpoint time");
        }
      }
    }
  }
  if (stopTimes.length === 0) errors.push("stop_times.txt must contain at least one stop time");

  if (transfers) {
    for (const [index, transfer] of transfers.entries()) {
      if (!stopIds.has(transfer.from_stop_id)) errors.push("transfers.txt row " + (index + 2) + " references unknown from_stop_id " + transfer.from_stop_id);
      if (!stopIds.has(transfer.to_stop_id)) errors.push("transfers.txt row " + (index + 2) + " references unknown to_stop_id " + transfer.to_stop_id);
      if (!/^[0-5]$/.test(transfer.transfer_type ?? "")) errors.push("transfers.txt row " + (index + 2) + " has an invalid transfer_type");
      if (transfer.min_transfer_time !== "" && transfer.min_transfer_time !== undefined &&
          (!Number.isInteger(Number(transfer.min_transfer_time)) || Number(transfer.min_transfer_time) < 0)) {
        errors.push("transfers.txt row " + (index + 2) + " has an invalid min_transfer_time");
      }
      if (transfer.transfer_type === "2" && transfer.min_transfer_time === "") {
        errors.push("transfers.txt row " + (index + 2) + " requires min_transfer_time for transfer_type 2");
      }
    }
  }

  const shapeIds = new Set();
  if (shapes && shapes.length > 0) {
    const shapeSequencesById = new Map();
    const pointCountByShape = new Map();
    for (const [index, point] of shapes.entries()) {
      if (!point.shape_id) errors.push("shapes.txt row " + (index + 2) + " has an empty shape_id");
      const lat = Number(point.shape_pt_lat);
      const lon = Number(point.shape_pt_lon);
      const sequence = Number(point.shape_pt_sequence);
      if (point.shape_pt_lat === "" || !Number.isFinite(lat) || lat < -90 || lat > 90) {
        errors.push("shapes.txt row " + (index + 2) + " has an invalid shape_pt_lat");
      }
      if (point.shape_pt_lon === "" || !Number.isFinite(lon) || lon < -180 || lon > 180) {
        errors.push("shapes.txt row " + (index + 2) + " has an invalid shape_pt_lon");
      }
      if (!Number.isInteger(sequence) || sequence < 0) errors.push("shapes.txt row " + (index + 2) + " has an invalid shape_pt_sequence");
      if (Number.isInteger(sequence) && sequence >= 0) {
        const sequenceSet = shapeSequencesById.get(point.shape_id) ?? new Set();
        if (sequenceSet.has(sequence)) {
          errors.push("shapes.txt contains duplicate shape_pt_sequence " + sequence + " for shape " + point.shape_id);
        }
        sequenceSet.add(sequence);
        shapeSequencesById.set(point.shape_id, sequenceSet);
      }
      pointCountByShape.set(point.shape_id, (pointCountByShape.get(point.shape_id) ?? 0) + 1);
      shapeIds.add(point.shape_id);
    }
    for (const [shapeId, count] of pointCountByShape.entries()) {
      if (count < 2) warnings.push("Shape " + shapeId + " has fewer than two geometry points");
    }
  } else {
    warnings.push("shapes.txt is missing or empty; route geometry cannot be displayed");
  }

  let tripsWithShapes = 0;
  const usableShapeIds = new Set();
  if (shapes && shapes.length > 0) {
    const pointCounts = new Map();
    for (const point of shapes) pointCounts.set(point.shape_id, (pointCounts.get(point.shape_id) ?? 0) + 1);
    for (const [shapeId, count] of pointCounts.entries()) if (count >= 2) usableShapeIds.add(shapeId);
  }
  for (const [tripId, shapeId] of tripShapeIds.entries()) {
    if (!shapeId) {
      warnings.push("Trip " + tripId + " has no shape_id");
    } else if (usableShapeIds.has(shapeId)) {
      tripsWithShapes += 1;
    } else {
      warnings.push("Trip " + tripId + " has no usable matching shape_id in shapes.txt");
    }
  }
  const shapeCoverage = trips.length === 0 ? 0 : tripsWithShapes / trips.length;
  const hasCompleteMapCoverage = shapeCoverage === 1 && shapes !== null && shapes.length > 0;
  const report = {
    ok: errors.length === 0,
    readyForTransportTreeMap: errors.length === 0 && hasCompleteMapCoverage,
    counts: {
      agencies: agencies.length,
      routes: routes.length,
      stops: stops.length,
      trips: trips.length,
      stopTimes: stopTimes.length,
      shapes: shapeIds.size,
      services: serviceIds.size
    },
    coverage: {
      stopCoordinates: stops.length > 0 && errors.every((error) => !error.startsWith("stops.txt")),
      stopSequences: stopTimes.length > 0 && errors.every((error) => !error.startsWith("stop_times.txt")),
      serviceCalendar: serviceIds.size > 0,
      routeGeometry: hasCompleteMapCoverage,
      tripShapeCoverage: Number(shapeCoverage.toFixed(4))
    },
    errors,
    warnings
  };
  return report;
}

async function main() {
  const directory = process.argv[2];
  if (!directory) {
    console.error("Usage: node tools/gtfs/validate-feed.mjs <unpacked-gtfs-directory>");
    process.exitCode = 2;
    return;
  }
  const report = await validateGtfsDirectory(directory);
  console.log(JSON.stringify(report, null, 2));
  if (!report.readyForTransportTreeMap) process.exitCode = 1;
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(new URL(import.meta.url).pathname)) {
  await main();
}
