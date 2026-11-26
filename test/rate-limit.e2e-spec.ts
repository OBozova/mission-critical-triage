import { Controller, Get, INestApplication } from '@nestjs/common';
import { APP_GUARD } from '@nestjs/core';
import { NestExpressApplication } from '@nestjs/platform-express';
import { Test } from '@nestjs/testing';
import { SkipThrottle, ThrottlerGuard } from '@nestjs/throttler';
import request from 'supertest';
import { configureHttp } from '../src/app.setup';
import { APP_CONFIG, AppConfig } from '../src/config/app-config';
import { ConfigModule } from '../src/config/config.module';
import { RateLimitModule } from '../src/rate-limit/rate-limit.module';

@Controller()
class ProbeController {
  @Get('limited')
  limited() {
    return { ok: true };
  }

  @SkipThrottle()
  @Get('unlimited')
  unlimited() {
    return { ok: true };
  }
}

/** Exercises the real RateLimitModule wiring (config -> throttler -> error shape). */
describe('Rate limiting', () => {
  async function createApp(rateLimitPerMinute: number): Promise<INestApplication> {
    const moduleRef = await Test.createTestingModule({
      imports: [ConfigModule, RateLimitModule],
      controllers: [ProbeController],
      providers: [{ provide: APP_GUARD, useClass: ThrottlerGuard }],
    })
      .overrideProvider(APP_CONFIG)
      .useValue({ rateLimitPerMinute } as AppConfig)
      .compile();
    const app = configureHttp(
      moduleRef.createNestApplication<NestExpressApplication>({ logger: false }),
    );
    await app.init();
    return app;
  }

  let app: INestApplication | undefined;
  afterEach(() => app?.close());

  it('returns 429 in the standard error shape with Retry-After once the limit is reached', async () => {
    app = await createApp(3);
    const server = app.getHttpServer();

    for (let i = 0; i < 3; i++) await request(server).get('/limited').expect(200);
    const res = await request(server).get('/limited').expect(429);

    expect(res.body).toEqual({
      statusCode: 429,
      error: 'Too Many Requests',
      message: 'Too many requests, please retry later',
    });
    expect(Number(res.headers['retry-after'])).toBeGreaterThan(0);
  });

  it('never limits routes marked @SkipThrottle (health checks)', async () => {
    app = await createApp(1);

    for (let i = 0; i < 5; i++) await request(app.getHttpServer()).get('/unlimited').expect(200);
  });

  it('is disabled with RATE_LIMIT_PER_MINUTE=0', async () => {
    app = await createApp(0);

    for (let i = 0; i < 5; i++) await request(app.getHttpServer()).get('/limited').expect(200);
  });
});
