import {
  ArgumentsHost,
  Catch,
  ExceptionFilter,
  HttpException,
  HttpStatus,
  Logger,
} from '@nestjs/common';
import type { Response } from 'express';
import { STATUS_CODES } from 'node:http';

/** The one error shape every endpoint returns. */
export interface ErrorBody {
  statusCode: number;
  error: string;
  message: string;
  details?: unknown[];
}

/** Errors raised by Express' body parser before Nest's routing (malformed JSON, too large, ...). */
interface BodyParserError {
  type: string;
  status: number;
}

const BODY_PARSER_MESSAGES: Record<string, string> = {
  'entity.parse.failed': 'Request body is not valid JSON',
  'entity.too.large': 'Request body is too large',
  'encoding.unsupported': 'Unsupported content encoding',
  'charset.unsupported': 'Unsupported charset',
};

/**
 * Normalises every error to `ErrorBody`, so clients can rely on one format, and makes sure
 * unexpected errors never leak internals (stack traces, SQL, parser messages) to the caller.
 */
@Catch()
export class HttpErrorFilter implements ExceptionFilter {
  private readonly logger = new Logger(HttpErrorFilter.name);

  catch(exception: unknown, host: ArgumentsHost): void {
    const response = host.switchToHttp().getResponse<Response>();
    const body = this.toErrorBody(exception);
    if (body.statusCode >= 500) {
      this.logger.error(
        'Unhandled error',
        exception instanceof Error ? exception.stack : String(exception),
      );
    }
    response.status(body.statusCode).json(body);
  }

  private toErrorBody(exception: unknown): ErrorBody {
    if (exception instanceof HttpException) {
      const statusCode = exception.getStatus();
      const payload = exception.getResponse();
      const raw =
        typeof payload === 'string' ? payload : (payload as { message?: unknown }).message;
      const details =
        typeof payload === 'object' ? (payload as { details?: unknown[] }).details : undefined;
      return {
        statusCode,
        error: STATUS_CODES[statusCode] ?? 'Error',
        message: Array.isArray(raw) ? raw.join('; ') : String(raw ?? exception.message),
        ...(details ? { details } : {}),
      };
    }

    const bodyError = toBodyParserErrorBody(exception);
    if (bodyError) return bodyError;

    return {
      statusCode: HttpStatus.INTERNAL_SERVER_ERROR,
      error: STATUS_CODES[500]!,
      message: 'An unexpected error occurred',
    };
  }
}

/** Maps an Express body-parser error to the standard shape, without echoing parser internals. */
export function toBodyParserErrorBody(error: unknown): ErrorBody | undefined {
  if (!isBodyParserError(error)) return undefined;
  return {
    statusCode: error.status,
    error: STATUS_CODES[error.status] ?? 'Error',
    message: BODY_PARSER_MESSAGES[error.type] ?? 'Invalid request body',
  };
}

function isBodyParserError(error: unknown): error is BodyParserError {
  return (
    typeof error === 'object' &&
    error !== null &&
    typeof (error as BodyParserError).type === 'string' &&
    typeof (error as BodyParserError).status === 'number' &&
    (error as BodyParserError).status >= 400 &&
    (error as BodyParserError).status < 500
  );
}
