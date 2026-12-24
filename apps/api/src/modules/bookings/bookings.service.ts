import { env } from '../../config/env.js';
import { withTx, pool, type Db } from '../../database/pool.js';
import { sha256 } from '../../utils/crypto.js';
import { AppError, conflict, forbidden, mapPgError, notFound, unprocessable } from '../../utils/errors.js';
import { bus } from '../../utils/events.js';
import { audit, notify } from '../notifications.js';
import { outcomeFor, recordAttempt } from './attempts.js';
import { releaseBooking } from './release.js';
import {
  ACTIVE_STATUSES,
  CANCELLABLE_STATUSES,
  PENDING_STATUSES,
  toBookingDto,
  type Actor,
  type BookingRow,
} from './types.js';

export interface CreateBookingInput {
  userId: string;
  resourceId: string;
  startsAt: Date;
  endsAt: Date;
  units?: number;
  purpose?: string;
  idempotencyKey: string;
  requestId?: string;
}

export interface ServiceResult<T> {
  status: number;
  body: T;
  replayed?: boolean;
}

type BookingDto = ReturnType<typeof toBookingDto>;

interface ResourceRow {
  id: string;
  status: string;
  booking_mode: 'EXCLUSIVE' | 'CAPACITY';
  capacity: number;
  slot_minutes: number;
  requires_approval: boolean;
  min_duration_minutes: number;
  max_duration_minutes: number;
}

// --------------------------------------------------------------------------------------------
// Create (Addendum 3.1 exclusive, 3.4 capacity)
// --------------------------------------------------------------------------------------------
export async function createBooking(input: CreateBookingInput): Promise<ServiceResult<BookingDto>> {
  const requestHash = sha256(
    JSON.stringify([
      input.resourceId,
      input.startsAt.toISOString(),
      input.endsAt.toISOString(),
      input.units ?? null,
      input.purpose ?? '',
    ]),
  );
  try {
    const result = await withTx((c) => createBookingTx(c, input, requestHash));
    if (!result.replayed) {
      bus.publish('availability:changed', { resourceId: input.resourceId });
      bus.publish('booking:status_changed', {
        bookingId: result.body.id,
        userId: input.userId,
        status: result.body.status,
      });
      void recordAttempt({
        userId: input.userId,
        resourceId: input.resourceId,
        startsAt: input.startsAt,
        endsAt: input.endsAt,
        outcome: 'CREATED',
        requestId: input.requestId,
      });
    }
    return result;
  } catch (err) {
    const final = mapPgError(err) ?? err;
    const isIdempotencyIssue =
      final instanceof AppError &&
      (final.code === 'IDEMPOTENCY_KEY_REUSED' || final.code === 'REQUEST_IN_PROGRESS');
    if (!isIdempotencyIssue) {
      const { outcome, code } = outcomeFor(final);
      void recordAttempt({
        userId: input.userId,
        resourceId: input.resourceId,
        startsAt: input.startsAt,
        endsAt: input.endsAt,
        outcome,
        errorCode: code,
        requestId: input.requestId,
      });
    }
    throw final;
  }
}

