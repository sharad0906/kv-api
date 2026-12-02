import { INestApplication } from '@nestjs/common';
import { env } from './common/env';
import { requestLogger } from './common/request-id';

/** Baseline response headers for a JSON API (OWASP secure-headers set). The Swagger UI path keeps a relaxed CSP. */
export function securityHeaders() {
  return (req: any, res: any, next: () => void) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('Cross-Origin-Resource-Policy', 'same-site');
    res.setHeader('Permissions-Policy', 'geolocation=(), camera=(), microphone=()');
    if (!String(req.path).includes('/docs')) res.setHeader('Content-Security-Policy', "default-src 'none'; frame-ancestors 'none'");
    if (env.isProd) res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
    if (!String(req.path).includes('/files/')) res.setHeader('Cache-Control', 'no-store'); // API data is per-user
    next();
  };
}

/** Refuse to boot in production with development defaults for secrets (OWASP ASVS V2/V6). */
export function assertProductionConfig() {
  if (!env.isProd) return;
  const problems: string[] = [];
  if (env.jwtSecret.length < 32 || env.jwtSecret.includes('dev-only')) problems.push('JWT_SECRET must be a long random secret');
  if ((process.env.PAYMENT_WEBHOOK_SECRET ?? 'mock-payment-secret') === 'mock-payment-secret') problems.push('PAYMENT_WEBHOOK_SECRET must be set');
  if (env.adapterMode === 'mock') problems.push('ADAPTER_MODE must be live');
  if (!process.env.CORS_ORIGINS) problems.push('CORS_ORIGINS must list the web origins');
  if (problems.length) throw new Error(`Unsafe production configuration: ${problems.join('; ')}`);
}

/** Shared bootstrap for main.ts and tests. */
export function configureApp(app: INestApplication) {
  assertProductionConfig();
  const origins = (process.env.CORS_ORIGINS ?? '').split(',').map((s) => s.trim()).filter(Boolean);
  app.setGlobalPrefix('v1');
  app.use(securityHeaders());
  app.use(requestLogger());
  // bearer-token API: no cookies, so CORS is only a browser convenience; production lists origins explicitly
  app.enableCors({ origin: origins.length ? origins : !env.isProd, exposedHeaders: ['X-Request-Id', 'Idempotent-Replayed'], maxAge: 600 });
  (app.getHttpAdapter().getInstance() as any).disable('x-powered-by');
  (app.getHttpAdapter().getInstance() as any).set('trust proxy', true);
  return app;
}
