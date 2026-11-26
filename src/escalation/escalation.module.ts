import { Module } from '@nestjs/common';
import { Notifier } from './notifier';
import { WebhookNotifier } from './webhook-notifier';

@Module({
  providers: [{ provide: Notifier, useClass: WebhookNotifier }],
  exports: [Notifier],
})
export class EscalationModule {}
