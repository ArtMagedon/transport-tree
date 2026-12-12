import test from 'node:test';
import assert from 'node:assert/strict';
import { createGraph, addRoute, addParents, removeRoute, removeParent, validateGraph } from '../src/index.js';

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
