import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
process.env.NODE_ENV = 'test';
const { createHandler, schedulesOverlap } = await import('../src/server.js');

async function withServer(handler, callback) {
  const server = createServer(handler);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  try { await callback(`http://127.0.0.1:${address.port}`); }
  finally { await new Promise((resolve) => server.close(resolve)); }
}

test('health endpoint reports database as not configured', async () => {
  await withServer(createHandler(), async (base) => {
    const response = await fetch(`${base}/api/health`);
    assert.equal(response.status, 200);
    assert.equal((await response.json()).database, 'not-configured');
  });
});

test('transport modes are available without a database as UI taxonomy', async () => {
  await withServer(createHandler(), async (base) => {
    const response = await fetch(`${base}/api/transport-modes`);
    const body = await response.json();
    assert.equal(response.status, 200);
    assert.ok(body.items.some((mode) => mode.id === 'tram'));
  });
});

test('nearby endpoint rejects invalid coordinates before touching the database', async () => {
  await withServer(createHandler({ database: {} }), async (base) => {
    const response = await fetch(`${base}/api/stops/nearby?lon=999&lat=55.7&radius=150`);
    assert.equal(response.status, 400);
    assert.match((await response.json()).error, /корректные lon\/lat/);
  });
});

test('admin import requires a configured token', async () => {
  await withServer(createHandler({ database: {} }), async (base) => {
    const response = await fetch(`${base}/api/admin/import`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
    assert.equal(response.status, 401);
  });
});

test('unknown API paths return JSON 404', async () => {
  await withServer(createHandler(), async (base) => {
    const response = await fetch(`${base}/api/nope`);
    assert.equal(response.status, 404);
    assert.ok((await response.json()).error);
  });
});

test('connection lookup keeps GTFS transfer rules directional', async () => {
  const statements = [];
  const database = { query: async (sql) => {
    statements.push(sql);
    return { rows: [] };
  } };
  await withServer(createHandler({ database }), async (base) => {
    const response = await fetch(`${base}/api/routes/R1/connections?maxDistance=250`);
    assert.equal(response.status, 200);
    const query = statements.find((sql) => sql.includes('WITH source_stops'));
    assert.ok(query.includes('SELECT t.from_stop_id,t.to_stop_id'));
    assert.equal(query.includes('SELECT t.to_stop_id AS from_stop_id'), false);
  });
});

test('date-specific connections match actual arrival and departure events using minimum transfer time', async () => {
  const calls = [];
  const database = {
    query: async (sql, params) => {
      calls.push({ sql, params });
      if (sql.includes('WITH source_stops')) return { rows: [{
        routeId: 'R2', shortName: '2', longName: 'Route two', modeId: 'bus', color: '#1d9a64',
        sourcePatternId: 'P1', targetPatternId: 'P2', fromStopId: 'S2', toStopId: 'S2',
        distanceM: '0', transferType: 'minimum_time', durationSeconds: 120,
        sourceCalendar: {}, targetCalendar: {}, sourceStart: '05:00', sourceEnd: '23:00',
        targetStart: '05:00', targetEnd: '23:00'
      }] };
      if (sql.includes('FROM service_trips')) return { rows: [
        { patternId: 'P1', tripId: 'A1', stopId: 'S2', arrivalTime: '08:10:00', departureTime: '08:10:00', pickupType: 0, dropOffType: 0, timepoint: true },
        { patternId: 'P2', tripId: 'B1', stopId: 'S2', arrivalTime: '08:11:59', departureTime: '08:11:59', pickupType: 0, dropOffType: 0, timepoint: true },
        { patternId: 'P2', tripId: 'B2', stopId: 'S2', arrivalTime: '08:12:00', departureTime: '08:12:00', pickupType: 0, dropOffType: 0, timepoint: true }
      ] };
      return { rows: [] };
    }
  };

  await withServer(createHandler({ database }), async (base) => {
    const response = await fetch(`${base}/api/routes/R1/connections?date=2026-12-12&maxDistance=300`);
    const body = await response.json();
    assert.equal(response.status, 200);
    assert.equal(body.serviceDate, '2026-12-12');
    assert.equal(body.connections.length, 1);
    const timing = body.connections[0].edge.timing;
    assert.equal(timing.status, 'feasible');
    assert.equal(timing.requiredTransferSeconds, 120);
    assert.equal(timing.matches.length, 1);
    assert.equal(timing.matches[0].departingTripId, 'B2');
    assert.equal(timing.matches[0].slackSeconds, 0);
    assert.deepEqual(calls[1].params, [['P1', 'P2'], ['S2'], '2026-12-12', 'sat']);
    assert.ok(calls[1].sql.includes('addedDates'));
    assert.ok(calls[1].sql.includes('removedDates'));
  });
});

test('date-specific connections mark missing walking duration as unknown', async () => {
  const database = {
    query: async (sql) => sql.includes('WITH source_stops')
      ? { rows: [{
          routeId: 'R2', shortName: '2', modeId: 'bus', color: '#1d9a64',
          sourcePatternId: 'P1', targetPatternId: 'P2', fromStopId: 'S1', toStopId: 'S2',
          distanceM: '120', transferType: 'recommended', durationSeconds: null
        }] }
      : { rows: [
          { patternId: 'P1', tripId: 'A1', stopId: 'S1', arrivalTime: '08:10:00', departureTime: '08:10:00', dropOffType: 0, pickupType: 0, timepoint: true },
          { patternId: 'P2', tripId: 'B1', stopId: 'S2', arrivalTime: '08:12:00', departureTime: '08:12:00', dropOffType: 0, pickupType: 0, timepoint: true }
        ] }
  };
  await withServer(createHandler({ database }), async (base) => {
    const response = await fetch(`${base}/api/routes/R1/connections?date=2026-12-12`);
    const body = await response.json();
    assert.equal(response.status, 200);
    assert.equal(body.connections[0].edge.timing.status, 'unknown');
    assert.equal(body.connections[0].edge.timing.requiredTransferSeconds, null);
  });
});

test('date-specific connections reject impossible dates before querying data', async () => {
  let queries = 0;
  const database = { query: async () => { queries += 1; return { rows: [] }; } };
  await withServer(createHandler({ database }), async (base) => {
    const response = await fetch(`${base}/api/routes/R1/connections?date=2026-02-31`);
    assert.equal(response.status, 400);
    assert.equal(queries, 0);
  });
});

test('service windows exclude day-incompatible routes and allow time overlap', () => {
  assert.equal(schedulesOverlap({ days: ['mon'] }, '05:00', '23:00', { days: ['sun'] }, '21:00', '02:00'), false);
  assert.equal(schedulesOverlap({ days: ['mon'] }, '05:00', '23:00', { days: ['mon'] }, '07:00', '22:00'), true);
  assert.equal(schedulesOverlap({ days: ['mon'] }, '05:00', '10:00', { days: ['mon'] }, '18:00', '23:00'), false);
  assert.equal(schedulesOverlap({}, '22:00', '02:00', {}, '23:00', '01:00'), true);
  assert.equal(schedulesOverlap({ days: ['mon'] }, '22:00', '25:00', { days: ['tue'] }, '00:30', '02:00'), true);
  assert.equal(schedulesOverlap({ days: ['mon'] }, '22:00', '25:00', { days: ['tue'] }, '05:00', '07:00'), false);
});

test('nearby endpoint returns geospatial stops and nearest route distance', async () => {
  const statements = [];
  const database = { query: async (sql) => {
    statements.push(sql);
    if (!sql.includes('MIN(ST_Distance')) return { rows: [{ id: 'S1', name: 'Остановка', lat: 55.7, lon: 37.6, distance_m: '42.0' }] };
    return { rows: [{ id: 'R1', shortName: '1', longName: 'Маршрут 1', modeId: 'bus', color: '#1d9a64', nearestDistanceM: '42.0' }] };
  } };
  await withServer(createHandler({ database }), async (base) => {
    const response = await fetch(`${base}/api/stops/nearby?lon=37.6&lat=55.7&radius=150`);
    const body = await response.json();
    assert.equal(response.status, 200);
    assert.equal(body.radius, 150);
    assert.equal(body.stops[0].id, 'S1');
    assert.equal(body.routes[0].nearestDistanceM, '42.0');
    assert.ok(statements.some((sql) => sql.includes('MIN(ST_Distance') && sql.includes('nearestDistanceM')), 'route query must calculate each route nearest stop distance');
  });
});

test('map endpoint returns a GeoJSON FeatureCollection and validates bbox', async () => {
  const database = { query: async (sql) => ({ rows: [{ routeId: 'R1', shortName: '1', modeId: 'bus', color: '#1d9a64', patternId: 'P1',
    geometry: { type: 'MultiLineString', coordinates: [[[37.6,55.7],[37.7,55.8]]] }, serviceCalendar: {}, serviceStart: '05:00', serviceEnd: '23:00' }] }) };
  await withServer(createHandler({ database }), async (base) => {
    const bad = await fetch(`${base}/api/map/routes?bbox=bad`);
    assert.equal(bad.status, 400);
    const response = await fetch(`${base}/api/map/routes?bbox=37,55,38,56&modes=bus`);
    const body = await response.json();
    assert.equal(response.status, 200);
    assert.equal(body.type, 'FeatureCollection');
    assert.equal(body.features[0].properties.routeId, 'R1');
  });
});

test('address endpoint delegates to configured geocoder', async () => {
  await withServer(createHandler({ geocode: async (query) => [{ displayName: `Москва, ${query}`, lon: 37.6, lat: 55.7 }] }), async (base) => {
    const response = await fetch(`${base}/api/geocode?q=${encodeURIComponent('Тверская улица')}`);
    const body = await response.json();
    assert.equal(response.status, 200);
    assert.match(body.items[0].displayName, /Тверская улица/);
  });
});

test('admin import endpoint accepts a valid dataset only with the bearer token', async () => {
  const dataset = {
    source: { id: 'source-test', name: 'Official fixture', url: 'https://example.gov/test', license: 'CC-BY', official: true, updatedAt: '2026-12-01T00:00:00Z' },
    modes: [{ id: 'bus', name: 'Автобус', color: '#1d9a64' }],
    routes: [{ id: 'R1', shortName: '1', modeId: 'bus' }],
    stops: [{ id: 'S1', name: 'Stop', lon: 37.6, lat: 55.7 }],
    patterns: [{ id: 'P1', routeId: 'R1', geometry: { type: 'LineString', coordinates: [[37.6,55.7],[37.7,55.8]] } }],
    routeStops: [{ patternId: 'P1', stopId: 'S1', sequence: 0 }],
    transfers: []
  };
  const calls = [];
  const client = { query: async (sql) => { calls.push(sql); return { rows: [] }; }, release() {} };
  const database = { connect: async () => client, query: async () => ({ rows: [] }) };
  await withServer(createHandler({ database, adminToken: 'test-secret' }), async (base) => {
    const unauthorized = await fetch(`${base}/api/admin/import`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(dataset) });
    assert.equal(unauthorized.status, 401);
    const response = await fetch(`${base}/api/admin/import`, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer test-secret' }, body: JSON.stringify(dataset) });
    assert.equal(response.status, 200);
    assert.equal((await response.json()).sourceId, 'source-test');
    assert.ok(calls.includes('COMMIT'));
  });
});


test("schedule overlap accepts GTFS hours beyond midnight and compares seconds", () => {
  assert.equal(schedulesOverlap({}, "24:00:00", "25:30:00", {}, "25:00:00", "26:00:00"), true);
  assert.equal(schedulesOverlap({}, "24:00:00", "25:30:00", {}, "26:00:00", "27:00:00"), false);
  assert.equal(schedulesOverlap({}, "100:00:00", "101:00:00", {}, "100:30:00", "102:00:00"), true);
});

test("date-specific GTFS calendars overlap only on active dates", () => {
  const saturday = {
    days: [],
    startDate: "2026-12-05",
    endDate: "2026-12-05",
    addedDates: ["2026-12-05"],
    removedDates: []
  };
  const weekday = {
    days: ["sat"],
    startDate: "2026-12-01",
    endDate: "2026-12-31",
    addedDates: [],
    removedDates: ["2026-12-05"]
  };
  assert.equal(schedulesOverlap(saturday, "08:00:00", "09:00:00", weekday, "08:30:00", "09:30:00"), false);
  assert.equal(schedulesOverlap(saturday, "08:00:00", "09:00:00", {
    ...weekday, removedDates: []
  }, "08:30:00", "09:30:00"), true);
});

test("weekly calendars respect finite date ranges and weekday intersection", () => {
  const mondayOnly = { days: ["mon"], startDate: "2026-12-01", endDate: "2026-12-31" };
  const tuesdayOnly = { days: ["tue"], startDate: "2026-12-01", endDate: "2026-12-31" };
  assert.equal(schedulesOverlap(mondayOnly, "08:00:00", "09:00:00", tuesdayOnly, "08:00:00", "09:00:00"), false);
  assert.equal(schedulesOverlap(mondayOnly, "08:00:00", "09:00:00", {
    days: ["mon"], startDate: "2026-12-01", endDate: "2026-12-31"
  }, "08:30:00", "09:30:00"), true);
});


test('pattern timetable endpoint returns trips and ordered stop times for a requested service date', async () => {
  const calls = [];
  const database = {
    query: async (sql, params = []) => {
      calls.push({ sql, params });
      return { rows: [{
        tripId: 'trip-1',
        serviceId: 'WEEKDAY',
        startTime: '24:00:00',
        endTime: '24:10:00',
        stopTimes: [
          { stopId: 's1', sequence: 0, departureTime: '24:00:00' },
          { stopId: 's2', sequence: 1, arrivalTime: '24:10:00' }
        ]
      }] };
    }
  };
  await withServer(createHandler({ database }), async (base) => {
    const response = await fetch(`${base}/api/patterns/pattern-1/trips?date=2026-12-05`);
    const body = await response.json();
    assert.equal(response.status, 200);
    assert.equal(body.patternId, 'pattern-1');
    assert.equal(body.serviceDate, '2026-12-05');
    assert.equal(body.items[0].tripId, 'trip-1');
    assert.equal(body.items[0].stopTimes.length, 2);
    assert.match(calls[0].sql, /FROM service_trips/);
    assert.match(calls[0].sql, /addedDates/);
    assert.deepEqual(calls[0].params, ['pattern-1', '2026-12-05', 'sat']);
  });
});

test('pattern timetable endpoint rejects missing and impossible service dates', async () => {
  await withServer(createHandler({ database: { query: async () => ({ rows: [] }) } }), async (base) => {
    const missing = await fetch(`${base}/api/patterns/p1/trips`);
    assert.equal(missing.status, 400);
    const invalid = await fetch(`${base}/api/patterns/p1/trips?date=2026-02-31`);
    assert.equal(invalid.status, 400);
  });
});
