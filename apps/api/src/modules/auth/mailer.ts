import nodemailer, { type Transporter } from 'nodemailer';
import { env } from '../../config/env.js';
import { logger } from '../../utils/logger.js';

export interface Mail {
  to: string;
  subject: string;
  text: string;
}

/** Test-only capture of sent mail. */
export const outbox: Mail[] = [];

let transport: Transporter | null = null;

/**
 * Delivery rules:
 *  - test: captured in memory.
 *  - SMTP_HOST set: sent through the approved SMTP server.
 *  - development without SMTP: printed to the API console so you can read the OTP locally.
 *    (Production refuses to start without SMTP_HOST, see config/env.ts.)
 */
export async function sendMail(mail: Mail): Promise<void> {
  if (env.NODE_ENV === 'test') {
    outbox.push(mail);
    return;
  }
  if (!env.SMTP_HOST) {
    console.log(`\n--- DEV MAIL (no SMTP configured) ---\nTo: ${mail.to}\nSubject: ${mail.subject}\n${mail.text}\n-------------------------------------\n`);
    return;
  }
  transport ??= nodemailer.createTransport({
    host: env.SMTP_HOST,
    port: env.SMTP_PORT,
    secure: env.SMTP_SECURE,
    auth: env.SMTP_USER ? { user: env.SMTP_USER, pass: env.SMTP_PASS } : undefined,
  });
  try {
    await transport.sendMail({ from: env.MAIL_FROM, ...mail });
  } catch (err) {
    // Never fail the API call because mail failed; the user can request a new code.
    logger.error({ err, to: mail.to }, 'failed to send mail');
  }
}
