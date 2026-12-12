import test from 'node:test';
import assert from 'node:assert/strict';
import { validateDataset, importDataset } from '../src/importer.js';

const validDataset = () => ({
  source: { id: 'official-demo', name: 'Official dataset fixture', url: 'https://example.gov/data', license: 'CC-BY', official: true, updatedAt: '2026-12-01T00:00:00Z' },
  modes: [{ id: 'bus', name: 'Bus', color: '#1d9a64' }],
  routes: [{ id: 'r1', shortName: '1', modeId: 'bus' }],
  stops: [{ id: 's1', name: 'Stop 1', lon: 37.6, lat: 55.7 }],
  patterns: [{ id: 'p1', routeId: 'r1', geometry: { type: 'LineString', coordinates: [[37.6,55.7],[37.7,55.8]] } }],
  routeStops: [{ patternId: 'p1', stopId: 's1', sequence: 0 }],
  transfers: []
});

test('accepts a structurally valid normalized dataset', () => {
  assert.deepEqual(validateDataset(validDataset()), { valid: true, errors: [] });
});

test('rejects invalid coordinates and broken references', () => {
  const dataset = validDataset();
  dataset.stops[0].lon = 380;
  dataset.routeStops[0].patternId = 'missing';
  const result = validateDataset(dataset);
  assert.equal(result.valid, false);
  assert.ok(result.errors.some((error) => error.includes('Некорректная остановка')));
  assert.ok(result.errors.some((error) => error.includes('routeStops')));
});

test('rejects unrecognized transport mode', () => {
  const dataset = validDataset();
  dataset.modes[0].id = 'flying-car';
  const result = validateDataset(dataset);
  assert.equal(result.valid, false);
  assert.ok(result.errors.some((error) => error.includes('Неизвестный тип транспорта')));
});

test('imports arrays with batched SQL statements in one transaction', async () => {
  const calls = [];
  const client = { query: async (sql, params = []) => { calls.push({ sql, params }); return { rows: [] }; }, release() {} };
  const database = { connect: async () => client, query: async () => ({ rows: [] }) };
  const dataset = validDataset();
  dataset.stops.push({ id: 's2', name: 'Stop 2', lon: 37.61, lat: 55.71 });
  dataset.routeStops.push({ patternId: 'p1', stopId: 's2', sequence: 1 });
  dataset.transfers.push({ id: 'walk-1', fromStopId: 's1', toStopId: 's2', distanceM: 120 });
  dataset.trips = [{ id: 'trip-1', routeId: 'r1', patternId: 'p1', serviceId: 'WEEKDAY', startTime: '24:00:00', endTime: '24:10:00' }];
  dataset.tripStopTimes = [
    { tripId: 'trip-1', stopId: 's1', sequence: 0, arrivalTime: '24:00:00', departureTime: '24:00:00' },
    { tripId: 'trip-1', stopId: 's2', sequence: 1, arrivalTime: '24:10:00', departureTime: '24:10:00' }
  ];
  const result = await importDataset(database, dataset);
  assert.equal(result.sourceId, 'official-demo');
  assert.equal(result.counts.routes, 1);
  assert.equal(result.counts.trips, 1);
  assert.equal(result.counts.tripStopTimes, 2);
  assert.ok(calls.some((call) => call.sql.includes('INSERT INTO service_trips')));
  assert.ok(calls.some((call) => call.sql.includes('INSERT INTO trip_stop_times')));
  assert.ok(calls.some((call) => call.sql.includes('jsonb_to_recordset')));
  assert.equal(calls.filter((call) => call.sql.includes('jsonb_to_recordset')).length, 8);
  assert.equal(calls[0].sql, 'BEGIN');
  assert.ok(calls.some((call) => call.sql.includes('DELETE FROM service_trips')));
  assert.ok(calls.some((call) => call.sql.includes('DELETE FROM routes')));
  assert.ok(calls.some((call) => call.sql.includes('DELETE FROM transfers')));
  assert.equal(calls.at(-1).sql, 'COMMIT');
});

test('requires explicitly confirmed official source metadata and fixed surface mode colors', () => {
  const dataset = validDataset();
  dataset.source.official = false;
  dataset.modes[0].color = '#000000';
  const result = validateDataset(dataset);
  assert.equal(result.valid, false);
  assert.ok(result.errors.some((error) => error.includes('source.official=true')));
  assert.ok(result.errors.some((error) => error.includes('Цвет типа bus фиксирован')));
});

test('rejects duplicate route-stop sequence entries and malformed line geometry', () => {
  const dataset = validDataset();
  dataset.routeStops.push({ patternId: 'p1', stopId: 's1', sequence: 0 });
  dataset.patterns[0].geometry.coordinates[1][0] = 999;
  const result = validateDataset(dataset);
  assert.equal(result.valid, false);
  assert.ok(result.errors.some((error) => error.includes('некорректные координаты')));
  assert.ok(result.errors.some((error) => error.includes('Дублируется позиция')));
});


test('validates individual trip references, times and stop sequences', () => {
  const dataset = validDataset();
  dataset.stops.push({ id: 's2', name: 'Stop 2', lon: 37.61, lat: 55.71 });
  dataset.routeStops.push({ patternId: 'p1', stopId: 's2', sequence: 1 });
  dataset.trips = [{ id: 'trip-1', routeId: 'r1', patternId: 'p1', serviceId: 'WEEKDAY', startTime: '24:00:00', endTime: '24:10:00' }];
  dataset.tripStopTimes = [
    { tripId: 'trip-1', stopId: 's1', sequence: 0, arrivalTime: '24:00:00', departureTime: '24:00:00' },
    { tripId: 'trip-1', stopId: 's2', sequence: 1, arrivalTime: '24:10:00', departureTime: '24:10:00' }
  ];
  assert.deepEqual(validateDataset(dataset), { valid: true, errors: [] });
});

test('rejects duplicate or broken trip stop-time references and malformed timepoint values', () => {
  const dataset = validDataset();
  dataset.stops.push({ id: 's2', name: 'Stop 2', lon: 37.61, lat: 55.71 });
  dataset.routeStops.push({ patternId: 'p1', stopId: 's2', sequence: 1 });
  dataset.trips = [{ id: 'trip-1', routeId: 'r1', patternId: 'p1', serviceId: 'WEEKDAY' }];
  dataset.tripStopTimes = [
    { tripId: 'trip-1', stopId: 's1', sequence: 0, departureTime: '08:00:00' },
    { tripId: 'missing-trip', stopId: 's2', sequence: 0, departureTime: '08:10:00', timepoint: 'false' }
  ];
  const result = validateDataset(dataset);
  assert.equal(result.valid, false);
  assert.ok(result.errors.some((error) => error.includes('неизвестный tripId')));
});


test('blocks synthetic fixtures by default and allows them only by explicit opt-in', () => {
  const dataset = validDataset();
  dataset.source.official = false;
  dataset.source.metadata = { testFixture: true };
  const denied = validateDataset(dataset);
  assert.equal(denied.valid, false);
  assert.ok(denied.errors.some((error) => error.includes('ALLOW_TEST_DATASETS=true')));

  const allowed = validateDataset(dataset, { allowTestDatasets: true });
  assert.deepEqual(allowed, { valid: true, errors: [] });

  dataset.source.official = true;
  const mislabelled = validateDataset(dataset, { allowTestDatasets: true });
  assert.ok(mislabelled.errors.some((error) => error.includes('не может быть помечена как официальный')));
});
