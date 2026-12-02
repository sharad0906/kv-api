# kv-api: KhelVeer Phase 1 backend

NestJS + TypeScript (strict), PostgreSQL 16 (Prisma), Redis (BullMQ, rate limits, OTP), S3-compatible storage.
External services are mock adapters when `ADAPTER_MODE=mock` (default): OTP is always `123456`.

## Run locally
1. Start infra from the workspace root: `docker compose up -d` (postgres :5544, redis :6390).
2. `cp .env.example .env` and fill `DATABASE_URL`, `REDIS_URL` from the root `.env` values.
3. `npm ci && npx prisma migrate deploy && npx prisma generate`
4. `npm run seed:ref` (sports, skills, badges, config, cities), then `npm run seed:admin` (PLATFORM_ADMIN demo login 9000000009, OTP 123456). `npm run seed:demo` loads the PRD section 16 demo data (60 coaches, 80 batches, 300 players, 90 days of history; run once per database, re-runs are skipped; reset the DB to reseed). Demo logins (OTP 123456): student 9000000001 (Sneha Menon), parent 9000000002 (Ananya and Kabir), coach 9000000003 (Ravi Kumar, volleyball), admin 9000000009. Run `npx prisma migrate deploy` first.
5. `npm run start:dev` (API on :3200, docs at `/v1/docs`) and `npm run worker` (BullMQ worker, after `npm run build`).

## Tests
`npm test` runs unit + integration tests. Integration tests use their own database `khelveer_test` (created and migrated
automatically) and the Redis prefix `kvtest:`; no setup needed beyond the running infra.
Contract tests validate responses against `spec/api/openapi.yaml` (`test/support/contract.ts`; override the file with `OPENAPI_PATH`).

## Layout
`src/common` (clock, money, problem+json, auth guards, idempotency, pagination), `src/adapters` (interfaces + mocks),
`src/modules/*` (one per OpenAPI tag), `src/domain` (pure business rules), `src/jobs`, `prisma/` (schema generated from
`spec/db/schema.sql`: migration `0001_init` is that DDL verbatim, `schema.prisma` comes from `prisma db pull`; 0002 adds `coach_time_off`. After pulling, re-add `@ignore` to the `payout_items` relation fields on payments/payouts/refunds), `seed/`
(loaders plus vendored copies of `spec/seed/*.json` in `seed/data`; re-copy when the spec changes).
