import { BadRequestException, PipeTransform } from '@nestjs/common';
import { ZodTypeAny, z } from 'zod';

export interface ValidationErrorDetail {
  field: string;
  message: string;
  code: string;
}

/**
 * Validates and transforms input with a Zod schema. On failure it returns a 400 with one entry
 * per invalid field, so clients can show precise feedback instead of a generic error.
 */
export class ZodValidationPipe<T extends ZodTypeAny> implements PipeTransform<
  unknown,
  z.output<T>
> {
  constructor(private readonly schema: T) {}

  transform(value: unknown): z.output<T> {
    const result = this.schema.safeParse(value);
    if (result.success) return result.data;

    const details: ValidationErrorDetail[] = result.error.issues.map((issue) => ({
      field: issue.path.join('.') || '(root)',
      message: issue.message,
      code: issue.code,
    }));
    throw new BadRequestException({
      statusCode: 400,
      error: 'Bad Request',
      message: 'Validation failed',
      details,
    });
  }
}