async function createBookingTx(
  c: Db,
  input: CreateBookingInput,
  requestHash: string,
): Promise<ServiceResult<BookingDto>> {
  const { userId, resourceId, startsAt, endsAt, idempotencyKey } = input;
  const purpose = (input.purpose ?? '').trim();

  // Lock the user row FIRST. idempotency_keys has a foreign key to users, so inserting a key row
  // takes a weak lock on the user row; taking the strong lock afterwards would deadlock parallel
  // requests from the same user. The per-user lock also makes quota checks race-free.
  const u = await c.query<{ role: 'STUDENT' | 'FACULTY' | 'ADMIN' | null; account_status: string }>(
    `SELECT role, account_status FROM users WHERE id = $1 FOR UPDATE`,
    [userId],
  );

  // (3) Idempotency: the key row is created inside this transaction, so a concurrent duplicate
  // waits on the primary key and then replays our stored response.
  await c.query(`DELETE FROM idempotency_keys WHERE user_id = $1 AND key = $2 AND expires_at < now()`, [
    userId,
    idempotencyKey,
  ]);
  const ins = await c.query(
    `INSERT INTO idempotency_keys (user_id, key, request_hash, expires_at)
     VALUES ($1,$2,$3, now() + interval '24 hours')
     ON CONFLICT (user_id, key) DO NOTHING RETURNING key`,
    [userId, idempotencyKey, requestHash],
  );
  if (ins.rowCount === 0) {
    const ex = await c.query<{ request_hash: string; response_status: number | null; response_json: BookingDto | null }>(
      `SELECT request_hash, response_status, response_json FROM idempotency_keys
        WHERE user_id = $1 AND key = $2`,
      [userId, idempotencyKey],
    );
    const row = ex.rows[0];
    if (!row) throw new AppError(503, 'BUSY', 'Please retry the request.');
    if (row.request_hash !== requestHash) {
      throw conflict('IDEMPOTENCY_KEY_REUSED', 'This Idempotency-Key was already used for a different request.');
    }
    if (!row.response_json) {
      throw conflict('REQUEST_IN_PROGRESS', 'The original request is still being processed.');
    }
    return { status: row.response_status ?? 201, body: row.response_json, replayed: true };
  }

  const user = u.rows[0];
  if (!user) throw notFound('User');
  if (user.account_status !== 'ACTIVE' || !user.role) throw forbidden('Your account is not active.');
  const policyRole = user.role === 'STUDENT' ? 'STUDENT' : 'FACULTY';
  const policy = (
    await c.query<{
      max_active_bookings: number;
      max_pending_holds: number;
      max_booking_minutes: number;
      max_advance_days: number;
    }>(`SELECT * FROM role_policies WHERE role = $1`, [policyRole])
  ).rows[0]!;

  // (5) Shared lock on the resource: bookings do not block each other, admin edits wait for us.
  const r = await c.query<ResourceRow>(`SELECT * FROM resources WHERE id = $1 FOR SHARE`, [resourceId]);
  const resource = r.rows[0];
  if (!resource) throw notFound('Resource');
  if (resource.status !== 'ACTIVE') {
    throw conflict('RESOURCE_UNAVAILABLE', 'This resource is not currently open for booking.');
  }

  // (6) Policy validation against the database clock.
  const problems: string[] = [];
  const durationMin = (endsAt.getTime() - startsAt.getTime()) / 60_000;
  if (!(startsAt < endsAt)) problems.push('End time must be after start time.');
  if (startsAt.getUTCSeconds() !== 0 || startsAt.getUTCMilliseconds() !== 0 || endsAt.getUTCSeconds() !== 0 || endsAt.getUTCMilliseconds() !== 0) {
    problems.push('Times must fall on whole minutes.');
  }
  if (durationMin < resource.min_duration_minutes) {
    problems.push(`Minimum booking length is ${resource.min_duration_minutes} minutes.`);
  }
  const maxMin = Math.min(resource.max_duration_minutes, policy.max_booking_minutes);
  if (durationMin > maxMin) problems.push(`Maximum booking length is ${maxMin} minutes.`);

  const units = input.units ?? 1;
  if (resource.booking_mode === 'EXCLUSIVE' && units !== 1) {
    problems.push('This resource is booked as a whole; units must be 1.');
  }
  if (resource.booking_mode === 'CAPACITY' && (units < 1 || units > resource.capacity)) {
    problems.push(`Units must be between 1 and ${resource.capacity}.`);
  }
  if (durationMin % resource.slot_minutes !== 0) {
    problems.push(`Duration must be a multiple of ${resource.slot_minutes} minutes.`);
  }

  const chk = (
    await c.query<{ in_future: boolean; within_advance: boolean; within_hours: boolean; aligned: boolean }>(
      `SELECT
         ($1::timestamptz > now()) AS in_future,
         ($1::timestamptz <= now() + make_interval(days => $3::int)) AS within_advance,
         EXISTS (SELECT 1 FROM resource_hours h
                  WHERE h.resource_id = $4 AND NOT h.is_closed
                    AND h.weekday = extract(dow FROM ($1::timestamptz AT TIME ZONE 'Asia/Kolkata'))::int
                    AND ($1::timestamptz AT TIME ZONE 'Asia/Kolkata')::date
                      = ($2::timestamptz AT TIME ZONE 'Asia/Kolkata')::date
                    AND ($1::timestamptz AT TIME ZONE 'Asia/Kolkata')::time >= h.opens_at
                    AND ($2::timestamptz AT TIME ZONE 'Asia/Kolkata')::time <= h.closes_at) AS within_hours,
         ( floor(extract(epoch FROM ($1::timestamptz AT TIME ZONE 'Asia/Kolkata')::time) / 60)::int % $5::int = 0
       AND floor(extract(epoch FROM ($2::timestamptz AT TIME ZONE 'Asia/Kolkata')::time) / 60)::int % $5::int = 0) AS aligned`,
      [startsAt, endsAt, policy.max_advance_days, resourceId, resource.slot_minutes],
    )
  ).rows[0]!;
  if (!chk.in_future) problems.push('The booking must start in the future.');
  if (!chk.within_advance) problems.push(`You can book at most ${policy.max_advance_days} days ahead.`);
  if (!chk.within_hours) problems.push('The requested time is outside the resource operating hours (same day, Asia/Kolkata).');
  if (!chk.aligned) problems.push(`Times must align to ${resource.slot_minutes}-minute boundaries.`);
  if (problems.length) throw unprocessable('The booking request is not valid.', problems);

  // Quotas.
  const q = (
    await c.query<{ active_n: number; pending_n: number }>(
      `SELECT
         count(*) FILTER (WHERE status IN ('CONFIRMED','CHECKED_IN')
                             OR (status IN ('PENDING_CONFIRMATION','PENDING_APPROVAL') AND expires_at > now()))::int AS active_n,
         count(*) FILTER (WHERE status IN ('PENDING_CONFIRMATION','PENDING_APPROVAL')
                             AND expires_at > now())::int AS pending_n
       FROM bookings WHERE user_id = $1 AND ends_at > now()`,
      [userId],
    )
  ).rows[0]!;
  if (q.active_n >= policy.max_active_bookings) {
    throw new AppError(409, 'QUOTA_EXCEEDED', `You already have the maximum of ${policy.max_active_bookings} active bookings.`);
  }
  if (q.pending_n >= policy.max_pending_holds) {
    throw new AppError(409, 'QUOTA_EXCEEDED', `You already have the maximum of ${policy.max_pending_holds} unconfirmed holds. Confirm or cancel one first.`);
  }

  // Exclusion-constraint inserts from many concurrent transactions can form wait cycles that
  // PostgreSQL only breaks after deadlock_timeout (1s each). Serializing the short critical
  // section per resource avoids that. This is a performance measure only: the exclusion
  // constraint remains the authority that rejects overlaps.
  if (resource.booking_mode === 'EXCLUSIVE') {
    await c.query('SELECT pg_advisory_xact_lock(hashtextextended($1::text, 0))', [resourceId]);
  }

  // (7) Expire stale holds in the requested range so they do not cause a spurious conflict.
  const stale = await c.query<{ id: string }>(
    `SELECT id FROM bookings
      WHERE resource_id = $1 AND status IN ('PENDING_CONFIRMATION','PENDING_APPROVAL')
        AND expires_at <= now() AND during && tstzrange($2, $3, '[)')
      ORDER BY starts_at, id FOR UPDATE SKIP LOCKED`,
    [resourceId, startsAt, endsAt],
  );
  for (const s of stale.rows) {
    await releaseBooking(c, s.id, 'EXPIRED', { allowedFrom: PENDING_STATUSES });
  }

  const initialStatus = resource.requires_approval ? 'PENDING_APPROVAL' : 'PENDING_CONFIRMATION';
  const holdSql = resource.requires_approval
    ? `LEAST($3::timestamptz, now() + make_interval(hours => $5::int))`
    : `now() + make_interval(mins => $5::int)`;
  const holdParam = resource.requires_approval ? env.APPROVAL_DEADLINE_HOURS : env.BOOKING_HOLD_MINUTES;

  let booking: BookingRow;
  if (resource.booking_mode === 'EXCLUSIVE') {
    // (8) The trigger writes the claim; the exclusion constraint rejects any overlap (23P01).
    booking = (
      await c.query<BookingRow>(
        `INSERT INTO bookings (resource_id, user_id, starts_at, ends_at, units, status, booking_mode, purpose, expires_at)
         VALUES ($1, $2, $3, $4, 1, $6::booking_status, 'EXCLUSIVE', $7, ${holdSql})
         RETURNING *`,
        [resourceId, userId, startsAt, endsAt, holdParam, initialStatus, purpose],
      )
    ).rows[0]!;
  } else {
    booking = await createCapacityBooking(c, {
      resource,
      userId,
      startsAt,
      endsAt,
      units,
      purpose,
      initialStatus,
      holdSql,
      holdParam,
    });
  }

  const dto = toBookingDto(booking);
  await c.query(
    `UPDATE idempotency_keys SET response_status = 201, response_json = $3 WHERE user_id = $1 AND key = $2`,
    [userId, idempotencyKey, JSON.stringify(dto)],
  );
  return { status: 201, body: dto };
}

