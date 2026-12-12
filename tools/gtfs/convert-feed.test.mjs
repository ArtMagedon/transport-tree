import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { convertGtfsDirectory } from "./convert-feed.mjs";

const FEED = {
  "agency.txt": [
    "agency_name,agency_url,agency_timezone",
    "Moscow Transport,https://example.invalid,Europe/Moscow"
  ].join("\n") + "\n",
  "routes.txt": [
    "route_id,route_short_name,route_long_name,route_type,route_color",
    "R1,1,Test route,3,FF0000"
  ].join("\n") + "\n",
  "stops.txt": [
    "stop_id,stop_name,stop_lat,stop_lon,location_type",
    "S1,Stop One,55.7500,37.6100,0",
    "S2,Stop Two,55.7600,37.6200,0"
  ].join("\n") + "\n",
  "trips.txt": [
    "route_id,service_id,trip_id,shape_id,direction_id,trip_headsign",
    "R1,WEEKDAY,T1,SH1,0,Terminal B",
    "R1,WEEKDAY,T2,SH1,0,Terminal B"
  ].join("\n") + "\n",
  "stop_times.txt": [
    "trip_id,arrival_time,departure_time,stop_id,stop_sequence",
    "T1,06:00:00,06:00:00,S1,1",
    "T1,06:10:00,06:10:00,S2,2",
    "T2,24:00:00,24:00:00,S1,1",
    "T2,24:10:00,24:10:00,S2,2"
  ].join("\n") + "\n",
  "calendar.txt": [
    "service_id,monday,tuesday,wednesday,thursday,friday,saturday,sunday,start_date,end_date",
    "WEEKDAY,1,1,1,1,1,0,0,20261201,20261231"
  ].join("\n") + "\n",
  "shapes.txt": [
    "shape_id,shape_pt_lat,shape_pt_lon,shape_pt_sequence",
    "SH1,55.7500,37.6100,1",
    "SH1,55.7600,37.6200,2"
  ].join("\n") + "\n",
  "transfers.txt": [
    "from_stop_id,to_stop_id,transfer_type,min_transfer_time",
    "S1,S2,0,",
    "S1,S2,1,",
    "S1,S2,2,120",
    "S1,S2,3,",
    "S1,S2,4,"
  ].join("\n") + "\n"
};

function eligibleCatalog() {
  return {
    schemaVersion: 1,
    importPolicy: { requiredCoverage: ["routeGeometry", "stopCoordinates", "routeStopSequence", "tripSchedules", "serviceCalendar"] },
    sources: [{
      id: "official-test-feed",
      authority: "official",
      title: "Test official feed",
      publisher: "Test authority",
      url: "https://transport.mos.ru/data/gtfs.zip",
      documentDate: "2026-12-01",
      reviewedAt: "2026-12-12",
      format: "GTFS ZIP",
      structuredDataStatus: "yes",
      coverage: {
        routeGeometry: true,
        stopCoordinates: true,
        routeStopSequence: true,
        tripSchedules: true,
        serviceCalendar: true
      },
      licence: { status: "verified", name: "CC BY 4.0" },
      import: { status: "eligible" }
    }]
  };
}

async function makeFeed(t, overrides = {}) {
  const directory = await mkdtemp(join(tmpdir(), "transport-tree-converter-"));
  await mkdir(directory, { recursive: true });
  for (const [filename, value] of Object.entries({ ...FEED, ...overrides })) {
    if (value !== null) await writeFile(join(directory, filename), value, "utf8");
  }
  t.after(() => rm(directory, { recursive: true, force: true }));
  return directory;
}

