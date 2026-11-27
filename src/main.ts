import { ConsoleLogger, Logger } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { NestExpressApplication } from '@nestjs/platform-express';
import { AppModule } from './app.module';
import { configureHttp } from './app.setup';
import { loadConfig } from './config/app-config';

async function bootstrap(): Promise<void> {
  // Validate the environment before anything connects anywhere (fail fast with a clear message).
  const config = loadConfig(process.env);
  // One JSON object per line in production, so a log platform can index and alert on fields.
  const logger = config.nodeEnv === 'production' ? new ConsoleLogger({ json: true }) : undefined;
  const options = logger ? { logger } : {};
  const module = AppModule.forRole(config.processRole);

  if (config.processRole === 'worker') {
    // No HTTP server: queue workers + reconciler only. Scale with e.g. `--scale worker=3`.
    const context = await NestFactory.createApplicationContext(module, options);
    context.enableShutdownHooks(); // finish the current job on SIGTERM
    Logger.log('Triage worker started (classification + escalation queues)', 'Bootstrap');
    return;
  }

  const app = configureHttp(await NestFactory.create<NestExpressApplication>(module, options));
  // Finish in-flight requests (and jobs, in role "all") on SIGTERM.
  app.enableShutdownHooks();
  await app.listen(config.port);
  Logger.log(
    `Triage API (role: ${config.processRole}) listening on port ${config.port}`,
    'Bootstrap',
  );
}

void bootstrap();
