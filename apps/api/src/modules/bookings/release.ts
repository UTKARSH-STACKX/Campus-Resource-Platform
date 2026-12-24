import type { Db } from '../../database/pool.js';
import type { BookingRow, BookingStatus } from './types.js';

export interface ReleaseOptions {
  allowedFrom: readonly BookingStatus[];
  actorId?: string | null;
  reason?: string | null;
}

/**
 * Exactly-once release (Addendum 3.2).
 *
 * The guarded UPDATE is the gate: it succeeds for exactly one caller. Everyone else gets null and
 * must do nothing. For EXCLUSIVE bookings the database trigger removes the claim. For CAPACITY
 * bookings we then lock the inventory rows in ascending starts_at order and give the units back.
 *
 * Lock order for release paths: booking row first, then inventory rows ascending.
 */
export async function releaseBooking(
  c: Db,
  bookingId: string,
  toStatus: Extract<BookingStatus, 'CANCELLED' | 'EXPIRED' | 'NO_SHOW' | 'REJECTED' | 'COMPLETED'>,
  opts: ReleaseOptions,
): Promise<BookingRow | null> {
  const res = await c.query<BookingRow>(
    `UPDATE bookings
        SET status = $2::booking_status,
            cancelled_by = CASE WHEN $2 IN ('CANCELLED','REJECTED') THEN $4::uuid ELSE cancelled_by END,
            cancel_reason = COALESCE($5, cancel_reason),
            no_show_at = CASE WHEN $2 = 'NO_SHOW' THEN now() ELSE no_show_at END,
            updated_at = now()
      WHERE id = $1 AND status = ANY($3::booking_status[])
  RETURNING *`,
    [bookingId, toStatus, opts.allowedFrom, opts.actorId ?? null, opts.reason ?? null],
  );
  const row = res.rows[0];
  if (!row) return null;

  if (row.booking_mode === 'CAPACITY') {
    const allocs = await c.query<{ slot_inventory_id: string }>(
      `SELECT slot_inventory_id FROM booking_slot_allocations
        WHERE booking_id = $1 AND released_at IS NULL`,
      [bookingId],
    );
    if (allocs.rowCount) {
      const ids = allocs.rows.map((r) => r.slot_inventory_id);
      await c.query(
        `SELECT id FROM resource_slot_inventory WHERE id = ANY($1::uuid[])
          ORDER BY starts_at FOR UPDATE`,
        [ids],
      );
      await c.query(
        `UPDATE resource_slot_inventory i
            SET reserved_units = i.reserved_units - a.units
           FROM booking_slot_allocations a
          WHERE a.booking_id = $1 AND a.released_at IS NULL AND a.slot_inventory_id = i.id`,
        [bookingId],
      );
      await c.query(
        `UPDATE booking_slot_allocations SET released_at = now()
          WHERE booking_id = $1 AND released_at IS NULL`,
        [bookingId],
      );
    }
  }
  return row;
}
