import { Logger } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { NestExpressApplication } from '@nestjs/platform-express';
import { AppModule } from './app.module';
import { configureHttp } from './app.setup';
import { APP_CONFIG, AppConfig } from './config/app-config';

async function bootstrap(): Promise<void> {
  const app = configureHttp(await NestFactory.create<NestExpressApplication>(AppModule));
  const config = app.get<AppConfig>(APP_CONFIG);

  // Finish in-flight requests and jobs on SIGTERM (container stop / rolling deploy).
  app.enableShutdownHooks();

  await app.listen(config.port);
  Logger.log(`Triage API listening on port ${config.port}`, 'Bootstrap');
}

void bootstrap();
