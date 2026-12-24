import { randomUUID } from 'node:crypto';
import bcrypt from 'bcrypt';
import jwt from 'jsonwebtoken';
import request from 'supertest';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import { closePool, pool } from '../src/database/pool.js';
import { outbox } from '../src/modules/auth/mailer.js';
import { parseCollegeEmail } from '../src/utils/email.js';
import { istDate, makeResource } from './helpers.js';

const app = createApp();
const ORIGIN = 'http://localhost:5173';
const PASSWORD = 'CorrectHorse-9';
afterAll(async () => { await closePool(); });
beforeEach(() => { outbox.length = 0; });

async function createAccount(role: 'STUDENT' | 'FACULTY' | 'ADMIN', status = 'ACTIVE') {
  const email = `t${randomUUID().slice(0, 10)}@knit.ac.in`;
  const hash = await bcrypt.hash(PASSWORD, 4);
  const r = await pool.query(
    `INSERT INTO users (email, email_canonical, password_hash, full_name, requested_role, role, account_status, email_verified_at)
     VALUES ($1,$1,$2,'Test Person',$3,$4,$5,now()) RETURNING id`,
    [email, hash, role === 'ADMIN' ? 'FACULTY' : role, status === 'ACTIVE' ? role : null, status],
  );
  return { id: r.rows[0].id as string, email };
}

async function loginAs(role: 'STUDENT' | 'FACULTY' | 'ADMIN') {
  const u = await createAccount(role);
  const res = await request(app).post('/api/v1/auth/login').send({ email: u.email, password: PASSWORD });
  expect(res.status).toBe(200);
  return { ...u, token: res.body.data.accessToken as string, cookies: res.headers['set-cookie'] as unknown as string[] };
}
const auth = (t: string) => ({ Authorization: `Bearer ${t}` });
const lastCode = (to: string) => /(\d{6})/.exec([...outbox].reverse().find((m) => m.to === to)!.text)![1]!;

describe('exact college email rule', () => {
  const D = 'knit.ac.in';
  it('accepts only name@knit.ac.in', () => {
    expect(parseCollegeEmail('  Person@KNIT.ac.in ', D)).toBe('person@knit.ac.in');
    expect(parseCollegeEmail('first.last@knit.ac.in', D)).toBe('first.last@knit.ac.in');
    for (const bad of ['person@gmail.com', 'person@knit.ac.in.example.com', 'person@sub.knit.ac.in', 'person@knitXac.in',
      'person@evilknit.ac.in', '@knit.ac.in', 'person', 'a@b@knit.ac.in', 'a+tag@knit.ac.in', '"a b"@knit.ac.in',
      'a..b@knit.ac.in', '.a@knit.ac.in', 'a@knit.ac.in\n.evil.com', '', null, 42]) {
      expect(parseCollegeEmail(bad as string, D), String(bad)).toBeNull();
    }
  });
  it('registration rejects non-KNIT addresses with 422', async () => {
    for (const email of ['person@gmail.com', 'person@knit.ac.in.example.com', 'person@sub.knit.ac.in', 'not-an-email']) {
      const r = await request(app).post('/api/v1/auth/register').send({ fullName: 'X', email, password: PASSWORD, requestedRole: 'STUDENT' });
      expect(r.status, email).toBe(422);
    }
    expect(outbox).toHaveLength(0);
  });
});

