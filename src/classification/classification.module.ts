import { Module } from '@nestjs/common';
import { Classifier } from './classifier';
import { HttpClassifier } from './http-classifier';

@Module({
  providers: [{ provide: Classifier, useClass: HttpClassifier }],
  exports: [Classifier],
})
export class ClassificationModule {}
