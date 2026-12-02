export const env = {
  get nodeEnv() { return process.env.NODE_ENV ?? 'development'; },
  get isProd() { return (process.env.NODE_ENV ?? 'development') === 'production'; },
  /** absolute base of this API as clients reach it; used for signed file links (format: uri in the contract) */
  get publicBaseUrl() { return (process.env.PUBLIC_BASE_URL ?? `http://localhost:${Number(process.env.PORT ?? 3200)}`).replace(/\/$/, ''); },
  get port() { return Number(process.env.PORT ?? 3200); },
  get databaseUrl() { return process.env.DATABASE_URL ?? ''; },
  get redisUrl() { return process.env.REDIS_URL ?? 'redis://localhost:6379'; },
  get redisPrefix() { return process.env.REDIS_PREFIX ?? 'kv:'; },
  get jwtSecret() { return process.env.JWT_SECRET ?? 'dev-only-insecure-secret-change-me-0123456789'; },
  get adapterMode(): 'mock' | 'live' { return process.env.ADAPTER_MODE === 'live' ? 'live' : 'mock'; },
  get s3() {
    return {
      endpoint: process.env.S3_ENDPOINT ?? 'http://localhost:9100',
      bucket: process.env.S3_BUCKET ?? 'khelveer-dev',
      region: process.env.S3_REGION ?? 'ap-south-1',
      accessKey: process.env.S3_ACCESS_KEY ?? '',
      secretKey: process.env.S3_SECRET_KEY ?? '',
    };
  },
};
