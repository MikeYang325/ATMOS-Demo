CREATE TABLE IF NOT EXISTS model_cooldowns (
  route TEXT PRIMARY KEY,
  retry_at INTEGER NOT NULL
);
