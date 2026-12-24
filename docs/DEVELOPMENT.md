# Development notes

## Progress against the roadmap

| Phase | Status | Notes |
|---|---|---|
| 0 Requirements | Needs you | Confirm policies with your guide (see README, "Things you must do") |
| 1 Repo, tooling, CI | Done | Monorepo, TypeScript, CI workflow (CI file not run yet) |
| 2 Local infra | Done, Docker untested here | `docker-compose.yml` written; verified against a local PostgreSQL 16 instead |
| 3 Database | Done | `0001_schema.sql`, `0002_integrity.sql`; constraints tested in SQL |
| 4 Auth | Done | Exact-domain rule, OTP, rotation with reuse detection, reset, RBAC |
| 5 Resources | Done (API) | Catalogue, details, availability, admin CRUD, blocks, managers |
| 6 Exclusive booking | Done | Idempotency, quotas, holds, confirm, cancel, expiry |
| 7 Capacity booking | Done | Slot inventory, ordered locks, exactly-once release |
| 8 Check-in / no-show / waitlist | Partly | Check-in, no-show sweeper, penalties done. Waitlist promotion not yet |
| 9 Real-time / notifications | Partly | In-app notifications and an in-process event bus done. Socket.IO not yet |
| 10 Admin UI and analytics | Not started | Admin API exists; analytics queries and UI to do |
| 11-12 Hardening, deploy | Not started | |
| Frontend (React) | Not started | |

## Test results (run in the build sandbox)

48 automated tests pass against a real PostgreSQL 16: 1,000 simultaneous requests for one exclusive
slot (one winner), random overlapping ranges, adjacent ranges, idempotent retries, quota races,
cancel-versus-rebook, confirm-versus-expiry, duplicate sweepers, block-versus-booking races
(exclusive and capacity), last-seat contention, multi-slot capacity requests, the full legal and
illegal booking-state matrix, and the HTTP security cases (alg=none, forged role, CSRF, IDOR,
enumeration, OTP guess limits, refresh-token reuse). Latency figures from the sandbox are not
meaningful; measure on your own machine.

## Deviations from the blueprint and why

1. **`pg` with plain SQL migrations instead of Prisma.** Prisma's engine download is blocked in the
   build sandbox, so Prisma could not be run or verified. The concurrency-critical code is raw SQL in
   any case. Migrations are plain `.sql` files applied by `npm run api:migrate`. Prisma can be
   layered on later for simple CRUD if you want it (decision for you).
2. **Node 22 tested, PostgreSQL 16 tested.** The blueprint targets Node 26 and PostgreSQL 18. Nothing
   used is version specific, but re-run the test suite on your versions.
3. **Lock order changed.** The user row is locked before the idempotency row (the idempotency table's
   foreign key otherwise causes deadlocks between parallel requests from one user). Final order:
   user, idempotency, resource (shared), per-resource advisory lock (exclusive only), inventory rows
   ascending, new booking row. Release paths: booking row, then inventory rows ascending.
4. **Per-resource advisory lock for exclusive bookings.** Many concurrent inserts into an exclusion
   constraint create wait cycles that PostgreSQL only breaks after 1 second each, which made 400+
   simultaneous requests take minutes. A short advisory lock removes the cycles. The constraint
   remains the authority; the lock is a performance measure.
5. **Claim trigger avoids `ON CONFLICT`.** Speculative inserts on a table with an exclusion
   constraint can hang. See the comment in `0002_integrity.sql`.
6. **Sweepers are the primary expiry mechanism**, as recommended in the addendum. Redis and BullMQ
   are not needed yet and are not wired in.
7. **Same-day bookings only.** A booking must start and end on the same Asia/Kolkata date within the
   resource's opening hours. Overnight bookings are out of scope.
8. **Plus-addressing is rejected** (`name+tag@knit.ac.in`) so one mailbox cannot own several accounts.

## Not verified

Docker Compose file, GitHub Actions workflow, PostgreSQL 18, Node 26, real SMTP delivery.
