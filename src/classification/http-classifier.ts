import { Inject, Injectable } from '@nestjs/common';
import { z } from 'zod';
import { APP_CONFIG, AppConfig } from '../config/app-config';
import { Urgency } from '../incidents/domain/incident';
import { ClassificationError, ClassificationInput, Classifier } from './classifier';

const responseSchema = z.object({ urgency: z.string() });

const URGENCY_BY_LABEL: Record<string, Urgency> = {
  urgent: 'URGENT',
  normal: 'NORMAL',
  low: 'LOW',
};

/**
 * Adapter for the external classification API.
 * Contract: POST {CLASSIFIER_URL}/classify { text } -> 200 { urgency: "Urgent" | "Normal" | "Low" }
 *
 * Data minimisation: only the incident text is sent, never the reporter's identity.
 */
@Injectable()
export class HttpClassifier extends Classifier {
  constructor(@Inject(APP_CONFIG) private readonly config: AppConfig) {
    super();
  }

  async classify(input: ClassificationInput): Promise<Urgency> {
    let response: Response;
    try {
      response = await fetch(`${this.config.classifierUrl}/classify`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json' },
        body: JSON.stringify({ text: `${input.title}\n\n${input.description}` }),
        signal: AbortSignal.timeout(this.config.classifierTimeoutMs),
      });
    } catch (error) {
      // AbortSignal.timeout() rejects with a DOMException named "TimeoutError".
      const reason = (error as { name?: string } | null)?.name === 'TimeoutError' ? 'timed out' : 'is unreachable';
      throw new ClassificationError(`Classifier ${reason}`, { cause: error });
    }

    if (!response.ok) {
      throw new ClassificationError(`Classifier responded with HTTP ${response.status}`);
    }

    let body: unknown;
    try {
      body = await response.json();
    } catch (error) {
      throw new ClassificationError('Classifier returned a non-JSON body', { cause: error });
    }

    const parsed = responseSchema.safeParse(body);
    const urgency = parsed.success ? URGENCY_BY_LABEL[parsed.data.urgency.trim().toLowerCase()] : undefined;
    if (!urgency) {
      throw new ClassificationError('Classifier returned an unexpected urgency value');
    }
    return urgency;
  }
}
