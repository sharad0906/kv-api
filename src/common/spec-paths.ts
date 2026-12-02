import { existsSync } from 'fs';
import { join, resolve } from 'path';

/** Locate spec/api/openapi.yaml (workspace layout, or OPENAPI_PATH override). */
export function openapiPath(): string | null {
  const cands = [
    process.env.OPENAPI_PATH,
    resolve(process.cwd(), '../spec/api/openapi.yaml'),
    resolve(process.cwd(), '../kv-kit/spec/api/openapi.yaml'),
    join(process.cwd(), 'spec/api/openapi.yaml'),
  ].filter(Boolean) as string[];
  return cands.find((p) => existsSync(p)) ?? null;
}
