import pg from 'pg';
import { env } from '../config/env.js';

// Return bigint counts as numbers (our counts are small).
pg.types.setTypeParser(20, (v) => Number.parseInt(v, 10));

export const pool = new pg.Pool({
  connectionString: env.DATABASE_URL,
  max: env.DB_POOL_MAX,
  idleTimeoutMillis: 30_000,
});

export type Db = pg.PoolClient;

export interface TxOptions {
  pool?: pg.Pool;
  /** Extra SQLSTATE / error codes that should trigger a retry of the whole transaction. */
  retryOn?: string[];
  retries?: number;
  lockTimeoutMs?: number;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * Run fn in a READ COMMITTED transaction with a lock_timeout.
 * Deadlocks (40P01) and serialization failures (40001) are retried a bounded number of times.
 */
export async function withTx<T>(fn: (c: Db) => Promise<T>, opts: TxOptions = {}): Promise<T> {
  const p = opts.pool ?? pool;
  const maxRetries = opts.retries ?? 3;
  const retryOn = new Set(['40P01', '40001', ...(opts.retryOn ?? [])]);
  const lockMs = Math.trunc(opts.lockTimeoutMs ?? env.LOCK_TIMEOUT_MS);

  for (let attempt = 0; ; attempt++) {
    const client = await p.connect();
    try {
      await client.query('BEGIN');
      await client.query(`SET LOCAL lock_timeout = '${lockMs}ms'`);
      const result = await fn(client);
      await client.query('COMMIT');
      return result;
    } catch (err) {
      try {
        await client.query('ROLLBACK');
      } catch {
        /* connection may already be broken */
      }
      const code = (err as { code?: string })?.code;
      if (code && retryOn.has(code) && attempt < maxRetries) {
        await sleep(10 + Math.random() * 40 * (attempt + 1));
        continue;
      }
      throw err;
    } finally {
      client.release();
    }
  }
}

export async function closePool(): Promise<void> {
  await pool.end();
}
