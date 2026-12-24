import type { RequestHandler } from 'express';
import jwt from 'jsonwebtoken';
import { env } from '../config/env.js';
import { pool } from '../database/pool.js';
import { forbidden, unauthorized } from '../utils/errors.js';

export const JWT_ISSUER = 'campus-resource-platform';
export const JWT_AUDIENCE = 'campus-web';

export function signAccessToken(userId: string): string {
  return jwt.sign({}, env.JWT_ACCESS_SECRET, {
    algorithm: 'HS256',
    subject: userId,
    issuer: JWT_ISSUER,
    audience: JWT_AUDIENCE,
    expiresIn: env.JWT_ACCESS_TTL as jwt.SignOptions['expiresIn'],
  });
}

/**
 * Verifies the signed token (algorithm, issuer, audience, expiry) and then loads the CURRENT
 * account state from the database. The role in the browser or token is never trusted.
 */
export const authenticate: RequestHandler = async (req, _res, next) => {
  const header = req.headers.authorization;
  if (!header?.startsWith('Bearer ')) throw unauthorized();
  let sub: string;
  try {
    const payload = jwt.verify(header.slice(7), env.JWT_ACCESS_SECRET, {
      algorithms: ['HS256'],
      issuer: JWT_ISSUER,
      audience: JWT_AUDIENCE,
    });
    sub = String(payload.sub);
  } catch {
    throw unauthorized('Invalid or expired token.');
  }
  const r = await pool.query<{ id: string; email: string; full_name: string; role: 'STUDENT' | 'FACULTY' | 'ADMIN' | null; account_status: string }>(
    `SELECT id, email, full_name, role, account_status FROM users WHERE id = $1`,
    [sub],
  );
  const u = r.rows[0];
  if (!u || u.account_status !== 'ACTIVE' || !u.role) throw unauthorized('This account is not active.');
  req.user = { id: u.id, email: u.email, fullName: u.full_name, role: u.role };
  next();
};

export const requireRole =
  (...roles: Array<'STUDENT' | 'FACULTY' | 'ADMIN'>): RequestHandler =>
  (req, _res, next) => {
    if (!req.user) throw unauthorized();
    if (!roles.includes(req.user.role)) throw forbidden();
    next();
  };

/**
 * CSRF defence for cookie-authenticated, state-changing routes: the browser must send an Origin
 * header equal to the configured frontend origin.
 */
export const requireSameOrigin: RequestHandler = (req, _res, next) => {
  const origin = req.headers.origin;
  if (origin !== env.WEB_ORIGIN) throw forbidden('Cross-origin request rejected.');
  next();
};
