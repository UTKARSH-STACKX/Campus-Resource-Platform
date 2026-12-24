import { Router } from 'express';
import { z } from 'zod';
import { authenticate } from '../../middleware/auth.js';
import { ok, parse } from '../../utils/http.js';
import { getAvailability, getResource, listResources, RESOURCE_TYPES } from './resources.service.js';

export const resourcesRouter = Router();
resourcesRouter.use(authenticate);

const listQuery = z.object({
  q: z.string().trim().max(100).optional(),
  type: z.enum(RESOURCE_TYPES).optional(),
  building: z.string().trim().max(100).optional(),
  minCapacity: z.coerce.number().int().min(1).max(10000).optional(),
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(20),
});

resourcesRouter.get('/', async (req, res) => {
  ok(req, res, await listResources(parse(listQuery, req.query)));
});

const idParam = z.object({ resourceId: z.string().uuid() });

resourcesRouter.get('/:resourceId', async (req, res) => {
  ok(req, res, await getResource(parse(idParam, req.params).resourceId));
});

resourcesRouter.get('/:resourceId/availability', async (req, res) => {
  const { resourceId } = parse(idParam, req.params);
  const { date } = parse(z.object({ date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'date must be YYYY-MM-DD') }), req.query);
  ok(req, res, await getAvailability(resourceId, date));
});
