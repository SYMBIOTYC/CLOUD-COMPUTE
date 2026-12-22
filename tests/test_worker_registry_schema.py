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


if __name__ == "__main__":
    unittest.main()
