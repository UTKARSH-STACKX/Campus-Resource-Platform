import bcrypt from 'bcrypt';
import { env } from '../../config/env.js';
import { pool, withTx, type Db } from '../../database/pool.js';
import { signAccessToken } from '../../middleware/auth.js';
import { generateOtp, generateRefreshToken, hmacOtp, safeEqualHex, sha256 } from '../../utils/crypto.js';
import { AppError, forbidden, unauthorized, unprocessable } from '../../utils/errors.js';
import { parseCollegeEmail } from '../../utils/email.js';
import { sendMail } from './mailer.js';

const OTP_TTL_MINUTES = 10;
const OTP_MAX_ATTEMPTS = 5;
const OTP_RESEND_COOLDOWN_SECONDS = 60;
const REFRESH_REUSE_GRACE_SECONDS = 10;
const GENERIC_REGISTER_MESSAGE =
  'If this address can be registered, a verification code has been sent to it.';

// A real bcrypt hash of a random string: compared against when the user does not exist so that
// "unknown email" and "wrong password" take similar time.
const DUMMY_HASH = bcrypt.hashSync('dummy-password-for-timing', 4);

export function validatePassword(pw: unknown): string {
  if (typeof pw !== 'string' || pw.length < 10 || pw.length > 128) {
    throw unprocessable('Password must be 10 to 128 characters long.');
  }
  return pw;
}

export function requireCollegeEmail(input: unknown): string {
  const email = parseCollegeEmail(input, env.COLLEGE_EMAIL_DOMAIN);
  if (!email) {
    throw unprocessable(`Only valid @${env.COLLEGE_EMAIL_DOMAIN} email addresses can be used.`, [
      `email: must be exactly name@${env.COLLEGE_EMAIL_DOMAIN}`,
    ]);
  }
  return email;
}

// ------------------------------------------------------------------ OTP tokens
type Purpose = 'VERIFY_EMAIL' | 'PASSWORD_RESET';

/** Creates a code unless one was issued in the cooldown window. Returns the raw code or null. */
async function issueCode(c: Db, userId: string, purpose: Purpose): Promise<string | null> {
  const recent = await c.query(
    `SELECT 1 FROM email_verification_tokens
      WHERE user_id = $1 AND purpose = $2 AND created_at > now() - make_interval(secs => $3::int)`,
    [userId, purpose, OTP_RESEND_COOLDOWN_SECONDS],
  );
  if (recent.rowCount) return null;
  await c.query(
    `UPDATE email_verification_tokens SET consumed_at = now()
      WHERE user_id = $1 AND purpose = $2 AND consumed_at IS NULL`,
    [userId, purpose],
  );
  const code = generateOtp();
  await c.query(
    `INSERT INTO email_verification_tokens (user_id, purpose, token_hash, expires_at)
     VALUES ($1,$2,$3, now() + make_interval(mins => $4::int))`,
    [userId, purpose, hmacOtp(code), OTP_TTL_MINUTES],
  );
  return code;
}

/**
 * Atomic verification: the attempt counter is incremented in the same UPDATE that checks the
 * limit, so parallel guesses can never exceed OTP_MAX_ATTEMPTS, and consumption is one-time.
 */
async function checkCode(c: Db, userId: string, purpose: Purpose, code: string): Promise<boolean> {
  const t = await c.query<{ id: string; token_hash: string }>(
    `SELECT id, token_hash FROM email_verification_tokens
      WHERE user_id = $1 AND purpose = $2 AND consumed_at IS NULL AND expires_at > now()
      ORDER BY created_at DESC LIMIT 1`,
    [userId, purpose],
  );
  const tok = t.rows[0];
  if (!tok) return false;
  const bump = await c.query(
    `UPDATE email_verification_tokens SET attempts = attempts + 1
      WHERE id = $1 AND consumed_at IS NULL AND attempts < $2 AND expires_at > now()
  RETURNING attempts`,
    [tok.id, OTP_MAX_ATTEMPTS],
  );
  if (!bump.rowCount) return false;
  if (!safeEqualHex(hmacOtp(code), tok.token_hash)) return false;
  const used = await c.query(
    `UPDATE email_verification_tokens SET consumed_at = now() WHERE id = $1 AND consumed_at IS NULL RETURNING id`,
    [tok.id],
  );
  return (used.rowCount ?? 0) === 1;
}

