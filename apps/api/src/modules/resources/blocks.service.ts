import { withTx, type Db } from '../../database/pool.js';
import { AppError, RetryTransaction, conflict, mapPgError, notFound, unprocessable } from '../../utils/errors.js';
import { bus } from '../../utils/events.js';
import { audit, notify } from '../notifications.js';
import { releaseBooking } from '../bookings/release.js';
import { ACTIVE_STATUSES } from '../bookings/types.js';

export type ConflictPolicy = 'REJECT' | 'CANCEL_AFFECTED';

export interface CreateBlockInput {
  resourceId: string;
  startsAt: Date;
  endsAt: Date;
  reason: string;
  actorId: string;
  conflictPolicy: ConflictPolicy;
}

interface ResourceRow {
  id: string;
  booking_mode: 'EXCLUSIVE' | 'CAPACITY';
  slot_minutes: number;
  capacity: number;
}

/**
 * Create a maintenance/event block (Addendum 3.3).
 *  - EXCLUSIVE: the block is a claim in the same exclusion constraint as bookings.
 *  - CAPACITY: affected slots get is_blocked = true under the same row locks bookings use.
 * Affected bookings are either reported (REJECT) or cancelled in the same transaction
 * (CANCEL_AFFECTED). A race with a booking that commits mid-way triggers a bounded retry.
 */
export async function createBlock(input: CreateBlockInput) {
  if (!(input.startsAt < input.endsAt)) throw unprocessable('Block end must be after its start.');
  try {
    const out = await withTx((c) => createBlockTx(c, input), { retryOn: ['23P01', 'TX_RETRY'], retries: 3 });
    bus.publish('availability:changed', { resourceId: input.resourceId });
    for (const uid of out.notifiedUsers) bus.publish('notification:created', { userId: uid });
    return out.block;
  } catch (err) {
    const code = (err as { code?: string }).code;
    // After retries were exhausted a 23P01 means a booking still overlaps the block.
    if (code === '23P01' || code === 'TX_RETRY') {
      throw conflict('BLOCK_CONFLICT', 'Bookings overlap this block and could not be resolved; please retry.');
    }
    throw mapPgError(err) ?? err;
  }
}

