import { Injectable } from '@nestjs/common';
import { createHmac } from 'crypto';
import { env } from '../../common/env';
import { PresignedPut, Storage } from './storage';

/** Deterministic mock presigner (no network). URLs look like S3/MinIO URLs so clients behave the same. */
@Injectable()
export class MockStorage implements Storage {
  private sig(key: string, exp: number) {
    return createHmac('sha256', env.jwtSecret).update(`${key}:${exp}`).digest('hex').slice(0, 32);
  }
  async presignPut(key: string, contentType: string, _size: number, ttlSec: number): Promise<PresignedPut> {
    const expiresAt = new Date(Date.now() + ttlSec * 1000);
    const exp = Math.floor(expiresAt.getTime() / 1000);
    return {
      uploadUrl: `${env.s3.endpoint}/${env.s3.bucket}/${key}?X-Mock-Expires=${exp}&X-Mock-Signature=${this.sig(key, exp)}`,
      headers: { 'Content-Type': contentType },
      expiresAt,
    };
  }
  async presignGet(key: string, ttlSec = 3600): Promise<string> {
    const exp = Math.floor(Date.now() / 1000) + ttlSec;
    return `${env.s3.endpoint}/${env.s3.bucket}/${key}?X-Mock-Expires=${exp}&X-Mock-Signature=${this.sig(key, exp)}`;
  }
}
