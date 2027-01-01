import sqlite3
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
MIGRATIONS = sorted((ROOT / "migrations").glob("*.sql"))


class WorkerRegistrySchemaTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        if not MIGRATIONS:
            raise AssertionError("Missing additive D1 migrations")
        cls.sql = [path.read_text(encoding="utf-8") for path in MIGRATIONS]

    def setUp(self):
        self.db = sqlite3.connect(":memory:")
        self.db.execute("PRAGMA foreign_keys = ON")
        for migration_sql in self.sql:
            self.db.executescript(migration_sql)

    def tearDown(self):
        self.db.close()

    def create_worker(self, worker_id="worker-test-01", **overrides):
        values = {
            "worker_id": worker_id,
            "display_name": "Test CPU worker",
            "runtime": "linux-process",
            "os_arch": "linux-x86_64",
            "software_version": "0.1.0",
            "max_concurrency": 2,
            "state": "registered",
            "labels_json": "{}",
            "created_at": "2026-12-03T00:00:00Z",
            "updated_at": "2026-12-03T00:00:00Z",
        }
        values.update(overrides)
        columns = ", ".join(values)
        placeholders = ", ".join("?" for _ in values)
        self.db.execute(
            f"INSERT INTO compute_workers ({columns}) VALUES ({placeholders})",
            tuple(values.values()),
        )

    def test_base_migrations_are_idempotent_and_expiry_migration_is_recorded(self):
        for migration_sql in self.sql[:2]:
            self.db.executescript(migration_sql)
        versions = {row[0] for row in self.db.execute(
            "SELECT version FROM compute_schema_migrations"
        ).fetchall()}
        self.assertEqual(versions, {
            "0001_worker_registry",
            "0002_worker_credentials",
            "0003_worker_credential_expiry",
            "0004_worker_lease_lifecycle",
            "0005_worker_host_heartbeat_lease",
        })
        columns = {row[1] for row in self.db.execute(
            "PRAGMA table_info(compute_worker_credentials)"
        ).fetchall()}
        self.assertIn("expires_at", columns)

    def test_registers_worker_and_capability(self):
        self.create_worker()
        self.db.execute(
            "INSERT INTO compute_worker_capabilities(worker_id, capability, created_at) "
            "VALUES (?, ?, ?)",
            ("worker-test-01", "image-processing", "2026-12-03T00:00:00Z"),
        )
        row = self.db.execute(
            "SELECT state, max_concurrency FROM compute_workers WHERE worker_id = ?",
            ("worker-test-01",),
        ).fetchone()
        self.assertEqual(row, ("registered", 2))

    def test_rejects_unknown_worker_state(self):
        with self.assertRaises(sqlite3.IntegrityError):
            self.create_worker(state="running")

    def test_rejects_non_positive_concurrency(self):
        with self.assertRaises(sqlite3.IntegrityError):
            self.create_worker(max_concurrency=0)

    def test_capability_requires_registered_worker(self):
        with self.assertRaises(sqlite3.IntegrityError):
            self.db.execute(
                "INSERT INTO compute_worker_capabilities(worker_id, capability, created_at) "
                "VALUES (?, ?, ?)",
                ("missing-worker", "image-processing", "2026-12-03T00:00:00Z"),
            )

    def test_lease_requires_valid_time_window(self):
        self.create_worker()
        with self.assertRaises(sqlite3.IntegrityError):
            self.db.execute(
                "INSERT INTO compute_worker_leases"
                "(lease_id, worker_id, job_id, status, issued_at, expires_at) "
                "VALUES (?, ?, ?, ?, ?, ?)",
                ("lease-1", "worker-test-01", "job-1", "active",
                 "2026-12-03T01:00:00Z", "2026-12-03T01:00:00Z"),
            )

    def test_lease_requires_existing_worker(self):
        with self.assertRaises(sqlite3.IntegrityError):
            self.db.execute(
                "INSERT INTO compute_worker_leases"
                "(lease_id, worker_id, job_id, status, issued_at, expires_at) "
                "VALUES (?, ?, ?, ?, ?, ?)",
                ("lease-1", "missing-worker", "job-1", "active",
                 "2026-12-03T01:00:00Z", "2026-12-03T02:00:00Z"),
            )


    def test_worker_credentials_store_only_a_sha256_hash(self):
        self.create_worker()
        self.db.execute(
            "INSERT INTO compute_worker_credentials"
            "(credential_id, worker_id, token_hash, scopes_json, created_at) "
            "VALUES (?, ?, ?, ?, ?)",
            ("credential-1", "worker-test-01", "a" * 64, '{"heartbeat":true}',
             "2026-12-03T00:00:00Z"),
        )
        columns = {
            row[1] for row in self.db.execute(
                "PRAGMA table_info(compute_worker_credentials)"
            ).fetchall()
        }
        self.assertIn("token_hash", columns)
        self.assertNotIn("token", columns)

    def test_worker_cannot_have_two_active_credentials(self):
        self.create_worker()
        self.db.execute(
            "INSERT INTO compute_worker_credentials"
            "(credential_id, worker_id, token_hash, scopes_json, created_at) "
            "VALUES (?, ?, ?, ?, ?)",
            ("credential-1", "worker-test-01", "a" * 64, '{}',
             "2026-12-03T00:00:00Z"),
        )
        with self.assertRaises(sqlite3.IntegrityError):
            self.db.execute(
                "INSERT INTO compute_worker_credentials"
                "(credential_id, worker_id, token_hash, scopes_json, created_at) "
                "VALUES (?, ?, ?, ?, ?)",
                ("credential-2", "worker-test-01", "b" * 64, '{}',
                 "2026-12-03T00:01:00Z"),
            )

    def test_revoked_credential_can_be_rotated(self):
        self.create_worker()
        self.db.execute(
            "INSERT INTO compute_worker_credentials"
            "(credential_id, worker_id, token_hash, scopes_json, created_at, revoked_at) "
            "VALUES (?, ?, ?, ?, ?, ?)",
            ("credential-1", "worker-test-01", "a" * 64, '{}',
             "2026-12-03T00:00:00Z", "2026-12-03T00:01:00Z"),
        )
        self.db.execute(
            "INSERT INTO compute_worker_credentials"
            "(credential_id, worker_id, token_hash, scopes_json, created_at) "
            "VALUES (?, ?, ?, ?, ?)",
            ("credential-2", "worker-test-01", "b" * 64, '{}',
             "2026-12-03T00:02:00Z"),
        )
        count = self.db.execute(
            "SELECT COUNT(*) FROM compute_worker_credentials "
            "WHERE worker_id = ? AND revoked_at IS NULL",
            ("worker-test-01",),
        ).fetchone()[0]
        self.assertEqual(count, 1)

    def test_worker_event_log_is_append_only(self):
        self.create_worker()
        self.db.execute(
            "INSERT INTO compute_worker_events"
            "(event_id, worker_id, event_type, payload_json, occurred_at) "
            "VALUES (?, ?, ?, ?, ?)",
            ("event-1", "worker-test-01", "registered", "{}", "2026-12-03T00:00:00Z"),
        )
        with self.assertRaises(sqlite3.IntegrityError):
            self.db.execute(
                "UPDATE compute_worker_events SET event_type = 'tampered' WHERE event_id = 'event-1'"
            )
        with self.assertRaises(sqlite3.IntegrityError):
            self.db.execute(
                "DELETE FROM compute_worker_events WHERE event_id = 'event-1'"
            )



    def create_active_credential(self, credential_id="credential-1"):
        self.db.execute(
            "INSERT INTO compute_worker_credentials"
            "(credential_id, worker_id, token_hash, scopes_json, created_at, expires_at) "
            "VALUES (?, ?, ?, ?, ?, ?)",
            (credential_id, "worker-test-01", "c" * 64, '{}',
             "2026-12-03T00:00:00Z", "2030-01-01T00:00:00Z"),
        )

    def test_drain_transition_preserves_credentials_and_audits_once(self):
        self.create_worker(state="ready")
        self.create_active_credential()
        timestamp = "2026-12-03T00:10:00Z"
        with self.db:
            self.db.execute(
                "UPDATE compute_workers SET state='draining',updated_at=? "
                "WHERE worker_id=? AND state NOT IN ('draining','revoked') AND revoked_at IS NULL",
                (timestamp, "worker-test-01"),
            )
            self.db.execute(
                "INSERT INTO compute_worker_events(event_id,worker_id,event_type,payload_json,occurred_at) "
                "SELECT ?,?,?,?,? WHERE changes()>0",
                ("event-drain-1", "worker-test-01", "worker_draining", '{"source":"github_actions_oidc"}', timestamp),
            )
        state = self.db.execute(
            "SELECT state FROM compute_workers WHERE worker_id='worker-test-01'"
        ).fetchone()[0]
        revoked_at = self.db.execute(
            "SELECT revoked_at FROM compute_worker_credentials WHERE credential_id='credential-1'"
        ).fetchone()[0]
        self.assertEqual(state, "draining")
        self.assertIsNone(revoked_at)
        self.assertEqual(self.db.execute(
            "SELECT COUNT(*) FROM compute_worker_events WHERE event_type='worker_draining'"
        ).fetchone()[0], 1)

        with self.db:
            self.db.execute(
                "UPDATE compute_workers SET state='draining',updated_at=? "
                "WHERE worker_id=? AND state NOT IN ('draining','revoked') AND revoked_at IS NULL",
                ("2026-12-03T00:11:00Z", "worker-test-01"),
            )
            self.db.execute(
                "INSERT INTO compute_worker_events(event_id,worker_id,event_type,payload_json,occurred_at) "
                "SELECT ?,?,?,?,? WHERE changes()>0",
                ("event-drain-duplicate", "worker-test-01", "worker_draining", "{}", "2026-12-03T00:11:00Z"),
            )
        self.assertEqual(self.db.execute(
            "SELECT COUNT(*) FROM compute_worker_events WHERE event_type='worker_draining'"
        ).fetchone()[0], 1)

    def test_revoke_transition_revokes_credentials_and_audits_atomically(self):
        self.create_worker(state="draining")
        self.create_active_credential()
        timestamp = "2026-12-03T00:20:00Z"
        with self.db:
            self.db.execute(
                "UPDATE compute_workers SET state='revoked',revoked_at=?,updated_at=? "
                "WHERE worker_id=? AND state<>'revoked' AND revoked_at IS NULL",
                (timestamp, timestamp, "worker-test-01"),
            )
            self.db.execute(
                "INSERT INTO compute_worker_events(event_id,worker_id,event_type,payload_json,occurred_at) "
                "SELECT ?,?,?,?,? WHERE changes()>0",
                ("event-revoke-1", "worker-test-01", "worker_revoked", '{"source":"github_actions_oidc"}', timestamp),
            )
            self.db.execute(
                "UPDATE compute_worker_credentials SET revoked_at=? "
                "WHERE worker_id=? AND revoked_at IS NULL",
                (timestamp, "worker-test-01"),
            )
        worker = self.db.execute(
            "SELECT state,revoked_at FROM compute_workers WHERE worker_id='worker-test-01'"
        ).fetchone()
        credential = self.db.execute(
            "SELECT revoked_at FROM compute_worker_credentials WHERE credential_id='credential-1'"
        ).fetchone()
        event_count = self.db.execute(
            "SELECT COUNT(*) FROM compute_worker_events WHERE event_type='worker_revoked'"
        ).fetchone()[0]
        self.assertEqual(worker, ("revoked", timestamp))
        self.assertEqual(credential, (timestamp,))
        self.assertEqual(event_count, 1)

    def test_stale_drain_cannot_overwrite_revoke_or_append_a_false_event(self):
        self.create_worker(state="revoked", revoked_at="2026-12-03T00:30:00Z")
        timestamp = "2026-12-03T00:31:00Z"
        with self.db:
            self.db.execute(
                "UPDATE compute_workers SET state='draining',updated_at=? "
                "WHERE worker_id=? AND state NOT IN ('draining','revoked') AND revoked_at IS NULL",
                (timestamp, "worker-test-01"),
            )
            self.db.execute(
                "INSERT INTO compute_worker_events(event_id,worker_id,event_type,payload_json,occurred_at) "
                "SELECT ?,?,?,?,? WHERE changes()>0",
                ("event-stale-drain", "worker-test-01", "worker_draining", "{}", timestamp),
            )
        state = self.db.execute(
            "SELECT state FROM compute_workers WHERE worker_id='worker-test-01'"
        ).fetchone()[0]
        events = self.db.execute(
            "SELECT COUNT(*) FROM compute_worker_events WHERE event_type='worker_draining'"
        ).fetchone()[0]
        self.assertEqual(state, "revoked")
        self.assertEqual(events, 0)


    def create_heartbeat_credential(self):
        self.db.execute(
            "INSERT INTO compute_worker_credentials"
            "(credential_id,worker_id,token_hash,scopes_json,created_at,expires_at) "
            "VALUES (?,?,?,?,?,?)",
            ("heartbeat-credential", "worker-test-01", "d" * 64,
             '{"heartbeat":true}', "2026-12-03T00:00:00Z", "2030-01-01T00:00:00Z"),
        )

    def apply_guarded_heartbeat(self, timestamp):
        results = []
        results.append(self.db.execute(
            "UPDATE compute_workers SET state=CASE WHEN state='draining' THEN state ELSE 'ready' END,"
            "last_heartbeat_at=?,updated_at=? WHERE worker_id=? AND revoked_at IS NULL "
            "AND state<>'revoked' AND EXISTS (SELECT 1 FROM compute_worker_credentials "
            "WHERE credential_id=? AND worker_id=? AND revoked_at IS NULL AND expires_at>?)",
            (timestamp, timestamp, "worker-test-01", "heartbeat-credential",
             "worker-test-01", timestamp),
        ).rowcount)
        results.append(self.db.execute(
            "UPDATE compute_worker_credentials SET last_used_at=? WHERE credential_id=? "
            "AND worker_id=? AND revoked_at IS NULL AND expires_at>? "
            "AND EXISTS (SELECT 1 FROM compute_workers WHERE worker_id=? "
            "AND revoked_at IS NULL AND state<>'revoked')",
            (timestamp, "heartbeat-credential", "worker-test-01", timestamp, "worker-test-01"),
        ).rowcount)
        self.db.execute(
            "INSERT INTO compute_worker_events(event_id,worker_id,event_type,payload_json,occurred_at) "
            "SELECT ?,?,?,?,? WHERE changes()>0",
            ("heartbeat-event", "worker-test-01", "heartbeat", "{}", timestamp),
        )
        return results

    def test_revoked_worker_rejects_heartbeat_without_audit_event(self):
        self.create_worker(state="ready")
        self.create_heartbeat_credential()
        with self.db:
            self.db.execute(
                "UPDATE compute_workers SET state='revoked',revoked_at=? WHERE worker_id=?",
                ("2026-12-03T00:10:00Z", "worker-test-01"),
            )
            self.db.execute(
                "UPDATE compute_worker_credentials SET revoked_at=? WHERE worker_id=?",
                ("2026-12-03T00:10:00Z", "worker-test-01"),
            )
            changes = self.apply_guarded_heartbeat("2026-12-03T00:11:00Z")
        self.assertEqual(changes, [0, 0])
        self.assertIsNone(self.db.execute(
            "SELECT last_heartbeat_at FROM compute_workers WHERE worker_id='worker-test-01'"
        ).fetchone()[0])
        self.assertEqual(self.db.execute(
            "SELECT COUNT(*) FROM compute_worker_events WHERE event_type='heartbeat'"
        ).fetchone()[0], 0)

    def test_active_worker_records_guarded_heartbeat_and_audit_event(self):
        self.create_worker(state="registered")
        self.create_heartbeat_credential()
        with self.db:
            changes = self.apply_guarded_heartbeat("2026-12-03T00:12:00Z")
        self.assertEqual(changes, [1, 1])
        self.assertEqual(self.db.execute(
            "SELECT state,last_heartbeat_at FROM compute_workers WHERE worker_id='worker-test-01'"
        ).fetchone(), ("ready", "2026-12-03T00:12:00Z"))
        self.assertEqual(self.db.execute(
            "SELECT COUNT(*) FROM compute_worker_events WHERE event_type='heartbeat'"
        ).fetchone()[0], 1)



    def test_lease_lifecycle_migration_adds_transition_markers_and_partial_unique_index(self):
        columns = {row[1] for row in self.db.execute(
            "PRAGMA table_info(compute_worker_leases)"
        ).fetchall()}
        self.assertTrue({
            "expired_at", "revoked_at",
            "expired_transition_id", "revoked_transition_id",
        }.issubset(columns))
        indexes = self.db.execute(
            "SELECT sql FROM sqlite_master WHERE type='index' "
            "AND name='idx_compute_worker_leases_one_active_job'"
        ).fetchone()
        self.assertIsNotNone(indexes)
        self.assertIn("WHERE status = 'active'", indexes[0])

    def test_lease_lifecycle_migration_preserves_existing_lease_rows(self):
        db = sqlite3.connect(":memory:")
        db.execute("PRAGMA foreign_keys = ON")
        try:
            for migration_sql in self.sql[:3]:
                db.executescript(migration_sql)
            db.execute(
                "INSERT INTO compute_workers(worker_id,display_name,runtime,os_arch,software_version,"
                "max_concurrency,state,labels_json,created_at,updated_at) "
                "VALUES(?,?,?,?,?,?,?, ?,?,?)",
                ("worker-preserve", "Preserve", "node", "linux-x64", "0.1", 2,
                 "ready", "{}", "2026-12-01T00:00:00.000Z", "2026-12-01T00:00:00.000Z"),
            )
            db.execute(
                "INSERT INTO compute_worker_leases(lease_id,worker_id,job_id,status,generation,issued_at,expires_at) "
                "VALUES(?,?,?,?,?,?,?)",
                ("lease-preserve", "worker-preserve", "job-preserve", "released", 3,
                 "2026-12-01T00:00:00.000Z", "2026-12-01T00:05:00.000Z"),
            )
            db.commit()
            db.executescript(self.sql[3])
            row = db.execute(
                "SELECT lease_id,worker_id,job_id,status,generation,issued_at,expires_at "
                "FROM compute_worker_leases WHERE lease_id='lease-preserve'"
            ).fetchone()
            self.assertEqual(row, (
                "lease-preserve", "worker-preserve", "job-preserve", "released", 3,
                "2026-12-01T00:00:00.000Z", "2026-12-01T00:05:00.000Z",
            ))
            self.assertEqual(db.execute(
                "SELECT version FROM compute_schema_migrations WHERE version='0004_worker_lease_lifecycle'"
            ).fetchone(), ("0004_worker_lease_lifecycle",))
        finally:
            db.close()

    def test_lease_lifecycle_migration_rejects_duplicate_active_jobs(self):
        db = sqlite3.connect(":memory:")
        db.execute("PRAGMA foreign_keys = ON")
        try:
            for migration_sql in self.sql[:3]:
                db.executescript(migration_sql)
            for worker_id in ("worker-dup-01", "worker-dup-02"):
                db.execute(
                    "INSERT INTO compute_workers(worker_id,display_name,runtime,os_arch,software_version,"
                    "max_concurrency,state,labels_json,created_at,updated_at) "
                    "VALUES(?,?,?,?,?,?,?, ?,?,?)",
                    (worker_id, "Duplicate", "node", "linux-x64", "0.1", 2,
                     "ready", "{}", "2026-12-01T00:00:00.000Z", "2026-12-01T00:00:00.000Z"),
                )
                db.execute(
                    "INSERT INTO compute_worker_leases(lease_id,worker_id,job_id,status,generation,issued_at,expires_at) "
                    "VALUES(?,?,?,?,?,?,?)",
                    ("lease-" + worker_id, worker_id, "job-duplicate", "active", 1,
                     "2026-12-01T00:00:00.000Z", "2026-12-01T00:05:00.000Z"),
                )
            db.commit()
            with self.assertRaises(sqlite3.IntegrityError):
                db.executescript(self.sql[3])
            columns = {row[1] for row in db.execute(
                "PRAGMA table_info(compute_worker_leases)"
            ).fetchall()}
            self.assertNotIn("expired_at", columns)
            self.assertIsNone(db.execute(
                "SELECT 1 FROM sqlite_master WHERE type='index' "
                "AND name='idx_compute_worker_leases_one_active_job'"
            ).fetchone())
        finally:
            db.close()



    def test_unique_transition_markers_prevent_same_timestamp_duplicate_expiry_events(self):
        self.create_worker(state="ready")
        timestamp = "2026-12-22T06:10:00.000Z"
        for lease_id, job_id in (("lease-expire-a", "job-expire-a"), ("lease-expire-b", "job-expire-b")):
            self.db.execute(
                "INSERT INTO compute_worker_leases(lease_id,worker_id,job_id,status,generation,issued_at,expires_at) "
                "VALUES(?,?,?,?,?,?,?)",
                (lease_id, "worker-test-01", job_id, "active", 1,
                 "2026-12-22T06:00:00.000Z", "2026-12-22T06:05:00.000Z"),
            )

        with self.db:
            for lease_id, transition_id, event_id in (
                ("lease-expire-a", "transition-a", "event-expire-a"),
                ("lease-expire-b", "transition-b", "event-expire-b"),
            ):
                self.db.execute(
                    "UPDATE compute_worker_leases SET status='expired',expired_at=?,expired_transition_id=? "
                    "WHERE lease_id=? AND status='active' AND expires_at<=?",
                    (timestamp, transition_id, lease_id, timestamp),
                )
                self.db.execute(
                    "INSERT INTO compute_worker_events(event_id,worker_id,event_type,payload_json,occurred_at) "
                    "SELECT ?,worker_id,'lease_expired',json_object('leaseId',lease_id,'generation',generation,"
                    "'transitionId',?),? FROM compute_worker_leases WHERE expired_transition_id=?",
                    (event_id, transition_id, timestamp, transition_id),
                )

        events = self.db.execute(
            "SELECT event_id,payload_json FROM compute_worker_events WHERE event_type='lease_expired' "
            "ORDER BY event_id"
        ).fetchall()
        self.assertEqual(len(events), 2)
        self.assertEqual({row[0] for row in events}, {"event-expire-a", "event-expire-b"})
        self.assertEqual(
            {self.db.execute("SELECT json_extract(?, '$.transitionId')", (row[1],)).fetchone()[0] for row in events},
            {"transition-a", "transition-b"},
        )




    def test_persistent_host_heartbeat_metadata_and_lease_columns_are_present(self):
        self.create_worker()
        columns = {
            row[1] for row in self.db.execute(
                "PRAGMA table_info(compute_workers)"
            ).fetchall()
        }
        self.assertTrue({
            "host_boot_id",
            "heartbeat_sequence",
            "agent_version",
            "health_json",
            "host_lease_expires_at",
        }.issubset(columns))
        self.db.execute(
            "UPDATE compute_workers SET host_boot_id=?,heartbeat_sequence=?,agent_version=?,health_json=?,host_lease_expires_at=? WHERE worker_id=?",
            (
                "7e9c2f20-ecdd-4ec4-84f4-19981ea31111",
                1,
                "0.1.0",
                '{"state":"healthy","load1m":0.25}',
                "2030-01-01T00:02:00Z",
                "worker-test-01",
            ),
        )
        row = self.db.execute(
            "SELECT heartbeat_sequence,agent_version,json_extract(health_json,'$.state'),host_lease_expires_at FROM compute_workers WHERE worker_id=?",
            ("worker-test-01",),
        ).fetchone()
        self.assertEqual(row, (1, "0.1.0", "healthy", "2030-01-01T00:02:00Z"))
        with self.assertRaises(sqlite3.IntegrityError):
            self.db.execute(
                "UPDATE compute_workers SET health_json='[]' WHERE worker_id=?",
                ("worker-test-01",),
            )
        with self.assertRaises(sqlite3.IntegrityError):
            self.db.execute(
                "UPDATE compute_workers SET heartbeat_sequence=-1 WHERE worker_id=?",
                ("worker-test-01",),
            )


    def test_pending_worker_credential_rotation_columns_are_private_and_unique(self):
        self.create_worker()
        columns = {
            row[1] for row in self.db.execute(
                "PRAGMA table_info(compute_workers)"
            ).fetchall()
        }
        self.assertTrue({
            "pending_credential_id",
            "pending_token_hash",
            "pending_expires_at",
        }.issubset(columns))
        index = self.db.execute(
            "SELECT sql FROM sqlite_master WHERE type='index' "
            "AND name='idx_compute_workers_pending_credential_hash'"
        ).fetchone()
        self.assertIsNotNone(index)
        self.assertIn("WHERE pending_token_hash IS NOT NULL", index[0])

        self.db.execute(
            "UPDATE compute_workers SET pending_credential_id=?,pending_token_hash=?,pending_expires_at=? WHERE worker_id=?",
            ("pending-01", "a" * 64, "2030-01-01T00:00:00Z", "worker-test-01"),
        )
        with self.assertRaises(sqlite3.IntegrityError):
            self.create_worker("worker-test-02")
            self.db.execute(
                "UPDATE compute_workers SET pending_credential_id=?,pending_token_hash=?,pending_expires_at=? WHERE worker_id=?",
                ("pending-02", "a" * 64, "2030-01-01T00:00:00Z", "worker-test-02"),
            )

if __name__ == "__main__":
    unittest.main()
