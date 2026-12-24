import { createHash, createHmac, randomBytes, randomInt, timingSafeEqual } from 'node:crypto';
import { env } from '../config/env.js';

export const sha256 = (s: string) => createHash('sha256').update(s).digest('hex');

/** Six-digit one-time code, cryptographically random. */
export const generateOtp = () => String(randomInt(0, 1_000_000)).padStart(6, '0');

/** Only this HMAC is stored, never the raw code. */
export const hmacOtp = (code: string) =>
  createHmac('sha256', env.OTP_HMAC_SECRET).update(code).digest('hex');

export function safeEqualHex(a: string, b: string): boolean {
  const ba = Buffer.from(a, 'hex');
  const bb = Buffer.from(b, 'hex');
  return ba.length === bb.length && timingSafeEqual(ba, bb);
}

export const generateRefreshToken = () => randomBytes(48).toString('base64url');
