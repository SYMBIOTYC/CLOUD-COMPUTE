CREATE TABLE IF NOT EXISTS browser_sessions (
  id TEXT PRIMARY KEY NOT NULL,
  idempotency_key TEXT NOT NULL UNIQUE,
  status TEXT NOT NULL CHECK (status IN ('queued','running','stopping','stopped','failed')),
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  started_at TEXT,
  stopped_at TEXT,
  workflow_run_id TEXT,
  last_heartbeat_at TEXT,
  last_error_code TEXT
);

CREATE INDEX IF NOT EXISTS idx_browser_sessions_status_expiry
  ON browser_sessions(status, expires_at);

CREATE INDEX IF NOT EXISTS idx_browser_sessions_workflow_run
  ON browser_sessions(workflow_run_id)
  WHERE workflow_run_id IS NOT NULL;