// ------------------------------------------------------------------ register / verify
export async function register(input: { fullName: unknown; email: unknown; password: unknown; requestedRole: unknown }) {
  const email = requireCollegeEmail(input.email);
  const password = validatePassword(input.password);
  const fullName = typeof input.fullName === 'string' ? input.fullName.trim() : '';
  if (fullName.length < 1 || fullName.length > 120) throw unprocessable('Full name is required (max 120 characters).');
  if (input.requestedRole !== 'STUDENT' && input.requestedRole !== 'FACULTY') {
    throw unprocessable('Requested role must be STUDENT or FACULTY.');
  }
  const requestedRole = input.requestedRole;

  // Hash first so the response time does not reveal whether the email already exists.
  const hash = await bcrypt.hash(password, env.BCRYPT_COST);

  const code = await withTx(async (c) => {
    const ins = await c.query<{ id: string }>(
      `INSERT INTO users (email, email_canonical, password_hash, full_name, requested_role)
       VALUES ($1,$1,$2,$3,$4) ON CONFLICT (email_canonical) DO NOTHING RETURNING id`,
      [email, hash, fullName, requestedRole],
    );
    if (ins.rows[0]) return issueCode(c, ins.rows[0].id, 'VERIFY_EMAIL');
    // Existing account: if it never verified, quietly resend a code. Otherwise do nothing.
    const ex = await c.query<{ id: string; account_status: string }>(
      `SELECT id, account_status FROM users WHERE email_canonical = $1`,
      [email],
    );
    if (ex.rows[0]?.account_status === 'PENDING_EMAIL') return issueCode(c, ex.rows[0].id, 'VERIFY_EMAIL');
    return null;
  });
  if (code) {
    await sendMail({
      to: email,
      subject: 'Your Campus Resource Platform verification code',
      text: `Your verification code is ${code}. It expires in ${OTP_TTL_MINUTES} minutes. If you did not request it, ignore this email.`,
    });
  }
  return { message: GENERIC_REGISTER_MESSAGE };
}

export async function resendVerification(emailInput: unknown) {
  const email = requireCollegeEmail(emailInput);
  const code = await withTx(async (c) => {
    const u = await c.query<{ id: string }>(
      `SELECT id FROM users WHERE email_canonical = $1 AND account_status = 'PENDING_EMAIL'`,
      [email],
    );
    return u.rows[0] ? issueCode(c, u.rows[0].id, 'VERIFY_EMAIL') : null;
  });
  if (code) {
    await sendMail({ to: email, subject: 'Your Campus Resource Platform verification code', text: `Your verification code is ${code}. It expires in ${OTP_TTL_MINUTES} minutes.` });
  }
  return { message: GENERIC_REGISTER_MESSAGE };
}

export async function verifyEmail(emailInput: unknown, codeInput: unknown) {
  const email = requireCollegeEmail(emailInput);
  const code = typeof codeInput === 'string' ? codeInput.trim() : '';
  const bad = new AppError(400, 'INVALID_OR_EXPIRED_CODE', 'The code is invalid or has expired.');
  if (!/^\d{6}$/.test(code)) throw bad;
  // Return a boolean instead of throwing inside the transaction: a failed guess must COMMIT its
  // incremented attempt counter, otherwise the rollback would erase it and defeat the limit.
  const verified = await withTx(async (c) => {
    const u = await c.query<{ id: string }>(
      `SELECT id FROM users WHERE email_canonical = $1 AND account_status = 'PENDING_EMAIL'`,
      [email],
    );
    if (!u.rows[0]) return false;
    if (!(await checkCode(c, u.rows[0].id, 'VERIFY_EMAIL', code))) return false;
    await c.query(
      `UPDATE users SET account_status = 'PENDING_APPROVAL', email_verified_at = now(), updated_at = now() WHERE id = $1`,
      [u.rows[0].id],
    );
    return true;
  });
  if (!verified) throw bad;
  return { message: 'Email verified. Your account is waiting for administrator approval.' };
}

// ------------------------------------------------------------------ login / sessions
export interface SessionResult {
  accessToken: string;
  refreshToken?: string;
  user: { id: string; email: string; fullName: string; role: string };
}

async function createSession(c: Db, userId: string, familyId?: string) {
  const token = generateRefreshToken();
  const id = (
    await c.query<{ id: string }>(
      `INSERT INTO refresh_sessions (user_id, family_id, token_hash, expires_at)
       VALUES ($1, COALESCE($2::uuid, gen_random_uuid()), $3, now() + make_interval(days => $4::int))
       RETURNING id`,
      [userId, familyId ?? null, sha256(token), env.REFRESH_TOKEN_TTL_DAYS],
    )
  ).rows[0]!.id;
  return { token, id };
}

export async function login(emailInput: unknown, passwordInput: unknown): Promise<SessionResult> {
  const email = typeof emailInput === 'string' ? emailInput.trim().toLowerCase() : '';
  const password = typeof passwordInput === 'string' ? passwordInput : '';
  const bad = unauthorized('Incorrect email or password.');
  const r = await pool.query<{ id: string; email: string; full_name: string; role: string | null; account_status: string; password_hash: string }>(
    `SELECT id, email, full_name, role, account_status, password_hash FROM users WHERE email_canonical = $1`,
    [email],
  );
  const u = r.rows[0];
  const match = await bcrypt.compare(password, u?.password_hash ?? DUMMY_HASH);
  if (!u || !match) throw bad;
  // Only after the password is proven do we reveal the account state.
  if (u.account_status === 'PENDING_EMAIL') throw new AppError(403, 'EMAIL_NOT_VERIFIED', 'Please verify your email address first.');
  if (u.account_status === 'PENDING_APPROVAL') throw new AppError(403, 'PENDING_APPROVAL', 'Your email is verified. An administrator still has to approve your account.');
  if (u.account_status !== 'ACTIVE' || !u.role) throw new AppError(403, 'ACCOUNT_DISABLED', 'This account cannot sign in.');
  const session = await withTx((c) => createSession(c, u.id));
  return {
    accessToken: signAccessToken(u.id),
    refreshToken: session.token,
    user: { id: u.id, email: u.email, fullName: u.full_name, role: u.role },
  };
}

