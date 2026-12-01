CREATE TABLE IF NOT EXISTS series (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  source TEXT NOT NULL,
  unit TEXT NOT NULL,
  freq TEXT NOT NULL,
  release_lag TEXT,
  connector_hash TEXT NOT NULL DEFAULT '',
  license TEXT NOT NULL DEFAULT ''
);
CREATE TABLE IF NOT EXISTS observations (
  series_id TEXT NOT NULL,
  obs_date TEXT NOT NULL,
  available_at TEXT NOT NULL,
  value REAL,
  vintage TEXT NOT NULL DEFAULT '',
  fetched_at TEXT NOT NULL,
  PRIMARY KEY (series_id, obs_date, vintage)
);
CREATE INDEX IF NOT EXISTS observations_series_available
  ON observations (series_id, available_at);