async function createCapacityBooking(
  c: Db,
  p: {
    resource: ResourceRow;
    userId: string;
    startsAt: Date;
    endsAt: Date;
    units: number;
    purpose: string;
    initialStatus: string;
    holdSql: string;
    holdParam: number;
  },
): Promise<BookingRow> {
  const slotMs = p.resource.slot_minutes * 60_000;
  const count = (p.endsAt.getTime() - p.startsAt.getTime()) / slotMs;
  const slots = Array.from({ length: count }, (_, i) => new Date(p.startsAt.getTime() + i * slotMs));

  // Inventory rows are created lazily; ON CONFLICT DO NOTHING makes this race-safe.
  await c.query(
    `INSERT INTO resource_slot_inventory (resource_id, starts_at, ends_at, total_capacity, is_blocked)
     SELECT $1, s, s + make_interval(mins => $3::int), $4::int,
            EXISTS (SELECT 1 FROM resource_blocks b
                     WHERE b.resource_id = $1
                       AND tstzrange(b.starts_at, b.ends_at, '[)')
                        && tstzrange(s, s + make_interval(mins => $3::int), '[)'))
       FROM unnest($2::timestamptz[]) AS s
     ON CONFLICT (resource_id, starts_at) DO NOTHING`,
    [p.resource.id, slots, p.resource.slot_minutes, p.resource.capacity],
  );

  // Lock every slot in ascending order, then check capacity in all of them.
  const locked = await c.query<{
    id: string;
    reserved_units: number;
    total_capacity: number;
    is_blocked: boolean;
  }>(
    `SELECT id, reserved_units, total_capacity, is_blocked FROM resource_slot_inventory
      WHERE resource_id = $1 AND starts_at = ANY($2::timestamptz[])
      ORDER BY starts_at FOR UPDATE`,
    [p.resource.id, slots],
  );
  if (locked.rows.length !== slots.length) throw new AppError(503, 'BUSY', 'Please retry the request.');
  const bad = locked.rows.find((s) => s.is_blocked || s.reserved_units + p.units > s.total_capacity);
  if (bad) {
    throw conflict('SLOT_UNAVAILABLE', bad.is_blocked ? 'The resource is blocked during part of this time.' : 'Not enough capacity remains for the requested time.');
  }

  const ids = locked.rows.map((s) => s.id);
  await c.query(`UPDATE resource_slot_inventory SET reserved_units = reserved_units + $2 WHERE id = ANY($1::uuid[])`, [
    ids,
    p.units,
  ]);
  const booking = (
    await c.query<BookingRow>(
      `INSERT INTO bookings (resource_id, user_id, starts_at, ends_at, units, status, booking_mode, purpose, expires_at)
       VALUES ($1, $2, $3, $4, $6, $7::booking_status, 'CAPACITY', $8, ${p.holdSql})
       RETURNING *`,
      [p.resource.id, p.userId, p.startsAt, p.endsAt, p.holdParam, p.units, p.initialStatus, p.purpose],
    )
  ).rows[0]!;
  await c.query(
    `INSERT INTO booking_slot_allocations (booking_id, slot_inventory_id, units)
     SELECT $1, unnest($2::uuid[]), $3`,
    [booking.id, ids, p.units],
  );
  return booking;
}

