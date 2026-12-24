import { randomUUID } from 'node:crypto';
import { pool } from '../src/database/pool.js';
import { createBooking } from '../src/modules/bookings/bookings.service.js';
import { AppError } from '../src/utils/errors.js';

export const db = pool;

export async function makeUser(role: 'STUDENT' | 'FACULTY' | 'ADMIN' = 'STUDENT'): Promise<string> {
  const id = randomUUID();
  const email = `u${id.slice(0, 12)}@knit.ac.in`;
  await pool.query(
    `INSERT INTO users (id, email, email_canonical, password_hash, full_name, requested_role, role, account_status, email_verified_at)
     VALUES ($1,$2,$2,'x','Test User',$3,$4,'ACTIVE',now())`,
    [id, email, role === 'ADMIN' ? 'FACULTY' : role, role],
  );
  return id;
}

export async function makeUsers(n: number, role: 'STUDENT' | 'FACULTY' = 'STUDENT'): Promise<string[]> {
  const r = await pool.query<{ id: string }>(
    `INSERT INTO users (email, email_canonical, password_hash, full_name, requested_role, role, account_status, email_verified_at)
     SELECT 'bulk' || gen_random_uuid() || '@knit.ac.in', 'bulk' || gen_random_uuid() || '@knit.ac.in',
            'x', 'Bulk User', $2::user_role, $2::user_role, 'ACTIVE', now()
       FROM generate_series(1, $1)
     RETURNING id`,
    [n, role],
  );
  return r.rows.map((x) => x.id);
}

export interface ResourceOpts {
  mode?: 'EXCLUSIVE' | 'CAPACITY';
  capacity?: number;
  slotMinutes?: number;
  requiresApproval?: boolean;
  status?: string;
  maxDuration?: number;
}

export async function makeResource(o: ResourceOpts = {}): Promise<string> {
  const mode = o.mode ?? 'EXCLUSIVE';
  const r = await pool.query<{ id: string }>(
    `INSERT INTO resources (name, type, capacity, booking_mode, slot_minutes, requires_approval, status, max_duration_minutes)
     VALUES ($1,'SEMINAR_HALL',$2,$3,$4,$5,$6,$7) RETURNING id`,
    [
      `R-${randomUUID()}`,
      o.capacity ?? (mode === 'CAPACITY' ? 60 : 1),
      mode,
      o.slotMinutes ?? 30,
      o.requiresApproval ?? false,
      o.status ?? 'ACTIVE',
      o.maxDuration ?? 240,
    ],
  );
  const id = r.rows[0]!.id;
  await pool.query(
    `INSERT INTO resource_hours (resource_id, weekday, opens_at, closes_at)
     SELECT $1, d, '08:00', '20:00' FROM generate_series(0,6) d`,
    [id],
  );
  return id;
}

/** A Date at HH:MM Asia/Kolkata, `daysAhead` days from today. */
export function istDate(daysAhead: number, hour: number, minute = 0): Date {
  const ist = new Date(Date.now() + daysAhead * 86_400_000 + 330 * 60_000);
  const ymd = ist.toISOString().slice(0, 10);
  const hh = String(hour).padStart(2, '0');
  const mm = String(minute).padStart(2, '0');
  return new Date(`${ymd}T${hh}:${mm}:00+05:30`);
}

export function book(
  userId: string,
  resourceId: string,
  startsAt: Date,
  endsAt: Date,
  extra: { units?: number; key?: string; purpose?: string } = {},
) {
  return createBooking({
    userId,
    resourceId,
    startsAt,
    endsAt,
    units: extra.units,
    purpose: extra.purpose ?? 'test',
    idempotencyKey: extra.key ?? `key-${randomUUID()}`,
  });
}

export type Settled = PromiseSettledResult<Awaited<ReturnType<typeof book>>>;

export function summarize(results: Settled[]) {
  let created = 0;
  const failures: Record<string, number> = {};
  for (const r of results) {
    if (r.status === 'fulfilled') created++;
    else {
      const code = r.reason instanceof AppError ? r.reason.code : `UNEXPECTED:${(r.reason as Error)?.message ?? r.reason}`;
      failures[code] = (failures[code] ?? 0) + 1;
    }
  }
  return { created, failures };
}

const ACTIVE = `('PENDING_APPROVAL','PENDING_CONFIRMATION','CONFIRMED','CHECKED_IN')`;

/** The integrity queries from Addendum Section 7. Every one must return zero rows. */
export async function integrityViolations(): Promise<Record<string, number>> {
  const q = async (sql: string) => (await pool.query(sql)).rowCount ?? 0;
  return {
    overlappingExclusive: await q(`
      SELECT a.id FROM bookings a JOIN bookings b
        ON a.resource_id = b.resource_id AND a.id < b.id AND a.during && b.during
      WHERE a.booking_mode='EXCLUSIVE' AND b.booking_mode='EXCLUSIVE'
        AND a.status IN ${ACTIVE} AND b.status IN ${ACTIVE}`),
    activeWithoutClaim: await q(`
      SELECT b.id FROM bookings b LEFT JOIN resource_claims c ON c.booking_id = b.id
      WHERE b.booking_mode='EXCLUSIVE' AND b.status IN ${ACTIVE} AND c.id IS NULL`),
    claimWithoutActiveBooking: await q(`
      SELECT c.id FROM resource_claims c JOIN bookings b ON b.id = c.booking_id
      WHERE b.status NOT IN ${ACTIVE}`),
    capacityDrift: await q(`
      SELECT i.id FROM resource_slot_inventory i
      LEFT JOIN (SELECT a.slot_inventory_id, sum(a.units) AS u
                   FROM booking_slot_allocations a JOIN bookings b ON b.id = a.booking_id
                  WHERE a.released_at IS NULL AND b.status IN ${ACTIVE}
                  GROUP BY 1) s ON s.slot_inventory_id = i.id
      WHERE i.reserved_units <> COALESCE(s.u, 0)`),
    activeBookingInsideBlock: await q(`
      SELECT b.id FROM bookings b JOIN resource_blocks bl ON bl.resource_id = b.resource_id
        AND b.during && tstzrange(bl.starts_at, bl.ends_at, '[)')
      WHERE b.status IN ${ACTIVE}`),
    allocationInBlockedSlot: await q(`
      SELECT a.id FROM booking_slot_allocations a
        JOIN resource_slot_inventory i ON i.id = a.slot_inventory_id
        JOIN bookings b ON b.id = a.booking_id
      WHERE i.is_blocked AND a.released_at IS NULL AND b.status IN ${ACTIVE}`),
  };
}

export async function expectNoViolations() {
  const v = await integrityViolations();
  return v;
}

export async function activeBookingsFor(resourceId: string) {
  const r = await pool.query(
    `SELECT * FROM bookings WHERE resource_id = $1 AND status IN ${ACTIVE}`,
    [resourceId],
  );
  return r.rows;
}
