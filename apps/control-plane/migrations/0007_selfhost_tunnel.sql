-- Self-host tunnel schema: the pairing table grew columns (purpose, device keys, server keys, relay id, platform)
-- after 0006 was already committed and possibly applied, so a database that ran the old 0006 cannot have its table
-- altered in place to match. Pairing rows are 15-minute codes with nothing worth keeping, so the table is dropped
-- and recreated with the full column set; 0006 is restored to its committed content and this follows it.
DROP TABLE IF EXISTS selfhost_pairings;
CREATE TABLE IF NOT EXISTS selfhost_pairings (
  id TEXT PRIMARY KEY,
  code_hash TEXT NOT NULL UNIQUE,
  clerk_user_id TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  paired_at INTEGER,
  purpose TEXT NOT NULL DEFAULT 'link',
  device_public_key TEXT NOT NULL,
  device_tag TEXT NOT NULL,
  device_name TEXT NOT NULL DEFAULT '',
  relay_origin TEXT,
  server_name TEXT,
  server_public_key TEXT,
  server_tag TEXT,
  relay_id TEXT,
  server_platform TEXT
);
CREATE INDEX IF NOT EXISTS selfhost_pairings_user ON selfhost_pairings (clerk_user_id);
CREATE INDEX IF NOT EXISTS selfhost_pairings_expires ON selfhost_pairings (expires_at);

-- Its operating system, so the app shows the right commands (PowerShell on Windows, sh elsewhere).
ALTER TABLE user_backends ADD COLUMN server_platform TEXT;
