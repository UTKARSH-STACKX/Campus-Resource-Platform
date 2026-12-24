import { pool } from '../../database/pool.js';
import { AppError } from '../../utils/errors.js';

type Outcome = 'CREATED' | 'CONFLICT' | 'QUOTA' | 'POLICY' | 'VALIDATION' | 'ERROR';

export function outcomeFor(err: unknown): { outcome: Outcome; code: string } {
  if (err instanceof AppError) {
    if (err.code === 'BOOKING_CONFLICT' || err.code === 'SLOT_UNAVAILABLE')
      return { outcome: 'CONFLICT', code: err.code };
    if (err.code === 'QUOTA_EXCEEDED') return { outcome: 'QUOTA', code: err.code };
    if (err.code === 'VALIDATION_ERROR') return { outcome: 'VALIDATION', code: err.code };
    return { outcome: 'POLICY', code: err.code };
  }
  return { outcome: 'ERROR', code: (err as { code?: string })?.code ?? 'UNKNOWN' };
}

/**
 * Written AFTER the booking transaction ends, because a rolled-back transaction would discard it.
 * Failures to log must never affect the booking result.
 */
export async function recordAttempt(a: {
  userId: string;
  resourceId: string;
  startsAt: Date;
  endsAt: Date;
  outcome: Outcome;
  errorCode?: string | null;
  requestId?: string | null;
}): Promise<void> {
  try {
    await pool.query(
      `INSERT INTO booking_attempts (user_id, resource_id, starts_at, ends_at, outcome, error_code, request_id)
       VALUES ($1,$2,$3,$4,$5,$6,$7)`,
      [a.userId, a.resourceId, a.startsAt, a.endsAt, a.outcome, a.errorCode ?? null, a.requestId ?? null],
    );
  } catch {
    /* ignore */
  }
}
