import { pool, withTx } from '../database/pool.js';
import { env } from '../config/env.js';
import { bus } from '../utils/events.js';
import { releaseBooking } from '../modules/bookings/release.js';
import { PENDING_STATUSES } from '../modules/bookings/types.js';
import { notify } from '../modules/notifications.js';

/**
 * Database-driven sweepers: the primary mechanism for hold expiry, no-show marking and
 * completion (Addendum 3.7). Each booking is processed in its OWN transaction so the global lock
 * order (inventory rows ascending) can never be violated by a multi-booking batch, and the
 * guarded UPDATE inside releaseBooking makes every run idempotent and safe to run concurrently.
 */

export async function expireDueHolds(limit = 200): Promise<number> {
  const due = await pool.query<{ id: string }>(
    `SELECT id FROM bookings
      WHERE status IN ('PENDING_CONFIRMATION','PENDING_APPROVAL') AND expires_at <= now()
      ORDER BY expires_at LIMIT $1`,
    [limit],
  );
  let n = 0;
  for (const { id } of due.rows) {
    const rel = await withTx(async (c) => {
      const r = await releaseBooking(c, id, 'EXPIRED', { allowedFrom: PENDING_STATUSES });
      if (r) {
        await notify(c, r.user_id, 'BOOKING_EXPIRED', 'Booking hold expired', 'You did not confirm in time, so the slot was released.');
      }
      return r;
    });
    if (rel) {
      n++;
      bus.publish('availability:changed', { resourceId: rel.resource_id });
      bus.publish('booking:status_changed', { bookingId: rel.id, userId: rel.user_id, status: 'EXPIRED' });
    }
  }
  return n;
}

export async function markNoShows(limit = 200): Promise<number> {
  const due = await pool.query<{ id: string }>(
    `SELECT id FROM bookings
      WHERE status = 'CONFIRMED' AND checked_in_at IS NULL
        AND starts_at + make_interval(mins => $2::int) <= now()
      ORDER BY starts_at LIMIT $1`,
    [limit, env.CHECK_IN_GRACE_MINUTES],
  );
  let n = 0;
  for (const { id } of due.rows) {
    const rel = await withTx(async (c) => {
      const r = await releaseBooking(c, id, 'NO_SHOW', { allowedFrom: ['CONFIRMED'] });
      if (!r) return null;
      await c.query(`INSERT INTO user_penalties (user_id, booking_id, type, reason) VALUES ($1,$2,'WARNING','NO_SHOW')`, [r.user_id, r.id]);
      const recent = (
        await c.query<{ n: number }>(
          `SELECT count(*)::int AS n FROM bookings
            WHERE user_id = $1 AND status = 'NO_SHOW' AND no_show_at > now() - interval '30 days'`,
          [r.user_id],
        )
      ).rows[0]!.n;
      if (recent >= 2) {
        await c.query(
          `INSERT INTO user_penalties (user_id, booking_id, type, expires_at, reason)
           VALUES ($1,$2,'WAITLIST_DEPRIORITIZED', now() + interval '14 days', 'Repeated no-shows')`,
          [r.user_id, r.id],
        );
      }
      await notify(c, r.user_id, 'BOOKING_NO_SHOW', 'Marked as no-show', 'You did not check in during the grace period.');
      return r;
    });
    if (rel) {
      n++;
      bus.publish('availability:changed', { resourceId: rel.resource_id });
      bus.publish('booking:status_changed', { bookingId: rel.id, userId: rel.user_id, status: 'NO_SHOW' });
    }
  }
  return n;
}

export async function completeFinishedBookings(limit = 200): Promise<number> {
  const due = await pool.query<{ id: string }>(
    `SELECT id FROM bookings WHERE status = 'CHECKED_IN' AND ends_at <= now() ORDER BY ends_at LIMIT $1`,
    [limit],
  );
  let n = 0;
  for (const { id } of due.rows) {
    const rel = await withTx((c) => releaseBooking(c, id, 'COMPLETED', { allowedFrom: ['CHECKED_IN'] }));
    if (rel) {
      n++;
      bus.publish('booking:status_changed', { bookingId: rel.id, userId: rel.user_id, status: 'COMPLETED' });
    }
  }
  return n;
}

export async function cleanupExpired(): Promise<void> {
  await pool.query(`DELETE FROM idempotency_keys WHERE expires_at < now()`);
  await pool.query(`DELETE FROM email_verification_tokens WHERE expires_at < now() - interval '1 day'`);
  await pool.query(`DELETE FROM refresh_sessions WHERE expires_at < now() - interval '1 day'`);
}

export async function runAllSweepers() {
  const expired = await expireDueHolds();
  const noShows = await markNoShows();
  const completed = await completeFinishedBookings();
  return { expired, noShows, completed };
}
