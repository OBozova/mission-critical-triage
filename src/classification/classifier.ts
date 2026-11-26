import { Urgency } from '../incidents/domain/incident';

export interface ClassificationInput {
  title: string;
  description: string;
}

/** Any failure to obtain a valid urgency: network error, timeout, HTTP error or unexpected payload. */
export class ClassificationError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'ClassificationError';
  }
}

/** Port for the external urgency classifier. Abstract class so it doubles as the DI token. */
export abstract class Classifier {
  /** @throws ClassificationError */
  abstract classify(input: ClassificationInput): Promise<Urgency>;
}
