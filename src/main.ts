import { Logger } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { NestExpressApplication } from '@nestjs/platform-express';
import { AppModule } from './app.module';
import { APP_CONFIG, AppConfig } from './config/app-config';

async function bootstrap(): Promise<void> {
  const app = await NestFactory.create<NestExpressApplication>(AppModule);
  const config = app.get<AppConfig>(APP_CONFIG);

  app.disable('x-powered-by');
  // Incidents are short text; a small limit protects against oversized/abusive payloads (413).
  app.useBodyParser('json', { limit: '32kb' });
  // Finish in-flight requests and jobs on SIGTERM (container stop / rolling deploy).
  app.enableShutdownHooks();

  await app.listen(config.port);
  Logger.log(`Triage API listening on port ${config.port}`, 'Bootstrap');
}

void bootstrap();
