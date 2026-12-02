import { Injectable } from '@nestjs/common';
import { createHash, randomBytes } from 'crypto';
import * as jwt from 'jsonwebtoken';
import { env } from '../../common/env';
import { AppError } from '../../common/problem';

export const ACCESS_TTL_SEC = 15 * 60;
export const REFRESH_TTL_DAYS = 30;

@Injectable()
export class TokenService {
  signAccess(userId: string, sid: string): string {
    return jwt.sign({ sid }, env.jwtSecret, { subject: userId, expiresIn: ACCESS_TTL_SEC, algorithm: 'HS256', issuer: 'kv-api' });
  }
  verifyAccess(token: string): { sub: string; sid: string } {
    try {
      const p = jwt.verify(token, env.jwtSecret, { algorithms: ['HS256'], issuer: 'kv-api' }) as jwt.JwtPayload;
      if (!p.sub || typeof p.sid !== 'string') throw new Error('bad claims');
      return { sub: p.sub, sid: p.sid };
    } catch {
      throw new AppError('UNAUTHORIZED', 'Invalid or expired access token');
    }
  }
  newRefreshToken(): string { return randomBytes(48).toString('base64url'); }
  hashRefresh(token: string): string { return createHash('sha256').update(token).digest('hex'); }
}
