import { Router } from 'express';
import { z } from 'zod';
import { authenticate } from '../middleware/auth.js';
import { pool } from '../database/pool.js';
import { ok, parse } from '../utils/http.js';
import { notFound } from '../utils/errors.js';

export const notificationsRouter = Router();
notificationsRouter.use(authenticate);

notificationsRouter.get('/', async (req, res) => {
  const q = parse(z.object({ unread: z.enum(['true', 'false']).optional(), page: z.coerce.number().int().min(1).default(1), pageSize: z.coerce.number().int().min(1).max(100).default(20) }), req.query);
  const unreadOnly = q.unread === 'true';
  const rows = await pool.query(
    `SELECT id, type, title, body, read_at AS "readAt", created_at AS "createdAt" FROM notifications
      WHERE user_id = $1 ${unreadOnly ? 'AND read_at IS NULL' : ''} ORDER BY created_at DESC LIMIT $2 OFFSET $3`,
    [req.user!.id, q.pageSize, (q.page - 1) * q.pageSize]);
  const unread = (await pool.query<{ n: number }>(`SELECT count(*)::int n FROM notifications WHERE user_id=$1 AND read_at IS NULL`, [req.user!.id])).rows[0]!.n;
  ok(req, res, { items: rows.rows, unreadCount: unread, page: q.page, pageSize: q.pageSize });
});

notificationsRouter.patch('/:id/read', async (req, res) => {
  const { id } = parse(z.object({ id: z.string().uuid() }), req.params);
  const r = await pool.query(`UPDATE notifications SET read_at = COALESCE(read_at, now()) WHERE id = $1 AND user_id = $2 RETURNING id`, [id, req.user!.id]);
  if (!r.rowCount) throw notFound('Notification');
  ok(req, res, { id });
});

notificationsRouter.post('/read-all', async (req, res) => {
  const r = await pool.query(`UPDATE notifications SET read_at = now() WHERE user_id = $1 AND read_at IS NULL`, [req.user!.id]);
  ok(req, res, { updated: r.rowCount ?? 0 });
});
