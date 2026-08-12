-- Index recent flags so /verdict doesn't scan the whole table every time.
CREATE INDEX IF NOT EXISTS idx_flags_created_at ON flags (created_at, flagger_id);