describe('onboarding flow', () => {
  it('register -> verify -> pending approval -> admin approves -> login -> me -> refresh -> logout', async () => {
    const email = `flow${randomUUID().slice(0, 8)}@knit.ac.in`;
    const reg = await request(app).post('/api/v1/auth/register').send({ fullName: 'Flow User', email, password: PASSWORD, requestedRole: 'FACULTY' });
    expect(reg.status).toBe(202);
    expect(outbox).toHaveLength(1);

    // cannot log in before verification (only revealed after the correct password)
    let r = await request(app).post('/api/v1/auth/login').send({ email, password: PASSWORD });
    expect(r.status).toBe(403); expect(r.body.error.code).toBe('EMAIL_NOT_VERIFIED');
    r = await request(app).post('/api/v1/auth/login').send({ email, password: 'wrong-password-1' });
    expect(r.status).toBe(401);

    expect((await request(app).post('/api/v1/auth/verify-email').send({ email, code: '000000' })).status).toBe(400);
    const ok = await request(app).post('/api/v1/auth/verify-email').send({ email, code: lastCode(email) });
    expect(ok.status).toBe(200);

    r = await request(app).post('/api/v1/auth/login').send({ email, password: PASSWORD });
    expect(r.status).toBe(403); expect(r.body.error.code).toBe('PENDING_APPROVAL');

    // role stays untrusted until approval
    const row = (await pool.query(`SELECT role, requested_role, account_status FROM users WHERE email_canonical=$1`, [email])).rows[0];
    expect(row).toMatchObject({ role: null, requested_role: 'FACULTY', account_status: 'PENDING_APPROVAL' });

    const admin = await loginAs('ADMIN');
    const pending = await request(app).get('/api/v1/admin/users/pending').set(auth(admin.token));
    const target = pending.body.data.find((u: { email: string }) => u.email === email);
    expect(target).toBeTruthy();
    expect((await request(app).patch(`/api/v1/admin/users/${target.id}/approve`).set(auth(admin.token)).send({ role: 'ADMIN' })).status).toBe(422);
    expect((await request(app).patch(`/api/v1/admin/users/${target.id}/approve`).set(auth(admin.token)).send({})).status).toBe(200);

    const login = await request(app).post('/api/v1/auth/login').send({ email, password: PASSWORD });
    expect(login.status).toBe(200);
    const cookie = (login.headers['set-cookie'] as unknown as string[])[0]!;
    expect(cookie).toMatch(/HttpOnly/i); expect(cookie).toMatch(/SameSite=Lax/i); expect(cookie).toMatch(/Path=\/api\/v1\/auth/);
    expect(login.body.data.refreshToken).toBeUndefined();

    const me = await request(app).get('/api/v1/auth/me').set(auth(login.body.data.accessToken));
    expect(me.body.data).toMatchObject({ email, role: 'FACULTY' });

    // CSRF: refresh needs the right Origin
    expect((await request(app).post('/api/v1/auth/refresh').set('Cookie', cookie)).status).toBe(403);
    const rf = await request(app).post('/api/v1/auth/refresh').set('Cookie', cookie).set('Origin', ORIGIN);
    expect(rf.status).toBe(200);
    const cookie2 = (rf.headers['set-cookie'] as unknown as string[])[0]!;
    expect(cookie2).not.toEqual(cookie);

    expect((await request(app).post('/api/v1/auth/logout').set('Cookie', cookie2).set('Origin', ORIGIN)).status).toBe(204);
    expect((await request(app).post('/api/v1/auth/refresh').set('Cookie', cookie2).set('Origin', ORIGIN)).status).toBe(401);
  });

  it('does not reveal whether an email is already registered', async () => {
    const u = await createAccount('STUDENT');
    outbox.length = 0;
    const a = await request(app).post('/api/v1/auth/register').send({ fullName: 'Dup', email: u.email, password: PASSWORD, requestedRole: 'STUDENT' });
    const b = await request(app).post('/api/v1/auth/register').send({ fullName: 'New', email: `nn${randomUUID().slice(0, 8)}@knit.ac.in`, password: PASSWORD, requestedRole: 'STUDENT' });
    expect(a.status).toBe(b.status);
    expect(a.body.data).toEqual(b.body.data);
    expect(outbox.filter((m) => m.to === u.email)).toHaveLength(0);
  });

  it('limits OTP guesses to 5 even when fired in parallel', async () => {
    const email = `otp${randomUUID().slice(0, 8)}@knit.ac.in`;
    await request(app).post('/api/v1/auth/register').send({ fullName: 'Otp', email, password: PASSWORD, requestedRole: 'STUDENT' });
    const code = lastCode(email);
    const wrong = code === '123456' ? '654321' : '123456';
    await Promise.all(Array.from({ length: 12 }, () => request(app).post('/api/v1/auth/verify-email').send({ email, code: wrong })));
    const tok = (await pool.query(`SELECT attempts FROM email_verification_tokens t JOIN users u ON u.id=t.user_id WHERE u.email_canonical=$1`, [email])).rows[0];
    expect(tok.attempts).toBe(5);
    // even the correct code is now refused
    expect((await request(app).post('/api/v1/auth/verify-email').send({ email, code })).status).toBe(400);
  });

  it('resend honours the cooldown and a code can be used only once', async () => {
    const email = `cd${randomUUID().slice(0, 8)}@knit.ac.in`;
    await request(app).post('/api/v1/auth/register').send({ fullName: 'Cd', email, password: PASSWORD, requestedRole: 'STUDENT' });
    await request(app).post('/api/v1/auth/resend-verification').send({ email });
    expect(outbox.filter((m) => m.to === email)).toHaveLength(1);
    const code = lastCode(email);
    expect((await request(app).post('/api/v1/auth/verify-email').send({ email, code })).status).toBe(200);
    expect((await request(app).post('/api/v1/auth/verify-email').send({ email, code })).status).toBe(400);
  });
});

