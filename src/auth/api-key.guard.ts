import {
  CanActivate,
  ExecutionContext,
  Inject,
  Injectable,
  Logger,
  UnauthorizedException,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { createHash, timingSafeEqual } from 'node:crypto';
import type { Request } from 'express';
import { APP_CONFIG, AppConfig } from '../config/app-config';
import { IS_PUBLIC } from './public.decorator';

/**
 * Minimal service-to-service authentication. In a real deployment this would be replaced by
 * OIDC (e.g. the hospital's identity provider) with role-based access; see README.
 */
@Injectable()
export class ApiKeyGuard implements CanActivate {
  private readonly logger = new Logger(ApiKeyGuard.name);
  private readonly expectedDigest?: Buffer;

  constructor(
    @Inject(APP_CONFIG) config: AppConfig,
    private readonly reflector: Reflector,
  ) {
    if (config.apiKey) {
      this.expectedDigest = digest(config.apiKey);
    } else {
      this.logger.warn('API_KEY is not set: authentication is DISABLED (development only).');
    }
  }

  canActivate(context: ExecutionContext): boolean {
    if (!this.expectedDigest) return true;

    const isPublic = this.reflector.getAllAndOverride<boolean>(IS_PUBLIC, [
      context.getHandler(),
      context.getClass(),
    ]);
    if (isPublic) return true;

    const provided = context.switchToHttp().getRequest<Request>().header('x-api-key');
    // Hashing both sides gives equal-length buffers, so the comparison is constant-time.
    if (!provided || !timingSafeEqual(digest(provided), this.expectedDigest)) {
      throw new UnauthorizedException('Missing or invalid API key');
    }
    return true;
  }
}

function digest(value: string): Buffer {
  return createHash('sha256').update(value).digest();
}
