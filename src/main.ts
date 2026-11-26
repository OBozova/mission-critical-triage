import { ConsoleLogger, Logger } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { NestExpressApplication } from '@nestjs/platform-express';
import { AppModule } from './app.module';
import { configureHttp } from './app.setup';
import { APP_CONFIG, AppConfig } from './config/app-config';

async function bootstrap(): Promise<void> {
  // One JSON object per line in production, so a log platform can index and alert on fields.
  const logger =
    process.env.NODE_ENV === 'production' ? new ConsoleLogger({ json: true }) : undefined;
  const app = configureHttp(
    await NestFactory.create<NestExpressApplication>(AppModule, logger ? { logger } : {}),
  );
  const config = app.get<AppConfig>(APP_CONFIG);

  // Finish in-flight requests and jobs on SIGTERM (container stop / rolling deploy).
  app.enableShutdownHooks();

  await app.listen(config.port);
  Logger.log(`Triage API listening on port ${config.port}`, 'Bootstrap');
}

void bootstrap();
