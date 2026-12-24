import type { RequestHandler } from 'express';
import rateLimit from 'express-rate-limit';
import { env } from '../config/env.js';

const passthrough: RequestHandler = (_req, _res, next) => next();

function limiter(windowMs: number, limit: number, keyOf?: RequestHandler extends never ? never : (req: any) => string): RequestHandler {
  if (!env.RATE_LIMIT_ENABLED) return passthrough;
  return rateLimit({
    windowMs,
    limit,
    standardHeaders: 'draft-7',
    legacyHeaders: false,
    keyGenerator: keyOf ?? ((req) => req.ip ?? 'unknown'),
    validate: { keyGeneratorIpFallback: false },
    handler: (req, res) => {
      res.status(429).json({
        success: false,
        error: { code: 'RATE_LIMITED', message: 'Too many requests. Please wait and try again.', details: [] },
        meta: { requestId: req.requestId },
      });
    },
  });
}

// Auth endpoints are limited per IP; booking endpoints per authenticated user.
export const authLimiter = limiter(15 * 60_000, 30);
export const otpLimiter = limiter(15 * 60_000, 15);
export const bookingLimiter = limiter(60_000, 30, (req) => req.user?.id ?? req.ip ?? 'unknown');
