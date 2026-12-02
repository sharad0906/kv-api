import { Test } from '@nestjs/testing';
import { INestApplication } from '@nestjs/common';
import request from 'supertest';
import { AppModule } from '../../src/app.module';
import { Clock } from '../../src/common/clock';
import { PrismaService } from '../../src/common/prisma.service';
import { RedisService } from '../../src/common/redis.service';
import { configureApp } from '../../src/setup';

export interface TestCtx { app: INestApplication; prisma: PrismaService; redis: RedisService; clock: Clock; http: () => ReturnType<typeof request> }

export async function createTestApp(): Promise<TestCtx> {
  const mod = await Test.createTestingModule({ imports: [AppModule] }).compile();
  const app = mod.createNestApplication();
  configureApp(app);
  await app.init();
  const redis = app.get(RedisService);
  return { app, prisma: app.get(PrismaService), redis, clock: app.get(Clock), http: () => request(app.getHttpServer()) };
}

let counter = 0;
/** Unique valid Indian mobile per call (test isolation without truncating the DB). */
export function testPhone(): string {
  counter += 1;
  return `7${String(Date.now()).slice(-6)}${String(counter).padStart(3, '0')}`.slice(0, 10);
}

export async function login(ctx: TestCtx, phone = testPhone()) {
  await ctx.http().post('/v1/auth/otp').send({ phone }).expect(202);
  const res = await ctx.http().post('/v1/auth/verify').send({ phone, otp: '123456', deviceId: 'dev-test' }).expect(200);
  return { phone, ...res.body, auth: { Authorization: `Bearer ${res.body.accessToken}` } } as {
    phone: string; accessToken: string; refreshToken: string; isNewUser: boolean; auth: { Authorization: string };
  };
}
