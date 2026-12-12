-- Preserve individual GTFS trips and their exact stop-time rows.
-- Existing route_patterns continue to represent shared route geometry and service calendars.

CREATE TABLE IF NOT EXISTS route_trips (
  id text PRIMARY KEY,
  source_id text NOT NULL REFERENCES data_sources(id) ON UPDATE CASCADE ON DELETE CASCADE,
  pattern_id text NOT NULL REFERENCES route_patterns(id) ON DELETE CASCADE,
  external_id text NOT NULL,
  service_id text NOT NULL,
  trip_headsign text,
  trip_short_name text,
  direction_id text,
  block_id text,
  wheelchair_accessible smallint NOT NULL DEFAULT 0 CHECK (wheelchair_accessible BETWEEN 0 AND 2),
  bikes_allowed smallint NOT NULL DEFAULT 0 CHECK (bikes_allowed BETWEEN 0 AND 2),
  start_time text,
  end_time text,
  start_time_seconds integer CHECK (start_time_seconds IS NULL OR start_time_seconds >= 0),
  end_time_seconds integer CHECK (end_time_seconds IS NULL OR end_time_seconds >= 0),
  metadata jsonb NOT NULL DEFAULT '{}'::jsonb,
  UNIQUE (source_id, external_id)
);

CREATE INDEX IF NOT EXISTS route_trips_pattern_idx ON route_trips(pattern_id);
CREATE INDEX IF NOT EXISTS route_trips_source_idx ON route_trips(source_id);
CREATE INDEX IF NOT EXISTS route_trips_service_idx ON route_trips(service_id, start_time_seconds);

CREATE TABLE IF NOT EXISTS trip_stop_times (
  trip_id text NOT NULL REFERENCES route_trips(id) ON DELETE CASCADE,
  stop_sequence integer NOT NULL CHECK (stop_sequence >= 0),
  stop_id text NOT NULL REFERENCES stops(id) ON DELETE CASCADE,
  arrival_time text,
  departure_time text,
  pickup_type smallint NOT NULL DEFAULT 0 CHECK (pickup_type BETWEEN 0 AND 3),
  drop_off_type smallint NOT NULL DEFAULT 0 CHECK (drop_off_type BETWEEN 0 AND 3),
  stop_headsign text,
  shape_dist_traveled double precision CHECK (shape_dist_traveled IS NULL OR shape_dist_traveled >= 0),
  timepoint boolean NOT NULL DEFAULT true,
  metadata jsonb NOT NULL DEFAULT '{}'::jsonb,
  PRIMARY KEY (trip_id, stop_sequence)
);

CREATE INDEX IF NOT EXISTS trip_stop_times_stop_idx ON trip_stop_times(stop_id);
CREATE INDEX IF NOT EXISTS trip_stop_times_trip_stop_idx ON trip_stop_times(trip_id, stop_id);