// --------------------------------------------------------------------------------------------
// Helpers
// --------------------------------------------------------------------------------------------
export async function isStaffFor(c: Db | typeof pool, actor: Actor, resourceId: string): Promise<boolean> {
  if (actor.role === 'ADMIN') return true;
  const r = await c.query(`SELECT 1 FROM resource_managers WHERE resource_id = $1 AND user_id = $2`, [
    resourceId,
    actor.id,
  ]);
  return (r.rowCount ?? 0) > 0;
}

async function loadVisible(c: Db, bookingId: string, actor: Actor, lock = false): Promise<BookingRow> {
  const r = await c.query<BookingRow>(`SELECT * FROM bookings WHERE id = $1 ${lock ? 'FOR UPDATE' : ''}`, [bookingId]);
  const b = r.rows[0];
  if (!b) throw notFound('Booking');
  if (b.user_id !== actor.id && !(await isStaffFor(c, actor, b.resource_id))) throw notFound('Booking');
  return b;
}

function emitChange(b: { id: string; user_id: string; resource_id: string }, status: string) {
  bus.publish('availability:changed', { resourceId: b.resource_id });
  bus.publish('booking:status_changed', { bookingId: b.id, userId: b.user_id, status });
}

// --------------------------------------------------------------------------------------------
// Confirm
// --------------------------------------------------------------------------------------------
export async function confirmBooking(bookingId: string, actor: Actor): Promise<BookingDto> {
  const out = await withTx(async (c) => {
    const upd = await c.query<BookingRow>(
      `UPDATE bookings
          SET status = 'CONFIRMED', confirmed_at = now(), expires_at = NULL, updated_at = now()
        WHERE id = $1 AND user_id = $2 AND status = 'PENDING_CONFIRMATION' AND expires_at > now()
    RETURNING *`,
      [bookingId, actor.id],
    );
    if (upd.rows[0]) {
      await notify(c, actor.id, 'BOOKING_CONFIRMED', 'Booking confirmed', 'Your booking is confirmed.');
      return { kind: 'ok' as const, row: upd.rows[0] };
    }
    const cur = (
      await c.query<{ user_id: string; status: string }>(`SELECT user_id, status FROM bookings WHERE id = $1`, [bookingId])
    ).rows[0];
    if (!cur || cur.user_id !== actor.id) throw notFound('Booking');
    if (cur.status === 'PENDING_CONFIRMATION') {
      // Hold ran out before the sweeper did: expire it now so the slot is released.
      const rel = await releaseBooking(c, bookingId, 'EXPIRED', { allowedFrom: ['PENDING_CONFIRMATION'] });
      return { kind: 'expired' as const, row: rel };
    }
    throw conflict('INVALID_STATE', `A booking in status ${cur.status} cannot be confirmed.`);
  });
  if (out.kind === 'expired') {
    if (out.row) emitChange(out.row, 'EXPIRED');
    throw new AppError(409, 'HOLD_EXPIRED', 'The 10-minute confirmation window has passed. Please book again.');
  }
  emitChange(out.row, 'CONFIRMED');
  return toBookingDto(out.row);
}

