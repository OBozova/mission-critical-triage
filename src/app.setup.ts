import { NestExpressApplication } from '@nestjs/platform-express';
import { OpenAPIObject, SwaggerModule } from '@nestjs/swagger';
import type { NextFunction, Request, Response } from 'express';
import { HttpErrorFilter, toBodyParserErrorBody } from './common/http-error.filter';
import { requestLogging } from './common/request-logging.middleware';
import { buildOpenApiDocument } from './openapi/openapi';

/** Incidents are short text; a small limit protects against oversized or abusive payloads (413). */
export const JSON_BODY_LIMIT = '32kb';

/**
 * HTTP-level configuration shared by main.ts and the tests, so the tests exercise exactly the
 * pipeline that runs in production (body limit, content-type rules, error format).
 */
export function configureHttp(app: NestExpressApplication): NestExpressApplication {
  app.disable('x-powered-by');
  // First, so even requests rejected by the body parser get a request id and a log line.
  app.use(requestLogging);
  app.useBodyParser('json', { limit: JSON_BODY_LIMIT });
  // Must come right after the parser: Nest would otherwise turn a JSON SyntaxError into a 400 that
  // echoes the parser's message to the client.
  app.use(handleBodyParserErrors);
  app.use(requireJsonBody);
  app.useGlobalFilters(new HttpErrorFilter());
  // Interactive docs at /docs, raw contract at /docs-json (generated from the Zod schemas).
  SwaggerModule.setup('docs', app, buildOpenApiDocument() as unknown as OpenAPIObject, {
    jsonDocumentUrl: 'docs-json',
  });
  return app;
}

function handleBodyParserErrors(
  error: unknown,
  _req: Request,
  res: Response,
  next: NextFunction,
): void {
  const body = toBodyParserErrorBody(error);
  if (!body) return next(error);
  res.status(body.statusCode).json(body);
}

/** 415 instead of a confusing validation error when a client sends form data, XML or plain text. */
function requireJsonBody(req: Request, res: Response, next: NextFunction): void {
  const hasBody =
    Number(req.headers['content-length'] ?? 0) > 0 ||
    req.headers['transfer-encoding'] !== undefined;
  if (['POST', 'PUT', 'PATCH'].includes(req.method) && hasBody && !req.is('application/json')) {
    res.status(415).json({
      statusCode: 415,
      error: 'Unsupported Media Type',
      message: 'Content-Type must be application/json',
    });
    return;
  }
  next();
}
