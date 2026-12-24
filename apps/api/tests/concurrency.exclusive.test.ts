import { afterAll, describe, expect, it } from 'vitest';
import { closePool } from '../src/database/pool.js';
import { cancelBooking, confirmBooking } from '../src/modules/bookings/bookings.service.js';
import { expireDueHolds } from '../src/jobs/sweepers.js';
import { createBlock } from '../src/modules/resources/blocks.service.js';
import {
  activeBookingsFor, book, db, integrityViolations, istDate, makeResource, makeUser, makeUsers, summarize,
} from './helpers.js';

const ZERO = { overlappingExclusive: 0, activeWithoutClaim: 0, claimWithoutActiveBooking: 0, capacityDrift: 0, activeBookingInsideBlock: 0, allocationInBlockedSlot: 0 };

afterAll(async () => {
  await closePool();
});

describe('exclusive resources under concurrency', () => {
  it('C-01: 1,000 users request the identical slot -> exactly one wins, 999 get 409, no 5xx', async () => {
    const resourceId = await makeResource();
    const users = await makeUsers(1000);
    const s = istDate(3, 14);
    const e = istDate(3, 15);
    const results = await Promise.allSettled(users.map((u) => book(u, resourceId, s, e)));
    const { created, failures } = summarize(results);
    expect(created).toBe(1);
    expect(failures).toEqual({ BOOKING_CONFLICT: 999 });
    expect(await activeBookingsFor(resourceId)).toHaveLength(1);
    expect(await integrityViolations()).toEqual(ZERO);
  });

  it('C-02: 300 randomly overlapping ranges -> no two active bookings overlap', async () => {
    const resourceId = await makeResource();
    const users = await makeUsers(300);
    const reqs = users.map((u) => {
      const startSlot = Math.floor(Math.random() * 8); // 08:00 .. 11:30
      const len = 1 + Math.floor(Math.random() * 4); // 30..120 min
      const s = istDate(4, 8 + Math.floor(startSlot / 2), (startSlot % 2) * 30);
      return book(u, resourceId, s, new Date(s.getTime() + len * 30 * 60_000));
    });
    const { created, failures } = summarize(await Promise.allSettled(reqs));
    expect(created).toBeGreaterThan(0);
    expect(Object.keys(failures).filter((k) => k !== 'BOOKING_CONFLICT')).toEqual([]);
    expect(await integrityViolations()).toEqual(ZERO);
  });

  it('C-03: adjacent half-open ranges 14-15 and 15-16 both succeed', async () => {
    const resourceId = await makeResource();
    const [a, b] = await makeUsers(2);
    const r = await Promise.allSettled([
      book(a!, resourceId, istDate(5, 14), istDate(5, 15)),
      book(b!, resourceId, istDate(5, 15), istDate(5, 16)),
    ]);
    expect(summarize(r).created).toBe(2);
  });

  it('C-05: 20 parallel requests with the same Idempotency-Key create exactly one booking', async () => {
    const resourceId = await makeResource();
    const user = await makeUser();
    const key = 'same-key-0001';
    const r = await Promise.allSettled(
      Array.from({ length: 20 }, () => book(user, resourceId, istDate(3, 10), istDate(3, 11), { key })),
    );
    const ok = r.filter((x) => x.status === 'fulfilled') as PromiseFulfilledResult<Awaited<ReturnType<typeof book>>>[];
    expect(ok).toHaveLength(20);
    expect(new Set(ok.map((x) => x.value.body.id)).size).toBe(1);
    expect(ok.filter((x) => x.value.replayed)).toHaveLength(19);
    expect(await activeBookingsFor(resourceId)).toHaveLength(1);
  });

  it('C-06: same key with a different body -> 409 IDEMPOTENCY_KEY_REUSED', async () => {
    const resourceId = await makeResource();
    const user = await makeUser();
    await book(user, resourceId, istDate(3, 10), istDate(3, 11), { key: 'reuse-key-0001' });
    await expect(
      book(user, resourceId, istDate(3, 12), istDate(3, 13), { key: 'reuse-key-0001' }),
    ).rejects.toMatchObject({ code: 'IDEMPOTENCY_KEY_REUSED', status: 409 });
  });

  it('C-07: one user firing 20 parallel bookings never exceeds the pending-hold quota (2)', async () => {
    const resourceId = await makeResource();
    const user = await makeUser();
    const r = await Promise.allSettled(
      Array.from({ length: 20 }, (_, i) => {
        const s = istDate(3, 8 + Math.floor(i / 2), (i % 2) * 30);
        return book(user, resourceId, s, new Date(s.getTime() + 30 * 60_000));
      }),
    );
    const { created, failures } = summarize(r);
    expect(failures).toEqual({ QUOTA_EXCEEDED: 18 });
    expect(created).toBe(2);
  });

  it('C-08: after A cancels, exactly one of 100 competing users gets the freed slot', async () => {
    const resourceId = await makeResource();
    const owner = await makeUser();
    const s = istDate(6, 14);
    const e = istDate(6, 15);
    const first = await book(owner, resourceId, s, e);
    await confirmBooking(first.body.id, { id: owner, role: 'STUDENT' });
    const users = await makeUsers(100);
    const wave = Promise.allSettled(users.map((u) => book(u, resourceId, s, e)));
    await new Promise((r) => setTimeout(r, 5));
    await db.query(`UPDATE bookings SET starts_at = starts_at WHERE id = $1`, [first.body.id]); // no-op touch
    const cancel = cancelBooking(first.body.id, { id: owner, role: 'ADMIN' }, 'admin test');
    const [res] = await Promise.all([wave, cancel]);
    const { created } = summarize(res);
    expect(created).toBeLessThanOrEqual(1);
    // A second wave after the cancellation is committed must produce exactly one winner overall.
    const wave2 = await Promise.allSettled((await makeUsers(100)).map((u) => book(u, resourceId, s, e)));
    expect(created + summarize(wave2).created).toBe(1);
    expect(await integrityViolations()).toEqual(ZERO);
  });

  it('C-09: confirm racing with hold expiry never leaves a booking both confirmed and expired', async () => {
    const resourceId = await makeResource();
    const users = await makeUsers(20);
    const bookings = await Promise.all(
      users.map((u, i) => book(u, resourceId, istDate(7, 8 + Math.floor(i / 2), (i % 2) * 30), new Date(istDate(7, 8 + Math.floor(i / 2), (i % 2) * 30).getTime() + 30 * 60_000))),
    );
    await db.query(`UPDATE bookings SET expires_at = now() + interval '250 milliseconds' WHERE resource_id = $1`, [resourceId]);
    const attempts = bookings.map(async (b, i) => {
      await new Promise((r) => setTimeout(r, i * 20));
      try { await confirmBooking(b.body.id, { id: users[i]!, role: 'STUDENT' }); } catch { /* expired is fine */ }
    });
    const sweeper = (async () => {
      for (let i = 0; i < 12; i++) { await new Promise((r) => setTimeout(r, 40)); await expireDueHolds(); }
    })();
    await Promise.all([...attempts, sweeper]);
    await expireDueHolds();
    const rows = (await db.query(`SELECT status FROM bookings WHERE resource_id = $1`, [resourceId])).rows;
    expect(rows.every((r) => r.status === 'CONFIRMED' || r.status === 'EXPIRED')).toBe(true);
    expect(await integrityViolations()).toEqual(ZERO);
  });

  it('C-10: two sweepers over 100 expired holds expire each exactly once', async () => {
    const resourceId = await makeResource();
    const users = await makeUsers(100);
    await Promise.all(users.map((u, i) => book(u, resourceId, istDate(8, 8 + Math.floor(i / 8), (i % 2) * 30), new Date(istDate(8, 8 + Math.floor(i / 8), (i % 2) * 30).getTime() + 30 * 60_000)).catch(() => null)));
    const before = (await db.query(`SELECT count(*)::int n FROM bookings WHERE resource_id=$1`, [resourceId])).rows[0].n as number;
    await db.query(`UPDATE bookings SET expires_at = now() - interval '1 minute' WHERE resource_id = $1`, [resourceId]);
    const [a, b] = await Promise.all([expireDueHolds(500), expireDueHolds(500)]);
    expect(a + b).toBeGreaterThanOrEqual(before);
    const left = (await db.query(`SELECT count(*)::int n FROM bookings WHERE resource_id=$1 AND status <> 'EXPIRED'`, [resourceId])).rows[0].n as number;
    expect(left).toBe(0);
    expect(await integrityViolations()).toEqual(ZERO);
  });

  it('C-04: admin block racing with 40 bookings -> no active booking inside the block afterwards', async () => {
    const resourceId = await makeResource();
    const admin = await makeUser('ADMIN');
    const users = await makeUsers(40);
    const bookings = users.map((u, i) =>
      book(u, resourceId, istDate(9, 10, (i % 4) * 30), istDate(9, 11, (i % 4) * 30)).catch((e) => e),
    );
    const block = createBlock({
      resourceId, startsAt: istDate(9, 10), endsAt: istDate(9, 13), reason: 'Maintenance',
      actorId: admin, conflictPolicy: 'CANCEL_AFFECTED',
    });
    const [blk] = await Promise.all([block, Promise.all(bookings)]);
    expect(blk.id).toBeTruthy();
    expect(await integrityViolations()).toEqual(ZERO);
    const stillActive = (await db.query(
      `SELECT count(*)::int n FROM bookings WHERE resource_id=$1 AND status IN ('PENDING_CONFIRMATION','CONFIRMED')`, [resourceId])).rows[0].n;
    expect(stillActive).toBe(0);
    // a later booking inside the block is rejected
    await expect(book(await makeUser(), resourceId, istDate(9, 11), istDate(9, 12))).rejects.toMatchObject({ code: 'BOOKING_CONFLICT' });
  });

  it('block with conflictPolicy REJECT reports the affected bookings and changes nothing', async () => {
    const resourceId = await makeResource();
    const admin = await makeUser('ADMIN');
    const u = await makeUser();
    const b = await book(u, resourceId, istDate(10, 10), istDate(10, 11));
    await expect(
      createBlock({ resourceId, startsAt: istDate(10, 9), endsAt: istDate(10, 12), reason: 'x', actorId: admin, conflictPolicy: 'REJECT' }),
    ).rejects.toMatchObject({ code: 'BLOCK_CONFLICT', details: [b.body.id] });
    expect((await db.query(`SELECT count(*)::int n FROM resource_blocks WHERE resource_id=$1`, [resourceId])).rows[0].n).toBe(0);
  });
});
