import type { Request, Response } from 'express';
import { z, type ZodTypeAny } from 'zod';
import { unprocessable } from './errors.js';

export function ok(req: Request, res: Response, data: unknown, status = 200) {
  res.status(status).json({ success: true, data, meta: { requestId: req.requestId } });
}

/** Parse with Zod and convert failures into a 422 with readable details. */
export function parse<T extends ZodTypeAny>(schema: T, value: unknown): z.infer<T> {
  const r = schema.safeParse(value);
  if (!r.success) {
    throw unprocessable(
      'The request is not valid.',
      r.error.issues.map((i) => `${i.path.join('.') || 'body'}: ${i.message}`),
    );
  }
  return r.data;
}
