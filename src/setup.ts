import { INestApplication } from '@nestjs/common';
import { requestLogger } from './common/request-id';

/** Shared bootstrap for main.ts and tests. */
export function configureApp(app: INestApplication) {
  app.setGlobalPrefix('v1');
  app.use(requestLogger());
  app.enableCors({ origin: true, exposedHeaders: ['X-Request-Id', 'Idempotent-Replayed'] });
  (app.getHttpAdapter().getInstance() as any).disable('x-powered-by');
  (app.getHttpAdapter().getInstance() as any).set('trust proxy', true);
  return app;
}
