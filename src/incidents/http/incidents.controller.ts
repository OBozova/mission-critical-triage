import {
  Body,
  Controller,
  Get,
  Headers,
  HttpCode,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Query,
  Res,
} from '@nestjs/common';
import type { Response } from 'express';
import { ZodValidationPipe } from '../../common/zod-validation.pipe';
import { IncidentsService } from '../incidents.service';
import { toIncidentDetail, toIncidentSummary } from './incident.presenter';
import {
  CreateIncidentBody,
  createIncidentSchema,
  idempotencyKeySchema,
  ListIncidentsQuery,
  listIncidentsQuerySchema,
  setUrgencySchema,
  SetUrgencyBody,
} from './incident.schemas';

@Controller('incidents')
export class IncidentsController {
  constructor(private readonly incidents: IncidentsService) {}

  /**
   * 201 Created  - new incident (classified, or PENDING_CLASSIFICATION if the classifier is down)
   * 200 OK       - replay of an earlier request with the same Idempotency-Key
   * 400          - validation errors, with per-field details
   */
  @Post()
  async submit(
    @Body(new ZodValidationPipe(createIncidentSchema)) body: CreateIncidentBody,
    @Headers('idempotency-key') rawIdempotencyKey: string | undefined,
    @Res({ passthrough: true }) res: Response,
  ) {
    // @Headers() does not support pipes, so the header is validated explicitly.
    const idempotencyKey = new ZodValidationPipe(idempotencyKeySchema).transform(rawIdempotencyKey);
    const { incident, created } = await this.incidents.submit(body, idempotencyKey);
    res.status(created ? 201 : 200);
    if (created) res.location(`/incidents/${incident.id}`);
    return toIncidentDetail(incident);
  }

  @Get()
  async list(@Query(new ZodValidationPipe(listIncidentsQuerySchema)) query: ListIncidentsQuery) {
    const { page, pageSize, ...filter } = query;
    const { items, total } = await this.incidents.list(filter, { page, pageSize });
    return {
      data: items.map(toIncidentSummary),
      meta: { page, pageSize, total, totalPages: Math.ceil(total / pageSize) },
    };
  }

  /** Dashboard view: counts per state plus what needs attention. Declared before `:id`. */
  @Get('summary')
  summary() {
    return this.incidents.summary();
  }

  /** 202: re-queued; 409: escalation is not FAILED; 404: unknown incident. */
  @Post(':id/escalation/retry')
  @HttpCode(202)
  async retryEscalation(@Param('id', new ParseUUIDPipe()) id: string) {
    return toIncidentDetail(await this.incidents.retryEscalation(id));
  }

  /**
   * Operator override of urgency (manual classification).
   * 200: urgency set and escalation enqueued when URGENT.
   * 409: incident is already classified; its urgency cannot be overridden.
   * 404: unknown incident; 400: invalid urgency value.
   */
  @Patch(':id/urgency')
  async setUrgency(
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body(new ZodValidationPipe(setUrgencySchema)) body: SetUrgencyBody,
  ) {
    return toIncidentDetail(await this.incidents.setUrgency(id, body.urgency));
  }

  @Get(':id')
  async get(@Param('id', new ParseUUIDPipe()) id: string) {
    return toIncidentDetail(await this.incidents.get(id));
  }
}
