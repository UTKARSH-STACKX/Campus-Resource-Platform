import { closePool } from './database/pool.js';
import { cleanupExpired, runAllSweepers } from './jobs/sweepers.js';
import { logger } from './utils/logger.js';

// Separate process from the HTTP API (blueprint 10.3). Redis/BullMQ jobs are added in a later phase;
// these database sweepers are the primary correctness mechanism and need no Redis.
const SWEEP_EVERY_MS = 30_000;
const CLEANUP_EVERY_MS = 60 * 60_000;
let stopping = false;

async function tick() {
  try {
    const r = await runAllSweepers();
    if (r.expired || r.noShows || r.completed) logger.info(r, 'sweeper run');
  } catch (err) {
    logger.error({ err }, 'sweeper failed');
  }
}

console.log('Worker started: sweeping every 30s');
await tick();
const t1 = setInterval(() => void tick(), SWEEP_EVERY_MS);
const t2 = setInterval(() => void cleanupExpired().catch((err) => logger.error({ err }, 'cleanup failed')), CLEANUP_EVERY_MS);

async function shutdown() {
  if (stopping) return;
  stopping = true;
  clearInterval(t1);
  clearInterval(t2);
  await closePool();
  process.exit(0);
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
