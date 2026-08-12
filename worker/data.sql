CREATE TABLE flags (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  target_type TEXT NOT NULL CHECK (target_type IN ('post','creator')),
  platform TEXT NOT NULL,
  native_id TEXT NOT NULL,
  flagger_id TEXT NOT NULL,
  evidence_text TEXT NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE INDEX idx_flags_target ON flags (target_type, platform, native_id);
CREATE INDEX idx_flags_flagger ON flags (flagger_id, created_at);

-- 'cleared' = block removed regardless of quorum
-- 'published' = blocked regardless of quorum
CREATE TABLE overrides (
  target_type TEXT NOT NULL CHECK (target_type IN ('post','creator')),
  platform TEXT NOT NULL,
  native_id TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('cleared','published')),
  note TEXT,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (target_type, platform, native_id)
);