describe('tokens and sessions', () => {
  it('rejects missing, forged, alg=none and wrong-secret tokens; ignores a role claim', async () => {
    const s = await loginAs('STUDENT');
    expect((await request(app).get('/api/v1/auth/me')).status).toBe(401);
    expect((await request(app).get('/api/v1/auth/me').set(auth('garbage'))).status).toBe(401);
    const forged = jwt.sign({ role: 'ADMIN' }, 'some-other-secret-some-other-secret-0123', { subject: s.id, issuer: 'campus-resource-platform', audience: 'campus-web' });
    expect((await request(app).get('/api/v1/auth/me').set(auth(forged))).status).toBe(401);
    const none = `${Buffer.from('{"alg":"none","typ":"JWT"}').toString('base64url')}.${Buffer.from(JSON.stringify({ sub: s.id, iss: 'campus-resource-platform', aud: 'campus-web' })).toString('base64url')}.`;
    expect((await request(app).get('/api/v1/auth/me').set(auth(none))).status).toBe(401);
    const roleClaim = jwt.sign({ role: 'ADMIN' }, 'test-access-secret-test-access-secret-0123456789', { subject: s.id, issuer: 'campus-resource-platform', audience: 'campus-web', algorithm: 'HS256' });
    const me = await request(app).get('/api/v1/auth/me').set(auth(roleClaim));
    expect(me.body.data.role).toBe('STUDENT');
    expect((await request(app).get('/api/v1/admin/users/pending').set(auth(roleClaim))).status).toBe(403);
  });

  it('reusing a rotated refresh token after the grace window revokes the whole family', async () => {
    const s = await loginAs('STUDENT');
    const c1 = s.cookies[0]!;
    const rf = await request(app).post('/api/v1/auth/refresh').set('Cookie', c1).set('Origin', ORIGIN);
    const c2 = (rf.headers['set-cookie'] as unknown as string[])[0]!;
    // within the grace window the old token still yields an access token (two-tab refresh)
    expect((await request(app).post('/api/v1/auth/refresh').set('Cookie', c1).set('Origin', ORIGIN)).status).toBe(200);
    await pool.query(`UPDATE refresh_sessions SET used_at = now() - interval '1 minute' WHERE user_id=$1 AND used_at IS NOT NULL`, [s.id]);
    expect((await request(app).post('/api/v1/auth/refresh').set('Cookie', c1).set('Origin', ORIGIN)).status).toBe(401);
    // the legitimate newest token was in the same family and is now revoked too
    expect((await request(app).post('/api/v1/auth/refresh').set('Cookie', c2).set('Origin', ORIGIN)).status).toBe(401);
  });

  it('password reset changes the password and revokes sessions', async () => {
    const s = await loginAs('STUDENT');
    outbox.length = 0;
    await request(app).post('/api/v1/auth/password/forgot').send({ email: s.email });
    expect((await request(app).post('/api/v1/auth/password/reset').send({ email: s.email, code: lastCode(s.email), newPassword: 'BrandNew-Pass-77' })).status).toBe(200);
    expect((await request(app).post('/api/v1/auth/refresh').set('Cookie', s.cookies[0]!).set('Origin', ORIGIN)).status).toBe(401);
    expect((await request(app).post('/api/v1/auth/login').send({ email: s.email, password: PASSWORD })).status).toBe(401);
    expect((await request(app).post('/api/v1/auth/login').send({ email: s.email, password: 'BrandNew-Pass-77' })).status).toBe(200);
  });

  it('suspending an account blocks it immediately', async () => {
    const admin = await loginAs('ADMIN');
    const s = await loginAs('STUDENT');
    expect((await request(app).patch(`/api/v1/admin/users/${s.id}/suspend`).set(auth(admin.token))).status).toBe(200);
    expect((await request(app).get('/api/v1/auth/me').set(auth(s.token))).status).toBe(401);
  });
});

