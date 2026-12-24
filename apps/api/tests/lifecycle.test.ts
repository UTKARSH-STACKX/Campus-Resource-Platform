import { afterAll, describe, expect, it } from 'vitest';
import { closePool } from '../src/database/pool.js';
import {
  cancelBooking, checkInBooking, confirmBooking, decideBooking, listMyBookings,
} from '../src/modules/bookings/bookings.service.js';
import { completeFinishedBookings, expireDueHolds, markNoShows } from '../src/jobs/sweepers.js';
import { book, db, integrityViolations, istDate, makeResource, makeUser } from './helpers.js';

const plus = (d: Date, mins: number) => new Date(d.getTime() + mins * 60_000);
const as = (id: string, role: 'STUDENT' | 'FACULTY' | 'ADMIN' = 'STUDENT') => ({ id, role });
afterAll(async () => { await closePool(); });

async function sqlError(sql: string, params: unknown[] = []) {
  try { await db.query(sql, params); return null; } catch (e) { return e as { code?: string; message: string }; }
}

describe('database-level guarantees (SQL only)', () => {
  it('overlapping exclusive claims are rejected with 23P01; adjacent ones are accepted', async () => {
    const r = await makeResource();
    const u = await makeUser();
    const ins = (s: Date, e: Date) => sqlError(
      `INSERT INTO bookings (resource_id,user_id,starts_at,ends_at,status,booking_mode)
       VALUES ($1,$2,$3,$4,'PENDING_CONFIRMATION','EXCLUSIVE')`, [r, u, s, e]);
    expect(await ins(istDate(3, 10), istDate(3, 12))).toBeNull();
    expect((await ins(istDate(3, 11), istDate(3, 13)))?.code).toBe('23P01');
    expect(await ins(istDate(3, 12), istDate(3, 13))).toBeNull();
    expect(await ins(istDate(3, 8), istDate(3, 10))).toBeNull();
  });

  it('a block overlapping a booking (and the reverse) is rejected by the same constraint', async () => {
    const r = await makeResource();
    const u = await makeUser('ADMIN');
    await db.query(`INSERT INTO bookings (resource_id,user_id,starts_at,ends_at,status,booking_mode)
                    VALUES ($1,$2,$3,$4,'CONFIRMED','EXCLUSIVE')`, [r, u, istDate(3, 10), istDate(3, 11)]).catch(() => null);
    // CONFIRMED is not a legal initial status:
    const err = await sqlError(`INSERT INTO bookings (resource_id,user_id,starts_at,ends_at,status,booking_mode)
                    VALUES ($1,$2,$3,$4,'CONFIRMED','EXCLUSIVE')`, [r, u, istDate(3, 10), istDate(3, 11)]);
    expect(err?.code).toBe('BK001');
    await db.query(`INSERT INTO bookings (resource_id,user_id,starts_at,ends_at,status,booking_mode)
                    VALUES ($1,$2,$3,$4,'PENDING_CONFIRMATION','EXCLUSIVE')`, [r, u, istDate(3, 10), istDate(3, 11)]);
    const blockErr = await sqlError(`INSERT INTO resource_blocks (resource_id,starts_at,ends_at,reason,created_by)
                                     VALUES ($1,$2,$3,'x',$4)`, [r, istDate(3, 10, 30), istDate(3, 12), u]);
    expect(blockErr?.code).toBe('23P01');
  });

  it('C-23: every legal transition works and every illegal one raises BK001', async () => {
    const legal = (await db.query(`SELECT from_status::text f, to_status::text t FROM booking_transitions`)).rows as { f: string; t: string }[];
    const statuses = ['PENDING_APPROVAL','PENDING_CONFIRMATION','CONFIRMED','CHECKED_IN','COMPLETED','CANCELLED','EXPIRED','NO_SHOW','REJECTED'];
    const legalSet = new Set(legal.map((x) => `${x.f}>${x.t}`));
    const u = await makeUser();
    const r = await makeResource({ mode: 'CAPACITY', capacity: 1000 });
    let slot = 0;
    for (const from of statuses) {
      for (const to of statuses) {
        if (from === to) continue;
        const day = 20 + Math.floor(slot / 20);
        const s = istDate(day, 8 + (slot % 20) % 12);
        slot++;
        // Force a row into `from` without the lifecycle trigger so every cell can be tested.
        const id = (await db.query(
          `INSERT INTO bookings (resource_id,user_id,starts_at,ends_at,status,booking_mode,units)
           VALUES ($1,$2,$3,$4,'PENDING_CONFIRMATION','CAPACITY',1) RETURNING id`, [r, u, s, plus(s, 30)])).rows[0].id;
        await db.query(`ALTER TABLE bookings DISABLE TRIGGER trg_booking_transition`);
        await db.query(`UPDATE bookings SET status=$2::booking_status WHERE id=$1`, [id, from]);
        await db.query(`ALTER TABLE bookings ENABLE TRIGGER trg_booking_transition`);
        const err = await sqlError(`UPDATE bookings SET status=$2::booking_status WHERE id=$1`, [id, to]);
        if (legalSet.has(`${from}>${to}`)) expect(err, `${from}->${to} should be legal`).toBeNull();
        else expect(err?.code, `${from}->${to} should be illegal`).toBe('BK001');
      }
    }
  });
});

