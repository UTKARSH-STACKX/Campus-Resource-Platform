import type { ErrorRequestHandler, RequestHandler } from 'express';
import { env } from '../config/env.js';
import { AppError, mapPgError } from '../utils/errors.js';
import { logger } from '../utils/logger.js';

export const notFoundHandler: RequestHandler = (req, res) => {
  res.status(404).json({
    success: false,
    error: { code: 'NOT_FOUND', message: 'Route not found.', details: [] },
    meta: { requestId: req.requestId },
  });
};

// Express 5 forwards rejected promises here. One handler, safe messages, request IDs everywhere.
export const errorHandler: ErrorRequestHandler = (err, req, res, _next) => {
  let appErr: AppError | null = err instanceof AppError ? err : mapPgError(err);

  if (!appErr && err?.type === 'entity.parse.failed') {
    appErr = new AppError(400, 'BAD_JSON', 'The request body is not valid JSON.');
  }
  if (!appErr && err?.type === 'entity.too.large') {
    appErr = new AppError(413, 'PAYLOAD_TOO_LARGE', 'The request body is too large.');
  }

  if (!appErr) {
    logger.error({ err, requestId: req.requestId, path: req.path }, 'unhandled error');
    appErr = new AppError(500, 'INTERNAL_ERROR', 'Something went wrong on our side.');
    if (env.NODE_ENV !== 'production') appErr = new AppError(500, 'INTERNAL_ERROR', String(err?.message ?? err));
  }

  if (appErr.status === 503) res.setHeader('Retry-After', '1');
  res.status(appErr.status).json({
    success: false,
    error: { code: appErr.code, message: appErr.message, details: appErr.details },
    meta: { requestId: req.requestId },
  });
};
