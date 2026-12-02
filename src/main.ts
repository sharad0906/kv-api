import 'reflect-metadata';
import { NestFactory } from '@nestjs/core';
import { AppModule } from './app.module';
import { env } from './common/env';
import { configureApp } from './setup';

async function bootstrap() {
  const app = await NestFactory.create(AppModule, { bodyParser: true, rawBody: true, logger: ['error', 'warn', 'log'] });
  configureApp(app);
  app.enableShutdownHooks();
  await app.listen(env.port);
  console.log(`kv-api listening on :${env.port} (adapters: ${env.adapterMode})`);
}
bootstrap();
