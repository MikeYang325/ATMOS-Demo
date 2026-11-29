CREATE TABLE IF NOT EXISTS projects (
  id TEXT PRIMARY KEY, owner TEXT NOT NULL, name TEXT NOT NULL,
  head INTEGER, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS projects_owner ON projects(owner, updated_at DESC);
CREATE TABLE IF NOT EXISTS versions (
  id INTEGER PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects(id),
  number INTEGER NOT NULL, parent_id INTEGER REFERENCES versions(id), restored_from INTEGER REFERENCES versions(id),
  html TEXT NOT NULL, model TEXT NOT NULL, provider TEXT NOT NULL, summary TEXT NOT NULL, created_at TEXT NOT NULL,
  mutation TEXT NOT NULL UNIQUE, UNIQUE(project_id, number)
);
CREATE TABLE IF NOT EXISTS messages (
  id INTEGER PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects(id),
  version_id INTEGER REFERENCES versions(id), role TEXT NOT NULL, content TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS messages_project ON messages(project_id, id);
CREATE TABLE IF NOT EXISTS visitor_requests (
  visitor TEXT NOT NULL, ip TEXT NOT NULL, ts INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS visitor_requests_ts ON visitor_requests(ts);
CREATE TABLE IF NOT EXISTS usage (day TEXT PRIMARY KEY, attempts INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS messages_version ON messages(version_id, id);
CREATE INDEX IF NOT EXISTS requests_visitor ON visitor_requests(visitor, ts);
CREATE INDEX IF NOT EXISTS requests_ip ON visitor_requests(ip, ts);
CREATE TABLE IF NOT EXISTS generation_leases (
  project_id TEXT PRIMARY KEY REFERENCES projects(id),
  token TEXT NOT NULL, expires INTEGER NOT NULL
);