async function createBlockTx(c: Db, input: CreateBlockInput) {
  const res = (
    await c.query<ResourceRow>(`SELECT id, booking_mode, slot_minutes, capacity FROM resources WHERE id = $1 FOR UPDATE`, [
      input.resourceId,
    ])
  ).rows[0];
  if (!res) throw notFound('Resource');

  const range = [input.startsAt, input.endsAt];
  const notifiedUsers: string[] = [];

  const resolveAffected = async (): Promise<number> => {
    const affected = await c.query<{ id: string; user_id: string }>(
      `SELECT id, user_id FROM bookings
        WHERE resource_id = $1 AND status = ANY($2::booking_status[])
          AND during && tstzrange($3, $4, '[)')
        ORDER BY starts_at, id`,
      [input.resourceId, [...ACTIVE_STATUSES], ...range],
    );
    if (affected.rows.length === 0) return 0;
    if (input.conflictPolicy === 'REJECT') {
      throw new AppError(
        409,
        'BLOCK_CONFLICT',
        `${affected.rows.length} active booking(s) overlap this block. Cancel them first or use CANCEL_AFFECTED.`,
        affected.rows.map((r) => r.id),
      );
    }
    let n = 0;
    for (const b of affected.rows) {
      const rel = await releaseBooking(c, b.id, 'CANCELLED', {
        allowedFrom: ACTIVE_STATUSES,
        actorId: input.actorId,
        reason: 'MAINTENANCE_BLOCK',
      });
      if (rel) {
        n++;
        await notify(c, b.user_id, 'BOOKING_CANCELLED', 'Booking cancelled', `Cancelled because the resource is blocked: ${input.reason}`);
        notifiedUsers.push(b.user_id);
      }
    }
    return n;
  };

  await resolveAffected();

  let blockId: string;
  if (res.booking_mode === 'EXCLUSIVE') {
    // The trigger inserts the claim; 23P01 here means a booking committed after our snapshot.
    const b = await c.query<{ id: string }>(
      `INSERT INTO resource_blocks (resource_id, starts_at, ends_at, reason, created_by)
       VALUES ($1,$2,$3,$4,$5) RETURNING id`,
      [input.resourceId, input.startsAt, input.endsAt, input.reason, input.actorId],
    );
    blockId = b.rows[0]!.id;
  } else {
    const slotMs = res.slot_minutes * 60_000;
    const span = input.endsAt.getTime() - input.startsAt.getTime();
    const al = (
      await c.query<{ ok: boolean }>(
        `SELECT (floor(extract(epoch FROM ($1::timestamptz AT TIME ZONE 'Asia/Kolkata')::time)/60)::int % $3::int = 0
             AND floor(extract(epoch FROM ($2::timestamptz AT TIME ZONE 'Asia/Kolkata')::time)/60)::int % $3::int = 0) AS ok`,
        [input.startsAt, input.endsAt, res.slot_minutes],
      )
    ).rows[0]!.ok;
    if (span % slotMs !== 0 || !al) {
      throw unprocessable(`Blocks on this resource must align to ${res.slot_minutes}-minute slot boundaries.`);
    }
    const slots = Array.from({ length: span / slotMs }, (_, i) => new Date(input.startsAt.getTime() + i * slotMs));
    await c.query(
      `INSERT INTO resource_slot_inventory (resource_id, starts_at, ends_at, total_capacity)
       SELECT $1, s, s + make_interval(mins => $3::int), $4::int FROM unnest($2::timestamptz[]) s
       ON CONFLICT (resource_id, starts_at) DO NOTHING`,
      [res.id, slots, res.slot_minutes, res.capacity],
    );
    await c.query(
      `SELECT id FROM resource_slot_inventory
        WHERE resource_id = $1 AND starts_at = ANY($2::timestamptz[]) ORDER BY starts_at FOR UPDATE`,
      [res.id, slots],
    );
    // With the slots locked no new allocation can appear. If one slipped in between our
    // cancellation pass and the lock, roll back and retry the whole transaction.
    const leftover = await c.query(
      `SELECT 1 FROM booking_slot_allocations a
         JOIN resource_slot_inventory i ON i.id = a.slot_inventory_id
        WHERE i.resource_id = $1 AND i.starts_at = ANY($2::timestamptz[]) AND a.released_at IS NULL LIMIT 1`,
      [res.id, slots],
    );
    if ((leftover.rowCount ?? 0) > 0) throw new RetryTransaction('allocations appeared during block creation');
    await c.query(
      `UPDATE resource_slot_inventory SET is_blocked = true
        WHERE resource_id = $1 AND starts_at = ANY($2::timestamptz[])`,
      [res.id, slots],
    );
    const b = await c.query<{ id: string }>(
      `INSERT INTO resource_blocks (resource_id, starts_at, ends_at, reason, created_by)
       VALUES ($1,$2,$3,$4,$5) RETURNING id`,
      [input.resourceId, input.startsAt, input.endsAt, input.reason, input.actorId],
    );
    blockId = b.rows[0]!.id;
  }

  await audit(c, input.actorId, 'BLOCK_CREATED', 'resource_block', blockId, {
    resourceId: input.resourceId,
    startsAt: input.startsAt.toISOString(),
    endsAt: input.endsAt.toISOString(),
    reason: input.reason,
    conflictPolicy: input.conflictPolicy,
  });
  return {
    block: {
      id: blockId,
      resourceId: input.resourceId,
      startsAt: input.startsAt.toISOString(),
      endsAt: input.endsAt.toISOString(),
      reason: input.reason,
    },
    notifiedUsers,
  };
}

export async function deleteBlock(resourceId: string, blockId: string, actorId: string): Promise<void> {
  await withTx(async (c) => {
    const res = (await c.query<ResourceRow>(`SELECT id, booking_mode, slot_minutes, capacity FROM resources WHERE id = $1 FOR UPDATE`, [resourceId])).rows[0];
    if (!res) throw notFound('Resource');
    const del = await c.query<{ starts_at: Date; ends_at: Date }>(
      `DELETE FROM resource_blocks WHERE id = $1 AND resource_id = $2 RETURNING starts_at, ends_at`,
      [blockId, resourceId],
    );
    const b = del.rows[0];
    if (!b) throw notFound('Block');
    if (res.booking_mode === 'CAPACITY') {
      await c.query(
        `SELECT id FROM resource_slot_inventory
          WHERE resource_id = $1 AND tstzrange(starts_at, ends_at, '[)') && tstzrange($2, $3, '[)')
          ORDER BY starts_at FOR UPDATE`,
        [resourceId, b.starts_at, b.ends_at],
      );
      await c.query(
        `UPDATE resource_slot_inventory i
            SET is_blocked = EXISTS (SELECT 1 FROM resource_blocks x
                   WHERE x.resource_id = i.resource_id
                     AND tstzrange(x.starts_at, x.ends_at, '[)') && tstzrange(i.starts_at, i.ends_at, '[)'))
          WHERE i.resource_id = $1 AND tstzrange(i.starts_at, i.ends_at, '[)') && tstzrange($2, $3, '[)')`,
        [resourceId, b.starts_at, b.ends_at],
      );
    }
    await audit(c, actorId, 'BLOCK_REMOVED', 'resource_block', blockId, { resourceId });
  });
  bus.publish('availability:changed', { resourceId });
}
