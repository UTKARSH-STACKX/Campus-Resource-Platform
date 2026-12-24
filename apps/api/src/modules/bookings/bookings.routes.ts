import { Router } from 'express';
import { z } from 'zod';
import { authenticate } from '../../middleware/auth.js';
import { bookingLimiter } from '../../middleware/rateLimit.js';
import { AppError, unprocessable } from '../../utils/errors.js';
import { ok, parse } from '../../utils/http.js';
import {
  cancelBooking, checkInBooking, confirmBooking, createBooking, decideBooking, getBooking, listMyBookings,
} from './bookings.service.js';

export const bookingsRouter = Router();
bookingsRouter.use(authenticate);

const createBody = z.object({
  resourceId: z.string().uuid(),
  startsAt: z.string().datetime({ offset: true }),
  endsAt: z.string().datetime({ offset: true }),
  units: z.number().int().min(1).max(10000).optional(),
  purpose: z.string().trim().max(500).optional(),
});
const idParam = z.object({ bookingId: z.string().uuid() });

bookingsRouter.post('/', bookingLimiter, async (req, res) => {
  const key = req.header('Idempotency-Key');
  if (!key || key.length < 8 || key.length > 128) {
    throw unprocessable('An Idempotency-Key header (8-128 characters) is required.');
  }
  const body = parse(createBody, req.body);
  const r = await createBooking({
    userId: req.user!.id,
    resourceId: body.resourceId,
    startsAt: new Date(body.startsAt),
    endsAt: new Date(body.endsAt),
    units: body.units,
    purpose: body.purpose,
    idempotencyKey: key,
    requestId: req.requestId,
  });
  if (r.replayed) res.setHeader('Idempotent-Replay', 'true');
  ok(req, res, r.body, r.status);
});

const listQuery = z.object({
  tab: z.enum(['upcoming', 'past', 'cancelled', 'expired', 'all']).default('all'),
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(20),
});
// NOTE: registered before '/:bookingId' so "me" is not parsed as an id.
bookingsRouter.get('/me', async (req, res) => {
  ok(req, res, await listMyBookings(req.user!.id, parse(listQuery, req.query)));
});

bookingsRouter.get('/:bookingId', async (req, res) => {
  ok(req, res, await getBooking(parse(idParam, req.params).bookingId, req.user!));
});

bookingsRouter.post('/:bookingId/confirm', async (req, res) => {
  ok(req, res, await confirmBooking(parse(idParam, req.params).bookingId, req.user!));
});

bookingsRouter.post('/:bookingId/cancel', async (req, res) => {
  const { reason } = parse(z.object({ reason: z.string().trim().max(300).optional() }), req.body ?? {});
  ok(req, res, await cancelBooking(parse(idParam, req.params).bookingId, req.user!, reason));
});

bookingsRouter.post('/:bookingId/check-in', async (req, res) => {
  ok(req, res, await checkInBooking(parse(idParam, req.params).bookingId, req.user!));
});

// Approve / reject a request: admins and the resource's managers (checked in the service).
bookingsRouter.post('/:bookingId/decision', async (req, res) => {
  const body = parse(z.object({ decision: z.enum(['APPROVE', 'REJECT']), reason: z.string().trim().max(300).optional() }), req.body);
  ok(req, res, await decideBooking(parse(idParam, req.params).bookingId, req.user!, body.decision, body.reason));
});

void AppError;
