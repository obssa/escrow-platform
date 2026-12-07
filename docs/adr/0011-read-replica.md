# ADR 0011: Reads from a replica (R6)

Date: 7 Dec 2026 · Status: accepted

docs/02 plans a read replica from day one: "dashboards, exports, lists and back-office" read from it, and the primary
serves writes and requests that must see their own writes. This records what reads from it now, how the service knows
the replica is current enough, and what stays on the primary.

## 1. What reads from the replica

| Route                         | What it is                          | Why it is safe to be a little behind                                       |
| ----------------------------- | ----------------------------------- | -------------------------------------------------------------------------- |
| `GET /v1/orgs/{id}/summary`   | A business's dashboard              | Totals that change all day; a reload shows the newest                      |
| `GET /v1/orgs/{id}/deals`     | A business's deals, fifty at a time | A list; each deal's own page reads the primary and is told of changes live |
| `GET /v1/orgs/{id}/statement` | A period's totals                   | A period of whole days, mostly in the past                                 |

Everything else reads the primary. In particular:

- **Exports** (`POST /v1/orgs/{id}/exports`): each is recorded as it is made, in the transaction that reads it.
- **A deal's page and its live stream** (ADR 0010): a person who just acted must see what they did.
- **Sign-in and sessions**: a session ended a moment ago must not still work. Every request's sign-in check reads the
  primary, also on the routes above.
- **The back office**: each deal, dispute and agreement a staff member is shown is recorded as it is read (#184); the
  work queue is read again just after an item is handled, and must not show it still waiting. Its lists can move later,
  each with its own reason.
- **The measurements** (`observed.ts`): they are about the primary.

## 2. Who may read is checked on the primary

A member's role is read under a lock that waits for a change of members (review of #118), so a member removed a moment
ago is refused. A replica cannot take that lock with the primary: advisory locks on a standby are its own, and row locks
are refused there **[Verify]** (PostgreSQL 18 manual, "Hot Standby", sections 26.4.1 and 26.4.3, read 7 Dec 2026). So
`readFor` (`platform/replica.ts`) checks in a short transaction on the primary, then reads in one on the replica, for the
same organisation (row-level security applies there as on the primary: `SET` and `set_config` are allowed on a standby,
same source). A member removed between the two is answered once more, with what they could see a moment before.

With no replica, or one not in use, both run in one transaction on the primary, exactly as before.

## 3. How far behind, measured against the primary

The replica is used only while it is less than **2 seconds** behind. It is measured from the primary's side, twice a
second: the service reads the primary's write position (`pg_current_wal_lsn()`) and remembers when; then reads what the
replica has replayed (`pg_last_wal_replay_lsn()`). The replica is as far behind as the newest remembered position it has
reached. Asking the replica alone is not enough: one that lost its link to the primary has replayed all it received and
looks current. Measured this way, a replica that stopped receiving falls behind every remembered position within two
seconds, and reads go back to the primary.

- On a database that is not a replica (the tests, or `READ_REPLICA_URL` pointed at the primary), it answers its own
  write position, so it is level: `pg_last_wal_replay_lsn()` is null there, and `pg_current_wal_lsn()` cannot be called
  during recovery **[Verify]** (PostgreSQL 18 manual, "System Administration Functions", tables 9.97 and 9.98, read 7 Dec
  2026). The query asks for the one the server can answer.
- The lag is known to within one check: a replica just behind counts as up to half a second behind.
- A check that fails (the replica cannot be reached) stops its use until one succeeds; so does a read on it that fails.
  That read is made again on the primary, so the person is answered. A query cancelled on the replica because it
  conflicts with what it is replaying is one such failure **[Verify]** (same manual, section 26.4.2: such queries "will
  be canceled").

## 4. Running it

- `READ_REPLICA_URL`: the replica, with a login no stronger than `DATABASE_URL`'s, checked at start like the others. Its
  pool has as many connections as the primary's. Unset, everything reads the primary.
- `escrow_replica_in_use` (1 while reads go to it) and `escrow_replica_lag_seconds`. `ReplicaNotInUse` opens a ticket
  after ten minutes on the primary: customers are still answered, by the primary, which does more work
  (docs/runbooks.md).
- In the tests a pool whose transactions are all read-only stands in for the replica: any write on these routes fails
  there, and the answers must equal the primary's.

## 5. Not done

- No replica runs in the sandbox or in CI: the stand-in proves the routes only read, not how a real one behaves under
  load. The 30,000-user run (R6 step 4) should include one.
- Staleness is bounded by the 2 seconds, not removed: a member who just changed a payment link and opens the dashboard
  may see the old count for up to that long.
