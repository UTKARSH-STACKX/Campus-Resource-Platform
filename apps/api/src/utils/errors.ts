export class AppError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string,
    message: string,
    public readonly details: unknown[] = [],
  ) {
    super(message);
    this.name = 'AppError';
  }
}

export const notFound = (what = 'Resource') => new AppError(404, 'NOT_FOUND', `${what} not found.`);
export const forbidden = (msg = 'You do not have permission to do this.') =>
  new AppError(403, 'FORBIDDEN', msg);
export const unauthorized = (msg = 'Authentication required.') =>
  new AppError(401, 'UNAUTHENTICATED', msg);
export const conflict = (code: string, msg: string, details: unknown[] = []) =>
  new AppError(409, code, msg, details);
export const unprocessable = (msg: string, details: unknown[] = []) =>
  new AppError(422, 'VALIDATION_ERROR', msg, details);

/** Thrown inside a transaction to ask withTx for a clean retry. */
export class RetryTransaction extends Error {
  readonly code = 'TX_RETRY';
  constructor(message = 'retry transaction') {
    super(message);
  }
}

interface PgLikeError {
  code?: string;
  constraint?: string;
  message?: string;
}

/** Translate low-level PostgreSQL errors into API errors (Addendum 3.6). */
export function mapPgError(err: unknown): AppError | null {
  const e = err as PgLikeError;
  switch (e?.code) {
    case '23P01':
      return conflict('BOOKING_CONFLICT', 'The selected slot is no longer available.');
    case '55P03':
      return new AppError(503, 'BUSY', 'The system is busy. Please retry shortly.');
    case '40P01':
    case '40001':
    case 'TX_RETRY':
      return new AppError(503, 'BUSY', 'The system is busy. Please retry shortly.');
    case 'BK001':
      return conflict('INVALID_STATE', 'This action is not allowed in the current booking state.');
    default:
      return null;
  }
}
