CREATE EXTENSION IF NOT EXISTS postgis;

CREATE TABLE IF NOT EXISTS data_sources (
  id text PRIMARY KEY,
  name text NOT NULL,
  source_url text NOT NULL,
  license text,
  dataset_updated_at timestamptz,
  imported_at timestamptz NOT NULL DEFAULT now(),
  status text NOT NULL DEFAULT 'imported',
  record_count integer NOT NULL DEFAULT 0,
  metadata jsonb NOT NULL DEFAULT '{}'::jsonb
);

CREATE TABLE IF NOT EXISTS transport_modes (
  id text PRIMARY KEY,
  name text NOT NULL,
  color text NOT NULL,
  enabled boolean NOT NULL DEFAULT true,
  metadata jsonb NOT NULL DEFAULT '{}'::jsonb
);

INSERT INTO transport_modes (id, name, color) VALUES
  ('bus', 'Автобус / электробус', '#1d9a64'),
  ('tram', 'Трамвай', '#df3c42'),
  ('trolleybus', 'Троллейбус', '#2875cf'),
  ('minibus', 'Маршрутное такси', '#8353c7'),
  ('metro', 'Метро', '#d21f3c'),
  ('mcc', 'МЦК', '#df1f78'),
  ('mcd', 'МЦД', '#168b64')
ON CONFLICT (id) DO NOTHING;

CREATE TABLE IF NOT EXISTS routes (
  id text PRIMARY KEY,
  source_id text NOT NULL REFERENCES data_sources(id) ON UPDATE CASCADE,
  external_id text,
  short_name text NOT NULL,
  long_name text,
  mode_id text NOT NULL REFERENCES transport_modes(id),
  operator text,
  official_color text,
  active_from date,
  active_to date,
  metadata jsonb NOT NULL DEFAULT '{}'::jsonb,
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS routes_mode_idx ON routes(mode_id);
CREATE INDEX IF NOT EXISTS routes_source_idx ON routes(source_id);

CREATE TABLE IF NOT EXISTS stops (
  id text PRIMARY KEY,
  source_id text NOT NULL REFERENCES data_sources(id) ON UPDATE CASCADE,
  name text NOT NULL,
  geom geometry(Point, 4326) NOT NULL,
  parent_station_id text,
  metadata jsonb NOT NULL DEFAULT '{}'::jsonb,
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS stops_geom_gix ON stops USING gist(geom);
CREATE INDEX IF NOT EXISTS stops_source_idx ON stops(source_id);

CREATE TABLE IF NOT EXISTS route_patterns (
  id text PRIMARY KEY,
  route_id text NOT NULL REFERENCES routes(id) ON DELETE CASCADE,
  direction_name text,
  geom geometry(MultiLineString, 4326),
  service_calendar jsonb NOT NULL DEFAULT '{}'::jsonb,
  service_start text,
  service_end text,
  metadata jsonb NOT NULL DEFAULT '{}'::jsonb
);
CREATE INDEX IF NOT EXISTS route_patterns_geom_gix ON route_patterns USING gist(geom);
CREATE INDEX IF NOT EXISTS route_patterns_route_idx ON route_patterns(route_id);

CREATE TABLE IF NOT EXISTS route_stops (
  pattern_id text NOT NULL REFERENCES route_patterns(id) ON DELETE CASCADE,
  stop_id text NOT NULL REFERENCES stops(id) ON DELETE CASCADE,
  stop_sequence integer NOT NULL,
  arrival_time text,
  departure_time text,
  PRIMARY KEY (pattern_id, stop_sequence),
  UNIQUE (pattern_id, stop_id, stop_sequence)
);
CREATE INDEX IF NOT EXISTS route_stops_stop_idx ON route_stops(stop_id);

CREATE TABLE IF NOT EXISTS transfers (
  id text PRIMARY KEY,
  source_id text NOT NULL REFERENCES data_sources(id) ON UPDATE CASCADE,
  from_stop_id text NOT NULL REFERENCES stops(id) ON DELETE CASCADE,
  to_stop_id text NOT NULL REFERENCES stops(id) ON DELETE CASCADE,
  transfer_type text NOT NULL DEFAULT 'walking',
  distance_m numeric(8,2) NOT NULL DEFAULT 0 CHECK (distance_m >= 0),
  duration_s integer CHECK (duration_s IS NULL OR duration_s >= 0),
  metadata jsonb NOT NULL DEFAULT '{}'::jsonb,
  CHECK (from_stop_id <> to_stop_id)
);
CREATE INDEX IF NOT EXISTS transfers_from_idx ON transfers(from_stop_id);
CREATE INDEX IF NOT EXISTS transfers_to_idx ON transfers(to_stop_id);

CREATE TABLE IF NOT EXISTS import_history (
  id bigserial PRIMARY KEY,
  source_id text NOT NULL,
  started_at timestamptz NOT NULL DEFAULT now(),
  finished_at timestamptz,
  status text NOT NULL,
  records jsonb NOT NULL DEFAULT '{}'::jsonb,
  errors jsonb NOT NULL DEFAULT '[]'::jsonb
);
