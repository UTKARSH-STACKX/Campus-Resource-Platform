import { Router, type Response } from 'express';
import { env } from '../../config/env.js';
import { authenticate, requireSameOrigin } from '../../middleware/auth.js';
import { authLimiter, otpLimiter } from '../../middleware/rateLimit.js';
import { ok } from '../../utils/http.js';
import * as auth from './auth.service.js';

export const authRouter = Router();
const COOKIE = 'refresh_token';
const COOKIE_PATH = '/api/v1/auth';

function setRefreshCookie(res: Response, token: string) {
  res.cookie(COOKIE, token, {
    httpOnly: true,
    secure: env.COOKIE_SECURE,
    sameSite: env.COOKIE_SAME_SITE,
    path: COOKIE_PATH,
    maxAge: env.REFRESH_TOKEN_TTL_DAYS * 86_400_000,
  });
}
const clearRefreshCookie = (res: Response) => res.clearCookie(COOKIE, { path: COOKIE_PATH });

authRouter.post('/register', authLimiter, async (req, res) => {
  ok(req, res, await auth.register(req.body ?? {}), 202);
});

authRouter.post('/verify-email', otpLimiter, async (req, res) => {
  ok(req, res, await auth.verifyEmail(req.body?.email, req.body?.code));
});

authRouter.post('/resend-verification', otpLimiter, async (req, res) => {
  ok(req, res, await auth.resendVerification(req.body?.email), 202);
});

authRouter.post('/login', authLimiter, async (req, res) => {
  const s = await auth.login(req.body?.email, req.body?.password);
  setRefreshCookie(res, s.refreshToken!);
  ok(req, res, { accessToken: s.accessToken, user: s.user });
});

// Cookie-authenticated, state-changing: protected by the Origin check (CSRF).
authRouter.post('/refresh', requireSameOrigin, async (req, res) => {
  const s = await auth.refresh(req.cookies?.[COOKIE]);
  if (s.refreshToken) setRefreshCookie(res, s.refreshToken);
  ok(req, res, { accessToken: s.accessToken, user: s.user });
});

authRouter.post('/logout', requireSameOrigin, async (req, res) => {
  await auth.logout(req.cookies?.[COOKIE]);
  clearRefreshCookie(res);
  res.status(204).end();
});

authRouter.get('/me', authenticate, (req, res) => {
  ok(req, res, req.user);
});

authRouter.post('/password/forgot', otpLimiter, async (req, res) => {
  ok(req, res, await auth.forgotPassword(req.body?.email), 202);
});

authRouter.post('/password/reset', otpLimiter, async (req, res) => {
  ok(req, res, await auth.resetPassword(req.body?.email, req.body?.code, req.body?.newPassword));
});