describe('authorization', () => {
  it('students and faculty cannot use admin routes; resource managers are scoped', async () => {
    const st = await loginAs('STUDENT');
    const fa = await loginAs('FACULTY');
    for (const t of [st.token, fa.token]) {
      expect((await request(app).get('/api/v1/admin/users/pending').set(auth(t))).status).toBe(403);
      expect((await request(app).post('/api/v1/admin/resources').set(auth(t)).send({})).status).toBe(403);
    }
    expect((await request(app).get('/api/v1/resources')).status).toBe(401);
  });

  it('IDOR over HTTP: another user gets 404 for read, confirm and cancel', async () => {
    const a = await loginAs('STUDENT');
    const b = await loginAs('STUDENT');
    const rid = await makeResource();
    const bk = await request(app).post('/api/v1/bookings').set(auth(a.token)).set('Idempotency-Key', 'idor-key-0001')
      .send({ resourceId: rid, startsAt: istDate(3, 10).toISOString(), endsAt: istDate(3, 11).toISOString() });
    expect(bk.status).toBe(201);
    const id = bk.body.data.id;
    expect((await request(app).get(`/api/v1/bookings/${id}`).set(auth(b.token))).status).toBe(404);
    expect((await request(app).post(`/api/v1/bookings/${id}/confirm`).set(auth(b.token))).status).toBe(404);
    expect((await request(app).post(`/api/v1/bookings/${id}/cancel`).set(auth(b.token))).status).toBe(404);
    expect((await request(app).get(`/api/v1/bookings/${id}`).set(auth(a.token))).status).toBe(200);
  });
});

