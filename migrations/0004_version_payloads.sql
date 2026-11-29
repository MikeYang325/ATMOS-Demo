CREATE TABLE IF NOT EXISTS version_payloads (
  version_id INTEGER NOT NULL REFERENCES versions(id),
  part INTEGER NOT NULL,
  content TEXT NOT NULL,
  PRIMARY KEY (version_id, part)
);
