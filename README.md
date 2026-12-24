# Campus Resource Orchestration Platform (KNIT)

A secure campus resource reservation system that prevents double bookings under concurrent
requests. PostgreSQL (exclusion constraints, row locks, triggers) is the final authority for
correctness. This is a student mini project; it is not an official KNIT system.

**Status:** backend foundation, authentication, resource catalogue, the full booking engine and
the concurrency simulator are built and tested. The React frontend, waitlist promotion,
Socket.IO, Redis/BullMQ and analytics are the next phases. See `docs/DEVELOPMENT.md`.

## Quick start (development)

Requirements: Node.js 22 or newer, npm, Docker Desktop.

```bash
cp .env.example .env              # then edit it (see "Things you must do" below)
npm install
npm run db:up                     # PostgreSQL + Redis in Docker
npm run api:migrate               # create the schema
npm run api:seed                  # first admin + demo resources
npm run api:dev                   # API on http://localhost:4000
npm run api:worker                # second terminal: expiry / no-show / completion sweepers
```

Health checks: `GET /health/live`, `GET /health/ready`.
In development the verification codes are printed in the API console (no SMTP needed).

### Things you must do (I cannot do these for you)

1. **Secrets.** In `.env` set `JWT_ACCESS_SECRET` and `OTP_HMAC_SECRET` to long random values
   (`openssl rand -hex 48`, a different value for each). Never commit `.env`.
2. **First administrator.** Set `ADMIN_EMAIL` (must be `name@knit.ac.in`) and a strong
   `ADMIN_PASSWORD` in `.env` before `npm run api:seed`. Admin accounts cannot be created through the API.
3. **Email (SMTP).** Real OTP emails need SMTP credentials and permission to send from the KNIT
   domain. Ask the authorized mail administrator through your project guide, then fill the `SMTP_*`
   variables. Until then development mode prints emails to the console. Production refuses to start without SMTP.
4. **Policy numbers.** Hold time, check-in grace, cancellation deadline, quotas (`role_policies`
   table) and the no-show rule are examples. Confirm them with your project guide.
5. **Test database.** Tests rebuild their database from scratch. Create a dedicated one whose
   name ends in `_test` (the test runner refuses anything else):
   ```bash
   docker compose exec postgres createdb -U postgres campus_test
   TEST_DATABASE_URL=postgresql://postgres:postgres@localhost:5432/campus_test npm run api:test
   ```

## Concurrency simulator (the headline demo)

Use a test or staging database only. Start the API with `RATE_LIMIT_ENABLED=false`, then:

```bash
npm run simulate -w apps/api -- --users 10      # ramp: 10, 50, 100, 250, 500, 1000
npm run simulate -w apps/api -- --users 1000 --url http://localhost:4000
npm run simulate -w apps/api -- --users 300 --mode capacity
```

It creates users and a resource, fires all requests at the same instant over real HTTP,
and checks the database. Expected: exactly one `201` for an exclusive slot, the rest `409`,
no 5xx, zero overlaps. Report only numbers you measure on your own machine.

## Repository layout

```
apps/api            Express 5 + TypeScript API, worker, SQL migrations, tests
  db/migrations     0001 schema, 0002 integrity triggers (run in order)
  src/modules       auth, bookings, resources, admin, notifications
  src/jobs          sweepers (hold expiry, no-show, completion)
  scripts           concurrency simulator
apps/web            React frontend (next phase)
docs/               design notes and decisions
tests/load/         simulator result summaries (commit yours here)
```

## Key design rules

* The database decides who wins a slot (exclusion constraint on `resource_claims`); app checks only give friendly errors.
* Claims are created and removed by triggers from booking status, so no code path can forget to release one.
* Every release path uses one guarded `UPDATE ... WHERE status IN (...)` as an exactly-once gate.
* Events (real-time, notifications) are emitted only after commit.
* Roles are read from the database on every request; the token's contents are never trusted for permissions.
