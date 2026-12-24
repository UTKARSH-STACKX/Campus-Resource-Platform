import { afterAll, describe, expect, it } from 'vitest';
import { closePool } from '../src/database/pool.js';
import { cancelBooking } from '../src/modules/bookings/bookings.service.js';
import { expireDueHolds } from '../src/jobs/sweepers.js';
import { createBlock, deleteBlock } from '../src/modules/resources/blocks.service.js';
import { book, db, integrityViolations, istDate, makeResource, makeUser, makeUsers, summarize } from './helpers.js';

const ZERO = { overlappingExclusive: 0, activeWithoutClaim: 0, claimWithoutActiveBooking: 0, capacityDrift: 0, activeBookingInsideBlock: 0, allocationInBlockedSlot: 0 };
const plus = (d: Date, mins: number) => new Date(d.getTime() + mins * 60_000);

afterAll(async () => {
  await closePool();
});

describe('capacity resources under concurrency', () => {
  it('C-11: 200 requests of 1-5 units for one slot of a 60-seat lab never exceed 60', async () => {
    const resourceId = await makeResource({ mode: 'CAPACITY', capacity: 60 });
    const users = await makeUsers(200);
    const s = istDate(3, 14);
    const results = await Promise.allSettled(
      users.map((u) => book(u, resourceId, s, plus(s, 30), { units: 1 + Math.floor(Math.random() * 5) })),
    );
    const { created, failures } = summarize(results);
    expect(Object.keys(failures).filter((k) => k !== 'SLOT_UNAVAILABLE')).toEqual([]);
    const inv = (await db.query(`SELECT reserved_units, total_capacity FROM resource_slot_inventory WHERE resource_id=$1`, [resourceId])).rows;
    expect(inv).toHaveLength(1);
    expect(inv[0].reserved_units).toBeLessThanOrEqual(60);
    expect(created).toBeGreaterThan(0);
    const sum = (await db.query(`SELECT COALESCE(sum(units),0)::int n FROM bookings WHERE resource_id=$1 AND status='PENDING_CONFIRMATION'`, [resourceId])).rows[0].n;
    expect(sum).toBe(inv[0].reserved_units);
    expect(await integrityViolations()).toEqual(ZERO);
  });

  it('last seats: exactly 60 single-seat requests succeed out of 150', async () => {
    const resourceId = await makeResource({ mode: 'CAPACITY', capacity: 60 });
    const users = await makeUsers(150);
    const s = istDate(3, 16);
    const { created, failures } = summarize(
      await Promise.allSettled(users.map((u) => book(u, resourceId, s, plus(s, 30), { units: 1 }))),
    );
    expect(created).toBe(60);
    expect(failures).toEqual({ SLOT_UNAVAILABLE: 90 });
  });

  it('C-12: overlapping multi-slot ranges -> no deadlocks reach clients, invariants hold', async () => {
    const resourceId = await makeResource({ mode: 'CAPACITY', capacity: 20 });
    const users = await makeUsers(150);
    const ranges = [[14, 16], [15, 17], [14, 17], [15, 16], [16, 17]] as const;
    const results = await Promise.allSettled(
      users.map((u, i) => {
        const [a, b] = ranges[i % ranges.length]!;
        return book(u, resourceId, istDate(4, a), istDate(4, b), { units: 1 + (i % 3) });
      }),
    );
    const { created, failures } = summarize(results);
    expect(Object.keys(failures).filter((k) => k !== 'SLOT_UNAVAILABLE')).toEqual([]);
    expect(created).toBeGreaterThan(0);
    const over = (await db.query(`SELECT 1 FROM resource_slot_inventory WHERE resource_id=$1 AND reserved_units > total_capacity`, [resourceId])).rowCount;
    expect(over).toBe(0);
    expect(await integrityViolations()).toEqual(ZERO);
  });

  it('C-13: cancel racing with two expiry sweepers releases units exactly once', async () => {
    const resourceId = await makeResource({ mode: 'CAPACITY', capacity: 10 });
    const user = await makeUser();
    const s = istDate(3, 10);
    const b = await book(user, resourceId, s, plus(s, 60), { units: 4 });
    await db.query(`UPDATE bookings SET expires_at = now() - interval '1 second' WHERE id = $1`, [b.body.id]);
    await Promise.allSettled([
      expireDueHolds(), expireDueHolds(),
      cancelBooking(b.body.id, { id: user, role: 'STUDENT' }),
    ]);
    const inv = (await db.query(`SELECT reserved_units FROM resource_slot_inventory WHERE resource_id=$1`, [resourceId])).rows;
    expect(inv.every((r) => r.reserved_units === 0)).toBe(true);
    const st = (await db.query(`SELECT status FROM bookings WHERE id=$1`, [b.body.id])).rows[0].status;
    expect(['CANCELLED', 'EXPIRED']).toContain(st);
    expect(await integrityViolations()).toEqual(ZERO);
  });

  it('C-15: 100 first-time requests for a date with no inventory rows create exactly one row per slot', async () => {
    const resourceId = await makeResource({ mode: 'CAPACITY', capacity: 500 });
    const users = await makeUsers(100);
    const s = istDate(5, 9);
    const { created, failures } = summarize(
      await Promise.allSettled(users.map((u) => book(u, resourceId, s, plus(s, 90), { units: 2 }))),
    );
    expect(failures).toEqual({});
    expect(created).toBe(100);
    const n = (await db.query(`SELECT count(*)::int n FROM resource_slot_inventory WHERE resource_id=$1`, [resourceId])).rows[0].n;
    expect(n).toBe(3);
    const inv = (await db.query(`SELECT reserved_units FROM resource_slot_inventory WHERE resource_id=$1`, [resourceId])).rows;
    expect(inv.every((r) => r.reserved_units === 200)).toBe(true);
  });

  it('C-14: capacity block racing with 40 bookings leaves no allocation in a blocked slot', async () => {
    const resourceId = await makeResource({ mode: 'CAPACITY', capacity: 30 });
    const admin = await makeUser('ADMIN');
    const users = await makeUsers(40);
    const s = istDate(6, 11);
    const bookings = Promise.all(users.map((u, i) => book(u, resourceId, plus(s, (i % 3) * 30), plus(s, (i % 3) * 30 + 60), { units: 2 }).catch((e) => e)));
    const block = createBlock({ resourceId, startsAt: s, endsAt: plus(s, 120), reason: 'Lab upgrade', actorId: admin, conflictPolicy: 'CANCEL_AFFECTED' });
    const [blk] = await Promise.all([block, bookings]);
    expect(blk.id).toBeTruthy();
    expect(await integrityViolations()).toEqual(ZERO);
    // booking into a blocked slot is rejected, and rejected again as capacity
    await expect(book(await makeUser(), resourceId, s, plus(s, 30), { units: 1 })).rejects.toMatchObject({ code: 'SLOT_UNAVAILABLE' });
    // removing the block frees the slots again
    await deleteBlock(resourceId, blk.id, admin);
    await expect(book(await makeUser(), resourceId, s, plus(s, 30), { units: 1 })).resolves.toMatchObject({ status: 201 });
  });

  it('block creation on a capacity resource requires slot-aligned times', async () => {
    const resourceId = await makeResource({ mode: 'CAPACITY', capacity: 10, slotMinutes: 60 });
    const admin = await makeUser('ADMIN');
    await expect(
      createBlock({ resourceId, startsAt: istDate(3, 10, 30), endsAt: istDate(3, 12), reason: 'x', actorId: admin, conflictPolicy: 'REJECT' }),
    ).rejects.toMatchObject({ status: 422 });
  });
});
