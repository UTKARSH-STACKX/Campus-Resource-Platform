import { createApp } from './app.js';
import { env } from './config/env.js';
import { closePool } from './database/pool.js';
import { logger } from './utils/logger.js';

const app = createApp();
const server = app.listen(env.PORT, () => {
  logger.info({ port: env.PORT, env: env.NODE_ENV }, 'API listening');
  console.log(`API listening on http://localhost:${env.PORT}  (health: /health/ready)`);
});

async function shutdown() {
  server.close(async () => {
    await closePool();
    process.exit(0);
  });
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
