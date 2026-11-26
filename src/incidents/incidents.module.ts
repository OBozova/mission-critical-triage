import { BullModule } from '@nestjs/bullmq';
import { DynamicModule, Module, Provider } from '@nestjs/common';
import { ClassificationModule } from '../classification/classification.module';
import { ProcessRole } from '../config/app-config';
import { EscalationModule } from '../escalation/escalation.module';
import { IncidentRepository } from './domain/incident.repository';
import { IncidentsController } from './http/incidents.controller';
import { IncidentsService } from './incidents.service';
import { PrismaIncidentRepository } from './infrastructure/prisma-incident.repository';
import { ClassificationProcessor } from './jobs/classification.processor';
import { EscalationProcessor } from './jobs/escalation.processor';
import { BullMqIncidentJobs, IncidentJobs, QUEUES } from './jobs/incident-jobs';
import { IncidentReconciler } from './jobs/incident-reconciler';

/**
 * Composition per process role, so the HTTP API and the queue workers can be deployed and
 * scaled independently (e.g. a webhook backlog never competes with request handling for CPU).
 */
@Module({})
export class IncidentsModule {
  static forRole(role: ProcessRole): DynamicModule {
    const serveHttp = role !== 'worker';
    const runWorkers = role !== 'api';

    const shared: Provider[] = [
      IncidentsService,
      { provide: IncidentRepository, useClass: PrismaIncidentRepository },
      { provide: IncidentJobs, useClass: BullMqIncidentJobs },
    ];
    const workers: Provider[] = [ClassificationProcessor, EscalationProcessor, IncidentReconciler];

    return {
      module: IncidentsModule,
      imports: [
        ClassificationModule,
        ...(runWorkers ? [EscalationModule] : []),
        BullModule.registerQueue({ name: QUEUES.classification }, { name: QUEUES.escalation }),
      ],
      controllers: serveHttp ? [IncidentsController] : [],
      providers: [...shared, ...(runWorkers ? workers : [])],
    };
  }
}
