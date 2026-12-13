-- Published artifact share handles: maps opaque public handles on artifacts.kiko.works to owner backends.
CREATE TABLE IF NOT EXISTS artifact_publications_registry (
  handle TEXT PRIMARY KEY,
  clerk_user_id TEXT NOT NULL,
  owner_key TEXT NOT NULL,
  backend_origin TEXT NOT NULL,
  publication_id TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
