
ALTER TABLE flags ADD COLUMN ip_hash TEXT;

CREATE TABLE IF NOT EXISTS flaggers (
  flagger_id TEXT PRIMARY KEY,
  first_seen_at INTEGER NOT NULL
);

INSERT OR IGNORE INTO flaggers (flagger_id, first_seen_at)
SELECT flagger_id, MIN(created_at) FROM flags GROUP BY flagger_id;

CREATE TABLE IF NOT EXISTS selector_misses (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  surface TEXT NOT NULL,
  detail TEXT,
  created_at INTEGER NOT NULL
);