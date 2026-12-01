CREATE TABLE IF NOT EXISTS news (
  id TEXT PRIMARY KEY,
  source TEXT NOT NULL,
  title TEXT NOT NULL,
  summary TEXT NOT NULL,
  url TEXT NOT NULL,
  published_at TEXT NOT NULL,
  available_at TEXT NOT NULL,
  fetched_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS news_published ON news (published_at);
CREATE TABLE IF NOT EXISTS news_symbols (
  news_id TEXT NOT NULL,
  symbol TEXT NOT NULL,
  PRIMARY KEY (news_id, symbol)
);
CREATE INDEX IF NOT EXISTS news_symbols_symbol ON news_symbols (symbol);
CREATE TABLE IF NOT EXISTS calendar (
  id TEXT PRIMARY KEY,
  source TEXT NOT NULL,
  symbol TEXT NOT NULL,
  kind TEXT NOT NULL,
  event_date TEXT NOT NULL,
  time_of_day TEXT NOT NULL,
  fiscal_period TEXT NOT NULL DEFAULT '',
  eps_forecast REAL,
  available_at TEXT NOT NULL,
  fetched_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS calendar_symbol_available ON calendar (symbol, available_at);
CREATE INDEX IF NOT EXISTS calendar_partition
  ON calendar (source, symbol, kind, fiscal_period, available_at);
