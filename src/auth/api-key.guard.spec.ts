import { ExecutionContext, UnauthorizedException } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { AppConfig } from '../config/app-config';
import { ApiKeyGuard } from './api-key.guard';

function context(headers: Record<string, string>): ExecutionContext {
  return {
    getHandler: () => undefined,
    getClass: () => undefined,
    switchToHttp: () => ({
      getRequest: () => ({ header: (name: string) => headers[name.toLowerCase()] }),
    }),
  } as unknown as ExecutionContext;
}

describe('ApiKeyGuard', () => {
  const key = 'a-sufficiently-long-test-key';
  const reflector = { getAllAndOverride: jest.fn().mockReturnValue(false) } as unknown as Reflector;

  it('allows requests with the correct key', () => {
    const guard = new ApiKeyGuard({ apiKey: key } as AppConfig, reflector);
    expect(guard.canActivate(context({ 'x-api-key': key }))).toBe(true);
  });

  it.each([[{}], [{ 'x-api-key': 'wrong' }], [{ 'x-api-key': `${key}x` }]])(
    'rejects %j with 401',
    (headers) => {
      const guard = new ApiKeyGuard({ apiKey: key } as AppConfig, reflector);
      expect(() => guard.canActivate(context(headers))).toThrow(UnauthorizedException);
    },
  );

  it('allows @Public() routes without a key', () => {
    const publicReflector = {
      getAllAndOverride: jest.fn().mockReturnValue(true),
    } as unknown as Reflector;
    const guard = new ApiKeyGuard({ apiKey: key } as AppConfig, publicReflector);
    expect(guard.canActivate(context({}))).toBe(true);
  });

  it('is disabled when no API key is configured (development)', () => {
    const guard = new ApiKeyGuard({} as AppConfig, reflector);
    expect(guard.canActivate(context({}))).toBe(true);
  });
});
