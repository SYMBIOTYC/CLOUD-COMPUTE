ALTER TABLE compute_worker_credentials ADD COLUMN expires_at TEXT;
UPDATE compute_worker_credentials
SET expires_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '+30 days')
WHERE expires_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_compute_worker_credentials_expiry
    ON compute_worker_credentials(expires_at, revoked_at);
INSERT OR IGNORE INTO compute_schema_migrations(version, applied_at)
VALUES ('0003_worker_credential_expiry', strftime('%Y-%m-%dT%H:%M:%fZ', 'now'));
