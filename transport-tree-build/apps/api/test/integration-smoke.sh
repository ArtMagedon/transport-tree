#!/usr/bin/env sh
set -eu
API_BASE="${API_BASE:-http://127.0.0.1:3001}"
WEB_BASE="${WEB_BASE:-http://127.0.0.1:8080}"
ADMIN_TOKEN="${ADMIN_TOKEN:?ADMIN_TOKEN must be set}"

health="$(curl --fail --silent --show-error "$API_BASE/api/health")"
printf '%s' "$health" | jq -e '.status == "ok" and .database == "ok"' >/dev/null

import_result="$(curl --fail --silent --show-error \
  -X POST "$API_BASE/api/admin/import" \
  -H "Authorization: Bearer $ADMIN_TOKEN" \
  -H 'Content-Type: application/json' \
  --data-binary @apps/api/test/fixtures/ci-dataset.json)"
printf '%s' "$import_result" | jq -e '.counts.routes == 2 and .counts.stops == 4 and .counts.patterns == 2 and .counts.trips == 2 and .counts.tripStopTimes == 4 and .counts.transfers == 1' >/dev/null

nearby="$(curl --fail --silent --show-error \
  "$API_BASE/api/stops/nearby?lon=37.6173&lat=55.7558&radius=150")"
printf '%s' "$nearby" | jq -e 'any(.routes[]; .id == "CI-R1" and ((.nearestDistanceM | tonumber) < 1))' >/dev/null

connections="$(curl --fail --silent --show-error "$API_BASE/api/routes/CI-R1/connections?maxDistance=300")"
printf '%s' "$connections" | jq -e 'any(.connections[]; .route.routeId == "CI-R2")' >/dev/null

map_data="$(curl --fail --silent --show-error \
  "$API_BASE/api/map/routes?bbox=37.60,55.74,37.63,55.77&modes=bus")"
printf '%s' "$map_data" | jq -e 'any(.features[]; .properties.routeId == "CI-R1") and any(.features[]; .properties.routeId == "CI-R2")' >/dev/null

timetable="$(curl --fail --silent --show-error \
  "$API_BASE/api/patterns/CI-P1/trips?date=2026-12-12")"
printf '%s' "$timetable" | jq -e '.items | length == 1 and .[0].tripId == "CI-T1" and (.[0].stopTimes | length == 2)' >/dev/null

scheduled_connections="$(curl --fail --silent --show-error \
  "$API_BASE/api/patterns/CI-P1/scheduled-connections?toPatternId=CI-P2&date=2026-12-12")"
printf '%s' "$scheduled_connections" | jq -e '.items | length == 1 and .[0].fromTripId == "CI-T1" and .[0].toTripId == "CI-T2" and .[0].transferType == "minimum_time" and .[0].requiredTransferSeconds == 120 and .[0].connectionSlackSeconds == 0 and .[0].transferTimeKnown == true' >/dev/null

web_html="$(curl --fail --silent --show-error "$WEB_BASE/")"
printf '%s' "$web_html" | grep -q 'Transport Tree'
printf '%s\n' 'PostGIS/API/Web integration smoke test: PASS'
