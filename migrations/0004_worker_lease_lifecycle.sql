-- Additive lease lifecycle metadata. The partial unique index intentionally fails
-- if legacy data contains duplicate active jobs; resolve that data explicitly
-- before applying this migration. Never rewrite or delete rows automatically.
ALTER TABLE compute_worker_leases ADD COLUMN expired_at TEXT;
ALTER TABLE compute_worker_leases ADD COLUMN revoked_at TEXT;
ALTER TABLE compute_worker_leases ADD COLUMN expired_transition_id TEXT;
ALTER TABLE compute_worker_leases ADD COLUMN revoked_transition_id TEXT;

CREATE UNIQUE INDEX IF NOT EXISTS idx_compute_worker_leases_one_active_job
    ON compute_worker_leases(job_id)
    WHERE status = 'active';

CREATE INDEX IF NOT EXISTS idx_compute_worker_leases_expired_transition
    ON compute_worker_leases(expired_transition_id)
    WHERE expired_transition_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_compute_worker_leases_revoked_transition
    ON compute_worker_leases(revoked_transition_id)
    WHERE revoked_transition_id IS NOT NULL;

INSERT OR IGNORE INTO compute_schema_migrations(version, applied_at)
VALUES ('0004_worker_lease_lifecycle', strftime('%Y-%m-%dT%H:%M:%fZ', 'now'));
