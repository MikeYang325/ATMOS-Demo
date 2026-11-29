CREATE TABLE IF NOT EXISTS generation_runs (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  visitor TEXT NOT NULL,
  prompt TEXT NOT NULL,
  mode TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'running',
  kind TEXT,
  task TEXT,
  reason TEXT,
  classifier_model TEXT,
  classifier_provider TEXT,
  model TEXT,
  provider TEXT,
  error_code TEXT,
  error_message TEXT,
  version_id INTEGER,
  duration_ms INTEGER,
  started_at INTEGER NOT NULL,
  finished_at INTEGER
);
CREATE INDEX IF NOT EXISTS generation_runs_recent ON generation_runs(started_at DESC);
CREATE INDEX IF NOT EXISTS generation_runs_project ON generation_runs(project_id, started_at DESC);

CREATE TABLE IF NOT EXISTS generation_attempts (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES generation_runs(id) ON DELETE CASCADE,
  stage TEXT NOT NULL,
  attempt_no INTEGER NOT NULL,
  provider TEXT,
  model TEXT,
  status TEXT NOT NULL DEFAULT 'running',
  upstream_status INTEGER,
  upstream_code TEXT,
  request_excerpt TEXT,
  response_id TEXT,
  finish_reason TEXT,
  input_tokens INTEGER,
  output_tokens INTEGER,
  duration_ms INTEGER,
  error_code TEXT,
  error_message TEXT,
  response_excerpt TEXT,
  started_at INTEGER NOT NULL,
  finished_at INTEGER
);
CREATE INDEX IF NOT EXISTS generation_attempts_run ON generation_attempts(run_id, started_at);
