DELETE FROM flags
WHERE id NOT IN (
  SELECT MIN(id)
  FROM flags
  GROUP BY flagger_id, target_type, platform, native_id
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_flags_unique_per_flagger
  ON flags (flagger_id, target_type, platform, native_id);