// --------------------------------------------------------------------------------------------
// Cancel
// --------------------------------------------------------------------------------------------
export async function cancelBooking(bookingId: string, actor: Actor, reason?: string): Promise<BookingDto> {
  const row = await withTx(async (c) => {
    const b = await loadVisible(c, bookingId, actor, true);
    const staff = b.user_id !== actor.id && (await isStaffFor(c, actor, b.resource_id));
    const isOwner = b.user_id === actor.id;

    if (b.status === 'CHECKED_IN' && actor.role !== 'ADMIN') {
      throw forbidden('Only an administrator can cancel a booking that is already in use.');
    }
    if (!(CANCELLABLE_STATUSES as readonly string[]).includes(b.status) && b.status !== 'CHECKED_IN') {
      throw conflict('INVALID_STATE', `A booking in status ${b.status} cannot be cancelled.`);
    }
    if (isOwner && !staff && b.status === 'CONFIRMED' && actor.role !== 'ADMIN') {
      const ok = (
        await c.query<{ ok: boolean }>(
          `SELECT (starts_at - now() >= make_interval(mins => $2::int)) AS ok FROM bookings WHERE id = $1`,
          [bookingId, env.CANCEL_DEADLINE_MINUTES],
        )
      ).rows[0]!.ok;
      if (!ok) {
        throw conflict('CANCELLATION_CLOSED', `Confirmed bookings can only be cancelled at least ${env.CANCEL_DEADLINE_MINUTES} minutes before they start.`);
      }
    }
    const rel = await releaseBooking(c, bookingId, 'CANCELLED', {
      allowedFrom: [...CANCELLABLE_STATUSES, 'CHECKED_IN'],
      actorId: actor.id,
      reason: reason ?? (isOwner ? 'Cancelled by user' : 'Cancelled by staff'),
    });
    if (!rel) throw conflict('INVALID_STATE', 'The booking changed state; please refresh.');
    if (!isOwner) {
      await notify(c, b.user_id, 'BOOKING_CANCELLED', 'Booking cancelled', reason ?? 'Your booking was cancelled by staff.');
    }
    await audit(c, actor.id, 'BOOKING_CANCELLED', 'booking', bookingId, { reason: reason ?? null, byOwner: isOwner });
    return rel;
  });
  emitChange(row, 'CANCELLED');
  return toBookingDto(row);
}

