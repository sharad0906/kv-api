import { Injectable } from '@nestjs/common';
import { GetObjectCommand, PutObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { env } from '../../common/env';
import { PresignedPut, Storage } from './storage';

/** S3-compatible storage (AWS ap-south-1 in prod, MinIO locally). Used when ADAPTER_MODE=live. */
@Injectable()
export class S3Storage implements Storage {
  private readonly s3 = new S3Client({
    region: env.s3.region,
    endpoint: env.s3.endpoint,
    forcePathStyle: true,
    credentials: { accessKeyId: env.s3.accessKey, secretAccessKey: env.s3.secretKey },
  });
  async presignPut(key: string, contentType: string, sizeBytes: number, ttlSec: number): Promise<PresignedPut> {
    const cmd = new PutObjectCommand({ Bucket: env.s3.bucket, Key: key, ContentType: contentType, ContentLength: sizeBytes });
    const uploadUrl = await getSignedUrl(this.s3, cmd, { expiresIn: ttlSec });
    return { uploadUrl, headers: { 'Content-Type': contentType }, expiresAt: new Date(Date.now() + ttlSec * 1000) };
  }
  presignGet(key: string, ttlSec = 3600): Promise<string> {
    return getSignedUrl(this.s3, new GetObjectCommand({ Bucket: env.s3.bucket, Key: key }), { expiresIn: ttlSec });
  }
}