test("converts grouped trips to stable normalized route, pattern and stop records", async (t) => {
  const directory = await makeFeed(t);
  const options = { catalog: eligibleCatalog(), sourceId: "official-test-feed" };
  const first = await convertGtfsDirectory(directory, options);
  const second = await convertGtfsDirectory(directory, options);

  assert.equal(first.source.official, true);
  assert.equal(first.source.license, "CC BY 4.0");
  assert.equal(first.routes.length, 1);
  assert.equal(first.stops.length, 2);
  assert.equal(first.patterns.length, 1);
  assert.equal(first.patterns[0].metadata.tripCount, 2);
  assert.equal(first.patterns[0].serviceStart, "06:00:00");
  assert.equal(first.patterns[0].serviceEnd, "24:10:00");
  assert.deepEqual(first.routeStops.map((item) => item.sequence), [0, 1]);
  assert.equal(first.patterns[0].geometry.coordinates.length, 2);
  assert.equal(first.trips.length, 2);
  assert.equal(first.tripStopTimes.length, 4);
  const overnightTrip = first.trips.find((trip) => trip.metadata.gtfsTripId === "T2");
  assert.equal(overnightTrip.startTime, "24:00:00");
  assert.equal(overnightTrip.endTime, "24:10:00");
  const overnightStops = first.tripStopTimes.filter((item) => item.tripId === overnightTrip.id);
  assert.deepEqual(overnightStops.map((item) => item.arrivalTime), ["24:00:00", "24:10:00"]);
  assert.equal(first.trips[0].id, second.trips[0].id);
  assert.equal(first.routes[0].officialColor, "#FF0000");
  assert.equal(first.routes[0].modeId, "bus");
  assert.equal(first.routes[0].id, second.routes[0].id);
  assert.equal(first.patterns[0].id, second.patterns[0].id);
  assert.deepEqual(first.patterns[0].serviceCalendar.days, ["mon", "tue", "wed", "thu", "fri"]);
});

test("rejects a catalogue entry which is not import-eligible", async (t) => {
  const directory = await makeFeed(t);
  const catalog = eligibleCatalog();
  catalog.sources[0].import.status = "blocked";
  await assert.rejects(
    convertGtfsDirectory(directory, { catalog, sourceId: "official-test-feed" }),
    /статус импорта должен быть eligible/
  );
});

test("rejects a source without a verified reuse licence", async (t) => {
  const directory = await makeFeed(t);
  const catalog = eligibleCatalog();
  catalog.sources[0].licence.status = "unverified";
  await assert.rejects(
    convertGtfsDirectory(directory, { catalog, sourceId: "official-test-feed" }),
    /лицензия на повторное использование не подтверждена/
  );
});

test("ambiguous GTFS rail route types require an explicit route mapping", async (t) => {
  const directory = await makeFeed(t, {
    "routes.txt": [
      "route_id,route_short_name,route_long_name,route_type",
      "RAIL-1,1,Rail route,2"
    ].join("\n") + "\n",
    "trips.txt": [
      "route_id,service_id,trip_id,shape_id,direction_id,trip_headsign",
      "RAIL-1,WEEKDAY,T1,SH1,0,Terminal B",
      "RAIL-1,WEEKDAY,T2,SH1,0,Terminal B"
    ].join("\n") + "\n"
  });
  await assert.rejects(
    convertGtfsDirectory(directory, { catalog: eligibleCatalog(), sourceId: "official-test-feed" }),
    /нет однозначного соответствия/
  );
  const converted = await convertGtfsDirectory(directory, {
    catalog: eligibleCatalog(),
    sourceId: "official-test-feed",
    modeMap: { routeOverrides: { "RAIL-1": "mcc" } }
  });
  assert.equal(converted.routes[0].modeId, "mcc");
});

test("maps explicit transfer rules and omits impossible or in-seat transfers", async (t) => {
  const directory = await makeFeed(t);
  const converted = await convertGtfsDirectory(directory, {
    catalog: eligibleCatalog(),
    sourceId: "official-test-feed"
  });
  assert.equal(converted.transfers.length, 3);
  assert.ok(converted.transfers.every((item) => item.metadata.distanceMethod === "haversine-straight-line"));
  assert.ok(converted.transfers.every((item) => item.distanceM > 0));
  assert.ok(converted.transfers.some((item) => item.type === "minimum_time" && item.durationSeconds === 120));
  assert.equal(converted.metadata.warnings.length, 2);
});

test("date-only service exceptions are retained without inventing weekly operating days", async (t) => {
  const directory = await makeFeed(t, {
    "calendar.txt": null,
    "calendar_dates.txt": [
      "service_id,date,exception_type",
      "DATE_ONLY,20261205,1"
    ].join("\n") + "\n",
    "trips.txt": [
      "route_id,service_id,trip_id,shape_id",
      "R1,DATE_ONLY,T1,SH1"
    ].join("\n") + "\n",
    "stop_times.txt": [
      "trip_id,arrival_time,departure_time,stop_id,stop_sequence",
      "T1,06:00:00,06:00:00,S1,1",
      "T1,06:10:00,06:10:00,S2,2"
    ].join("\n") + "\n"
  });
  const converted = await convertGtfsDirectory(directory, {
    catalog: eligibleCatalog(),
    sourceId: "official-test-feed"
  });
  assert.deepEqual(converted.patterns[0].serviceCalendar.days, []);
  assert.deepEqual(converted.patterns[0].serviceCalendar.addedDates, ["2026-12-05"]);
});


