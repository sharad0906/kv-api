import { randomUUID } from 'crypto';
import type { NextFunction, Request, Response } from 'express';

/** Assigns a request id and writes one structured access-log line. Never logs bodies, phones, names or tokens. */
export function requestLogger(enabled = process.env.NODE_ENV !== 'test') {
  return (req: Request & { id?: string }, res: Response, next: NextFunction) => {
    const incoming = req.headers['x-request-id'];
    req.id = typeof incoming === 'string' && incoming.length <= 64 ? incoming : randomUUID();
    res.setHeader('X-Request-Id', req.id);
    const start = process.hrtime.bigint();
    res.on('finish', () => {
      if (!enabled) return;
      const ms = Number(process.hrtime.bigint() - start) / 1e6;
      const path = (req.originalUrl ?? req.url).split('?')[0];
      console.log(JSON.stringify({ t: new Date().toISOString(), rid: req.id, m: req.method, p: path, s: res.statusCode, ms: Math.round(ms) }));
    });
    next();
  };
}
