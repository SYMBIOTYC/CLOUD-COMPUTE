import json
import re
import sqlite3
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
API_SOURCE = (ROOT / "services/control-plane/worker-registry-api.mjs").read_text(encoding="utf-8")
MIGRATIONS = sorted((ROOT / "migrations").glob("*.sql"))
SQL_LITERAL = re.compile(r'"((?:\\.|[^"\\])*)"')


def api_sql(prefix, occurrence=0):
    matches = []
    for match in SQL_LITERAL.finditer(API_SOURCE):
        value = json.loads('"' + match.group(1) + '"')
        if value.startswith(prefix):
            matches.append(value)
    if len(matches) <= occurrence:
        raise AssertionError(f"API SQL not found: {prefix!r} occurrence {occurrence}")
    return matches[occurrence]


class WorkerLeaseLifecycleSqlTests(unittest.TestCase):
    def setUp(self):
        self.db = sqlite3.connect(":memory:")
        self.db.execute("PRAGMA foreign_keys = ON")
        for migration in MIGRATIONS:
            self.db.executescript(migration.read_text(encoding="utf-8"))
        self.create_worker()

    def tearDown(self):
        self.db.close()

    def create_worker(self, worker_id="runner-01", max_concurrency=2):
        self.db.execute(
            "INSERT INTO compute_workers(worker_id,display_name,runtime,os_arch,software_version,"
            "max_concurrency,state,labels_json,created_at,updated_at,host_lease_expires_at) "
            "VALUES(?,?,?,?,?,?,?,?,?,?,?)",
            (worker_id, "Lease SQL test", "node", "linux-x64", "0.1.0",
             max_concurrency, "ready", "{}", "2026-12-22T06:00:00.000Z",
             "2026-12-22T06:00:00.000Z", "2099-01-01T00:00:00.000Z"),
        )
        self.db.commit()

    def test_create_sql_enforces_capacity_uniqueness_generation_and_audit(self):
        timestamp = "2026-12-22T06:00:00.000Z"
        expires = "2026-12-22T06:05:00.000Z"
        worker_id = "runner-01"
        job_id = "job-001"
        expire_sweep = api_sql(
            "UPDATE compute_worker_leases SET status='expired',expired_at=?,expired_transition_id=? "
        )
        expire_events = api_sql(
            "INSERT INTO compute_worker_events(event_id,worker_id,event_type,payload_json,occurred_at) "
            "SELECT lower(hex(randomblob(16))),worker_id,'lease_expired'"
        )
        create_lease = api_sql(
            "INSERT INTO compute_worker_leases(lease_id,worker_id,job_id,status,generation,issued_at,expires_at)"
        )
        create_event = api_sql(
            "INSERT INTO compute_worker_events(event_id,worker_id,event_type,payload_json,occurred_at) "
            "SELECT ?,worker_id,'lease_created'"
        )
        audit_event = api_sql(
            "INSERT INTO compute_worker_events(event_id,worker_id,event_type,payload_json,occurred_at) "
            "SELECT ?,?,?,?,? WHERE changes()>0"
        )
        release_lease = api_sql(
            "UPDATE compute_worker_leases SET status='released',released_at=?"
        )
        renew_lease = api_sql(
            "UPDATE compute_worker_leases SET renewed_at=?,expires_at=?"
        )

        with self.db:
            self.db.execute(
                expire_sweep,
                (timestamp, "expire-sweep-1", timestamp, job_id, worker_id),
            )
            self.db.execute(expire_events, ("expire-sweep-1", timestamp, "expire-sweep-1"))
            inserted = self.db.execute(
                create_lease,
                ("lease-001", job_id, job_id, timestamp, expires, worker_id, timestamp, timestamp, job_id),
            )
            self.assertEqual(inserted.rowcount, 1)
            self.db.execute(create_event, ("event-create-001", timestamp, "lease-001"))

        row = self.db.execute(
            "SELECT status,generation FROM compute_worker_leases WHERE lease_id='lease-001'"
        ).fetchone()
        self.assertEqual(row, ("active", 1))
        self.assertEqual(self.db.execute(
            "SELECT COUNT(*) FROM compute_worker_events WHERE event_type='lease_created'"
        ).fetchone()[0], 1)

        with self.db:
            duplicate = self.db.execute(
                create_lease,
                ("lease-duplicate", job_id, job_id, timestamp, expires, worker_id, timestamp, timestamp, job_id),
            )
            self.assertEqual(duplicate.rowcount, 0)
            self.db.execute(create_event, ("event-duplicate", timestamp, "lease-duplicate"))
        self.assertEqual(self.db.execute(
            "SELECT COUNT(*) FROM compute_worker_events WHERE event_type='lease_created'"
        ).fetchone()[0], 1)

        self.db.execute(
            "UPDATE compute_workers SET max_concurrency=1 WHERE worker_id=?",
            (worker_id,),
        )
        with self.db:
            at_capacity = self.db.execute(
                create_lease,
                ("lease-capacity", "job-002", "job-002", timestamp, expires, worker_id, timestamp, timestamp, "job-002"),
            )
            self.assertEqual(at_capacity.rowcount, 0)
            self.db.execute(create_event, ("event-capacity", timestamp, "lease-capacity"))
        self.assertEqual(self.db.execute(
            "SELECT COUNT(*) FROM compute_worker_leases WHERE status='active'"
        ).fetchone()[0], 1)

        released_at = "2026-12-22T06:02:00.000Z"
        with self.db:
            changed = self.db.execute(
                release_lease,
                (released_at, "lease-001", 1, released_at, worker_id),
            )
            self.assertEqual(changed.rowcount, 1)
            self.db.execute(
                audit_event,
                ("event-release-001", worker_id, "lease_released",
                 json.dumps({"leaseId": "lease-001", "generation": 1}), released_at),
            )
        self.db.execute(
            "UPDATE compute_workers SET max_concurrency=2 WHERE worker_id=?",
            (worker_id,),
        )

        with self.db:
            reassigned = self.db.execute(
                create_lease,
                ("lease-002", job_id, job_id, released_at, expires, worker_id, released_at, released_at, job_id),
            )
            self.assertEqual(reassigned.rowcount, 1)
            self.db.execute(create_event, ("event-create-002", released_at, "lease-002"))
        self.assertEqual(self.db.execute(
            "SELECT generation FROM compute_worker_leases WHERE lease_id='lease-002'"
        ).fetchone()[0], 2)

        renewed_at = "2026-12-22T06:03:00.000Z"
        renewed_until = "2026-12-22T06:13:00.000Z"
        with self.db:
            changed = self.db.execute(
                renew_lease,
                (renewed_at, renewed_until, "lease-002", 2, renewed_at, worker_id),
            )
            self.assertEqual(changed.rowcount, 1)
            self.db.execute(
                audit_event,
                ("event-renew-002", worker_id, "lease_renewed",
                 json.dumps({"leaseId": "lease-002", "generation": 2}), renewed_at),
            )
        self.assertEqual(self.db.execute(
            "SELECT renewed_at,expires_at FROM compute_worker_leases WHERE lease_id='lease-002'"
        ).fetchone(), (renewed_at, renewed_until))

        self.assertEqual(self.db.execute(
            "SELECT COUNT(*) FROM compute_worker_events WHERE event_type IN "
            "('lease_created','lease_released','lease_renewed')"
        ).fetchone()[0], 4)

    def test_worker_revoke_sql_expires_overdue_and_revokes_remaining_leases_once(self):
        worker_id = "runner-01"
        now = "2026-12-22T06:10:00.000Z"
        expired_lease = (
            "lease-overdue", worker_id, "job-overdue", "active", 1,
            "2026-12-22T06:00:00.000Z", "2026-12-22T06:05:00.000Z",
        )
        active_lease = (
            "lease-active", worker_id, "job-active", "active", 1,
            "2026-12-22T06:00:00.000Z", "2026-12-22T06:20:00.000Z",
        )
        self.db.executemany(
            "INSERT INTO compute_worker_leases(lease_id,worker_id,job_id,status,generation,issued_at,expires_at) "
            "VALUES(?,?,?,?,?,?,?)",
            (expired_lease, active_lease),
        )

        worker_revoke = api_sql(
            "UPDATE compute_workers SET state='revoked',revoked_at=?,updated_at=?"
        )
        audit_event = api_sql(
            "INSERT INTO compute_worker_events(event_id,worker_id,event_type,payload_json,occurred_at) "
            "SELECT ?,?,?,?,? WHERE changes()>0"
        )
        expire_leases = api_sql(
            "UPDATE compute_worker_leases SET status='expired',expired_at=?,expired_transition_id=? "
            "WHERE worker_id=? AND status='active'"
        )
        expire_events = api_sql(
            "INSERT INTO compute_worker_events(event_id,worker_id,event_type,payload_json,occurred_at) "
            "SELECT lower(hex(randomblob(16))),worker_id,'lease_expired'"
        )
        revoke_leases = api_sql(
            "UPDATE compute_worker_leases SET status='revoked',revoked_at=?,revoked_transition_id=?"
        )
        revoke_events = api_sql(
            "INSERT INTO compute_worker_events(event_id,worker_id,event_type,payload_json,occurred_at) "
            "SELECT lower(hex(randomblob(16))),worker_id,'lease_revoked'"
        )

        expired_marker = "expired-transition-unique"
        revoked_marker = "revoked-transition-unique"
        with self.db:
            changed = self.db.execute(worker_revoke, (now, now, worker_id))
            self.assertEqual(changed.rowcount, 1)
            self.db.execute(
                audit_event,
                ("event-worker-revoke", worker_id, "worker_revoked", "{}", now),
            )
            expired = self.db.execute(
                expire_leases,
                (now, expired_marker, worker_id, now, worker_id, now),
            )
            self.assertEqual(expired.rowcount, 1)
            self.db.execute(expire_events, (expired_marker, now, expired_marker))
            revoked = self.db.execute(
                revoke_leases,
                (now, revoked_marker, worker_id, now, worker_id, now),
            )
            self.assertEqual(revoked.rowcount, 1)
            self.db.execute(revoke_events, (revoked_marker, now, revoked_marker))

        statuses = dict(self.db.execute(
            "SELECT lease_id,status FROM compute_worker_leases"
        ).fetchall())
        self.assertEqual(statuses, {
            "lease-overdue": "expired",
            "lease-active": "revoked",
        })
        self.assertEqual(self.db.execute(
            "SELECT COUNT(*) FROM compute_worker_events WHERE event_type='lease_expired'"
        ).fetchone()[0], 1)
        self.assertEqual(self.db.execute(
            "SELECT COUNT(*) FROM compute_worker_events WHERE event_type='lease_revoked'"
        ).fetchone()[0], 1)
        self.assertEqual(self.db.execute(
            "SELECT expired_transition_id FROM compute_worker_leases WHERE lease_id='lease-overdue'"
        ).fetchone()[0], expired_marker)
        self.assertEqual(self.db.execute(
            "SELECT revoked_transition_id FROM compute_worker_leases WHERE lease_id='lease-active'"
        ).fetchone()[0], revoked_marker)


if __name__ == "__main__":
    unittest.main()
