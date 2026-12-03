CREATE TABLE IF NOT EXISTS compute_worker_credentials (
    credential_id TEXT PRIMARY KEY CHECK (length(credential_id) BETWEEN 3 AND 128),
    worker_id TEXT NOT NULL,
    token_hash TEXT NOT NULL UNIQUE
        CHECK (length(token_hash) = 64 AND token_hash NOT GLOB '*[^0-9a-f]*'),
    scopes_json TEXT NOT NULL DEFAULT '{}'
        CHECK (json_valid(scopes_json) AND json_type(scopes_json) = 'object'),
    created_at TEXT NOT NULL,
    rotated_at TEXT,
    revoked_at TEXT,
    last_used_at TEXT,
    FOREIGN KEY (worker_id) REFERENCES compute_workers(worker_id) ON DELETE RESTRICT
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_compute_worker_credentials_one_active
    ON compute_worker_credentials(worker_id)
    WHERE revoked_at IS NULL;

CREATE INDEX IF NOT EXISTS idx_compute_worker_credentials_worker
    ON compute_worker_credentials(worker_id, revoked_at);

INSERT OR IGNORE INTO compute_schema_migrations(version, applied_at)
VALUES ('0002_worker_credentials', strftime('%Y-%m-%dT%H:%M:%fZ', 'now'));