// --------------------------------------------------------------------------------------------
// Check-in
// --------------------------------------------------------------------------------------------
export async function checkInBooking(bookingId: string, actor: Actor): Promise<BookingDto> {
  const row = await withTx(async (c) => {
    const b = await loadVisible(c, bookingId, actor);
    const upd = await c.query<BookingRow>(
      `UPDATE bookings
          SET status = 'CHECKED_IN', checked_in_at = now(), checked_in_by = $2, updated_at = now()
        WHERE id = $1 AND status = 'CONFIRMED'
          AND now() >= starts_at - make_interval(mins => $3::int)
          AND now() <= starts_at + make_interval(mins => $4::int)
    RETURNING *`,
      [bookingId, actor.id, env.CHECK_IN_EARLY_MINUTES, env.CHECK_IN_GRACE_MINUTES],
    );
    if (upd.rows[0]) return upd.rows[0];
    if (b.status !== 'CONFIRMED') throw conflict('INVALID_STATE', `A booking in status ${b.status} cannot be checked in.`);
    throw conflict(
      'CHECK_IN_WINDOW_CLOSED',
      `Check-in opens ${env.CHECK_IN_EARLY_MINUTES} minutes before the start and closes ${env.CHECK_IN_GRACE_MINUTES} minutes after it.`,
    );
  });
  emitChange(row, 'CHECKED_IN');
  return toBookingDto(row);
}

