# Database On-Call Runbook

> **Audience:** Operators and on-call engineers responsible for the Credence Backend PostgreSQL database.
>
> This document covers common alerts, initial diagnostic queries, escalation paths, and recovery procedures. It assumes
> the reader has `psql` shell access to the production database and basic familiarity with PostgreSQL.

---

## Table of Contents

1. [Common Alerts](#1-common-alerts)
2. [First Three Diagnostic Queries](#2-first-three-diagnostic-queries)
3. [Escalation & Hand-off](#3-escalation--hand-off)
4. [Recovery Procedures](#4-recovery-procedures)
5. [Reference](#5-reference)

---

## 1. Common Alerts

### 1.1 Database Down (`DatabaseDown`)

| Field          | Value                          |
|----------------|--------------------------------|
| **Severity**   | Critical                       |
| **Condition**  | Health check returns `down`    |
| **Auto-heal**  | Pod restarts after 3 failures  |

**Immediate steps:**

1. Verify from a separate shell:
   ```bash
   psql "$DATABASE_URL" -c "SELECT 1"
   ```
2. Check PostgreSQL logs:
   ```bash
   docker compose logs postgres --tail=100
   # or in k8s:
   kubectl logs -l app=postgres --tail=100 --namespace=default
   ```
3. Confirm disk space is not exhausted:
   ```sql
   SELECT pg_size_pretty(sum(pg_database_size(datname))) AS total
   FROM pg_database;
   ```

### 1.2 High Connection Count (`HighConnectionCount`)

| Field          | Value                            |
|----------------|----------------------------------|
| **Severity**   | Warning → Critical at 90 %       |
| **Threshold**  | > 80 % of `max_connections`      |

**Immediate steps:**

1. Count active connections and group by application:
   ```sql
   SELECT state, count(*)
   FROM pg_stat_activity
   GROUP BY state;
   ```
2. Identify the top consumer:
   ```sql
   SELECT application_name, client_addr, count(*)
   FROM pg_stat_activity
   GROUP BY application_name, client_addr
   ORDER BY count(*) DESC
   LIMIT 5;
   ```
3. If a known batch job is running, allow it to complete. Otherwise, terminate idle
   connections after notifying the team:
   ```sql
   SELECT pg_terminate_backend(pid)
   FROM pg_stat_activity
   WHERE state = 'idle'
     AND state_change < now() - INTERVAL '5 minutes';
   ```

### 1.3 Long-Running Query (`LongRunningQuery`)

| Field          | Value                        |
|----------------|------------------------------|
| **Severity**   | Warning                      |
| **Threshold**  | > 30 seconds                 |

**Immediate steps:**

1. Find the query:
   ```sql
   SELECT pid, now() - pg_stat_activity.query_start AS duration,
          query, state
   FROM pg_stat_activity
   WHERE state != 'idle'
     AND now() - pg_stat_activity.query_start > interval '30 seconds'
   ORDER BY duration DESC;
   ```
2. Evaluate whether to cancel:
   ```sql
   SELECT pg_cancel_backend(<pid>);
   -- Use pg_terminate_backend(<pid>) only as a last resort.
   ```
3. Check if the query is blocked by a lock:
   ```sql
   SELECT blocked_locks.pid     AS blocked_pid,
          blocking_locks.pid    AS blocking_pid,
          blocked_activity.query AS blocked_query,
          blocking_activity.query AS blocking_query
   FROM pg_locks blocked_locks
   JOIN pg_locks blocking_locks ON blocking_locks.locktype = blocked_locks.locktype
    AND blocking_locks.database IS NOT DISTINCT FROM blocked_locks.database
    AND blocking_locks.relation IS NOT DISTINCT FROM blocked_locks.relation
    AND blocking_locks.page IS NOT DISTINCT FROM blocked_locks.page
    AND blocking_locks.tuple IS NOT DISTINCT FROM blocked_locks.tuple
    AND blocking_locks.virtualxid IS NOT DISTINCT FROM blocked_locks.virtualxid
    AND blocking_locks.transactionid IS NOT DISTINCT FROM blocked_locks.transactionid
    AND blocking_locks.classid IS NOT DISTINCT FROM blocked_locks.classid
    AND blocking_locks.objid IS NOT DISTINCT FROM blocked_locks.objid
    AND blocking_locks.objsubid IS NOT DISTINCT FROM blocked_locks.objsubid
    AND blocking_locks.pid != blocked_locks.pid
   JOIN pg_stat_activity blocked_activity ON blocked_activity.pid = blocked_locks.pid
   JOIN pg_stat_activity blocking_activity ON blocking_activity.pid = blocking_locks.pid
   WHERE NOT blocked_locks.granted;
   ```

### 1.4 Replication Lag (`ReplicationLag`)

| Field          | Value                          |
|----------------|--------------------------------|
| **Severity**   | Warning → Critical at 300 MB   |
| **Condition**  | `pg_stat_replication` lag      |

**Immediate steps:**

1. Check lag on the standby:
   ```sql
   SELECT application_name, state, sync_state,
          pg_wal_lsn_diff(pg_current_wal_lsn(), replay_lsn) AS lag_bytes
   FROM pg_stat_replication;
   ```
2. Investigate network or I/O on the standby host.
3. If lag does not recover, consider failing over to a synchronous replica.

### 1.5 Table Bloat (`TableBloat`)

| Field          | Value                          |
|----------------|--------------------------------|
| **Severity**   | Warning                        |
| **Condition**  | Bloat ratio > 20 %             |

**Immediate steps:**

1. Identify bloated tables:
   ```sql
   SELECT schemaname, tablename,
          pg_size_pretty(pg_total_relation_size(schemaname||'.'||tablename)) AS total_size
   FROM pg_catalog.pg_tables
   WHERE schemaname NOT IN ('pg_catalog', 'information_schema');
   ```
2. Schedule a manual `VACUUM` (or `VACUUM FULL` off-peak):
   ```sql
   VACUUM ANALYZE <schema.table>;
   ```

---

## 2. First Three Diagnostic Queries

Whenever you are paged for a database-related incident, run these three queries
**before** taking any action. They give you a snapshot of the database's current
health and help you decide the next step quickly.

### Query 1: Overall Health & Activity

```sql
SELECT
  (SELECT count(*) FROM pg_stat_activity)                                         AS total_connections,
  (SELECT count(*) FROM pg_stat_activity WHERE state = 'active')                  AS active_queries,
  (SELECT count(*) FROM pg_stat_activity WHERE state = 'idle')                    AS idle_connections,
  (SELECT count(*) FROM pg_stat_activity WHERE wait_event_type = 'Lock')          AS locked_queries,
  (SELECT round(extract(epoch FROM max(now() - query_start))) FROM pg_stat_activity
   WHERE state = 'active' AND query NOT LIKE '%pg_stat_activity%')                AS longest_active_sec,
  (SELECT pg_size_pretty(sum(pg_database_size(datname))) FROM pg_database)        AS total_db_size;
```

**What to look for:**

- **active_queries >> 20** – Possible traffic spike or a misbehaving client.
- **locked_queries > 0** – A blocking lock is present; use the lock tree query (§ 1.3).
- **longest_active_sec > 30** – Investigate the slow query.

### Query 2: Identity & Attestation Volume

```sql
SELECT 'identities' AS table_name, count(*) AS row_count,
       pg_size_pretty(pg_total_relation_size('identities')) AS size
FROM identities
UNION ALL
SELECT 'attestations', count(*), pg_size_pretty(pg_total_relation_size('attestations'))
FROM attestations
UNION ALL
SELECT 'bonds', count(*), pg_size_pretty(pg_total_relation_size('bonds'))
FROM bonds
UNION ALL
SELECT 'settlements', count(*), pg_size_pretty(pg_total_relation_size('settlements'))
FROM settlements
ORDER BY row_count DESC;
```

**What to look for:**

- Unexpectedly high growth in any table that could indicate a runaway process.
- Bloat (size much larger than `row_count × avg_row_width` would suggest).

### Query 3: Recent Errors & Migration Status

```sql
-- Check the last applied migration
SELECT id, name, applied_at
FROM pgmigrations
ORDER BY applied_at DESC
LIMIT 5;

-- Check for any recently failed transactions (logged by our app error handler)
SELECT recorded_at, level, message
FROM audit_log
WHERE level = 'error'
  AND recorded_at > now() - interval '1 hour'
ORDER BY recorded_at DESC
LIMIT 20;
```

**What to look for:**

- Migration that ran recently and may have introduced a schema change.
- Error messages pointing to constraint violations, deadlocks, or timeouts.

---

## 3. Escalation & Hand-off

### Escalation Matrix

| Severity   | Response Time | Escalate To                     |
|------------|---------------|----------------------------------|
| Critical   | ≤ 15 min      | Senior Engineer + DBA team       |
| Warning    | ≤ 1 h         | Team lead (secondary on-call)    |
| Inform     | Next business  | Document in weekly triage        |

### When to Escalate

1. **Critical** alerts that do not resolve within 15 minutes of the first response.
2. Any alert with **data-loss potential** (e.g., replication failure, disk-full on a
   primary without a healthy replica).
3. **Repeated** same-alert firing within the same shift after a previous fix.
4. **Uncertainty** – if you are not sure what is happening, escalate early.

### Hand-off Procedure

1. Create a shared Slack / Teams thread with the incident ID and the current timeline.
2. Run the three diagnostic queries (§ 2) and paste the results into the thread.
3. Document any actions already taken (commands run, config changes) and their outcomes.
4. Add a brief summary of the suspected root cause and remaining open questions.

---

## 4. Recovery Procedures

### 4.1 Restore from Backup

> **Prerequisite:** Verify backup exists and is less than the RPO (Recovery Point Objective).

```bash
# 1. Download the latest backup
aws s3 cp s3://credence-backup/<env>/latest.dump /tmp/

# 2. Restore to a new DB (never restore directly to the primary)
createdb credence_restore
pg_restore --dbname=credence_restore --jobs=4 /tmp/latest.dump

# 3. Verify the restored data
psql -d credence_restore -c "SELECT count(*) FROM identities;"

# 4. Promote the restored DB
#    Update the DATABASE_URL environment variable to point to the restored instance
```

### 4.2 Manual Fail-over

> Only perform this when the primary is unrecoverable and a healthy replica exists.

```bash
# On the target replica:
pg_ctl promote -D /var/lib/postgresql/data

# Verify the replica is now accepting writes:
psql -c "SELECT pg_is_in_recovery();"
# → f (false means primary)

# Update application config to point to the new primary.
```

### 4.3 Drain Idle Connections

When the connection pool is exhausted and a restart is not possible:

```sql
-- Terminate idle connections older than 5 minutes
SELECT pg_terminate_backend(pid)
FROM pg_stat_activity
WHERE state = 'idle'
  AND state_change < now() - INTERVAL '5 minutes'
  AND pid != pg_backend_pid();
```

---

## 5. Reference

### Useful SQL Snippets

| Task                               | Query                                                                               |
|------------------------------------|--------------------------------------------------------------------------------------|
| Running queries longer than 10s    | See § 1.3                                                                            |
| Blocking lock tree                 | See § 1.3                                                                            |
| Table sizes                        | `SELECT relname, pg_size_pretty(pg_total_relation_size(oid)) FROM pg_class ORDER BY pg_total_relation_size(oid) DESC LIMIT 10;` |
| Index usage stats                  | `SELECT schemaname, tablename, indexname, idx_scan FROM pg_stat_user_indexes ORDER BY idx_scan ASC LIMIT 10;` |
| Database-wide VACUUM status        | `SELECT datname, age(frozenxid) FROM pg_database ORDER BY age(frozenxid) DESC;`      |

### Key Environment Variables

| Variable          | Purpose                                  | Example                                    |
|-------------------|------------------------------------------|--------------------------------------------|
| `DATABASE_URL`    | Full PostgreSQL connection string         | `postgres://credence:pass@host:5432/credence` |
| `DB_URL`          | Internal app DB connection string         | `postgresql://credence:pass@db:5432/credence` |
| `PG_SSLMODE`      | SSL mode for the connection               | `require`                                  |

### Links

- [Migration Safety Guide](MIGRATION_SAFETY.md) – safe patterns for schema changes
- [Schema Documentation](schema.md) – table and column reference
- [Architecture Overview](architecture.md) – system-level context
- [Monitoring & Alerts](monitoring.md) – Prometheus alert rules

---

For any questions not covered here, contact **#credence-ops** on Slack or escalate to the
**DBA team** (`dba@credence.org`).
