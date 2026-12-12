/**
 * Pure graph model for Transport Tree. UI state is deliberately not stored here.
 * Edges are directed from a selected parent route to a route reachable by transfer.
 */
export function createGraph(rootNode) {
  if (!rootNode || typeof rootNode.routeId !== 'string' || !rootNode.routeId.trim()) {
    throw new TypeError('Для корневого маршрута требуется routeId.');
  }
  return {
    version: 1,
    rootRouteId: rootNode.routeId,
    nodes: [{ ...rootNode, selected: true }],
    edges: []
  };
}

export function validateGraph(graph) {
  if (!graph || graph.version !== 1 || !Array.isArray(graph.nodes) || !Array.isArray(graph.edges)) {
    return { valid: false, error: 'Некорректная структура графа или неподдерживаемая версия.' };
  }
  const ids = new Set();
  for (const node of graph.nodes) {
    if (!node || typeof node.routeId !== 'string' || !node.routeId.trim() || ids.has(node.routeId)) {
      return { valid: false, error: 'Узлы графа должны иметь уникальные routeId.' };
    }
    ids.add(node.routeId);
  }
  if (!ids.has(graph.rootRouteId)) return { valid: false, error: 'Корневой маршрут отсутствует в графе.' };
  const edgeIds = new Set();
  for (const edge of graph.edges) {
    if (!edge || !ids.has(edge.sourceRouteId) || !ids.has(edge.targetRouteId) || edge.sourceRouteId === edge.targetRouteId) {
      return { valid: false, error: 'Связь ссылается на отсутствующий маршрут или образует петлю.' };
    }
    const key = `${edge.sourceRouteId}\u0000${edge.targetRouteId}\u0000${edge.transferId}`;
    if (edgeIds.has(key)) return { valid: false, error: 'Граф содержит повторяющуюся связь.' };
    edgeIds.add(key);
  }
  if (hasCycle(graph)) return { valid: false, error: 'Граф маршрутов не должен содержать циклы.' };
  const reachable = reachableFromRoot(graph);
  if (reachable.size !== ids.size) return { valid: false, error: 'В графе есть недостижимые от корня маршруты.' };
  return { valid: true };
}

export function addRoute(graph, node, parentEdges) {
  if (!graph || !Array.isArray(parentEdges) || parentEdges.length === 0) {
    throw new TypeError('Для добавления маршрута требуется хотя бы одна связь с выбранным родителем.');
  }
  if (!node || typeof node.routeId !== 'string' || !node.routeId.trim()) throw new TypeError('Некорректный маршрут.');
  const existing = graph.nodes.some((item) => item.routeId === node.routeId);
  if (existing) return addParents(graph, node.routeId, parentEdges);

  const selectedIds = new Set(graph.nodes.map((item) => item.routeId));
  const validEdges = parentEdges.filter((edge) => selectedIds.has(edge.sourceRouteId) && edge.targetRouteId === node.routeId);
  if (validEdges.length === 0) throw new Error('Нет допустимой связи с выбранным маршрутом.');

  const next = structuredClone(graph);
  next.nodes.push({ ...node, selected: true });
  for (const edge of validEdges) pushUniqueEdge(next.edges, { ...edge, active: true });
  return pruneUnreachable(next);
}

/** Adds another valid parent for an already selected node (multiple-parent support). */
export function addParents(graph, targetRouteId, parentEdges) {
  const ids = new Set(graph.nodes.map((node) => node.routeId));
  if (!ids.has(targetRouteId)) throw new Error('Целевой маршрут не выбран.');
  const next = structuredClone(graph);
  let added = 0;
  for (const edge of parentEdges) {
    if (edge.targetRouteId !== targetRouteId || !ids.has(edge.sourceRouteId) || edge.sourceRouteId === targetRouteId) continue;
    if (wouldCreateCycle(next, edge.sourceRouteId, targetRouteId)) continue;
    if (pushUniqueEdge(next.edges, { ...edge, active: true })) added += 1;
  }
  if (!added) return graph;
  return pruneUnreachable(next);
}

/** Removing a parent edge keeps a child if another active path from root remains. */
export function removeRoute(graph, routeId) {
  if (routeId === graph.rootRouteId) return { ...graph, nodes: [], edges: [], rootRouteId: null };
  const next = structuredClone(graph);
  next.edges = next.edges.filter((edge) => edge.targetRouteId !== routeId);
  return pruneUnreachable(next);
}

export function removeParent(graph, sourceRouteId, targetRouteId, transferId) {
  const next = structuredClone(graph);
  next.edges = next.edges.filter((edge) => !(edge.sourceRouteId === sourceRouteId && edge.targetRouteId === targetRouteId && edge.transferId === transferId));
  return pruneUnreachable(next);
}

export function reachableFromRoot(graph) {
  const visited = new Set();
  if (!graph?.rootRouteId) return visited;
  const queue = [graph.rootRouteId];
  while (queue.length) {
    const current = queue.shift();
    if (visited.has(current)) continue;
    visited.add(current);
    for (const edge of graph.edges) {
      if (edge.active !== false && edge.sourceRouteId === current && !visited.has(edge.targetRouteId)) queue.push(edge.targetRouteId);
    }
  }
  return visited;
}

function pruneUnreachable(graph) {
  const reachable = reachableFromRoot(graph);
  graph.nodes = graph.nodes.filter((node) => reachable.has(node.routeId));
  graph.edges = graph.edges.filter((edge) => reachable.has(edge.sourceRouteId) && reachable.has(edge.targetRouteId));
  return graph;
}

