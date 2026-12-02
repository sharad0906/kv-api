import Ajv2020 from 'ajv/dist/2020';
import addFormats from 'ajv-formats';
import { readFileSync } from 'fs';
import { parse as parseYaml } from 'yaml';
import { openapiPath } from '../../src/common/spec-paths';

/**
 * Contract-test harness: validates a response body against the response schema declared in openapi.yaml.
 *   expectContract(res, '/me', 'get')   // status taken from res.status
 * OpenAPI 3.1 schemas are JSON Schema 2020-12, so Ajv validates them directly via JSON-pointer $refs.
 */
const file = openapiPath();
if (!file) throw new Error('openapi.yaml not found; set OPENAPI_PATH');
const doc: any = parseYaml(readFileSync(file, 'utf8'));
const ajv = new Ajv2020({ strict: false, allErrors: true, validateFormats: true });
addFormats(ajv);
ajv.addSchema(doc, 'oas');
const cache = new Map<string, any>();

const esc = (s: string) => s.replace(/~/g, '~0').replace(/\//g, '~1');

export function expectContract(res: { status: number; body: any; headers: any; text?: string }, path: string, method: string) {
  const op = doc.paths?.[path]?.[method.toLowerCase()];
  if (!op) throw new Error(`Contract: ${method} ${path} not in openapi.yaml`);
  const key = String(res.status);
  let resp = op.responses?.[key] ?? op.responses?.default;
  if (!resp) throw new Error(`Contract: ${method} ${path} does not declare status ${key} (declared: ${Object.keys(op.responses).join(',')})`);
  if (resp.$ref) resp = resp.$ref.split('/').slice(1).reduce((o: any, k: string) => o[k], doc);
  const mime = res.headers['content-type']?.split(';')[0];
  const content = resp.content;
  if (!content) return; // no body declared (204, 201 "Recorded", ...)
  const media = content[mime];
  if (!media) throw new Error(`Contract: ${method} ${path} ${key} unexpected content-type ${mime}`);
  if (!media.schema) return;
  const ref = op.responses?.[key]?.$ref
    ? `oas#${op.responses[key].$ref.slice(1)}/content/${esc(mime)}/schema`
    : `oas#/paths/${esc(path)}/${method.toLowerCase()}/responses/${key}/content/${esc(mime)}/schema`;
  let validate = cache.get(ref);
  if (!validate) { validate = ajv.compile({ $ref: ref }); cache.set(ref, validate); }
  if (!validate(res.body)) {
    throw new Error(`Contract violation ${method} ${path} ${key}:\n${JSON.stringify(validate.errors?.slice(0, 5), null, 2)}\nbody: ${JSON.stringify(res.body).slice(0, 500)}`);
  }
}

/** Any error response must be RFC 9457 problem+json with a declared ErrorCode. */
export function expectProblem(res: { status: number; body: any; headers: any }, status: number, code?: string) {
  if (res.status !== status) throw new Error(`Expected ${status}, got ${res.status}: ${JSON.stringify(res.body)}`);
  if (!String(res.headers['content-type']).startsWith('application/problem+json')) throw new Error(`Not problem+json: ${res.headers['content-type']}`);
  let validate = cache.get('problem');
  if (!validate) { validate = ajv.compile({ $ref: 'oas#/components/schemas/Problem' }); cache.set('problem', validate); }
  if (!validate(res.body)) throw new Error(`Problem schema violation: ${JSON.stringify(validate.errors)}`);
  if (code && res.body.code !== code) throw new Error(`Expected code ${code}, got ${res.body.code}`);
}
