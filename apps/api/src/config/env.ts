import path from 'node:path';
import { fileURLToPath } from 'node:url';
import dotenv from 'dotenv';
import { z } from 'zod';

// Load the repo-root .env (apps/api/src/config -> repo root). Real environment variables win.
const here = path.dirname(fileURLToPath(import.meta.url));
dotenv.config({ path: path.resolve(here, '../../../../.env'), quiet: true });

const bool = (d: 'true' | 'false') =>
  z.enum(['true', 'false']).default(d).transform((v) => v === 'true');

const schema = z
  .object({
    NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
    PORT: z.coerce.number().int().default(4000),
    WEB_ORIGIN: z.string().url().default('http://localhost:5173'),
    API_BASE_URL: z.string().url().default('http://localhost:4000'),

    DATABASE_URL: z.string().min(1),
    DB_POOL_MAX: z.coerce.number().int().min(2).default(20),
    LOCK_TIMEOUT_MS: z.coerce.number().int().min(100).default(3000),

    JWT_ACCESS_SECRET: z.string().min(32, 'JWT_ACCESS_SECRET must be at least 32 characters'),
    OTP_HMAC_SECRET: z.string().min(32, 'OTP_HMAC_SECRET must be at least 32 characters'),
    JWT_ACCESS_TTL: z.string().default('15m'),
    REFRESH_TOKEN_TTL_DAYS: z.coerce.number().int().min(1).default(7),
    COOKIE_SECURE: bool('false'),
    COOKIE_SAME_SITE: z.enum(['lax', 'strict', 'none']).default('lax'),
    BCRYPT_COST: z.coerce.number().int().min(4).max(15).default(12),

    SMTP_HOST: z.string().default(''),
    SMTP_PORT: z.coerce.number().int().default(587),
    SMTP_SECURE: bool('false'),
    SMTP_USER: z.string().default(''),
    SMTP_PASS: z.string().default(''),
    MAIL_FROM: z.string().default('Campus Resource Platform <no-reply@example.invalid>'),

    COLLEGE_EMAIL_DOMAIN: z.string().default('knit.ac.in'),
    BOOKING_HOLD_MINUTES: z.coerce.number().int().min(1).default(10),
    APPROVAL_DEADLINE_HOURS: z.coerce.number().int().min(1).default(48),
    CHECK_IN_EARLY_MINUTES: z.coerce.number().int().min(0).default(15),
    CHECK_IN_GRACE_MINUTES: z.coerce.number().int().min(1).default(15),
    CANCEL_DEADLINE_MINUTES: z.coerce.number().int().min(0).default(60),
    DEFAULT_SLOT_MINUTES: z.coerce.number().int().default(30),
    RATE_LIMIT_ENABLED: bool('true'),

    ADMIN_EMAIL: z.string().default(''),
    ADMIN_PASSWORD: z.string().default(''),
  })
  .superRefine((v, ctx) => {
    if (v.NODE_ENV === 'production') {
      if (!v.SMTP_HOST) {
        ctx.addIssue({ code: 'custom', message: 'SMTP_HOST is required in production' });
      }
      if (!v.COOKIE_SECURE) {
        ctx.addIssue({ code: 'custom', message: 'COOKIE_SECURE must be true in production' });
      }
    }
    if (v.COOKIE_SAME_SITE === 'none' && !v.COOKIE_SECURE) {
      ctx.addIssue({ code: 'custom', message: 'SameSite=None requires COOKIE_SECURE=true' });
    }
  });

const parsed = schema.safeParse(process.env);
if (!parsed.success) {
  console.error('Invalid environment configuration:');
  for (const issue of parsed.error.issues) {
    console.error(` - ${issue.path.join('.') || '(root)'}: ${issue.message}`);
  }
  console.error('Copy .env.example to .env at the repository root and fill in the values.');
  process.exit(1);
}

export const env = parsed.data;
export type Env = typeof env;
