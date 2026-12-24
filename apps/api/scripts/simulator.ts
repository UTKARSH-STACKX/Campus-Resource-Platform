/**
 * Concurrent booking simulator (blueprint Section 22).
 *
 * Fires N authenticated HTTP requests for the SAME exclusive slot at (nearly) the same instant
 * against the running API, then verifies in PostgreSQL that exactly one booking won and that
 * every integrity query returns zero rows.
 *
 * SAFETY: run only against a dedicated test/staging database and API, never the live system.
 *   1. Start the API with RATE_LIMIT_ENABLED=false (otherwise you measure 429s, not conflicts).
 *   2. npm run simulate -w apps/api -- --users 1000 --url http://localhost:4000
 * Ramp up gradually: 10, 50, 100, 250, 500, 1000. Stop if the environment becomes unstable.
 */
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { env } from '../src/config/env.js';
import { closePool, pool } from '../src/database/pool.js';
import { signAccessToken } from '../src/middleware/auth.js';

const arg = (name: string, d: string) => {
  const i = process.argv.indexOf(`--${name}`);
  return i > -1 ? process.argv[i + 1]! : d;
};
const N = Number(arg('users', '100'));
const URL_BASE = arg('url', `http://localhost:${env.PORT}`);
const mode = arg('mode', 'exclusive'); // exclusive | capacity

if (!/_test$|_staging$|campus_resources$/.test(new URL(env.DATABASE_URL).pathname.slice(1)) ) {
  throw new Error('Refusing to run: DATABASE_URL does not look like a test/staging database.');
}

const pct = (sorted: number[], p: number) => sorted[Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length))] ?? 0;

async function main() {
  const resource = (
    await pool.query<{ id: string }>(
      `INSERT INTO resources (name, type, capacity, booking_mode, slot_minutes)
       VALUES ($1,'SEMINAR_HALL',$2,$3,30) RETURNING id`,
      [`SIM-${randomUUID().slice(0, 8)}`, mode === 'capacity' ? 60 : 1, mode === 'capacity' ? 'CAPACITY' : 'EXCLUSIVE'],
    )
  ).rows[0]!.id;
  await pool.query(`INSERT INTO resource_hours (resource_id, weekday, opens_at, closes_at) SELECT $1, d, '08:00', '20:00' FROM generate_series(0,6) d`, [resource]);

  const users = (
    await pool.query<{ id: string }>(
      `INSERT INTO users (email, email_canonical, password_hash, full_name, requested_role, role, account_status, email_verified_at)
       SELECT 'sim' || gen_random_uuid() || '@knit.ac.in', 'sim' || gen_random_uuid() || '@knit.ac.in', 'x', 'Sim User',
              'STUDENT', 'STUDENT', 'ACTIVE', now() FROM generate_series(1, $1) RETURNING id`,
      [N],
    )
  ).rows;

  const ist = new Date(Date.now() + 3 * 86_400_000 + 330 * 60_000).toISOString().slice(0, 10);
  const startsAt = new Date(`${ist}T14:00:00+05:30`);
  const endsAt = new Date(`${ist}T14:30:00+05:30`);

  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  const results: { status: number; ms: number; code?: string; requestId?: string; startedAt: number }[] = [];

  const jobs = users.map(async (u) => {
    const token = signAccessToken(u.id); // minted directly: avoids 1,000 bcrypt logins
    await gate;
    const t0 = performance.now();
    let status = 0; let code: string | undefined; let requestId: string | undefined;
    try {
      const res = await fetch(`${URL_BASE}/api/v1/bookings`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${token}`, 'idempotency-key': `sim-${randomUUID()}` },
        body: JSON.stringify({ resourceId: resource, startsAt: startsAt.toISOString(), endsAt: endsAt.toISOString(), units: mode === 'capacity' ? 1 : undefined, purpose: 'simulator' }),
      });
      status = res.status;
      const body: any = await res.json().catch(() => ({}));
      code = body?.error?.code; requestId = body?.meta?.requestId;
    } catch (e) {
      status = 0; code = (e as Error).message;
    }
    results.push({ status, ms: performance.now() - t0, code, requestId, startedAt: t0 });
  });

  await new Promise((r) => setTimeout(r, 200));
  const wall0 = performance.now();
  release();
  await Promise.all(jobs);
  const wallMs = performance.now() - wall0;

  const lat = results.map((r) => r.ms).sort((a, b) => a - b);
  const count = (s: number) => results.filter((r) => r.status === s).length;
  const created = count(201);
  const conflicts = count(409);
  const fiveXX = results.filter((r) => r.status >= 500 || r.status === 0).length;
  const other = results.length - created - conflicts - fiveXX;

  const dbActive = (await pool.query(
    `SELECT count(*)::int n, COALESCE(sum(units),0)::int units FROM bookings WHERE resource_id=$1 AND status IN ('PENDING_CONFIRMATION','CONFIRMED','CHECKED_IN','PENDING_APPROVAL')`, [resource])).rows[0];
  const overlaps = (await pool.query(
    `SELECT a.id FROM bookings a JOIN bookings b ON a.resource_id=b.resource_id AND a.id<b.id AND a.during && b.during
      WHERE a.booking_mode='EXCLUSIVE' AND b.booking_mode='EXCLUSIVE' AND a.resource_id=$1
        AND a.status IN ('PENDING_CONFIRMATION','CONFIRMED','CHECKED_IN') AND b.status IN ('PENDING_CONFIRMATION','CONFIRMED','CHECKED_IN')`, [resource])).rowCount;
  const overCapacity = (await pool.query(`SELECT id FROM resource_slot_inventory WHERE resource_id=$1 AND reserved_units > total_capacity`, [resource])).rowCount;
  const reservedUnits = (await pool.query(`SELECT COALESCE(max(reserved_units),0)::int n FROM resource_slot_inventory WHERE resource_id=$1`, [resource])).rows[0].n;

  const expectedWinners = mode === 'capacity' ? Math.min(N, 60) : 1;
  const pass = created === expectedWinners && dbActive.n === created && overlaps === 0 && overCapacity === 0 && fiveXX === 0;

  const summary = {
    mode, virtualUsers: N, url: URL_BASE, resourceId: resource, startedAt: new Date().toISOString(),
    wallClockMs: Math.round(wallMs), requestsPerSecond: Math.round((results.length / wallMs) * 1000),
    http201: created, http409: conflicts, unexpected5xxOrNetwork: fiveXX, otherStatuses: other,
    conflictRatePercent: Number(((conflicts / N) * 100).toFixed(2)),
    latencyMs: { p50: Math.round(pct(lat, 50)), p95: Math.round(pct(lat, 95)), p99: Math.round(pct(lat, 99)), max: Math.round(lat.at(-1) ?? 0) },
    database: { activeBookings: dbActive.n, reservedUnitsMax: reservedUnits, overlappingActiveBookings: overlaps, overCapacitySlots: overCapacity },
    expectedWinners, PASS: pass,
    environment: { poolMax: env.DB_POOL_MAX, node: process.version },
  };
  console.log(JSON.stringify(summary, null, 2));
  const outDir = path.resolve(import.meta.dirname, '../../../tests/load/results');
  fs.mkdirSync(outDir, { recursive: true });
  fs.writeFileSync(path.join(outDir, `${mode}-${N}-${Date.now()}.json`), JSON.stringify(summary, null, 2));
  await closePool();
  process.exit(pass ? 0 : 1);
}
main().catch(async (e) => { console.error(e); await closePool(); process.exit(2); });
