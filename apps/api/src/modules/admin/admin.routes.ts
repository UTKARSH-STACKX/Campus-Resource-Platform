import { Router } from 'express';
import { z } from 'zod';
import { pool, withTx } from '../../database/pool.js';
import { authenticate, requireRole } from '../../middleware/auth.js';
import { conflict, notFound, unprocessable } from '../../utils/errors.js';
import { ok, parse } from '../../utils/http.js';
import { audit, notify } from '../notifications.js';
import { createBlock, deleteBlock } from '../resources/blocks.service.js';
import { createResource, getResource, listResources, RESOURCE_TYPES, updateResource } from '../resources/resources.service.js';

export const adminRouter = Router();
adminRouter.use(authenticate, requireRole('ADMIN'));

const uuid = z.string().uuid();

// ------------------------------------------------------------------ users
adminRouter.get('/users/pending', async (req, res) => {
  const r = await pool.query(
    `SELECT id, email, full_name AS "fullName", requested_role AS "requestedRole", email_verified_at AS "emailVerifiedAt", created_at AS "createdAt"
       FROM users WHERE account_status = 'PENDING_APPROVAL' ORDER BY created_at`);
  ok(req, res, r.rows);
});

adminRouter.patch('/users/:userId/approve', async (req, res) => {
  const { userId } = parse(z.object({ userId: uuid }), req.params);
  // Admins can grant STUDENT or FACULTY only. ADMIN accounts are provisioned by the seed script.
  const body = parse(z.object({ role: z.enum(['STUDENT', 'FACULTY']).optional() }), req.body ?? {});
  await withTx(async (c) => {
    const u = (await c.query(`SELECT requested_role, account_status FROM users WHERE id = $1 FOR UPDATE`, [userId])).rows[0];
    if (!u) throw notFound('User');
    if (u.account_status !== 'PENDING_APPROVAL') throw conflict('INVALID_STATE', `An account in status ${u.account_status} cannot be approved.`);
    const role = body.role ?? u.requested_role;
    await c.query(`UPDATE users SET account_status='ACTIVE', role=$2, approved_by=$3, approved_at=now(), updated_at=now() WHERE id=$1`, [userId, role, req.user!.id]);
    await audit(c, req.user!.id, 'USER_APPROVED', 'user', userId, { role });
    await notify(c, userId, 'ACCOUNT_APPROVED', 'Account approved', `Your ${role.toLowerCase()} account is active.`);
  });
  ok(req, res, { id: userId, status: 'ACTIVE' });
});

adminRouter.patch('/users/:userId/reject', async (req, res) => {
  const { userId } = parse(z.object({ userId: uuid }), req.params);
  const { reason } = parse(z.object({ reason: z.string().trim().min(1).max(300) }), req.body ?? {});
  await withTx(async (c) => {
    const r = await c.query(`UPDATE users SET account_status='REJECTED', rejection_reason=$2, updated_at=now() WHERE id=$1 AND account_status='PENDING_APPROVAL' RETURNING id`, [userId, reason]);
    if (!r.rowCount) throw conflict('INVALID_STATE', 'Only pending accounts can be rejected.');
    await audit(c, req.user!.id, 'USER_REJECTED', 'user', userId, { reason });
  });
  ok(req, res, { id: userId, status: 'REJECTED' });
});

adminRouter.patch('/users/:userId/suspend', async (req, res) => {
  const { userId } = parse(z.object({ userId: uuid }), req.params);
  if (userId === req.user!.id) throw unprocessable('You cannot suspend your own account.');
  await withTx(async (c) => {
    const r = await c.query(`UPDATE users SET account_status='SUSPENDED', updated_at=now() WHERE id=$1 AND role <> 'ADMIN' RETURNING id`, [userId]);
    if (!r.rowCount) throw notFound('User');
    // End every active session immediately.
    await c.query(`UPDATE refresh_sessions SET revoked_at = now() WHERE user_id=$1 AND revoked_at IS NULL`, [userId]);
    await audit(c, req.user!.id, 'USER_SUSPENDED', 'user', userId);
  });
  ok(req, res, { id: userId, status: 'SUSPENDED' });
});

// -------------------------------------------------------------- resources
const resourceBody = z.object({
  name: z.string().trim().min(1).max(120),
  type: z.enum(RESOURCE_TYPES),
  description: z.string().trim().max(2000).optional(),
  building: z.string().trim().max(100).optional(),
  room: z.string().trim().max(100).optional(),
  capacity: z.number().int().min(1).max(10000),
  bookingMode: z.enum(['EXCLUSIVE', 'CAPACITY']),
  slotMinutes: z.number().int().refine((n) => [15, 30, 60, 120].includes(n), 'slotMinutes must be 15, 30, 60 or 120').optional(),
  requiresApproval: z.boolean().optional(),
  minDurationMinutes: z.number().int().min(5).max(1440).optional(),
  maxDurationMinutes: z.number().int().min(5).max(1440).optional(),
  features: z.array(z.object({ name: z.string().trim().min(1).max(80), value: z.string().trim().max(200).optional() })).max(50).optional(),
  hours: z.array(z.object({ weekday: z.number().int().min(0).max(6), opensAt: z.string().regex(/^\d{2}:\d{2}$/), closesAt: z.string().regex(/^\d{2}:\d{2}$/), isClosed: z.boolean().optional() })).max(7).optional(),
});

adminRouter.get('/resources', async (req, res) => {
  const q = parse(z.object({ page: z.coerce.number().int().min(1).default(1), pageSize: z.coerce.number().int().min(1).max(100).default(50) }), req.query);
  ok(req, res, await listResources({ ...q, includeInactive: true }));
});

