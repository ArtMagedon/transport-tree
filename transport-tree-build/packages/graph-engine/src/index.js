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


function parseScheduleSeconds(value) {
  if (typeof value !== 'string' || !/^\d{1,}:[0-5]\d:[0-5]\d$/.test(value)) return null;
  const [hours, minutes, seconds] = value.split(':').map(Number);
  return hours * 3600 + minutes * 60 + seconds;
}

function readNonNegativeInteger(value, name, fallback) {
  const resolved = value ?? fallback;
  if (!Number.isSafeInteger(resolved) || resolved < 0) {
    throw new TypeError(name + ' должен быть целым неотрицательным числом.');
  }
  return resolved;
}

function timepointIsExact(value) {
  return value !== false && value !== 0 && value !== '0';
}

/**
 * Finds schedule-compatible transfers between two sets of trips.
 *
 * The function does not infer pedestrian duration from straight-line distance.
 * When a transfer duration is missing, the result is explicitly marked as
 * schedule-compatible with unknown physical transfer time.
 */
export function findScheduledTransfers({
  fromTrips,
  toTrips,
  transfers = [],
  maxWaitSeconds = 3600,
  minimumConnectionSeconds = 0,
  sameStopBufferSeconds = null,
  allowApproximateTimes = false,
  includeSameRoute = false,
  maxResults = 500
} = {}) {
  if (!Array.isArray(fromTrips) || !Array.isArray(toTrips) || !Array.isArray(transfers)) {
    throw new TypeError('fromTrips, toTrips и transfers должны быть массивами.');
  }
  readNonNegativeInteger(maxWaitSeconds, 'maxWaitSeconds', 3600);
  readNonNegativeInteger(minimumConnectionSeconds, 'minimumConnectionSeconds', 0);
  readNonNegativeInteger(maxResults, 'maxResults', 500);
  if (maxResults === 0) throw new TypeError('maxResults должен быть больше нуля.');
  if (sameStopBufferSeconds !== null) {
    readNonNegativeInteger(sameStopBufferSeconds, 'sameStopBufferSeconds', null);
  }

  const targetEventsByStop = new Map();
  for (const trip of toTrips) {
    if (!trip || typeof trip.tripId !== 'string' || typeof trip.routeId !== 'string' ||
        !Array.isArray(trip.stopTimes)) continue;
    for (const stopTime of trip.stopTimes) {
      if (!stopTime || typeof stopTime.stopId !== 'string') continue;
      if ((stopTime.pickupType ?? 0) !== 0) continue;
      if (!allowApproximateTimes && !timepointIsExact(stopTime.timepoint)) continue;
      const departureSeconds = parseScheduleSeconds(stopTime.departureTime);
      if (departureSeconds === null) continue;
      const events = targetEventsByStop.get(stopTime.stopId) ?? [];
      events.push({
        tripId: trip.tripId,
        routeId: trip.routeId,
        stopId: stopTime.stopId,
        departureTime: stopTime.departureTime,
        departureSeconds,
        approximate: !timepointIsExact(stopTime.timepoint)
      });
      targetEventsByStop.set(stopTime.stopId, events);
    }
  }
  for (const events of targetEventsByStop.values()) {
    events.sort((left, right) => left.departureSeconds - right.departureSeconds);
  }

  const linksByFromStop = new Map();
  const addLink = (fromStopId, toStopId, durationSeconds, transferId, transferType, isSameStop = false) => {
    const links = linksByFromStop.get(fromStopId) ?? [];
    links.push({ toStopId, durationSeconds, transferId, transferType, isSameStop });
    linksByFromStop.set(fromStopId, links);
  };
  if (sameStopBufferSeconds !== null || minimumConnectionSeconds >= 0) {
    for (const stopId of targetEventsByStop.keys()) {
      addLink(stopId, stopId, null, null, 'same_stop', true);
    }
  }
  for (const transfer of transfers) {
    if (!transfer || typeof transfer.fromStopId !== 'string' || typeof transfer.toStopId !== 'string' ||
        transfer.fromStopId === transfer.toStopId) continue;
    if (['prohibited', 'no_transfer', '3', 3].includes(transfer.type)) continue;
    const rawDuration = transfer.durationSeconds ?? transfer.durationS ?? null;
    const durationSeconds = rawDuration === null ? null : readNonNegativeInteger(rawDuration, 'durationSeconds', null);
    addLink(transfer.fromStopId, transfer.toStopId, durationSeconds,
      transfer.id ?? null, transfer.type ?? null);
  }

  const connections = [];
  let truncated = false;
  const maxWait = readNonNegativeInteger(maxWaitSeconds, 'maxWaitSeconds', 3600);
  const minimumBuffer = readNonNegativeInteger(minimumConnectionSeconds, 'minimumConnectionSeconds', 0);
  const cap = readNonNegativeInteger(maxResults, 'maxResults', 500);

  for (const fromTrip of fromTrips) {
    if (!fromTrip || typeof fromTrip.tripId !== 'string' || typeof fromTrip.routeId !== 'string' ||
        !Array.isArray(fromTrip.stopTimes)) continue;
    for (const fromStopTime of fromTrip.stopTimes) {
      if (!fromStopTime || typeof fromStopTime.stopId !== 'string') continue;
      if ((fromStopTime.dropOffType ?? 0) !== 0) continue;
      if (!allowApproximateTimes && !timepointIsExact(fromStopTime.timepoint)) continue;
      const arrivalSeconds = parseScheduleSeconds(fromStopTime.arrivalTime);
      if (arrivalSeconds === null) continue;
      const links = linksByFromStop.get(fromStopTime.stopId) ?? [];
      for (const link of links) {
        const targetEvents = targetEventsByStop.get(link.toStopId) ?? [];
        const transferDuration = link.durationSeconds;
        const configuredSameStopBuffer = link.isSameStop ? (sameStopBufferSeconds ?? 0) : 0;
        const requiredTransferSeconds = Math.max(minimumBuffer, transferDuration ?? 0, configuredSameStopBuffer);
        const firstFeasible = arrivalSeconds + requiredTransferSeconds;
        let low = 0;
        let high = targetEvents.length;
        while (low < high) {
          const middle = (low + high) >>> 1;
          if (targetEvents[middle].departureSeconds < firstFeasible) low = middle + 1;
          else high = middle;
        }
        for (let index = low; index < targetEvents.length; index += 1) {
          const target = targetEvents[index];
          const waitSeconds = target.departureSeconds - arrivalSeconds;
          if (waitSeconds - requiredTransferSeconds > maxWait) break;
          if (target.tripId === fromTrip.tripId) continue;
          if (!includeSameRoute && target.routeId === fromTrip.routeId) continue;
          const durationKnown = transferDuration !== null;
          const transferTimeSource = durationKnown
            ? 'gtfs_min_transfer_time'
            : link.isSameStop && sameStopBufferSeconds !== null
              ? 'configured_same_stop_buffer'
              : minimumBuffer > 0
                ? 'configured_minimum_connection'
                : 'unknown';
          const timingStatus = durationKnown
            ? 'schedule_and_gtfs_transfer_time_checked'
            : transferTimeSource === 'unknown'
              ? 'schedule_match_transfer_time_unknown'
              : 'schedule_with_configured_buffer';
          if (connections.length >= cap) {
            truncated = true;
            break;
          }
          connections.push({
            fromRouteId: fromTrip.routeId,
            toRouteId: target.routeId,
            fromTripId: fromTrip.tripId,
            toTripId: target.tripId,
            fromStopId: fromStopTime.stopId,
            toStopId: target.stopId,
            arrivalTime: fromStopTime.arrivalTime,
            departureTime: target.departureTime,
            waitSeconds,
            requiredTransferSeconds,
            connectionSlackSeconds: waitSeconds - requiredTransferSeconds,
            transferTimeKnown: durationKnown,
            transferTimeSource,
            transferId: link.transferId,
            transferType: link.transferType,
            approximate: Boolean(fromStopTime.timepoint === false || target.approximate),
            timingStatus
          });
        }
        if (truncated) break;
      }
      if (truncated) break;
    }
    if (truncated) break;
  }

  connections.sort((left, right) =>
    left.connectionSlackSeconds - right.connectionSlackSeconds ||
    left.waitSeconds - right.waitSeconds ||
    left.fromTripId.localeCompare(right.fromTripId) ||
    left.toTripId.localeCompare(right.toTripId)
  );
  return { connections, truncated };
}