describe('resources and bookings over HTTP', () => {
  it('admin creates a resource; users discover it; booking updates availability; conflict is a 409 with a request id', async () => {
    const admin = await loginAs('ADMIN');
    const st = await loginAs('STUDENT');
    const st2 = await loginAs('STUDENT');
    const created = await request(app).post('/api/v1/admin/resources').set(auth(admin.token)).send({
      name: `Hall ${randomUUID().slice(0, 6)}`, type: 'SEMINAR_HALL', capacity: 100, bookingMode: 'EXCLUSIVE',
      building: 'Main', features: [{ name: 'Projector', value: 'Yes' }],
    });
    expect(created.status).toBe(201);
    const rid = created.body.data.id as string;

    const list = await request(app).get('/api/v1/resources').query({ q: 'Projector', type: 'SEMINAR_HALL' }).set(auth(st.token));
    expect(list.body.data.items.some((r: { id: string }) => r.id === rid)).toBe(true);

    const date = istDate(3, 10).toISOString().slice(0, 10);
    const day = new Date(istDate(3, 10).getTime() + 330 * 60_000).toISOString().slice(0, 10);
    void date;
    const before = await request(app).get(`/api/v1/resources/${rid}/availability`).query({ date: day }).set(auth(st.token));
    expect(before.body.data.busy).toHaveLength(0);
    expect(before.body.data.free.length).toBeGreaterThan(0);

    const body = { resourceId: rid, startsAt: istDate(3, 10).toISOString(), endsAt: istDate(3, 12).toISOString(), purpose: 'Guest lecture' };
    expect((await request(app).post('/api/v1/bookings').set(auth(st.token)).send(body)).status).toBe(422); // no Idempotency-Key
    const b1 = await request(app).post('/api/v1/bookings').set(auth(st.token)).set('Idempotency-Key', 'http-key-0001').send(body);
    expect(b1.status).toBe(201);
    expect(b1.body.data.status).toBe('PENDING_CONFIRMATION');
    const replay = await request(app).post('/api/v1/bookings').set(auth(st.token)).set('Idempotency-Key', 'http-key-0001').send(body);
    expect(replay.status).toBe(201); expect(replay.headers['idempotent-replay']).toBe('true'); expect(replay.body.data.id).toBe(b1.body.data.id);

    const b2 = await request(app).post('/api/v1/bookings').set(auth(st2.token)).set('Idempotency-Key', 'http-key-0002').send(body);
    expect(b2.status).toBe(409);
    expect(b2.body).toMatchObject({ success: false, error: { code: 'BOOKING_CONFLICT' } });
    expect(b2.body.meta.requestId).toBeTruthy();

    expect((await request(app).post(`/api/v1/bookings/${b1.body.data.id}/confirm`).set(auth(st.token))).body.data.status).toBe('CONFIRMED');
    const after = await request(app).get(`/api/v1/resources/${rid}/availability`).query({ date: day }).set(auth(st2.token));
    expect(after.body.data.busy).toHaveLength(1);

    const mine = await request(app).get('/api/v1/bookings/me').query({ tab: 'upcoming' }).set(auth(st.token));
    expect(mine.body.data.total).toBe(1);
    const notes = await request(app).get('/api/v1/notifications').set(auth(st.token));
    expect(notes.body.data.unreadCount).toBeGreaterThan(0);

    // admin blocks the hall and cancels the affected booking
    const blk = await request(app).post(`/api/v1/admin/resources/${rid}/blocks`).set(auth(admin.token))
      .send({ startsAt: istDate(3, 9).toISOString(), endsAt: istDate(3, 13).toISOString(), reason: 'Exam', conflictPolicy: 'CANCEL_AFFECTED' });
    expect(blk.status).toBe(201);
    expect((await request(app).get(`/api/v1/bookings/${b1.body.data.id}`).set(auth(st.token))).body.data.status).toBe('CANCELLED');
    const logs = await request(app).get('/api/v1/admin/audit-logs').query({ entityType: 'resource_block' }).set(auth(admin.token));
    expect(logs.body.data.items.length).toBeGreaterThan(0);
  });

  it('capacity availability reports remaining seats', async () => {
    const st = await loginAs('STUDENT');
    const rid = await makeResource({ mode: 'CAPACITY', capacity: 60 });
    const startsAt = istDate(3, 14); const endsAt = new Date(startsAt.getTime() + 30 * 60_000);
    await request(app).post('/api/v1/bookings').set(auth(st.token)).set('Idempotency-Key', 'cap-key-00001').send({ resourceId: rid, startsAt: startsAt.toISOString(), endsAt: endsAt.toISOString(), units: 25 });
    const day = new Date(startsAt.getTime() + 330 * 60_000).toISOString().slice(0, 10);
    const av = await request(app).get(`/api/v1/resources/${rid}/availability`).query({ date: day }).set(auth(st.token));
    const slot = av.body.data.slots.find((s: { startsAt: string }) => s.startsAt === startsAt.toISOString());
    expect(slot).toMatchObject({ totalCapacity: 60, remaining: 35, blocked: false });
  });

  it('validation errors are 422 with readable details; unknown routes are 404', async () => {
    const st = await loginAs('STUDENT');
    const r = await request(app).post('/api/v1/bookings').set(auth(st.token)).set('Idempotency-Key', 'bad-body-0001').send({ resourceId: 'nope' });
    expect(r.status).toBe(422);
    expect(r.body.error.details.length).toBeGreaterThan(0);
    expect((await request(app).get('/api/v1/nothing')).status).toBe(404);
    expect((await request(app).get('/health/ready')).status).toBe(200);
  });
});
