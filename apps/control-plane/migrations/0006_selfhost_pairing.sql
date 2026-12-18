-- Self-hosted servers linked by the setup command (`curl … /install.sh | sh -s -- --pair <code>`).
-- Additive only: the previous version keeps working against this schema (expand, then contract).

-- One-time codes for the setup command. Only the code's SHA-256 is stored; `id` is the handle the web app polls with.
CREATE TABLE IF NOT EXISTS selfhost_pairings (
  id TEXT PRIMARY KEY,
  code_hash TEXT NOT NULL UNIQUE,
  clerk_user_id TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  paired_at INTEGER,
  relay_origin TEXT,
  server_name TEXT
);
CREATE INDEX IF NOT EXISTS selfhost_pairings_user ON selfhost_pairings (clerk_user_id);
CREATE INDEX IF NOT EXISTS selfhost_pairings_expires ON selfhost_pairings (expires_at);

-- The computer a linked server runs on, shown in the app. Null for Cloudflare deploys and servers connected by address.
ALTER TABLE user_backends ADD COLUMN server_name TEXT;

-- A linked server's agent authenticates by its relay origin (`relay://<id>`).
CREATE INDEX IF NOT EXISTS user_backends_origin ON user_backends (backend_origin);
