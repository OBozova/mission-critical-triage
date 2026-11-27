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
      const reason =
        (error as { name?: string } | null)?.name === 'TimeoutError'
          ? 'timed out'
          : 'is unreachable';
      throw new ClassificationError(`Classifier ${reason}`, { cause: error });
    }

    if (!response.ok) {
      throw new ClassificationError(`Classifier responded with HTTP ${response.status}`);
    }

    let raw: string;
    try {
      raw = await response.text();
    } catch (error) {
      throw new ClassificationError('Classifier response could not be read', { cause: error });
    }

    const urgency = URGENCY_BY_LABEL[extractLabel(raw)?.trim().toLowerCase() ?? ''];
    if (!urgency) {
      throw new ClassificationError('Classifier returned an unexpected urgency value');
    }
    return urgency;
  }
}

/**
 * The provider contract only promises "one of these values", so accept the common encodings:
 * `{"urgency":"Urgent"}`, `"Urgent"` (JSON string) and `Urgent` (plain text). Anything else is
 * rejected rather than guessed, because a wrong urgency is worse than a retry.
 */
function extractLabel(raw: string): string | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return raw.length <= 32 ? raw : undefined; // plain text; a long body is an error page, not a label
  }
  if (typeof parsed === 'string') return parsed;
  const object = responseSchema.safeParse(parsed);
  return object.success ? object.data.urgency : undefined;
}
