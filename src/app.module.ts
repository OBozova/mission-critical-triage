import { BullModule } from '@nestjs/bullmq';
import { DynamicModule, Module } from '@nestjs/common';
import { APP_GUARD } from '@nestjs/core';
import { ThrottlerGuard } from '@nestjs/throttler';
import { ApiKeyGuard } from './auth/api-key.guard';
import { APP_CONFIG, AppConfig, ProcessRole } from './config/app-config';
import { ConfigModule } from './config/config.module';
import { HealthController } from './health/health.controller';
import { IncidentsModule } from './incidents/incidents.module';
import { PersistenceModule } from './persistence/persistence.module';
import { RateLimitModule } from './rate-limit/rate-limit.module';

@Module({})
export class AppModule {
  /** See PROCESS_ROLES: `api` serves HTTP, `worker` processes jobs, `all` does both. */
  static forRole(role: ProcessRole): DynamicModule {
    const serveHttp = role !== 'worker';
    return {
      module: AppModule,
      imports: [
        ConfigModule,
        PersistenceModule,
        BullModule.forRootAsync({
          inject: [APP_CONFIG],
          useFactory: (config: AppConfig) => ({
            connection: { host: config.redis.host, port: config.redis.port },
          }),
        }),
        ...(serveHttp ? [RateLimitModule] : []),
        IncidentsModule.forRole(role),
      ],
      controllers: serveHttp ? [HealthController] : [],
      // Order matters: rate limiting runs before authentication, so API-key guessing is throttled.
      providers: serveHttp
        ? [
            { provide: APP_GUARD, useClass: ThrottlerGuard },
            { provide: APP_GUARD, useClass: ApiKeyGuard },
          ]
        : [],
    };
  }
}