// --------------------------------------------------------------------------------------------
// Approval decision (admins and the resource's managers)
// --------------------------------------------------------------------------------------------
export async function decideBooking(
  bookingId: string,
  actor: Actor,
  decision: 'APPROVE' | 'REJECT',
  reason?: string,
): Promise<BookingDto> {
  const row = await withTx(async (c) => {
    const b = (await c.query<BookingRow>(`SELECT * FROM bookings WHERE id = $1`, [bookingId])).rows[0];
    if (!b || !(await isStaffFor(c, actor, b.resource_id))) throw notFound('Booking');

    let result: BookingRow | null;
    if (decision === 'APPROVE') {
      const upd = await c.query<BookingRow>(
        `UPDATE bookings
            SET status = 'CONFIRMED', confirmed_at = now(), expires_at = NULL, decided_by = $2, updated_at = now()
          WHERE id = $1 AND status = 'PENDING_APPROVAL' AND expires_at > now()
      RETURNING *`,
        [bookingId, actor.id],
      );
      result = upd.rows[0] ?? null;
    } else {
      if (!reason?.trim()) throw unprocessable('A reason is required when rejecting a request.');
      result = await releaseBooking(c, bookingId, 'REJECTED', {
        allowedFrom: ['PENDING_APPROVAL'],
        actorId: actor.id,
        reason: reason.trim(),
      });
    }
    if (!result) throw conflict('INVALID_STATE', `A booking in status ${b.status} cannot be decided.`);
    await notify(
      c,
      b.user_id,
      decision === 'APPROVE' ? 'BOOKING_APPROVED' : 'BOOKING_REJECTED',
      decision === 'APPROVE' ? 'Booking approved' : 'Booking rejected',
      decision === 'REJECT' ? reason!.trim() : '',
    );
    await audit(c, actor.id, `BOOKING_${decision}D`, 'booking', bookingId, { reason: reason ?? null });
    return result;
  });
  emitChange(row, row.status);
  return toBookingDto(row);
}

// --------------------------------------------------------------------------------------------
// Reads
// --------------------------------------------------------------------------------------------
export async function getBooking(bookingId: string, actor: Actor): Promise<BookingDto> {
  const c = await pool.connect();
  try {
    return toBookingDto(await loadVisible(c, bookingId, actor));
  } finally {
    c.release();
  }
}

export async function listMyBookings(
  userId: string,
  opts: { tab?: 'upcoming' | 'past' | 'cancelled' | 'expired' | 'all'; page: number; pageSize: number },
) {
  const tab = opts.tab ?? 'all';
  const filter: Record<string, string> = {
    upcoming: `b.status IN ('PENDING_CONFIRMATION','PENDING_APPROVAL','CONFIRMED','CHECKED_IN') AND b.ends_at > now()`,
    past: `b.status IN ('COMPLETED','NO_SHOW') OR (b.status IN ('CONFIRMED','CHECKED_IN') AND b.ends_at <= now())`,
    cancelled: `b.status IN ('CANCELLED','REJECTED')`,
    expired: `b.status = 'EXPIRED'`,
    all: 'TRUE',
  };
  const where = `b.user_id = $1 AND (${filter[tab]})`;
  const offset = (opts.page - 1) * opts.pageSize;
  const [rows, total] = await Promise.all([
    pool.query<BookingRow & { resource_name: string }>(
      `SELECT b.*, r.name AS resource_name FROM bookings b JOIN resources r ON r.id = b.resource_id
        WHERE ${where}
        ORDER BY b.starts_at DESC LIMIT $2 OFFSET $3`,
      [userId, opts.pageSize, offset],
    ),
    pool.query<{ n: number }>(`SELECT count(*)::int AS n FROM bookings b WHERE ${where}`, [userId]),
  ]);
  return {
    items: rows.rows.map((r) => ({ ...toBookingDto(r), resourceName: r.resource_name })),
    page: opts.page,
    pageSize: opts.pageSize,
    total: total.rows[0]!.n,
  };
}

export { ACTIVE_STATUSES };