adminRouter.post('/resources', async (req, res) => {
  ok(req, res, await createResource(parse(resourceBody, req.body), req.user!.id), 201);
});

adminRouter.get('/resources/:resourceId', async (req, res) => {
  ok(req, res, await getResource(parse(z.object({ resourceId: uuid }), req.params).resourceId, true));
});

adminRouter.patch('/resources/:resourceId', async (req, res) => {
  const patch = parse(resourceBody.pick({ name: true, description: true, building: true, room: true, capacity: true, slotMinutes: true, requiresApproval: true, minDurationMinutes: true, maxDurationMinutes: true, bookingMode: true }).partial().extend({ status: z.enum(['ACTIVE', 'DISABLED', 'MAINTENANCE', 'ARCHIVED']).optional() }), req.body);
  ok(req, res, await updateResource(parse(z.object({ resourceId: uuid }), req.params).resourceId, patch, req.user!.id));
});

adminRouter.post('/resources/:resourceId/blocks', async (req, res) => {
  const { resourceId } = parse(z.object({ resourceId: uuid }), req.params);
  const b = parse(z.object({
    startsAt: z.string().datetime({ offset: true }), endsAt: z.string().datetime({ offset: true }),
    reason: z.string().trim().min(1).max(300), conflictPolicy: z.enum(['REJECT', 'CANCEL_AFFECTED']).default('REJECT'),
  }), req.body);
  ok(req, res, await createBlock({ resourceId, startsAt: new Date(b.startsAt), endsAt: new Date(b.endsAt), reason: b.reason, actorId: req.user!.id, conflictPolicy: b.conflictPolicy }), 201);
});

adminRouter.delete('/resources/:resourceId/blocks/:blockId', async (req, res) => {
  const p = parse(z.object({ resourceId: uuid, blockId: uuid }), req.params);
  await deleteBlock(p.resourceId, p.blockId, req.user!.id);
  res.status(204).end();
});

adminRouter.post('/resources/:resourceId/managers', async (req, res) => {
  const { resourceId } = parse(z.object({ resourceId: uuid }), req.params);
  const { userId } = parse(z.object({ userId: uuid }), req.body);
  await withTx(async (c) => {
    const u = (await c.query(`SELECT role FROM users WHERE id=$1 AND account_status='ACTIVE'`, [userId])).rows[0];
    if (!u || u.role !== 'FACULTY') throw unprocessable('Only active faculty accounts can be resource managers.');
    await c.query(`INSERT INTO resource_managers (resource_id, user_id, granted_by) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING`, [resourceId, userId, req.user!.id]);
    await audit(c, req.user!.id, 'MANAGER_GRANTED', 'resource', resourceId, { userId });
  });
  ok(req, res, { resourceId, userId }, 201);
});

adminRouter.delete('/resources/:resourceId/managers/:userId', async (req, res) => {
  const p = parse(z.object({ resourceId: uuid, userId: uuid }), req.params);
  await withTx(async (c) => {
    await c.query(`DELETE FROM resource_managers WHERE resource_id=$1 AND user_id=$2`, [p.resourceId, p.userId]);
    await audit(c, req.user!.id, 'MANAGER_REVOKED', 'resource', p.resourceId, { userId: p.userId });
  });
  res.status(204).end();
});

// ---------------------------------------------------------------- bookings
adminRouter.get('/bookings', async (req, res) => {
  const q = parse(z.object({
    resourceId: uuid.optional(), status: z.string().optional(), page: z.coerce.number().int().min(1).default(1), pageSize: z.coerce.number().int().min(1).max(100).default(50),
  }), req.query);
  const args: unknown[] = []; const where: string[] = [];
  if (q.resourceId) { args.push(q.resourceId); where.push(`b.resource_id = $${args.length}`); }
  if (q.status) { args.push(q.status.split(',')); where.push(`b.status = ANY($${args.length}::booking_status[])`); }
  const w = where.length ? `WHERE ${where.join(' AND ')}` : '';
  const r = await pool.query(
    `SELECT b.id, b.status, b.starts_at AS "startsAt", b.ends_at AS "endsAt", b.units, b.purpose, r.name AS "resourceName", u.full_name AS "userName", u.email AS "userEmail"
       FROM bookings b JOIN resources r ON r.id=b.resource_id JOIN users u ON u.id=b.user_id ${w}
      ORDER BY b.starts_at DESC LIMIT $${args.length + 1} OFFSET $${args.length + 2}`, [...args, q.pageSize, (q.page - 1) * q.pageSize]);
  ok(req, res, { items: r.rows, page: q.page, pageSize: q.pageSize });
});

adminRouter.get('/audit-logs', async (req, res) => {
  const q = parse(z.object({ entityType: z.string().max(50).optional(), entityId: z.string().max(100).optional(), page: z.coerce.number().int().min(1).default(1), pageSize: z.coerce.number().int().min(1).max(200).default(50) }), req.query);
  const args: unknown[] = []; const where: string[] = [];
  if (q.entityType) { args.push(q.entityType); where.push(`entity_type = $${args.length}`); }
  if (q.entityId) { args.push(q.entityId); where.push(`entity_id = $${args.length}`); }
  const w = where.length ? `WHERE ${where.join(' AND ')}` : '';
  const r = await pool.query(
    `SELECT id, actor_user_id AS "actorUserId", action, entity_type AS "entityType", entity_id AS "entityId", metadata_json AS metadata, created_at AS "createdAt"
       FROM audit_logs ${w} ORDER BY created_at DESC, id DESC LIMIT $${args.length + 1} OFFSET $${args.length + 2}`, [...args, q.pageSize, (q.page - 1) * q.pageSize]);
  ok(req, res, { items: r.rows, page: q.page, pageSize: q.pageSize });
});
