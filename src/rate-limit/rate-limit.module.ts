import { Module } from '@nestjs/common';
import { ThrottlerModule } from '@nestjs/throttler';
import { APP_CONFIG, AppConfig } from '../config/app-config';

/**
 * Per-client-IP rate limit (fixed window of one minute). Protects against abusive clients and
 * API-key guessing; the guard runs *before* authentication for that reason (see AppModule).
 *
 * The counters live in memory, which is correct for a single instance. With several instances
 * behind a load balancer, use a shared store (e.g. Redis) and set Express' `trust proxy` so
 * req.ip is the client, not the proxy. See README.
 */
@Module({
  imports: [
    ThrottlerModule.forRootAsync({
      inject: [APP_CONFIG],
      useFactory: (config: AppConfig) => ({
        throttlers: [{ ttl: 60_000, limit: Math.max(config.rateLimitPerMinute, 1) }],
        skipIf: () => config.rateLimitPerMinute === 0,
        errorMessage: 'Too many requests, please retry later',
      }),
    }),
  ],
  exports: [ThrottlerModule],
})
export class RateLimitModule {}
