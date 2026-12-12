import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseCsv, validateGtfsDirectory } from "./validate-feed.mjs";

const FIXTURE = {
  "agency.txt": [
    "agency_name,agency_url,agency_timezone",
    '"Transit, Moscow",https://example.invalid,Europe/Moscow'
  ].join("\n") + "\n",
  "routes.txt": [
    "route_id,route_short_name,route_type",
    "R1,1,3"
  ].join("\n") + "\n",
  "stops.txt": [
    "stop_id,stop_name,stop_lat,stop_lon",
    'S1,"Stop, One",55.7500,37.6100',
    "S2,Stop Two,55.7600,37.6200"
  ].join("\n") + "\n",
  "trips.txt": [
    "route_id,service_id,trip_id,shape_id",
    "R1,WEEKDAY,T1,SH1"
  ].join("\n") + "\n",
  "stop_times.txt": [
    "trip_id,arrival_time,departure_time,stop_id,stop_sequence",
    "T1,08:00:00,08:00:00,S1,1",
    "T1,08:10:00,08:10:00,S2,2"
  ].join("\n") + "\n",
  "calendar.txt": [
    "service_id,monday,tuesday,wednesday,thursday,friday,saturday,sunday,start_date,end_date",
    "WEEKDAY,1,1,1,1,1,0,0,20261201,20261231"
  ].join("\n") + "\n",
  "shapes.txt": [
    "shape_id,shape_pt_lat,shape_pt_lon,shape_pt_sequence",
    "SH1,55.7500,37.6100,1",
    "SH1,55.7600,37.6200,2"
  ].join("\n") + "\n"
};

async function makeFeed(t, overrides = {}) {
  const directory = await mkdtemp(join(tmpdir(), "transport-tree-gtfs-"));
  await mkdir(directory, { recursive: true });
  for (const [name, content] of Object.entries({ ...FIXTURE, ...overrides })) {
    if (content !== null) await writeFile(join(directory, name), content, "utf8");
  }
  t.after(() => rm(directory, { recursive: true, force: true }));
  return directory;
}

test("CSV parser supports quoted delimiters, escaped quotes and newlines", () => {
  const rows = parseCsv('name,description\n"Stop, One","says ""hello""\nnext line"\n', "sample.txt");
  assert.equal(rows[0].name, "Stop, One");
  assert.equal(rows[0].description, 'says "hello"\nnext line');
});

test("complete GTFS fixture passes structural and map-coverage checks", async (t) => {
  const directory = await makeFeed(t);
  const report = await validateGtfsDirectory(directory);
  assert.equal(report.ok, true, report.errors.join("\n"));
  assert.equal(report.readyForTransportTreeMap, true, report.warnings.join("\n"));
  assert.equal(report.counts.routes, 1);
  assert.equal(report.counts.stops, 2);
  assert.equal(report.coverage.routeGeometry, true);
});

test("a feed without calendar or calendar_dates is rejected", async (t) => {
  const directory = await makeFeed(t, { "calendar.txt": null });
  const report = await validateGtfsDirectory(directory);
  assert.equal(report.ok, false);
  assert.ok(report.errors.some((message) => message.includes("calendar.txt or calendar_dates.txt")));
});

test("unknown stop references in stop_times are rejected", async (t) => {
  const directory = await makeFeed(t, {
    "stop_times.txt": [
      "trip_id,arrival_time,departure_time,stop_id,stop_sequence",
      "T1,08:00:00,08:00:00,MISSING,1",
      "T1,08:10:00,08:10:00,S2,2"
    ].join("\n") + "\n"
  });
  const report = await validateGtfsDirectory(directory);
  assert.equal(report.ok, false);
  assert.ok(report.errors.some((message) => message.includes("unknown stop_id MISSING")));
});

test("a structurally valid feed without shapes is not map-ready", async (t) => {
  const directory = await makeFeed(t, { "shapes.txt": null });
  const report = await validateGtfsDirectory(directory);
  assert.equal(report.ok, true);
  assert.equal(report.readyForTransportTreeMap, false);
  assert.equal(report.coverage.routeGeometry, false);
});

test("invalid coordinates and calendar dates are rejected", async (t) => {
  const directory = await makeFeed(t, {
    "stops.txt": [
      "stop_id,stop_name,stop_lat,stop_lon",
      "S1,Stop One,95,37.6100",
      "S2,Stop Two,55.7600,37.6200"
    ].join("\n") + "\n",
    "calendar.txt": [
      "service_id,monday,tuesday,wednesday,thursday,friday,saturday,sunday,start_date,end_date",
      "WEEKDAY,1,1,1,1,1,0,0,20260231,20261231"
    ].join("\n") + "\n"
  });
  const report = await validateGtfsDirectory(directory);
  assert.equal(report.ok, false);
  assert.ok(report.errors.some((message) => message.includes("invalid stop_lat")));
  assert.ok(report.errors.some((message) => message.includes("invalid date range")));
});

test("physical row order does not affect stop and shape sequence validity", async (t) => {
  const reversedStops = [
    "trip_id,arrival_time,departure_time,stop_id,stop_sequence",
    "T1,08:10:00,08:10:00,S2,2",
    "T1,08:00:00,08:00:00,S1,1"
  ].join("\n") + "\n";
  const reversedShapes = [
    "shape_id,shape_pt_lat,shape_pt_lon,shape_pt_sequence",
    "SH1,55.7600,37.6200,2",
    "SH1,55.7500,37.6100,1"
  ].join("\n") + "\n";
  const directory = await makeFeed(t, {
    "stop_times.txt": reversedStops,
    "shapes.txt": reversedShapes
  });
  const report = await validateGtfsDirectory(directory);
  assert.equal(report.ok, true, report.errors.join("\n"));
  assert.equal(report.readyForTransportTreeMap, true, report.warnings.join("\n"));
});

