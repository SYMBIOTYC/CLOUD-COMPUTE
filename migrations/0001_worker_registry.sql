PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS compute_schema_migrations (
    version TEXT PRIMARY KEY,
    applied_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS compute_workers (
    worker_id TEXT PRIMARY KEY CHECK (length(worker_id) BETWEEN 3 AND 128),
    display_name TEXT NOT NULL CHECK (length(trim(display_name)) BETWEEN 1 AND 160),
    runtime TEXT NOT NULL CHECK (length(trim(runtime)) BETWEEN 1 AND 80),
    os_arch TEXT NOT NULL CHECK (length(trim(os_arch)) BETWEEN 1 AND 80),
    software_version TEXT NOT NULL CHECK (length(trim(software_version)) BETWEEN 1 AND 80),
    max_concurrency INTEGER NOT NULL CHECK (max_concurrency BETWEEN 1 AND 256),
    state TEXT NOT NULL DEFAULT 'registered'
        CHECK (state IN ('registered', 'ready', 'draining', 'offline', 'revoked')),
    labels_json TEXT NOT NULL DEFAULT '{}'
        CHECK (json_valid(labels_json) AND json_type(labels_json) = 'object'),
    last_heartbeat_at TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    revoked_at TEXT
);

CREATE INDEX IF NOT EXISTS idx_compute_workers_state_heartbeat
    ON compute_workers(state, last_heartbeat_at);

CREATE TABLE IF NOT EXISTS compute_worker_capabilities (
    worker_id TEXT NOT NULL,
    capability TEXT NOT NULL CHECK (length(trim(capability)) BETWEEN 1 AND 128),
    created_at TEXT NOT NULL,
    PRIMARY KEY (worker_id, capability),
    FOREIGN KEY (worker_id) REFERENCES compute_workers(worker_id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS compute_worker_leases (
    lease_id TEXT PRIMARY KEY CHECK (length(lease_id) BETWEEN 3 AND 128),
    worker_id TEXT NOT NULL,
    job_id TEXT NOT NULL CHECK (length(job_id) BETWEEN 1 AND 128),
    status TEXT NOT NULL DEFAULT 'active'
        CHECK (status IN ('active', 'released', 'expired', 'revoked')),
    generation INTEGER NOT NULL DEFAULT 1 CHECK (generation >= 1),
    issued_at TEXT NOT NULL,
    renewed_at TEXT,
    expires_at TEXT NOT NULL,
    released_at TEXT,
    CHECK (julianday(expires_at) > julianday(issued_at)),
    FOREIGN KEY (worker_id) REFERENCES compute_workers(worker_id) ON DELETE RESTRICT
);

CREATE INDEX IF NOT EXISTS idx_compute_worker_leases_worker_status
    ON compute_worker_leases(worker_id, status, expires_at);

CREATE INDEX IF NOT EXISTS idx_compute_worker_leases_job
    ON compute_worker_leases(job_id, status);

CREATE TABLE IF NOT EXISTS compute_worker_events (
    event_id TEXT PRIMARY KEY CHECK (length(event_id) BETWEEN 3 AND 128),
    worker_id TEXT NOT NULL,
    event_type TEXT NOT NULL CHECK (length(trim(event_type)) BETWEEN 1 AND 80),
    payload_json TEXT NOT NULL DEFAULT '{}'
        CHECK (json_valid(payload_json) AND json_type(payload_json) = 'object'),
    occurred_at TEXT NOT NULL,
    FOREIGN KEY (worker_id) REFERENCES compute_workers(worker_id) ON DELETE RESTRICT
);

CREATE INDEX IF NOT EXISTS idx_compute_worker_events_worker_time
    ON compute_worker_events(worker_id, occurred_at);

CREATE TRIGGER IF NOT EXISTS trg_compute_worker_events_no_update
BEFORE UPDATE ON compute_worker_events
BEGIN
    SELECT RAISE(ABORT, 'compute_worker_events is append-only');
END;

CREATE TRIGGER IF NOT EXISTS trg_compute_worker_events_no_delete
BEFORE DELETE ON compute_worker_events
BEGIN
    SELECT RAISE(ABORT, 'compute_worker_events is append-only');
END;

INSERT OR IGNORE INTO compute_schema_migrations(version, applied_at)
VALUES ('0001_worker_registry', strftime('%Y-%m-%dT%H:%M:%fZ', 'now'));