/** Rotating refresh with reuse detection (family revocation) and a short grace window. */
export async function refresh(rawToken: string | undefined): Promise<SessionResult> {
  if (!rawToken) throw unauthorized('No session.');
  const hash = sha256(rawToken);
  const outcome = await withTx(async (c) => {
    const s = (
      await c.query<{ id: string; user_id: string; family_id: string; expires_at: Date; revoked_at: Date | null; used_at: Date | null; within_grace: boolean }>(
        `SELECT id, user_id, family_id, expires_at, revoked_at, used_at,
                (used_at IS NOT NULL AND used_at > now() - make_interval(secs => $2::int)) AS within_grace
           FROM refresh_sessions WHERE token_hash = $1 FOR UPDATE`,
        [hash, REFRESH_REUSE_GRACE_SECONDS],
      )
    ).rows[0];
    if (!s || s.revoked_at || s.expires_at < new Date()) return { kind: 'invalid' as const };
    if (s.used_at) {
      if (s.within_grace) return { kind: 'grace' as const, userId: s.user_id };
      // A rotated token was presented again after the grace window: assume theft, revoke the family.
      await c.query(`UPDATE refresh_sessions SET revoked_at = now() WHERE family_id = $1 AND revoked_at IS NULL`, [s.family_id]);
      return { kind: 'reuse' as const };
    }
    const next = await createSession(c, s.user_id, s.family_id);
    await c.query(`UPDATE refresh_sessions SET used_at = now(), replaced_by_id = $2 WHERE id = $1`, [s.id, next.id]);
    return { kind: 'rotated' as const, userId: s.user_id, token: next.token };
  });
  if (outcome.kind === 'invalid' || outcome.kind === 'reuse') throw unauthorized('Session expired. Please sign in again.');

  const u = (
    await pool.query<{ id: string; email: string; full_name: string; role: string | null; account_status: string }>(
      `SELECT id, email, full_name, role, account_status FROM users WHERE id = $1`,
      [outcome.userId],
    )
  ).rows[0];
  if (!u || u.account_status !== 'ACTIVE' || !u.role) throw unauthorized('This account is not active.');
  return {
    accessToken: signAccessToken(u.id),
    refreshToken: outcome.kind === 'rotated' ? outcome.token : undefined,
    user: { id: u.id, email: u.email, fullName: u.full_name, role: u.role },
  };
}

export async function logout(rawToken: string | undefined): Promise<void> {
  if (!rawToken) return;
  await pool.query(
    `UPDATE refresh_sessions SET revoked_at = now()
      WHERE family_id = (SELECT family_id FROM refresh_sessions WHERE token_hash = $1) AND revoked_at IS NULL`,
    [sha256(rawToken)],
  );
}

// ------------------------------------------------------------------ password reset
export async function forgotPassword(emailInput: unknown) {
  const email = requireCollegeEmail(emailInput);
  const code = await withTx(async (c) => {
    const u = await c.query<{ id: string }>(`SELECT id FROM users WHERE email_canonical = $1 AND email_verified_at IS NOT NULL`, [email]);
    return u.rows[0] ? issueCode(c, u.rows[0].id, 'PASSWORD_RESET') : null;
  });
  if (code) {
    await sendMail({ to: email, subject: 'Campus Resource Platform password reset code', text: `Your password reset code is ${code}. It expires in ${OTP_TTL_MINUTES} minutes. If you did not request it, ignore this email.` });
  }
  return { message: 'If this address has an account, a reset code has been sent to it.' };
}

export async function resetPassword(emailInput: unknown, codeInput: unknown, newPassword: unknown) {
  const email = requireCollegeEmail(emailInput);
  const password = validatePassword(newPassword);
  const code = typeof codeInput === 'string' ? codeInput.trim() : '';
  const bad = new AppError(400, 'INVALID_OR_EXPIRED_CODE', 'The code is invalid or has expired.');
  if (!/^\d{6}$/.test(code)) throw bad;
  const hash = await bcrypt.hash(password, env.BCRYPT_COST);
  const changed = await withTx(async (c) => {
    const u = await c.query<{ id: string }>(`SELECT id FROM users WHERE email_canonical = $1`, [email]);
    if (!u.rows[0] || !(await checkCode(c, u.rows[0].id, 'PASSWORD_RESET', code))) return false;
    await c.query(`UPDATE users SET password_hash = $2, updated_at = now() WHERE id = $1`, [u.rows[0].id, hash]);
    // Password reset revokes every session of this user.
    await c.query(`UPDATE refresh_sessions SET revoked_at = now() WHERE user_id = $1 AND revoked_at IS NULL`, [u.rows[0].id]);
    return true;
  });
  if (!changed) throw bad;
  return { message: 'Password changed. Please sign in again.' };
}

void forbidden;
