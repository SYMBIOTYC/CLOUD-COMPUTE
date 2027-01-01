-- Persist identity and health observations for long-lived Ubuntu hosts.
-- A host-presence lease gates new compute work only; it never stops the host or user processes.
ALTER TABLE compute_workers ADD COLUMN host_boot_id TEXT;
ALTER TABLE compute_workers ADD COLUMN heartbeat_sequence INTEGER NOT NULL DEFAULT 0
    CHECK (heartbeat_sequence >= 0);
ALTER TABLE compute_workers ADD COLUMN agent_version TEXT
    CHECK (agent_version IS NULL OR length(agent_version) BETWEEN 1 AND 80);
ALTER TABLE compute_workers ADD COLUMN health_json TEXT NOT NULL DEFAULT '{}'
    CHECK (json_valid(health_json) AND json_type(health_json) = 'object');
ALTER TABLE compute_workers ADD COLUMN host_lease_expires_at TEXT;

CREATE INDEX IF NOT EXISTS idx_compute_workers_host_lease
    ON compute_workers(state, host_lease_expires_at);

INSERT OR IGNORE INTO compute_schema_migrations(version, applied_at)
VALUES ('0005_worker_host_heartbeat_lease', strftime('%Y-%m-%dT%H:%M:%fZ', 'now'));

ALTER TABLE compute_workers ADD COLUMN pending_credential_id TEXT;
ALTER TABLE compute_workers ADD COLUMN pending_token_hash TEXT
    CHECK (pending_token_hash IS NULL OR (length(pending_token_hash)=64 AND pending_token_hash NOT GLOB '*[^0-9a-f]*'));
ALTER TABLE compute_workers ADD COLUMN pending_expires_at TEXT;
CREATE UNIQUE INDEX IF NOT EXISTS idx_compute_workers_pending_credential_hash
    ON compute_workers(pending_token_hash)
    WHERE pending_token_hash IS NOT NULL;
