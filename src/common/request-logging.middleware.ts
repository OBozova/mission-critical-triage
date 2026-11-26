import { Logger } from '@nestjs/common';
import type { NextFunction, Request, Response } from 'express';
import { randomUUID } from 'node:crypto';

const logger = new Logger('HTTP');
const VALID_REQUEST_ID = /^[A-Za-z0-9._-]{1,128}$/;

/**
 * Correlation + access log. Reuses a well-formed incoming X-Request-Id (e.g. from a gateway) or
 * creates one, returns it on every response (also errors, 413s and 415s), and logs one line per
 * request. Never logs bodies or query strings: they may contain health data.
 */
export function requestLogging(req: Request, res: Response, next: NextFunction): void {
  const incoming = req.header('x-request-id');
  const requestId = incoming && VALID_REQUEST_ID.test(incoming) ? incoming : randomUUID();
  res.setHeader('X-Request-Id', requestId);

  const started = process.hrtime.bigint();
  res.on('finish', () => {
    const path = req.originalUrl.split('?')[0];
    // Health checks are polled every few seconds; only log them when they fail.
    if (path.startsWith('/health') && res.statusCode < 400) return;
    const durationMs = Number(process.hrtime.bigint() - started) / 1e6;
    const line = `${req.method} ${path} ${res.statusCode} ${durationMs.toFixed(1)}ms request_id=${requestId}`;
    if (res.statusCode >= 500) logger.error(line);
    else if (res.statusCode >= 400) logger.warn(line);
    else logger.log(line);
  });
  next();
}