test("duplicate stop and shape sequence keys are rejected", async (t) => {
  const directory = await makeFeed(t, {
    "stop_times.txt": [
      "trip_id,arrival_time,departure_time,stop_id,stop_sequence",
      "T1,08:00:00,08:00:00,S1,1",
      "T1,08:10:00,08:10:00,S2,1"
    ].join("\n") + "\n",
    "shapes.txt": [
      "shape_id,shape_pt_lat,shape_pt_lon,shape_pt_sequence",
      "SH1,55.7500,37.6100,1",
      "SH1,55.7600,37.6200,1"
    ].join("\n") + "\n"
  });
  const report = await validateGtfsDirectory(directory);
  assert.equal(report.ok, false);
  assert.ok(report.errors.some((message) => message.includes("duplicate stop_sequence")));
  assert.ok(report.errors.some((message) => message.includes("duplicate shape_pt_sequence")));
});

test("invalid non-empty time values are rejected independently", async (t) => {
  const directory = await makeFeed(t, {
    "stop_times.txt": [
      "trip_id,arrival_time,departure_time,stop_id,stop_sequence",
      "T1,not-a-time,08:00:00,S1,1",
      "T1,08:10:00,not-a-time,S2,2"
    ].join("\n") + "\n"
  });
  const report = await validateGtfsDirectory(directory);
  assert.equal(report.ok, false);
  assert.ok(report.errors.some((message) => message.includes("invalid arrival_time")));
  assert.ok(report.errors.some((message) => message.includes("invalid departure_time")));
});


test("allows coordinate-free generic nodes and boarding areas when they are not served stop_times", async (t) => {
  const directory = await makeFeed(t, {
    "stops.txt": [
      "stop_id,stop_name,stop_lat,stop_lon,location_type",
      "S1,Platform One,55.7500,37.6100,0",
      "S2,Platform Two,55.7600,37.6200,0",
      "N1,Generic node,,,3",
      "B1,Boarding area,,,4"
    ].join("\n") + "\n"
  });
  const report = await validateGtfsDirectory(directory);
  assert.equal(report.ok, true, report.errors.join("\n"));
  assert.equal(report.readyForTransportTreeMap, true, report.warnings.join("\n"));
});

test("requires coordinates for stops used by stop_times and permits missing intermediate times", async (t) => {
  const directory = await makeFeed(t, {
    "stops.txt": [
      "stop_id,stop_name,stop_lat,stop_lon,location_type",
      "S1,Stop One,55.7500,37.6100,0",
      "S2,Stop Two,55.7550,37.6150,0",
      "S3,Stop Three,55.7600,37.6200,0"
    ].join("\n") + "\n",
    "stop_times.txt": [
      "trip_id,arrival_time,departure_time,stop_id,stop_sequence,timepoint",
      "T1,08:00:00,08:00:00,S1,1,1",
      "T1,,,S2,2,0",
      "T1,08:20:00,08:20:00,S3,3,1"
    ].join("\n") + "\n",
    "shapes.txt": [
      "shape_id,shape_pt_lat,shape_pt_lon,shape_pt_sequence",
      "SH1,55.7500,37.6100,1",
      "SH1,55.7550,37.6150,2",
      "SH1,55.7600,37.6200,3"
    ].join("\n") + "\n"
  });
  const report = await validateGtfsDirectory(directory);
  assert.equal(report.ok, true, report.errors.join("\n"));
  assert.equal(report.readyForTransportTreeMap, true, report.warnings.join("\n"));
});

test("date-only service with removal exceptions but no included dates is rejected", async (t) => {
  const directory = await makeFeed(t, {
    "calendar.txt": null,
    "calendar_dates.txt": [
      "service_id,date,exception_type",
      "WEEKDAY,20261205,2"
    ].join("\n") + "\n"
  });
  const report = await validateGtfsDirectory(directory);
  assert.equal(report.ok, false);
  assert.ok(report.errors.some((message) => message.includes("no active service dates")));
});

test("GTFS times may use a one-digit or extended hour field", async (t) => {
  const directory = await makeFeed(t, {
    "stop_times.txt": [
      "trip_id,arrival_time,departure_time,stop_id,stop_sequence",
      "T1,8:00:00,8:00:00,S1,1",
      "T1,100:10:00,100:10:00,S2,2"
    ].join("\n") + "\n"
  });
  const report = await validateGtfsDirectory(directory);
  assert.equal(report.ok, true, report.errors.join("\n"));
});


test("minimum-time transfers require a non-negative min_transfer_time", async (t) => {
  const directory = await makeFeed(t, {
    "transfers.txt": [
      "from_stop_id,to_stop_id,transfer_type,min_transfer_time",
      "S1,S2,2,"
    ].join("\n") + "\n"
  });
  const report = await validateGtfsDirectory(directory);
  assert.equal(report.ok, false);
  assert.ok(report.errors.some((message) => message.includes("requires min_transfer_time")));
});


test("exact GTFS timepoints require both times and endpoint arrival times", async (t) => {
  const directory = await makeFeed(t, {
    "stop_times.txt": [
      "trip_id,arrival_time,departure_time,stop_id,stop_sequence,timepoint",
      "T1,08:00:00,,S1,1,1",
      "T1,08:10:00,08:10:00,S2,2,1"
    ].join("\n") + "\n"
  });
  const report = await validateGtfsDirectory(directory);
  assert.equal(report.ok, false);
  assert.ok(report.errors.some((message) => message.includes("requires both times for an exact timepoint")));
});
