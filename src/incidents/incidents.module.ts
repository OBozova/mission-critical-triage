import { BullModule } from '@nestjs/bullmq';
import { Module } from '@nestjs/common';
import { ClassificationModule } from '../classification/classification.module';
import { EscalationModule } from '../escalation/escalation.module';
import { IncidentRepository } from './domain/incident.repository';
import { IncidentsController } from './http/incidents.controller';
import { IncidentsService } from './incidents.service';
import { PrismaIncidentRepository } from './infrastructure/prisma-incident.repository';
import { ClassificationProcessor } from './jobs/classification.processor';
import { EscalationProcessor } from './jobs/escalation.processor';
import { BullMqIncidentJobs, IncidentJobs, QUEUES } from './jobs/incident-jobs';
import { IncidentReconciler } from './jobs/incident-reconciler';

@Module({
  imports: [
    ClassificationModule,
    EscalationModule,
    BullModule.registerQueue({ name: QUEUES.classification }, { name: QUEUES.escalation }),
  ],
  controllers: [IncidentsController],
  providers: [
    IncidentsService,
    { provide: IncidentRepository, useClass: PrismaIncidentRepository },
    { provide: IncidentJobs, useClass: BullMqIncidentJobs },
    ClassificationProcessor,
    EscalationProcessor,
    IncidentReconciler,
  ],
})
export class IncidentsModule {}
