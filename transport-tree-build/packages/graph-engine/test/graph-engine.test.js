import test from 'node:test';
import assert from 'node:assert/strict';
import { createGraph, addRoute, addParents, removeRoute, removeParent, validateGraph, findScheduledTransfers } from '../src/index.js';

const node = (routeId) => ({ routeId, shortName: routeId, modeId: 'bus' });
const edge = (sourceRouteId, targetRouteId, transferId) => ({ sourceRouteId, targetRouteId, transferId, active: true });

test('creates a root-only graph and validates it', () => {
  const graph = createGraph(node('A'));
  assert.equal(graph.rootRouteId, 'A');
  assert.deepEqual(validateGraph(graph), { valid: true });
});

test('adds a child only through a selected parent', () => {
  const graph = addRoute(createGraph(node('A')), node('B'), [edge('A', 'B', 'T1')]);
  assert.deepEqual(graph.nodes.map((item) => item.routeId), ['A', 'B']);
  assert.deepEqual(validateGraph(graph), { valid: true });
  assert.throws(() => addRoute(createGraph(node('A')), node('B'), [edge('X', 'B', 'T2')]), /Нет допустимой связи/);
});

test('keeps a child with a second active parent when the first parent is removed', () => {
  let graph = createGraph(node('A'));
  graph = addRoute(graph, node('B'), [edge('A', 'B', 'AB')]);
  graph = addRoute(graph, node('C'), [edge('A', 'C', 'AC')]);
  graph = addRoute(graph, node('D'), [edge('B', 'D', 'BD')]);
  graph = addParents(graph, 'D', [edge('C', 'D', 'CD')]);
  graph = removeRoute(graph, 'B');
  assert.deepEqual(new Set(graph.nodes.map((item) => item.routeId)), new Set(['A', 'C', 'D']));
  assert.deepEqual(validateGraph(graph), { valid: true });
});

test('removing the only parent prunes dependent descendants', () => {
  let graph = createGraph(node('A'));
  graph = addRoute(graph, node('B'), [edge('A', 'B', 'AB')]);
  graph = addRoute(graph, node('C'), [edge('B', 'C', 'BC')]);
  graph = removeRoute(graph, 'B');
  assert.deepEqual(graph.nodes.map((item) => item.routeId), ['A']);
  assert.equal(graph.edges.length, 0);
});

test('removes a particular parent connection without removing reachable child', () => {
  let graph = createGraph(node('A'));
  graph = addRoute(graph, node('B'), [edge('A', 'B', 'AB')]);
  graph = addRoute(graph, node('C'), [edge('A', 'C', 'AC')]);
  graph = addRoute(graph, node('D'), [edge('B', 'D', 'BD')]);
  graph = addParents(graph, 'D', [edge('C', 'D', 'CD')]);
  graph = removeParent(graph, 'B', 'D', 'BD');
  assert.equal(graph.nodes.some((item) => item.routeId === 'D'), true);
});

test('clearing root clears all selected routes', () => {
  const graph = removeRoute(addRoute(createGraph(node('A')), node('B'), [edge('A', 'B', 'AB')]), 'A');
  assert.equal(graph.rootRouteId, null);
  assert.equal(graph.nodes.length, 0);
});

test('rejects cyclic imported graph', () => {
  const graph = createGraph(node('A'));
  graph.nodes.push(node('B'));
  graph.edges.push(edge('A', 'B', 'AB'), edge('B', 'A', 'BA'));
  assert.deepEqual(validateGraph(graph), { valid: false, error: 'Граф маршрутов не должен содержать циклы.' });
});


const trip = (tripId, routeId, stopTimes) => ({ tripId, routeId, stopTimes });

test('finds a same-stop transfer only when scheduled arrival allows the configured buffer', () => {
  const result = findScheduledTransfers({
    fromTrips: [trip('A1', 'A', [
      { stopId: 'S1', arrivalTime: '08:00:00', dropOffType: 0 }
    ])],
    toTrips: [trip('B1', 'B', [
      { stopId: 'S1', departureTime: '08:05:00', pickupType: 0 }
    ])],
    sameStopBufferSeconds: 180,
    maxWaitSeconds: 600
  });
  assert.equal(result.connections.length, 1);
  assert.equal(result.connections[0].requiredTransferSeconds, 180);
  assert.equal(result.connections[0].connectionSlackSeconds, 120);
  assert.equal(result.connections[0].transferTimeKnown, false);
  assert.equal(result.connections[0].transferTimeSource, 'configured_same_stop_buffer');
  assert.equal(result.connections[0].timingStatus, 'schedule_with_configured_buffer');
});

test('labels same-stop schedule matches as unverified when physical transfer time is unknown', () => {
  const result = findScheduledTransfers({
    fromTrips: [trip('A1', 'A', [{ stopId: 'S1', arrivalTime: '08:00:00' }])],
    toTrips: [trip('B1', 'B', [{ stopId: 'S1', departureTime: '08:01:00' }])]
  });
  assert.equal(result.connections.length, 1);
  assert.equal(result.connections[0].transferTimeKnown, false);
  assert.equal(result.connections[0].timingStatus, 'schedule_match_transfer_time_unknown');
});

