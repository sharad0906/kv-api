import { Controller, Get, Header, NotFoundException } from '@nestjs/common';
import { readFileSync } from 'fs';
import { Public } from '../../common/auth';
import { openapiPath } from '../../common/spec-paths';

const PAGE = `<!doctype html><html><head><meta charset="utf-8"><title>Whistle-Up API</title>
<link rel="stylesheet" href="https://unpkg.com/swagger-ui-dist@5/swagger-ui.css"></head><body><div id="ui"></div>
<script src="https://unpkg.com/swagger-ui-dist@5/swagger-ui-bundle.js"></script>
<script>SwaggerUIBundle({url:'/v1/docs/openapi.yaml',dom_id:'#ui'})</script></body></html>`;

/** Serves the contract at /v1/docs (Swagger UI) and /v1/docs/openapi.yaml. */
@Controller('docs')
export class DocsController {
  @Public() @Get() @Header('Content-Type', 'text/html; charset=utf-8')
  page() { return PAGE; }

  @Public() @Get('openapi.yaml') @Header('Content-Type', 'application/yaml; charset=utf-8')
  yaml() {
    const p = openapiPath();
    if (!p) throw new NotFoundException('openapi.yaml not found');
    return readFileSync(p, 'utf8');
  }
}
