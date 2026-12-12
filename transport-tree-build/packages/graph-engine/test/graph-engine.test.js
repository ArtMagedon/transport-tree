import test from 'node:test';
import assert from 'node:assert/strict';
import { createGraph, addRoute, addParents, removeRoute, removeParent, validateGraph, matchTripTransfers } from '../src/index.js';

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


test('matches trips only when the scheduled gap covers a known minimum transfer time', () => {
  const result = matchTripTransfers(
    [{ tripId: 'A1', time: '08:10:00', dropOffType: 0 }],
    [
      { tripId: 'B1', time: '08:11:59', pickupType: 0 },
      { tripId: 'B2', time: '08:12:00', pickupType: 0 }
    ],
    { requiredTransferSeconds: 120 }
  );
  assert.equal(result.status, 'feasible');
  assert.equal(result.totalMatches, 1);
  assert.equal(result.matches[0].departingTripId, 'B2');
  assert.equal(result.matches[0].scheduledGapSeconds, 120);
  assert.equal(result.matches[0].slackSeconds, 0);
});

test('keeps unknown walking time explicitly unverified instead of inventing a duration', () => {
  const result = matchTripTransfers(
    [{ tripId: 'A1', arrivalTime: '08:10:00', dropOffType: 0 }],
    [{ tripId: 'B1', departureTime: '08:10:30', pickupType: 0 }],
    { requiredTransferSeconds: null }
  );
  assert.equal(result.status, 'unknown');
  assert.equal(result.matches[0].requiredTransferSeconds, null);
  assert.equal(result.matches[0].slackSeconds, null);
});

test('timed GTFS transfers are reported separately from ordinary minimum-time transfers', () => {
  const result = matchTripTransfers(
    [{ tripId: 'A1', time: '08:10:00', dropOffType: 0 }],
    [{ tripId: 'B1', time: '08:10:00', pickupType: 0 }],
    { timed: true, requiredTransferSeconds: null }
  );
  assert.equal(result.status, 'timed');
  assert.equal(result.matches[0].scheduledGapSeconds, 0);
});

test('timed transfer can require the departing vehicle to wait for the arriving trip', () => {
  const result = matchTripTransfers(
    [{ tripId: 'A1', time: '08:12:00', dropOffType: 0 }],
    [{ tripId: 'B1', time: '08:10:00', pickupType: 0 }],
    { timed: true }
  );
  assert.equal(result.status, 'timed');
  assert.equal(result.matches[0].scheduledGapSeconds, -120);
  assert.equal(result.matches[0].holdingRequiredSeconds, 120);
});

test('does not use stops where alighting or boarding is prohibited', () => {
  const result = matchTripTransfers(
    [
      { tripId: 'A-blocked', time: '08:00:00', dropOffType: 1 },
      { tripId: 'A-ok', time: '08:05:00', dropOffType: 0 }
    ],
    [
      { tripId: 'B-blocked', time: '08:06:00', pickupType: 1 },
      { tripId: 'B-ok', time: '08:08:00', pickupType: 0 }
    ],
    { requiredTransferSeconds: 0 }
  );
  assert.deepEqual(result.matches.map((item) => [item.arrivingTripId, item.departingTripId]), [['A-ok', 'B-ok']]);
});

test('preserves GTFS service hours beyond midnight and flags interpolated events', () => {
  const result = matchTripTransfers(
    [{ tripId: 'A1', time: '25:10:00', dropOffType: 0, timepoint: false }],
    [{ tripId: 'B1', time: '25:12:00', pickupType: 0, timepoint: true }],
    { requiredTransferSeconds: 60 }
  );
  assert.equal(result.status, 'estimated');
  assert.equal(result.matches[0].scheduledGapSeconds, 120);
  assert.equal(result.matches[0].exact, false);
});

test('rejects invalid transfer matcher arguments', () => {
  assert.throws(() => matchTripTransfers({}, []), /массивы прибытий/);
  assert.throws(() => matchTripTransfers([], [], { requiredTransferSeconds: -1 }), /неотрицательным/);
  assert.throws(() => matchTripTransfers([], [], { limit: 101 }), /от 1 до 100/);
});
