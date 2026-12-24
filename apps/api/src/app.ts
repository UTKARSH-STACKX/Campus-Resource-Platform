import cookieParser from 'cookie-parser';
import cors from 'cors';
import express from 'express';
import helmet from 'helmet';
import { env } from './config/env.js';
import { pool } from './database/pool.js';
import { errorHandler, notFoundHandler } from './middleware/errorHandler.js';
import { requestId } from './middleware/requestId.js';
import { adminRouter } from './modules/admin/admin.routes.js';
import { authRouter } from './modules/auth/auth.routes.js';
import { bookingsRouter } from './modules/bookings/bookings.routes.js';
import { notificationsRouter } from './modules/notifications.routes.js';
import { resourcesRouter } from './modules/resources/resources.routes.js';

export function createApp() {
  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', 1);

  app.use(requestId);
  app.use(helmet());
  // Exact origin (never "*") because credentialed requests are used for the refresh cookie.
  app.use(cors({ origin: env.WEB_ORIGIN, credentials: true, exposedHeaders: ['X-Request-Id', 'Idempotent-Replay'] }));
  app.use(express.json({ limit: '100kb' }));
  app.use(cookieParser());

  app.get('/health/live', (_req, res) => res.json({ status: 'ok' }));
  app.get('/health/ready', async (_req, res) => {
    try {
      await pool.query('SELECT 1');
      res.json({ status: 'ready' });
    } catch {
      res.status(503).json({ status: 'database unavailable' });
    }
  });

  const v1 = express.Router();
  v1.use('/auth', authRouter);
  v1.use('/resources', resourcesRouter);
  v1.use('/bookings', bookingsRouter);
  v1.use('/notifications', notificationsRouter);
  v1.use('/admin', adminRouter);
  app.use('/api/v1', v1);

  app.use(notFoundHandler);
  app.use(errorHandler);
  return app;
}
