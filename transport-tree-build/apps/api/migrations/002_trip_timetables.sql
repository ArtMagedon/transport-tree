-- Preserve individual GTFS departures and per-stop timing without collapsing them into service windows.
CREATE TABLE IF NOT EXISTS service_trips (
  id text PRIMARY KEY,
  source_id text NOT NULL REFERENCES data_sources(id) ON UPDATE CASCADE ON DELETE CASCADE,
  route_id text NOT NULL REFERENCES routes(id) ON DELETE CASCADE,
  pattern_id text NOT NULL REFERENCES route_patterns(id) ON DELETE CASCADE,
  service_id text NOT NULL,
  start_time text,
  end_time text,
  metadata jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK (length(service_id) > 0)
);

CREATE INDEX IF NOT EXISTS service_trips_source_idx ON service_trips(source_id);
CREATE INDEX IF NOT EXISTS service_trips_route_idx ON service_trips(route_id);
CREATE INDEX IF NOT EXISTS service_trips_pattern_idx ON service_trips(pattern_id);
CREATE INDEX IF NOT EXISTS service_trips_service_idx ON service_trips(service_id);

CREATE TABLE IF NOT EXISTS trip_stop_times (
  trip_id text NOT NULL REFERENCES service_trips(id) ON DELETE CASCADE,
  stop_id text NOT NULL REFERENCES stops(id) ON DELETE CASCADE,
  stop_sequence integer NOT NULL CHECK (stop_sequence >= 0),
  arrival_time text,
  departure_time text,
  pickup_type smallint NOT NULL DEFAULT 0 CHECK (pickup_type BETWEEN 0 AND 3),
  drop_off_type smallint NOT NULL DEFAULT 0 CHECK (drop_off_type BETWEEN 0 AND 3),
  timepoint boolean NOT NULL DEFAULT true,
  PRIMARY KEY (trip_id, stop_sequence)
);

CREATE INDEX IF NOT EXISTS trip_stop_times_stop_idx ON trip_stop_times(stop_id);
CREATE INDEX IF NOT EXISTS trip_stop_times_trip_stop_idx ON trip_stop_times(trip_id, stop_id);