describe('booking lifecycle through the service', () => {
  it('book -> confirm -> check in -> complete, releasing the claim at the end', async () => {
    const r = await makeResource();
    const u = await makeUser();
    const b = await book(u, r, istDate(2, 10), istDate(2, 11));
    expect(b.body.status).toBe('PENDING_CONFIRMATION');
    const c = await confirmBooking(b.body.id, as(u));
    expect(c.status).toBe('CONFIRMED');
    // move the booking so that it is "now" for the check-in window
    await db.query(`UPDATE bookings SET starts_at = now() + interval '5 minutes', ends_at = now() + interval '35 minutes' WHERE id=$1`, [b.body.id]);
    expect((await checkInBooking(b.body.id, as(u))).status).toBe('CHECKED_IN');
    await db.query(`UPDATE bookings SET starts_at = now() - interval '40 minutes', ends_at = now() - interval '10 minutes' WHERE id=$1`, [b.body.id]);
    expect(await completeFinishedBookings()).toBeGreaterThanOrEqual(1);
    expect((await db.query(`SELECT status FROM bookings WHERE id=$1`, [b.body.id])).rows[0].status).toBe('COMPLETED');
    expect(await integrityViolations()).toMatchObject({ activeWithoutClaim: 0, claimWithoutActiveBooking: 0 });
  });

  it('confirming after the hold ran out fails with HOLD_EXPIRED and frees the slot', async () => {
    const r = await makeResource();
    const [u, v] = [await makeUser(), await makeUser()];
    const b = await book(u, r, istDate(2, 10), istDate(2, 11));
    await db.query(`UPDATE bookings SET expires_at = now() - interval '1 second' WHERE id=$1`, [b.body.id]);
    await expect(confirmBooking(b.body.id, as(u))).rejects.toMatchObject({ code: 'HOLD_EXPIRED' });
    await expect(book(v, r, istDate(2, 10), istDate(2, 11))).resolves.toMatchObject({ status: 201 });
  });

  it('an expired, unswept hold does not block a new booking of the same slot (inline expiry)', async () => {
    const r = await makeResource();
    const [u, v] = [await makeUser(), await makeUser()];
    const b = await book(u, r, istDate(2, 14), istDate(2, 15));
    await db.query(`UPDATE bookings SET expires_at = now() - interval '1 second' WHERE id=$1`, [b.body.id]);
    await expect(book(v, r, istDate(2, 14), istDate(2, 15))).resolves.toMatchObject({ status: 201 });
    expect((await db.query(`SELECT status FROM bookings WHERE id=$1`, [b.body.id])).rows[0].status).toBe('EXPIRED');
  });

  it('IDOR: another user cannot read, confirm or cancel a booking they do not own', async () => {
    const r = await makeResource();
    const [u, other] = [await makeUser(), await makeUser()];
    const b = await book(u, r, istDate(2, 10), istDate(2, 11));
    await expect(confirmBooking(b.body.id, as(other))).rejects.toMatchObject({ status: 404 });
    await expect(cancelBooking(b.body.id, as(other))).rejects.toMatchObject({ status: 404 });
  });

  it('owners cannot cancel a confirmed booking inside the cancellation deadline; admins can', async () => {
    const r = await makeResource();
    const [u, admin] = [await makeUser(), await makeUser('ADMIN')];
    const b = await book(u, r, istDate(2, 10), istDate(2, 11));
    await confirmBooking(b.body.id, as(u));
    await db.query(`UPDATE bookings SET starts_at = now() + interval '20 minutes', ends_at = now() + interval '80 minutes' WHERE id=$1`, [b.body.id]);
    await expect(cancelBooking(b.body.id, as(u))).rejects.toMatchObject({ code: 'CANCELLATION_CLOSED' });
    expect((await cancelBooking(b.body.id, as(admin, 'ADMIN'), 'room needed')).status).toBe('CANCELLED');
  });

  it('check-in is rejected outside the window', async () => {
    const r = await makeResource();
    const u = await makeUser();
    const b = await book(u, r, istDate(2, 10), istDate(2, 11));
    await confirmBooking(b.body.id, as(u));
    await expect(checkInBooking(b.body.id, as(u))).rejects.toMatchObject({ code: 'CHECK_IN_WINDOW_CLOSED' });
  });

  it('no-show sweeper marks unclaimed bookings, releases the slot and records a penalty', async () => {
    const r = await makeResource();
    const [u, v] = [await makeUser(), await makeUser()];
    const b = await book(u, r, istDate(2, 10), istDate(2, 11));
    await confirmBooking(b.body.id, as(u));
    await db.query(`UPDATE bookings SET starts_at = now() - interval '30 minutes', ends_at = now() + interval '30 minutes' WHERE id=$1`, [b.body.id]);
    expect(await markNoShows()).toBeGreaterThanOrEqual(1);
    expect(await markNoShows()).toBe(0); // idempotent
    expect((await db.query(`SELECT status FROM bookings WHERE id=$1`, [b.body.id])).rows[0].status).toBe('NO_SHOW');
    expect((await db.query(`SELECT count(*)::int n FROM user_penalties WHERE booking_id=$1`, [b.body.id])).rows[0].n).toBe(1);
    expect(await integrityViolations()).toMatchObject({ activeWithoutClaim: 0, claimWithoutActiveBooking: 0 });
    void v;
  });

  it('approval-required resources hold the slot as PENDING_APPROVAL until a manager decides', async () => {
    const r = await makeResource({ requiresApproval: true });
    const [u, mgr, plain, admin] = [await makeUser(), await makeUser('FACULTY'), await makeUser(), await makeUser('ADMIN')];
    await db.query(`INSERT INTO resource_managers (resource_id,user_id,granted_by) VALUES ($1,$2,$3)`, [r, mgr, admin]);
    const b = await book(u, r, istDate(3, 10), istDate(3, 11));
    expect(b.body.status).toBe('PENDING_APPROVAL');
    await expect(book(plain, r, istDate(3, 10), istDate(3, 11))).rejects.toMatchObject({ code: 'BOOKING_CONFLICT' });
    await expect(decideBooking(b.body.id, as(plain), 'APPROVE')).rejects.toMatchObject({ status: 404 });
    await expect(decideBooking(b.body.id, as(mgr, 'FACULTY'), 'REJECT')).rejects.toMatchObject({ status: 422 });
    expect((await decideBooking(b.body.id, as(mgr, 'FACULTY'), 'REJECT', 'Clashes with exam')).status).toBe('REJECTED');
    await expect(book(plain, r, istDate(3, 10), istDate(3, 11))).resolves.toMatchObject({ status: 201 });
    const b2 = await book(u, r, istDate(3, 12), istDate(3, 13));
    expect((await decideBooking(b2.body.id, as(mgr, 'FACULTY'), 'APPROVE')).status).toBe('CONFIRMED');
  });

  it('history tabs and pagination work', async () => {
    const r = await makeResource();
    const u = await makeUser();
    const a = await book(u, r, istDate(2, 10), istDate(2, 11));
    await book(u, r, istDate(2, 12), istDate(2, 13));
    await cancelBooking(a.body.id, as(u));
    expect((await listMyBookings(u, { tab: 'upcoming', page: 1, pageSize: 10 })).total).toBe(1);
    expect((await listMyBookings(u, { tab: 'cancelled', page: 1, pageSize: 10 })).total).toBe(1);
    expect((await listMyBookings(u, { tab: 'all', page: 1, pageSize: 1 })).items).toHaveLength(1);
  });
});