function pushUniqueEdge(edges, edge) {
  const exists = edges.some((item) => item.sourceRouteId === edge.sourceRouteId && item.targetRouteId === edge.targetRouteId && item.transferId === edge.transferId);
  if (exists) return false;
  edges.push(edge);
  return true;
}

function wouldCreateCycle(graph, source, target) {
  // Adding source -> target creates a cycle only when target can already reach source.
  const queue = [target];
  const visited = new Set();
  while (queue.length) {
    const current = queue.shift();
    if (current === source) return true;
    if (visited.has(current)) continue;
    visited.add(current);
    for (const edge of graph.edges) if (edge.active !== false && edge.sourceRouteId === current) queue.push(edge.targetRouteId);
  }
  return false;
}

function hasCycle(graph) {
  const visiting = new Set();
  const visited = new Set();
  const visit = (routeId) => {
    if (visiting.has(routeId)) return true;
    if (visited.has(routeId)) return false;
    visiting.add(routeId);
    for (const edge of graph.edges) {
      if (edge.active !== false && edge.sourceRouteId === routeId && visit(edge.targetRouteId)) return true;
    }
    visiting.delete(routeId);
    visited.add(routeId);
    return false;
  };
  return graph.nodes.some((node) => visit(node.routeId));
}


function parseGtfsTimeSeconds(value) {
  if (typeof value !== 'string') return null;
  const match = /^(\d{1,}):([0-5]\d):([0-5]\d)$/.exec(value);
  if (!match) return null;
  return Number(match[1]) * 3600 + Number(match[2]) * 60 + Number(match[3]);
}

/**
 * Match exact arrival/departure events at a directional transfer.
 *
 * A null requiredTransferSeconds means that the feed does not provide enough
 * information to certify a walking transfer. Such pairs are returned as
 * candidates, but the result status remains "unknown".
 */
export function matchTripTransfers(arrivals, departures, options = {}) {
  const {
    requiredTransferSeconds = null,
    timed = false,
    limit = 20
  } = options;

  if (!Array.isArray(arrivals) || !Array.isArray(departures)) {
    throw new TypeError('Для сопоставления пересадки требуются массивы прибытий и отправлений.');
  }
  if (requiredTransferSeconds !== null &&
      (!Number.isInteger(requiredTransferSeconds) || requiredTransferSeconds < 0)) {
    throw new TypeError('Минимальное время пересадки должно быть неотрицательным целым числом или null.');
  }
  if (!Number.isInteger(limit) || limit < 1 || limit > 100) {
    throw new TypeError('Лимит результатов должен быть целым числом от 1 до 100.');
  }

  const validArrivals = arrivals
    .filter((item) => item && item.dropOffType !== 1)
    .map((item) => ({ item, seconds: parseGtfsTimeSeconds(item.time ?? item.arrivalTime) }))
    .filter((entry) => entry.seconds !== null);
  const validDepartures = departures
    .filter((item) => item && item.pickupType !== 1)
    .map((item) => ({ item, seconds: parseGtfsTimeSeconds(item.time ?? item.departureTime) }))
    .filter((entry) => entry.seconds !== null);

  if (!validArrivals.length || !validDepartures.length) {
    return { status: 'insufficient_schedule_data', matches: [], totalMatches: 0 };
  }

  const matches = [];
  for (const arrival of validArrivals) {
    for (const departure of validDepartures) {
      const scheduledGapSeconds = departure.seconds - arrival.seconds;
      if (!timed && scheduledGapSeconds < 0) continue;
      if (!timed && requiredTransferSeconds !== null &&
          scheduledGapSeconds < requiredTransferSeconds) continue;

      matches.push({
        arrivingTripId: arrival.item.tripId,
        departingTripId: departure.item.tripId,
        arrivalTime: arrival.item.time ?? arrival.item.arrivalTime,
        departureTime: departure.item.time ?? departure.item.departureTime,
        scheduledGapSeconds,
        requiredTransferSeconds: timed ? null : requiredTransferSeconds,
        slackSeconds: timed || requiredTransferSeconds === null
          ? null
          : scheduledGapSeconds - requiredTransferSeconds,
        holdingRequiredSeconds: timed ? Math.max(0, -scheduledGapSeconds) : 0,
        exact: arrival.item.timepoint !== false && departure.item.timepoint !== false,
        conditionalAlighting: Number(arrival.item.dropOffType ?? 0) >= 2,
        conditionalBoarding: Number(departure.item.pickupType ?? 0) >= 2
      });
    }
  }

  matches.sort((a, b) =>
    a.arrivalTime.localeCompare(b.arrivalTime) ||
    a.departureTime.localeCompare(b.departureTime) ||
    String(a.arrivingTripId).localeCompare(String(b.arrivingTripId)) ||
    String(a.departingTripId).localeCompare(String(b.departingTripId))
  );

  const exact = matches.every((item) => item.exact);
  let status = 'no_feasible_departure';
  if (matches.length) {
    if (timed) status = exact ? 'timed' : 'estimated';
    else if (requiredTransferSeconds === null) status = 'unknown';
    else status = exact ? 'feasible' : 'estimated';
  }

  return {
    status,
    matches: matches.slice(0, limit),
    totalMatches: matches.length
  };
}
