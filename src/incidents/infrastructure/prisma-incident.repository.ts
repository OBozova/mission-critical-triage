import { Injectable } from '@nestjs/common';
import { Incident as IncidentRow, Prisma } from '@prisma/client';
import { PrismaService } from '../../persistence/prisma.service';
import { EscalationStatus, Incident, NewIncident, Urgency } from '../domain/incident';
import {
  DuplicateIdempotencyKeyError,
  emptyCounts,
  IncidentCounts,
  IncidentFilter,
  IncidentRepository,
  Pagination,
  StuckIncidents,
} from '../domain/incident.repository';

@Injectable()
export class PrismaIncidentRepository extends IncidentRepository {
  constructor(private readonly prisma: PrismaService) {
    super();
  }

  async create(data: NewIncident): Promise<Incident> {
    try {
      const row = await this.prisma.incident.create({
        data: {
          reporterId: data.reporter.id,
          reporterName: data.reporter.name,
          reporterRole: data.reporter.role,
          department: data.department,
          location: data.location ?? null,
          title: data.title,
          description: data.description,
          occurredAt: data.occurredAt ?? null,
          idempotencyKey: data.idempotencyKey ?? null,
        },
      });
      return toDomain(row);
    } catch (error) {
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
        throw new DuplicateIdempotencyKeyError();
      }
      throw error;
    }
  }

  async findById(id: string): Promise<Incident | null> {
    const row = await this.prisma.incident.findUnique({ where: { id } });
    return row ? toDomain(row) : null;
  }

  async findByIdempotencyKey(key: string): Promise<Incident | null> {
    const row = await this.prisma.incident.findUnique({ where: { idempotencyKey: key } });
    return row ? toDomain(row) : null;
  }

  async list(filter: IncidentFilter, { page, pageSize }: Pagination) {
    const where: Prisma.IncidentWhereInput = {
      status: filter.status,
      urgency: filter.urgency,
      department: filter.department,
    };
    const [rows, total] = await this.prisma.$transaction([
      this.prisma.incident.findMany({
        where,
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        skip: (page - 1) * pageSize,
        take: pageSize,
      }),
      this.prisma.incident.count({ where }),
    ]);
    return { items: rows.map(toDomain), total };
  }

  async markClassified(id: string, urgency: Urgency) {
    const { count } = await this.prisma.incident.updateMany({
      where: { id, status: 'PENDING_CLASSIFICATION' },
      data: {
        status: 'CLASSIFIED',
        urgency,
        escalationStatus: urgency === 'URGENT' ? 'PENDING' : 'NOT_REQUIRED',
        classifiedAt: new Date(),
      },
    });
    const row = await this.prisma.incident.findUniqueOrThrow({ where: { id } });
    return { incident: toDomain(row), transitioned: count === 1 };
  }

  async markClassificationFailed(id: string): Promise<boolean> {
    const { count } = await this.prisma.incident.updateMany({
      where: { id, status: 'PENDING_CLASSIFICATION' },
      data: { status: 'CLASSIFICATION_FAILED', escalationStatus: 'PENDING' },
    });
    return count === 1;
  }

  async markEscalation(
    id: string,
    status: Extract<EscalationStatus, 'SENT' | 'FAILED'>,
  ): Promise<void> {
    await this.prisma.incident.updateMany({
      where: { id, escalationStatus: 'PENDING' },
      data: { escalationStatus: status, escalatedAt: status === 'SENT' ? new Date() : undefined },
    });
  }

  async requeueFailedEscalation(id: string): Promise<boolean> {
    const { count } = await this.prisma.incident.updateMany({
      where: { id, escalationStatus: 'FAILED' },
      data: { escalationStatus: 'PENDING' },
    });
    return count === 1;
  }

  async setUrgency(
    id: string,
    urgency: Urgency,
  ): Promise<{ incident: Incident; transitioned: boolean }> {
    const { count } = await this.prisma.incident.updateMany({
      where: {
        id,
        status: { in: ['PENDING_CLASSIFICATION', 'CLASSIFICATION_FAILED'] },
      },
      data: {
        status: 'CLASSIFIED',
        urgency,
        escalationStatus: urgency === 'URGENT' ? 'PENDING' : 'NOT_REQUIRED',
        classifiedAt: new Date(),
      },
    });
    const row = await this.prisma.incident.findUniqueOrThrow({ where: { id } });
    return { incident: toDomain(row), transitioned: count === 1 };
  }

  async findStuck(olderThan: Date, limit: number): Promise<StuckIncidents> {
    const select = { id: true } as const;
    const [pendingClassification, pendingEscalation] = await Promise.all([
      this.prisma.incident.findMany({
        where: { status: 'PENDING_CLASSIFICATION', updatedAt: { lt: olderThan } },
        select,
        take: limit,
        orderBy: { updatedAt: 'asc' },
      }),
      this.prisma.incident.findMany({
        where: { escalationStatus: 'PENDING', updatedAt: { lt: olderThan } },
        select,
        take: limit,
        orderBy: { updatedAt: 'asc' },
      }),
    ]);
    return {
      pendingClassification: pendingClassification.map((r) => r.id),
      pendingEscalation: pendingEscalation.map((r) => r.id),
    };
  }

  async counts(overdueBefore: Date): Promise<IncidentCounts> {
    const [byStatus, byUrgency, byEscalation, overdueEscalations, oldestPending] =
      await this.prisma.$transaction([
        this.prisma.incident.groupBy({
          by: ['status'],
          _count: { _all: true },
          orderBy: { status: 'asc' },
        }),
        this.prisma.incident.groupBy({
          by: ['urgency'],
          _count: { _all: true },
          orderBy: { urgency: 'asc' },
        }),
        this.prisma.incident.groupBy({
          by: ['escalationStatus'],
          _count: { _all: true },
          orderBy: { escalationStatus: 'asc' },
        }),
        this.prisma.incident.count({
          where: { escalationStatus: 'PENDING', updatedAt: { lt: overdueBefore } },
        }),
        this.prisma.incident.findFirst({
          where: { escalationStatus: 'PENDING' },
          orderBy: { updatedAt: 'asc' },
          select: { updatedAt: true },
        }),
      ]);

    const result = emptyCounts();
    for (const row of byStatus) {
      result.byStatus[row.status] = countOf(row._count);
      result.total += countOf(row._count);
    }
    for (const row of byUrgency)
      result.byUrgency[row.urgency ?? 'UNCLASSIFIED'] = countOf(row._count);
    for (const row of byEscalation)
      result.byEscalationStatus[row.escalationStatus] = countOf(row._count);

    return {
      ...result,
      overdueEscalations,
      oldestPendingEscalationSince: oldestPending?.updatedAt ?? null,
    };
  }
}

function countOf(count: unknown): number {
  return typeof count === 'object' && count !== null ? ((count as { _all?: number })._all ?? 0) : 0;
}

function toDomain(row: IncidentRow): Incident {
  return {
    id: row.id,
    reporter: { id: row.reporterId, name: row.reporterName, role: row.reporterRole },
    department: row.department,
    location: row.location,
    title: row.title,
    description: row.description,
    occurredAt: row.occurredAt,
    status: row.status,
    urgency: row.urgency,
    escalationStatus: row.escalationStatus,
    classifiedAt: row.classifiedAt,
    escalatedAt: row.escalatedAt,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}