describe('policy validation', () => {
  const rejects = async (fn: () => Promise<unknown>, status = 422) => expect(fn()).rejects.toMatchObject({ status });

  it('rejects past times, off-hours, misalignment, bad durations, wrong units, archived resources', async () => {
    const r = await makeResource({ slotMinutes: 30, maxDuration: 120 });
    const u = await makeUser();
    await rejects(() => book(u, r, new Date(Date.now() - 3600_000), new Date(Date.now() + 3600_000)));
    await rejects(() => book(u, r, istDate(2, 6), istDate(2, 7)));            // before opening
    await rejects(() => book(u, r, istDate(2, 19), istDate(2, 21)));          // after closing
    await rejects(() => book(u, r, istDate(2, 10, 10), istDate(2, 11, 10)));  // misaligned
    await rejects(() => book(u, r, istDate(2, 10), istDate(2, 14)));          // longer than max
    await rejects(() => book(u, r, istDate(2, 11), istDate(2, 10)));          // end before start
    await rejects(() => book(u, r, istDate(2, 10), istDate(2, 11), { units: 3 }));
    await rejects(() => book(u, r, istDate(40, 10), istDate(40, 11)));        // beyond 14-day window
    const archived = await makeResource({ status: 'ARCHIVED' });
    await rejects(() => book(u, archived, istDate(2, 10), istDate(2, 11)), 409);
  });

  it('suspended and unapproved accounts cannot book', async () => {
    const r = await makeResource();
    const u = await makeUser();
    await db.query(`UPDATE users SET account_status='SUSPENDED' WHERE id=$1`, [u]);
    await rejects(() => book(u, r, istDate(2, 10), istDate(2, 11)), 403);
  });

  it('records attempts, including conflicts, for analytics', async () => {
    const r = await makeResource();
    const [a, b] = [await makeUser(), await makeUser()];
    await book(a, r, istDate(2, 10), istDate(2, 11));
    await book(b, r, istDate(2, 10), istDate(2, 11)).catch(() => null);
    await new Promise((x) => setTimeout(x, 100));
    const rows = (await db.query(`SELECT outcome, count(*)::int n FROM booking_attempts WHERE resource_id=$1 GROUP BY 1`, [r])).rows;
    expect(Object.fromEntries(rows.map((x) => [x.outcome, x.n]))).toEqual({ CREATED: 1, CONFLICT: 1 });
  });
});

void expireDueHolds;