test('respects directed inter-stop transfers and their minimum transfer duration', () => {
  const result = findScheduledTransfers({
    fromTrips: [trip('A1', 'A', [{ stopId: 'S1', arrivalTime: '08:00:00' }])],
    toTrips: [trip('B1', 'B', [{ stopId: 'S2', departureTime: '08:04:00' }])],
    transfers: [{ id: 'W1', fromStopId: 'S1', toStopId: 'S2', durationSeconds: 180, type: 'minimum_time' }]
  });
  assert.equal(result.connections.length, 1);
  assert.equal(result.connections[0].requiredTransferSeconds, 180);
  assert.equal(result.connections[0].connectionSlackSeconds, 60);
  assert.equal(result.connections[0].transferTimeKnown, true);
});

test('does not infer walking time from distance or reverse a directed transfer', () => {
  const noDuration = findScheduledTransfers({
    fromTrips: [trip('A1', 'A', [{ stopId: 'S1', arrivalTime: '08:00:00' }])],
    toTrips: [trip('B1', 'B', [{ stopId: 'S2', departureTime: '08:10:00' }])],
    transfers: [{ id: 'W1', fromStopId: 'S1', toStopId: 'S2', distanceM: 350 }]
  });
  assert.equal(noDuration.connections.length, 1);
  assert.equal(noDuration.connections[0].transferTimeKnown, false);
  const reverse = findScheduledTransfers({
    fromTrips: [trip('A1', 'A', [{ stopId: 'S2', arrivalTime: '08:00:00' }])],
    toTrips: [trip('B1', 'B', [{ stopId: 'S1', departureTime: '08:10:00' }])],
    transfers: [{ id: 'W1', fromStopId: 'S1', toStopId: 'S2', durationSeconds: 60 }]
  });
  assert.equal(reverse.connections.length, 0);
});

test('honors pickup and drop-off restrictions and excludes approximate times by default', () => {
  const from = trip('A1', 'A', [
    { stopId: 'S1', arrivalTime: '08:00:00', dropOffType: 1 },
    { stopId: 'S2', arrivalTime: '08:05:00', dropOffType: 0, timepoint: false }
  ]);
  const to = trip('B1', 'B', [
    { stopId: 'S1', departureTime: '08:10:00', pickupType: 0 },
    { stopId: 'S2', departureTime: '08:15:00', pickupType: 1 }
  ]);
  const strict = findScheduledTransfers({ fromTrips: [from], toTrips: [to] });
  assert.equal(strict.connections.length, 0);
  const approximate = findScheduledTransfers({
    fromTrips: [from], toTrips: [to], allowApproximateTimes: true
  });
  assert.equal(approximate.connections.length, 0);
  const allowed = findScheduledTransfers({
    fromTrips: [from], toTrips: [trip('B2', 'B', [
      { stopId: 'S2', departureTime: '08:15:00', pickupType: 0, timepoint: false }
    ])],
    allowApproximateTimes: true
  });
  assert.equal(allowed.connections.length, 1);
  assert.equal(allowed.connections[0].approximate, true);
});

test('supports service-day hours beyond midnight and limits waiting time', () => {
  const result = findScheduledTransfers({
    fromTrips: [trip('A1', 'A', [{ stopId: 'S1', arrivalTime: '24:10:00' }])],
    toTrips: [trip('B1', 'B', [{ stopId: 'S1', departureTime: '25:00:00' }])],
    maxWaitSeconds: 3600
  });
  assert.equal(result.connections.length, 1);
  assert.equal(result.connections[0].waitSeconds, 3000);
  const tooLate = findScheduledTransfers({
    fromTrips: [trip('A1', 'A', [{ stopId: 'S1', arrivalTime: '24:10:00' }])],
    toTrips: [trip('B1', 'B', [{ stopId: 'S1', departureTime: '26:30:00' }])],
    maxWaitSeconds: 3600
  });
  assert.equal(tooLate.connections.length, 0);
});

test('does not return same-route transfers by default and exposes result truncation', () => {
  const sameRoute = findScheduledTransfers({
    fromTrips: [trip('A1', 'A', [{ stopId: 'S1', arrivalTime: '08:00:00' }])],
    toTrips: [trip('A2', 'A', [{ stopId: 'S1', departureTime: '08:05:00' }])]
  });
  assert.equal(sameRoute.connections.length, 0);
  const included = findScheduledTransfers({
    fromTrips: [trip('A1', 'A', [{ stopId: 'S1', arrivalTime: '08:00:00' }])],
    toTrips: [trip('A2', 'A', [{ stopId: 'S1', departureTime: '08:05:00' }])],
    includeSameRoute: true
  });
  assert.equal(included.connections.length, 1);
  const capped = findScheduledTransfers({
    fromTrips: [trip('A1', 'A', [{ stopId: 'S1', arrivalTime: '08:00:00' }])],
    toTrips: [
      trip('B1', 'B', [{ stopId: 'S1', departureTime: '08:05:00' }]),
      trip('B2', 'C', [{ stopId: 'S1', departureTime: '08:06:00' }])
    ],
    maxResults: 1
  });
  assert.equal(capped.connections.length, 1);
  assert.equal(capped.truncated, true);
  const exactCap = findScheduledTransfers({
    fromTrips: [trip('A1', 'A', [{ stopId: 'S1', arrivalTime: '08:00:00' }])],
    toTrips: [trip('B1', 'B', [{ stopId: 'S1', departureTime: '08:05:00' }])],
    maxResults: 1
  });
  assert.equal(exactCap.connections.length, 1);
  assert.equal(exactCap.truncated, false);
});