test("rejects an official catalogue entry whose primary URL is outside the mos.ru domain", async (t) => {
  const directory = await makeFeed(t);
  const catalog = eligibleCatalog();
  catalog.sources[0].url = "https://example.invalid/gtfs.zip";
  await assert.rejects(
    convertGtfsDirectory(directory, { catalog, sourceId: "official-test-feed" }),
    /домену mos.ru/
  );
});

test("rejects feeds whose agencies declare conflicting time zones", async (t) => {
  const directory = await makeFeed(t, {
    "agency.txt": [
      "agency_name,agency_url,agency_timezone,agency_id",
      "Moscow Transport,https://example.invalid,Europe/Moscow,A1",
      "Other Agency,https://example.invalid,Europe/London,A2"
    ].join("\n") + "\n",
    "routes.txt": [
      "route_id,route_short_name,route_type,agency_id",
      "R1,1,3,A1"
    ].join("\n") + "\n"
  });
  await assert.rejects(
    convertGtfsDirectory(directory, { catalog: eligibleCatalog(), sourceId: "official-test-feed" }),
    /единая часовая зона/
  );
});


test("includes parent station records referenced by served platforms", async (t) => {
  const directory = await makeFeed(t, {
    "stops.txt": [
      "stop_id,stop_name,stop_lat,stop_lon,location_type,parent_station",
      "S1,Platform One,55.7500,37.6100,0,ST1",
      "S2,Platform Two,55.7600,37.6200,0,ST1",
      "ST1,Station One,55.7550,37.6150,1,"
    ].join("\n") + "\n"
  });
  const converted = await convertGtfsDirectory(directory, {
    catalog: eligibleCatalog(),
    sourceId: "official-test-feed"
  });
  assert.equal(converted.stops.length, 3);
  const platform = converted.stops.find((stop) => stop.metadata.gtfsStopId === "S1");
  const station = converted.stops.find((stop) => stop.metadata.gtfsStopId === "ST1");
  assert.equal(platform.parentStationId, station.id);
  assert.equal(converted.routeStops.length, 2);
  assert.ok(converted.routeStops.every((item) => item.stopId !== station.id));
});


test("preserves interpolated stop times, pickup/drop-off policy and timepoint flags", async (t) => {
  const directory = await makeFeed(t, {
    "stops.txt": [
      "stop_id,stop_name,stop_lat,stop_lon,location_type",
      "S1,Stop One,55.7500,37.6100,0",
      "S2,Stop Two,55.7550,37.6150,0",
      "S3,Stop Three,55.7600,37.6200,0"
    ].join("\n") + "\n",
    "trips.txt": [
      "route_id,service_id,trip_id,shape_id,direction_id,trip_headsign",
      "R1,WEEKDAY,T1,SH1,0,Terminal B"
    ].join("\n") + "\n",
    "stop_times.txt": [
      "trip_id,arrival_time,departure_time,stop_id,stop_sequence,pickup_type,drop_off_type,timepoint",
      "T1,06:00:00,06:00:00,S1,1,0,0,1",
      "T1,,,S2,2,1,2,0",
      "T1,06:20:00,06:20:00,S3,3,0,0,1"
    ].join("\n") + "\n",
    "shapes.txt": [
      "shape_id,shape_pt_lat,shape_pt_lon,shape_pt_sequence",
      "SH1,55.7500,37.6100,1",
      "SH1,55.7550,37.6150,2",
      "SH1,55.7600,37.6200,3"
    ].join("\n") + "\n"
  });
  const converted = await convertGtfsDirectory(directory, {
    catalog: eligibleCatalog(),
    sourceId: "official-test-feed"
  });
  assert.equal(converted.tripStopTimes.length, 3);
  assert.equal(converted.tripStopTimes[1].arrivalTime, null);
  assert.equal(converted.tripStopTimes[1].departureTime, null);
  assert.equal(converted.tripStopTimes[1].pickupType, 1);
  assert.equal(converted.tripStopTimes[1].dropOffType, 2);
  assert.equal(converted.tripStopTimes[1].timepoint, false);
});


test("rejects a valid but non-Moscow agency timezone", async (t) => {
  const directory = await makeFeed(t, {
    "agency.txt": [
      "agency_name,agency_url,agency_timezone",
      "Moscow Transport,https://example.invalid,Europe/London"
    ].join("\n") + "\n"
  });
  await assert.rejects(
    convertGtfsDirectory(directory, { catalog: eligibleCatalog(), sourceId: "official-test-feed" }),
    /agency_timezone=Europe\/Moscow/
  );
});
